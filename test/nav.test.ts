import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { navigateToEntity } from "../src/sdk/nav.js";
import {
  findIndoorCellCorridor,
  matchPortalEntity,
  matchWatchedEntity,
  normalizePlaceName,
  offsetOutdoorPosition,
  openOrPickDoor,
  resolveCellFloorPosition,
  runSteer,
  trimLeadingWaypoints,
} from "../src/sdk/nav-primitives.js";
import { makeEntity, makeTaskContext, makeWorldPos } from "./helpers.js";

function makeCell(
  cellId: number,
  x: number,
  y: number,
  z: number,
  portals: Array<{
    otherCellId: number | null;
    fx: number;
    fy: number;
    fz?: number;
    isOutdoor?: boolean;
    inwardNormal?: { x: number; y: number; z: number };
    traversal?: "walk" | "drop" | "none";
    dropHeight?: number | null;
  }>,
  floorPoint?: { x: number; y: number; z: number },
): LiveApiSchemas["CellTopologyView"] {
  return {
    cellId,
    origin: { x, y, z },
    ...(floorPoint ? { floorPoint } : {}),
    seenOutside: false,
    visibleCells: [],
    portals: portals.map((p) => ({
      center: { x: p.fx, y: p.fy, z: (p.fz ?? z) + 1 },
      floorCenter: { x: p.fx, y: p.fy, z: p.fz ?? z },
      height: 3,
      minZ: p.fz ?? z,
      isOutdoor: p.isOutdoor ?? false,
      otherCellId: p.otherCellId,
      traversal: p.traversal ?? "walk",
      dropHeight: p.dropHeight ?? null,
      ...(p.inwardNormal ? { inwardNormal: p.inwardNormal } : {}),
      vertices: [],
      walkable: (p.traversal ?? "walk") === "walk",
      width: 2,
    })),
  };
}

describe("nav helpers", () => {
  it("computes uncompressed indoor cell corridors across doorway portals, honoring drop limits and avoidCellIds", () => {
    const cells: LiveApiSchemas["CellTopologyView"][] = [
      makeCell(0x00070143, 70, -60, 0, [
        { otherCellId: 0x00070141, fx: 70, fy: -50, traversal: "walk" },
        { otherCellId: 0x00070163, fx: 78, fy: -50, traversal: "none" },
        { otherCellId: 0x00070199, fx: 75, fy: -60, traversal: "drop", dropHeight: 8.5 },
      ]),
      makeCell(0x00070141, 70, -40, 0, [
        { otherCellId: 0x00070143, fx: 70, fy: -50, traversal: "walk" },
        { otherCellId: 0x00070163, fx: 80, fy: -40, traversal: "walk" },
      ]),
      makeCell(0x00070163, 87, -40, 0, [
        { otherCellId: 0x00070141, fx: 80, fy: -40, traversal: "walk" },
      ]),
      makeCell(0x00070199, 85, -60, -8.5, []),
    ];

    expect(findIndoorCellCorridor(cells, 0x00070143, 0x00070143)).toEqual([0x00070143]);
    expect(findIndoorCellCorridor(cells, 0x00070143, 0x00070163)).toEqual([
      0x00070143, 0x00070141, 0x00070163,
    ]);
    expect(
      findIndoorCellCorridor(cells, 0x00070143, 0x00070163, 1.5, new Set([0x00070141])),
    ).toBeNull();

    // Deep drop (>1.5m default) is skipped unless maxDropHeight allows it.
    expect(findIndoorCellCorridor(cells, 0x00070143, 0x00070199)).toBeNull();
    expect(findIndoorCellCorridor(cells, 0x00070143, 0x00070199, 10)).toEqual([
      0x00070143, 0x00070199,
    ]);
  });

  it("resolves floor-grounded indoor cell positions from engine floorPoint or walkable portal floorCenter", () => {
    const pitCell = makeCell(0x02ed011b, 50, -10, -120, [
      { otherCellId: 0x02ed0114, fx: 54.15, fy: -10, fz: -120.5, traversal: "walk" },
      { otherCellId: 0x02ed011f, fx: 55, fy: -10, fz: -119.85, traversal: "walk" },
      { otherCellId: 0x02ed012b, fx: 50, fy: -10, fz: -113.85, traversal: "none" },
    ]);

    expect(resolveCellFloorPosition(pitCell).coords).toEqual({ x: 54.15, y: -10, z: -120.5 });
    expect(resolveCellFloorPosition(pitCell, 0x02ed011f).coords).toEqual({
      x: 55,
      y: -10,
      z: -119.85,
    });

    const withFloorPoint = { ...pitCell, floorPoint: { x: 52.5, y: -10, z: -120.2 } };
    expect(resolveCellFloorPosition(withFloorPoint).coords).toEqual({
      x: 52.5,
      y: -10,
      z: -120.2,
    });

    const isolated = makeCell(0x02ed0100, 30, -10, -150, []);
    expect(resolveCellFloorPosition(isolated).coords).toEqual({ x: 30, y: -10, z: -150 });
  });

  it("offsets outdoor positions across landcells and 192m landblock boundaries", () => {
    const start = makeWorldPos(0xa1a40027, 116, 154, 50); // cellX=4, cellY=6 -> 4*8+6+1 = 0x27

    const south = offsetOutdoorPosition(start, -1, -39); // (115, 115) -> cellX=4, cellY=4 -> 0x25
    expect(south.landblockId).toBe(0xa1a40025);
    expect(south.coords.x).toBeCloseTo(115);
    expect(south.coords.y).toBeCloseTo(115);

    const eastBlock = offsetOutdoorPosition(start, 90, 0); // x = 206 -> next block x=14
    expect(eastBlock.landblockId >>> 24).toBe(0xa2);
    expect((eastBlock.landblockId >>> 16) & 0xff).toBe(0xa4);
    expect(eastBlock.coords.x).toBeCloseTo(14);
  });

  it("matches portal names by normalized exact > prefix > substring and closest distance", () => {
    expect(normalizePlaceName("Portal to Arwic")).toBe("arwic");
    expect(normalizePlaceName("Glenden Wood Portal")).toBe("glenden wood");

    const portals = [
      makeEntity({
        guid: 1,
        name: "Arwic Subterranean Portal",
        category: "portal",
        distanceToSelf: 10,
        isHostile: false,
      }),
      makeEntity({
        guid: 2,
        name: "Portal to Arwic",
        category: "portal",
        distanceToSelf: 26,
        isHostile: false,
      }),
      makeEntity({
        guid: 3,
        name: "Portal to Town Network",
        category: "portal",
        distanceToSelf: 50,
        isHostile: false,
      }),
    ];

    expect(matchPortalEntity(portals, "arwic")?.guid).toBe(2);
    expect(matchPortalEntity(portals, "town network")?.guid).toBe(3);
    expect(matchPortalEntity(portals, "unknown")).toBeNull();
  });

  it("runSteer watches navigation-finished by correlationId and auto-resumes after in-stride cast interrupts", async () => {
    let nextCorr = 100;
    const command = vi.fn(async () => ({
      accepted: true,
      correlationId: nextCorr++,
      settled: false,
      timedOut: false,
      latestEventSeq: 10,
    }));

    let pollIdx = 0;
    const getEvents = vi.fn(async () => {
      pollIdx++;
      if (pollIdx === 1) {
        // First poll: unrelated correlationId, no finish yet -> lets onTick fire in stride.
        return {
          nextSeq: 11,
          events: [
            {
              seq: 11,
              timestampMs: 1,
              topic: "movement" as const,
              event: {
                kind: "navigation-finished" as const,
                finished: { correlationId: 999, outcome: "cancelled" as const },
              },
            },
          ],
        };
      }
      if (pollIdx === 2) {
        // Second poll: server emits interrupted-by-server for correlationId 100 right after in-stride cast.
        return {
          nextSeq: 12,
          events: [
            {
              seq: 12,
              timestampMs: 2,
              topic: "movement" as const,
              event: {
                kind: "navigation-finished" as const,
                finished: { correlationId: 100, outcome: "interrupted-by-server" as const },
              },
            },
          ],
        };
      }
      // Third poll: resumed steer (correlationId 101) arrives cleanly.
      return {
        nextSeq: 13,
        events: [
          {
            seq: 13,
            timestampMs: 3,
            topic: "movement" as const,
            event: {
              kind: "navigation-finished" as const,
              finished: { correlationId: 101, outcome: "arrived" as const },
            },
          },
        ],
      };
    });

    const getSelf = vi.fn(async () => ({}) as unknown as LiveApiSchemas["SelfView"]);
    const onTick = vi.fn(async () => true);

    const ctx = makeTaskContext({ client: { command, getEvents, getSelf } });

    const result = await runSteer(
      ctx,
      {
        kind: "move-to",
        destination: makeWorldPos(0x80800001, 10, 10, 0),
        arrivalDistance: 1.5,
        finalHeading: null,
        gait: "run",
      },
      2_500,
      10_000,
      { onTick },
    );

    expect(result).toEqual({ outcome: "arrived", stuckDetail: null });
    expect(command).toHaveBeenCalledTimes(2);
    expect(onTick).toHaveBeenCalledTimes(1);
  });

  it("trimLeadingWaypoints drops underfoot/passed waypoints (including segment-projected) and shifts drop lip indices", () => {
    const wp = (x: number) => makeWorldPos(0x01f50101, x, 0, 0);
    const selfPos = wp(5.5);
    const trimmed = trimLeadingWaypoints([wp(0), wp(4.5), wp(10), wp(15)], selfPos, new Set([2]));
    expect(trimmed.waypoints.map((p) => p.coords.x)).toEqual([10, 15]);
    expect(Array.from(trimmed.dropLips)).toEqual([0]);

    // Segment projection: self at x=3.2 is 3.2m past wp(0) along wp(0)->wp(10) even though wp(10) is farther.
    const projTrimmed = trimLeadingWaypoints([wp(0), wp(10), wp(15)], wp(3.2));
    expect(projTrimmed.waypoints.map((p) => p.coords.x)).toEqual([10, 15]);
  });

  it("matchWatchedEntity filters alive world entities and delegates portal matching", () => {
    const entities = [
      makeEntity({
        guid: 1,
        name: "Tenkarrdun Hellfire",
        category: "monster",
        distanceToSelf: 15,
        isHostile: false,
        isDead: true,
      }),
      makeEntity({
        guid: 2,
        name: "Tenkarrdun Hellfire",
        category: "monster",
        distanceToSelf: 40,
        isHostile: false,
      }),
      makeEntity({
        guid: 3,
        name: "Tenkarrdun Hellfire",
        category: "monster",
        distanceToSelf: 18,
        isHostile: false,
        container: 99,
      }),
      makeEntity({
        guid: 4,
        name: "Tenkarrdun Foundry Portal",
        category: "portal",
        distanceToSelf: 35,
        isHostile: false,
      }),
    ];

    expect(
      matchWatchedEntity(entities, { query: "hellfire", category: "monster" }, 999)?.guid,
    ).toBe(2);
    expect(
      matchWatchedEntity(entities, { query: "tenkarrdun foundry", category: "portal" }, 999)?.guid,
    ).toBe(4);
    expect(matchWatchedEntity(entities, { query: "hellfire", maxDistance: 20 }, 999)).toBeNull();
  });

  it("runSteer hot-swap replaces correlationId, ignores superseded on old ID, and resolves on new arrival", async () => {
    let nextCorr = 200;
    const command = vi.fn(async () => ({
      accepted: true,
      correlationId: nextCorr++,
      settled: false,
      timedOut: false,
      latestEventSeq: 20,
    }));

    let pollIdx = 0;
    const getEvents = vi.fn(async () => {
      pollIdx++;
      if (pollIdx === 1) {
        // Trigger entity lifecycle event so onTick runs immediately and returns hot-swap.
        return {
          nextSeq: 21,
          events: [
            {
              seq: 21,
              timestampMs: 1,
              topic: "entities_lifecycle" as const,
              event: { kind: "busy-state-changed" as const, busy: null },
            },
          ],
        };
      }
      if (pollIdx === 2) {
        // Old correlationId 200 emits superseded — must be ignored cleanly!
        return {
          nextSeq: 22,
          events: [
            {
              seq: 22,
              timestampMs: 2,
              topic: "movement" as const,
              event: {
                kind: "navigation-finished" as const,
                finished: { correlationId: 200, outcome: "superseded" as const },
              },
            },
          ],
        };
      }
      // New correlationId 201 arrives!
      return {
        nextSeq: 23,
        events: [
          {
            seq: 23,
            timestampMs: 3,
            topic: "movement" as const,
            event: {
              kind: "navigation-finished" as const,
              finished: { correlationId: 201, outcome: "arrived" as const },
            },
          },
        ],
      };
    });

    const getSelf = vi.fn(async () => ({}) as unknown as LiveApiSchemas["SelfView"]);
    let swapped = false;
    const onTick = vi.fn(
      async (_self: LiveApiSchemas["SelfView"], info: { sawEntityEvent: boolean }) => {
        if (!swapped && info.sawEntityEvent) {
          swapped = true;
          return {
            kind: "hot-swap" as const,
            goal: {
              kind: "move-to" as const,
              destination: makeWorldPos(0x80800001, 25, 10, 0),
              arrivalDistance: 1.5,
              finalHeading: null,
              gait: "run" as const,
            },
          };
        }
        return { kind: "continue" as const };
      },
    );

    const ctx = makeTaskContext({ client: { command, getEvents, getSelf } });

    const result = await runSteer(
      ctx,
      {
        kind: "move-to",
        destination: makeWorldPos(0x80800001, 10, 10, 0),
        arrivalDistance: 1.5,
        finalHeading: null,
        gait: "run",
      },
      2_500,
      10_000,
      { watchEntities: true, onTick },
    );

    expect(result).toEqual({ outcome: "arrived", stuckDetail: null });
    expect(command).toHaveBeenCalledTimes(2);
    expect(onTick).toHaveBeenCalled();
  });

  it("openOrPickDoor detects locked doors from typed outcome.locked=true even when error is null", async () => {
    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "use-entity") {
        // First use-entity fails silently with typed `locked: true` (0x94 sound); second opens cleanly.
        const firstAttempt =
          command.mock.calls.filter((c) => c[0].kind === "use-entity").length === 1;
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          latestEventSeq: 1,
          outcome: firstAttempt
            ? {
                kind: "busy" as const,
                operation: "use",
                succeeded: false,
                locked: true,
                error: null,
              }
            : { kind: "busy" as const, operation: "use", succeeded: true, error: null },
        };
      }
      if (cmd.kind === "request-appraisal") {
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          latestEventSeq: 2,
          outcome: {
            kind: "appraisal" as const,
            inspection: { kind: "item" as const, details: { lockpicking: { successPercent: 90 } } },
          },
        };
      }
      return {
        accepted: true,
        settled: true,
        timedOut: false,
        latestEventSeq: 3,
        outcome: { kind: "item-use" as const, messages: ["You unlocked the Door!"] },
      };
    });
    const getInventory = vi.fn(async () => ({
      openWorldContainer: null,
      containers: [
        { guid: 1, items: [makeEntity({ guid: 555, name: "Master Lockpick", category: "key" })] },
      ],
      equipped: [],
    }));
    const getSelf = vi.fn(
      async () => ({ combatMode: "peace" }) as unknown as LiveApiSchemas["SelfView"],
    );
    const ctx = makeTaskContext({ client: { command, getInventory, getSelf } });

    expect(await openOrPickDoor(ctx, 777, "open-and-pick")).toBe(true);
    expect(command.mock.calls.map((c) => c[0].kind)).toEqual([
      "use-entity",
      "request-appraisal",
      "use-item",
      "use-entity",
    ]);
  });

  it("navigateToEntity enters a building via indoor-path arrivalRadius fallback for behind-counter vendors and skips counter-bumping approach", async () => {
    const entranceCellId = 0x7f900115;
    const lobbyCellId = 0x7f900119;
    const counterCellId = 0x7f900117;
    const vendorCellId = 0x7f900113;
    const vendorGuid = 0x77f90002;
    const vendorPos = makeWorldPos(vendorCellId, 113.6, 155.2, 144);

    const cells: LiveApiSchemas["CellTopologyView"][] = [
      makeCell(
        entranceCellId,
        107.5,
        145.2,
        144,
        [
          { otherCellId: lobbyCellId, fx: 107.5, fy: 150, traversal: "walk" },
          {
            otherCellId: null,
            fx: 107.5,
            fy: 145,
            fz: 144.15,
            isOutdoor: true,
            inwardNormal: { x: 0, y: 1, z: 0 },
          },
        ],
        { x: 107.5, y: 145.2, z: 144 },
      ),
      makeCell(
        lobbyCellId,
        107.5,
        151,
        144,
        [
          { otherCellId: entranceCellId, fx: 107.5, fy: 150, traversal: "walk" },
          { otherCellId: counterCellId, fx: 112.5, fy: 155, traversal: "none" },
        ],
        { x: 107.5, y: 151, z: 144 },
      ),
      makeCell(counterCellId, 112.75, 155, 145, [
        { otherCellId: lobbyCellId, fx: 112.5, fy: 155, traversal: "none" },
        { otherCellId: vendorCellId, fx: 113, fy: 155, traversal: "none" },
      ]),
      makeCell(vendorCellId, 114.7, 155, 144.9, [
        { otherCellId: counterCellId, fx: 113, fy: 155, traversal: "none" },
      ]),
    ];

    let selfPos = makeWorldPos(0x7f90003d, 177.4, 102.5, 130.4);
    const getSelf = vi.fn(
      async () =>
        ({
          guid: 1,
          name: "Hero",
          health: 300,
          healthMax: 300,
          stamina: 300,
          staminaMax: 300,
          mana: 300,
          manaMax: 300,
          combatMode: "peace",
          position: selfPos,
        }) as unknown as LiveApiSchemas["SelfView"],
    );
    const getEntities = vi.fn(async (params?: { category?: string }) => {
      if (params?.category === "portal") return [];
      return [
        makeEntity({
          guid: vendorGuid,
          name: "Archmage Asaina al-Arqis",
          category: "vendor",
          isVendor: true,
          position: vendorPos,
        }),
      ];
    });
    const getWorldCells = vi.fn(async () => ({
      currentCellId: selfPos.landblockId,
      cells,
    }));
    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "outdoor-path") {
        return {
          kind: "outdoor-path" as const,
          reachable: true,
          waypoints: [makeWorldPos(0x7f900026, 107.5, 142.8, 144)],
          totalDistance: 70,
        };
      }
      if (req.kind === "indoor-path") {
        expect(req.arrivalRadius).toBe(3.2);
        return {
          kind: "indoor-path" as const,
          reachable: true,
          waypoints: [makeWorldPos(lobbyCellId, 111.5, 155, 144)],
          visitedCellIds: [entranceCellId, lobbyCellId],
          totalDistance: 8,
        };
      }
      throw new Error(`Unexpected preview kind: ${req.kind}`);
    });

    let seq = 1;
    let corrId = 1;
    const steerGoals: Array<Extract<LiveApiSchemas["ApiCommand"], { kind: "steer" }>["goal"]> = [];
    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "steer") {
        steerGoals.push(cmd.goal);
        if (cmd.goal.kind === "follow-path") {
          const last = cmd.goal.waypoints[cmd.goal.waypoints.length - 1];
          if (last) selfPos = last;
        } else if (cmd.goal.kind === "move-to") {
          selfPos = cmd.goal.destination;
        }
        return {
          accepted: true,
          correlationId: corrId++,
          settled: false,
          timedOut: false,
          latestEventSeq: seq,
        };
      }
      return {
        accepted: true,
        correlationId: null,
        settled: true,
        timedOut: false,
        latestEventSeq: seq,
      };
    });
    const getEvents = vi.fn(async () => ({
      latestSeq: ++seq,
      events: [
        {
          seq,
          timestampMs: Date.now(),
          topic: "movement" as const,
          event: {
            kind: "navigation-finished" as const,
            finished: {
              correlationId: corrId - 1,
              outcome: "arrived" as const,
            },
          },
        },
      ],
    }));

    const getSpells = vi.fn(async () => []);
    const getInventory = vi.fn(async () => ({
      openWorldContainer: null,
      containers: [],
      equipped: [],
    }));
    const getEquipment = vi.fn(async () => ({ items: [] }));
    const getSelfSheet = vi.fn(async () => ({ skills: [] }));

    const ctx = makeTaskContext({
      client: {
        getSelf,
        getEntities,
        getWorldCells,
        preview,
        command,
        getEvents,
        getSpells,
        getInventory,
        getEquipment,
        getSelfSheet,
      },
    });

    const result = await navigateToEntity(ctx, vendorGuid);
    expect(result.reached).toBe(true);
    expect(result.reason).toBe("arrived");
    expect(result.finalDistance).not.toBeNull();
    expect(result.finalDistance ?? 99).toBeLessThanOrEqual(3.2);
    // Final counter-edge waypoint is ~2.1m from vendor; steer arrivalDistance must subtract that
    // offset rather than passing the full 3.2m arrivalDistance and stopping well short of the counter.
    const indoorSteer = steerGoals.find(
      (g): g is Extract<typeof g, { kind: "move-to" }> =>
        g.kind === "move-to" && g.destination.landblockId === lobbyCellId,
    );
    expect(indoorSteer?.arrivalDistance).toBeLessThan(1.5);
    // Must not issue an `approach` steer into the counter once already within arrivalDistance.
    expect(steerGoals.some((g) => g.kind === "approach")).toBe(false);

    // Starting indoors in the lobby must NOT trigger a cross-building exit outdoors.
    selfPos = makeWorldPos(lobbyCellId, 107.5, 151, 144);
    steerGoals.length = 0;
    const indoorResult = await navigateToEntity(ctx, vendorGuid);
    expect(indoorResult.reached).toBe(true);
    expect(indoorResult.reason).toBe("arrived");
    expect(preview.mock.calls.filter((c) => c[0].kind === "outdoor-path").length).toBe(1);
    expect(steerGoals.some((g) => g.kind === "approach")).toBe(false);
  });
});
