import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  DEFAULT_VENDOR_ARRIVAL_DISTANCE_M,
  enterPortal,
  isOutdoorPointNearPath,
  MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M,
  navigateToEntity,
  navigateToPosition,
  OUTDOOR_FINE_SPACING_M,
  OUTDOOR_PORTAL_AVOID_RADIUS,
  OUTDOOR_SLOPE_TIERS,
  TARGET_PORTAL_TELEPORT_RADIUS_M,
} from "../src/sdk/nav.js";
import {
  DOOR_PATH_CORRIDOR_RADIUS_M,
  escapeEdgeDrop,
  findIndoorCellCorridor,
  isDoorAlongPath,
  jumpOffDropLip,
  matchPortalEntity,
  matchWatchedEntity,
  normalizePlaceName,
  offsetOutdoorPosition,
  openNearbyClosedDoors,
  openOrPickDoor,
  resolveCellFloorPosition,
  resolveDropLandingIndex,
  runSteer,
  trimLeadingWaypoints,
} from "../src/sdk/nav-primitives.js";
import {
  makeEntity,
  makeEntityFacts,
  makeSelfView,
  makeTaskContext,
  makeWorldPos,
} from "./helpers.js";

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
    height?: number;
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
      height: p.height ?? 3,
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

  it("collapses multi-cell vertical drop shafts to the grounded floor waypoint", () => {
    const waypoints = [
      makeWorldPos(0x586002cd, 54.6, -70, 30), // 0: top lip
      makeWorldPos(0x58600297, 50, -70, 24), // 1: air cell z=24
      makeWorldPos(0x5860027a, 50, -70, 18), // 2: air cell z=18
      makeWorldPos(0x5860013b, 50, -70, 0), // 3: grounded bottom floor
      makeWorldPos(0x58600130, 50, -80, 0), // 4: walking away on floor
    ];
    expect(resolveDropLandingIndex(waypoints, new Set([0]), 0)).toBe(3);

    // Consecutive dropLips also collapse cleanly even across slightly offset landings.
    expect(resolveDropLandingIndex(waypoints, new Set([0, 1, 2]), 0)).toBe(3);

    // Single-step drop stops right at the next waypoint if Z flattens out.
    const shallow = [
      makeWorldPos(0x58600100, 10, 0, 5),
      makeWorldPos(0x58600101, 14, 0, 0),
      makeWorldPos(0x58600102, 22, 0, 0),
    ];
    expect(resolveDropLandingIndex(shallow, new Set([0]), 0)).toBe(1);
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
    expect(matchPortalEntity(portals, "0x00000002")?.guid).toBe(2);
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

  function createNavHarness(opts: {
    startPos: LiveApiSchemas["WorldPosition"];
    cells?: LiveApiSchemas["CellTopologyView"][];
    entities?: (params?: { category?: string }) => LiveApiSchemas["EntitySummary"][];
    preview: (
      req: LiveApiSchemas["ApiPreviewRequest"],
      selfPos: LiveApiSchemas["WorldPosition"],
    ) => unknown;
    onSteer?: (
      goal: LiveApiSchemas["LocalSteeringGoal"],
      corrId: number,
      setPos: (p: LiveApiSchemas["WorldPosition"]) => void,
    ) => void;
    onPollEvents?: (
      pollIndex: number,
      corrId: number,
      seq: number,
      setPos: (p: LiveApiSchemas["WorldPosition"]) => void,
    ) => { latestSeq: number; events: unknown[] } | null;
  }) {
    let selfPos = opts.startPos;
    const steerGoals: LiveApiSchemas["LocalSteeringGoal"][] = [];
    let corrId = 1;
    let seq = 1;
    let pollIndex = 0;
    const setPos = (p: LiveApiSchemas["WorldPosition"]) => {
      selfPos = p;
    };

    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) =>
      opts.preview(req, selfPos),
    );
    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "steer") {
        steerGoals.push(cmd.goal);
        if (opts.onSteer) {
          opts.onSteer(cmd.goal, corrId, setPos);
        } else if (cmd.goal.kind === "follow-path") {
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
    const getEvents = vi.fn(async () => {
      pollIndex++;
      const custom = opts.onPollEvents?.(pollIndex, corrId - 1, ++seq, setPos);
      if (custom) return custom;
      return {
        latestSeq: seq,
        events: [
          {
            seq,
            timestampMs: Date.now(),
            topic: "movement" as const,
            event: {
              kind: "navigation-finished" as const,
              finished: { correlationId: corrId - 1, outcome: "arrived" as const },
            },
          },
        ],
      };
    });

    const ctx = makeTaskContext({
      client: {
        getInfo: vi.fn(async () => ({ lifecycle: "in-world" as const, characterName: "Bot" })),
        getSelf: vi.fn(async () => ({
          guid: 1,
          name: "Bot",
          lifecycle: "in-world" as const,
          position: selfPos,
          combatMode: "peace" as const,
          vitals: {
            health: 300,
            healthMax: 300,
            stamina: 300,
            staminaMax: 300,
            mana: 300,
            manaMax: 300,
          },
        })),
        getEntities: vi.fn(async (p?: { category?: string }) => opts.entities?.(p) ?? []),
        getWorldCells: vi.fn(async () => ({ cells: opts.cells ?? [] })),
        preview,
        command,
        getEvents,
        getSpells: vi.fn(async () => []),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [],
          equipped: [],
        })),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => ({ skills: [] })),
      },
    });
    return { ctx, preview, steerGoals };
  }

  it("widens arrivalRadius to MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M for deep indoor shop counters", async () => {
    const customerCellId = 0xa9b40143;
    const counterVendorCellId = 0xa9b40141;
    const vendorGuid = 0x7a9b4021;
    const vendorPos = makeWorldPos(counterVendorCellId, 139.2, 18.3, 94.0);
    const counterFrontPos = makeWorldPos(customerCellId, 138.4, 11.9, 94.0);
    const indoorArrivalRadii: Array<number | null | undefined> = [];

    const { ctx, steerGoals } = createNavHarness({
      startPos: makeWorldPos(0xa9b4013f, 132.5, 14.5, 94.0),
      cells: [
        makeCell(0xa9b4013f, 130.5, 11.5, 94.0, [
          { otherCellId: customerCellId, fx: 136.3, fy: 11.5, fz: 94.0, traversal: "walk" },
        ]),
        makeCell(customerCellId, 138.4, 11.9, 94.0, [
          { otherCellId: 0xa9b4013f, fx: 136.3, fy: 11.5, fz: 94.0, traversal: "walk" },
        ]),
        makeCell(counterVendorCellId, 139.2, 18.3, 94.0, []),
      ],
      entities: () => [
        makeEntity({
          guid: vendorGuid,
          name: "Shopkeeper Renald the Elder",
          category: "vendor",
          isVendor: true,
          position: vendorPos,
          distanceToSelf: 7.2,
        }),
      ],
      preview: (req, selfPos) => {
        if (req.kind !== "indoor-path") return { kind: "raycast" as const, results: [] };
        indoorArrivalRadii.push(req.arrivalRadius);
        if ((req.arrivalRadius ?? 0) < 6.4) {
          return {
            kind: "indoor-path" as const,
            reachable: false,
            failureReason: "goal-unreachable" as const,
            waypoints: [],
            cellIds: [],
            totalDistance: 0,
          };
        }
        return {
          kind: "indoor-path" as const,
          reachable: true,
          waypoints: [selfPos, counterFrontPos],
          cellIds: [0xa9b4013f, customerCellId],
          totalDistance: 6.5,
        };
      },
    });

    const result = await navigateToEntity(ctx, vendorGuid);
    expect(result.reached).toBe(true);
    expect(result.reason).toBe("arrived");
    expect(indoorArrivalRadii).toContain(DEFAULT_VENDOR_ARRIVAL_DISTANCE_M);
    expect(indoorArrivalRadii).toContain(MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M);
    expect(result.finalDistance ?? 99).toBeLessThanOrEqual(MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M);
    expect(steerGoals.some((g) => g.kind === "approach")).toBe(false);
  });

  it("detects outdoor points near a waypoint polyline across landblock boundaries", () => {
    const start = makeWorldPos(0x7f900039, 185, 100, 144);
    const end = makeWorldPos(0x80900001, 15, 100, 144);
    const onChord = makeWorldPos(0x7f900039, 191, 100 + OUTDOOR_PORTAL_AVOID_RADIUS - 1, 144);
    const farOff = makeWorldPos(0x7f900039, 191, 100 + OUTDOOR_PORTAL_AVOID_RADIUS + 5, 144);
    const highAbove = makeWorldPos(0x7f900039, 191, 100, 165);

    expect(isOutdoorPointNearPath(onChord, [start, end], OUTDOOR_PORTAL_AVOID_RADIUS)).toBe(true);
    expect(isOutdoorPointNearPath(farOff, [start, end], OUTDOOR_PORTAL_AVOID_RADIUS)).toBe(false);
    expect(isOutdoorPointNearPath(highAbove, [start, end], OUTDOOR_PORTAL_AVOID_RADIUS)).toBe(
      false,
    );
  });

  it("hot-swaps an outdoor detour via native avoidPortals when a non-target portal replicates mid-leg", async () => {
    const startPos = makeWorldPos(0x7f900026, 100, 140, 144);
    const goalPos = makeWorldPos(0x7f900026, 100, 40, 144);
    const strayPortalGuid = 0x77f900aa;
    let portalSpawned = false;
    const avoidPortalsFlags: boolean[] = [];

    const { ctx } = createNavHarness({
      startPos,
      entities: (params) =>
        params?.category === "portal" && portalSpawned
          ? [
              makeEntity({
                guid: strayPortalGuid,
                name: "Sanctum Residential Halls",
                category: "portal",
                position: makeWorldPos(0x7f900026, 102, 90, 144),
                distanceToSelf: 30,
              }),
            ]
          : [],
      preview: (req, selfPos) => {
        if (req.kind !== "outdoor-path") return { kind: "raycast" as const, results: [] };
        avoidPortalsFlags.push(req.avoidPortals);
        const detour = portalSpawned && req.avoidPortals;
        return {
          kind: "outdoor-path" as const,
          reachable: true,
          reachedGoal: true,
          waypoints: detour
            ? [selfPos, makeWorldPos(0x7f900026, 118, 90, 144), goalPos]
            : [startPos, makeWorldPos(0x7f900026, 100, 90, 144), goalPos],
          totalDistance: detour ? 108 : 100,
        };
      },
      onSteer: (goal, corrId, setPos) => {
        if (goal.kind === "follow-path" && corrId >= 2) {
          const last = goal.waypoints[goal.waypoints.length - 1];
          if (last) setPos(last);
        }
      },
      onPollEvents: (pollIndex, _corrId, seq, setPos) => {
        if (pollIndex !== 1) return null;
        portalSpawned = true;
        setPos(makeWorldPos(0x7f900026, 100, 120, 144));
        return {
          latestSeq: seq,
          events: [
            {
              seq,
              timestampMs: Date.now(),
              topic: "entities_lifecycle" as const,
              event: { kind: "entity-spawned" as const, guid: strayPortalGuid },
            },
          ],
        };
      },
    });

    const result = await navigateToPosition(ctx, goalPos);
    expect(result.reached).toBe(true);
    expect(avoidPortalsFlags.length).toBeGreaterThanOrEqual(2);
    expect(avoidPortalsFlags.every((flag) => flag === true)).toBe(true);
    expect(result.timing?.hotSwaps).toBeGreaterThanOrEqual(1);
  });

  it("exits thin indoor doorway vestibules using interior doorway threshold instead of exterior portal boundary", async () => {
    const shopCellId = 0xa9b40143;
    const vestibuleCellId = 0xa9b40145;
    const interiorThresholdCoords = { x: 136.29, y: 6.0, z: 94.0 };
    const exteriorPortalCoords = { x: 136.29, y: 5.15, z: 94.0 };
    const vestibuleFloorPoint = { x: 136.29, y: 5.55, z: 94.0 };
    const outdoorGoal = makeWorldPos(0xa9b40003, 14.4, 55.6, 78.2);

    const { ctx, preview } = createNavHarness({
      startPos: makeWorldPos(shopCellId, 138.4, 11.9, 94.0),
      cells: [
        makeCell(shopCellId, 138.4, 11.9, 94.0, [
          { otherCellId: vestibuleCellId, fx: 136.29, fy: 6.0, fz: 94.0, traversal: "walk" },
        ]),
        makeCell(
          vestibuleCellId,
          136.29,
          5.35,
          94.0,
          [
            { otherCellId: shopCellId, fx: 136.29, fy: 6.0, fz: 94.0, traversal: "walk" },
            {
              otherCellId: null,
              fx: exteriorPortalCoords.x,
              fy: exteriorPortalCoords.y,
              fz: exteriorPortalCoords.z,
              isOutdoor: true,
              inwardNormal: { x: 0, y: 1, z: 0 },
              traversal: "walk",
            },
          ],
          vestibuleFloorPoint,
        ),
      ],
      preview: (req, selfPos) => {
        if (req.kind === "indoor-path") {
          if (Math.abs(req.to.coords.y - exteriorPortalCoords.y) < 0.1) {
            return {
              kind: "indoor-path" as const,
              reachable: false,
              failureReason: "goal-off-mesh" as const,
              waypoints: [],
              cellIds: [],
              totalDistance: 0,
            };
          }
          return {
            kind: "indoor-path" as const,
            reachable: true,
            waypoints: [
              selfPos,
              makeWorldPos(
                vestibuleCellId,
                vestibuleFloorPoint.x,
                vestibuleFloorPoint.y,
                vestibuleFloorPoint.z,
              ),
            ],
            cellIds: [shopCellId, vestibuleCellId],
            totalDistance: 6.5,
          };
        }
        return {
          kind: "outdoor-path" as const,
          reachable: true,
          reachedGoal: true,
          waypoints: [selfPos, outdoorGoal],
          totalDistance: 120,
        };
      },
    });

    const result = await navigateToPosition(ctx, outdoorGoal);
    expect(result.reached).toBe(true);
    expect(result.reason).toBe("arrived");
    const indoorTargets = preview.mock.calls
      .map((c) => c[0])
      .filter(
        (r): r is Extract<LiveApiSchemas["ApiPreviewRequest"], { kind: "indoor-path" }> =>
          r.kind === "indoor-path",
      );
    expect(indoorTargets[0]?.to.coords).toEqual(interiorThresholdCoords);
  });

  it("enterPortal rejects stray mid-walk teleports far from the target portal as unexpected-teleport", async () => {
    const startCellId = 0x00070143;
    const portalCellId = 0x00070118;
    const targetPortalGuid = 0x70007099;
    const targetPortalPos = makeWorldPos(portalCellId, 0, -60, 0);

    const runScenario = async (preTeleportDistFromPortal: number) => {
      const { ctx } = createNavHarness({
        startPos: makeWorldPos(startCellId, preTeleportDistFromPortal, -60, 0),
        cells: [
          makeCell(startCellId, preTeleportDistFromPortal, -60, 0, [
            { otherCellId: portalCellId, fx: 5, fy: -60, fz: 0, traversal: "walk" },
          ]),
          makeCell(portalCellId, 0, -60, 0, [
            { otherCellId: startCellId, fx: 5, fy: -60, fz: 0, traversal: "walk" },
          ]),
        ],
        entities: () => [
          makeEntity({
            guid: targetPortalGuid,
            name: "Portal to Zaikhal",
            category: "portal",
            position: targetPortalPos,
          }),
        ],
        preview: (_req, selfPos) => ({
          kind: "indoor-path" as const,
          reachable: true,
          waypoints: [selfPos, targetPortalPos],
          cellIds: [startCellId, portalCellId],
          totalDistance: preTeleportDistFromPortal,
        }),
        onSteer: (_goal, _corrId, setPos) => setPos(makeWorldPos(0x934b0021, 10, 10, 18)),
        onPollEvents: (_pollIndex, corrId, seq) => ({
          latestSeq: seq,
          events: [
            {
              seq,
              timestampMs: Date.now(),
              topic: "movement" as const,
              event: {
                kind: "navigation-finished" as const,
                finished: { correlationId: corrId, outcome: "teleported" as const },
              },
            },
          ],
        }),
      });
      return enterPortal(ctx, targetPortalGuid);
    };

    expect(await runScenario(TARGET_PORTAL_TELEPORT_RADIUS_M + 12)).toEqual({
      entered: false,
      reason: "unexpected-teleport",
    });
    expect(await runScenario(TARGET_PORTAL_TELEPORT_RADIUS_M - 3)).toEqual({
      entered: true,
      reason: "teleported",
    });
  });

  it("filters nearby closed doors to the active path corridor and classifies lever vs regular locked doors", async () => {
    const from = makeWorldPos(0x01ae0387, 50, -60, 6);
    const ahead = makeWorldPos(0x01ae0389, 50, -52, 6);
    const doorAheadPos = makeWorldPos(0x01ae0389, 50, -56, 6);
    const sideDoorPos = makeWorldPos(0x01ae0387, 50 - DOOR_PATH_CORRIDOR_RADIUS_M - 1.2, -58, 6);
    const rearDoorPos = makeWorldPos(0x01ae0388, 50, -63, 6);

    expect(isDoorAlongPath(doorAheadPos, from, [ahead])).toBe(true);
    expect(isDoorAlongPath(sideDoorPos, from, [ahead])).toBe(false);
    expect(isDoorAlongPath(rearDoorPos, from, [ahead])).toBe(false);

    const usedGuids: number[] = [];
    const sideDoor = makeEntity({
      guid: 0x701ae079,
      name: "Side Cell Door",
      category: "door",
      position: sideDoorPos,
      facts: makeEntityFacts({ isOpen: false, isLocked: true, useCapability: "direct" }),
    });
    const aheadRegularDoor = makeEntity({
      guid: 0x701ae078,
      name: "Corridor Door",
      category: "door",
      position: doorAheadPos,
      facts: makeEntityFacts({ isOpen: false, isLocked: true, useCapability: "direct" }),
    });
    const aheadLeverDoor = makeEntity({
      guid: 0x7015e041,
      name: "Lever Door",
      category: "door",
      position: doorAheadPos,
      facts: makeEntityFacts({ isOpen: false, isLocked: null, useCapability: "unsupported" }),
    });

    const ctxRegular = makeTaskContext({
      client: {
        getEntities: vi.fn(async () => [sideDoor, aheadRegularDoor]),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "use-entity") usedGuids.push(cmd.guid);
          return { accepted: true, settled: true, timedOut: false };
        }),
      },
    });
    const regularRes = await openNearbyClosedDoors(ctxRegular, 4.5, "open-only", {
      kind: "along-path",
      from,
      waypoints: [ahead],
    });
    expect(regularRes).toEqual({
      status: "locked",
      lockedDoorGuid: aheadRegularDoor.guid,
      reason: "locked-door",
    });
    expect(usedGuids).toEqual([]);

    const ctxLever = makeTaskContext({
      client: {
        getEntities: vi.fn(async () => [sideDoor, aheadLeverDoor]),
        command: vi.fn(async () => ({ accepted: true, settled: true, timedOut: false })),
      },
    });
    const leverRes = await openNearbyClosedDoors(ctxLever, 4.5, "open-and-pick", {
      kind: "along-path",
      from,
      waypoints: [ahead],
    });
    expect(leverRes).toEqual({
      status: "locked",
      lockedDoorGuid: aheadLeverDoor.guid,
      reason: "lever-locked-door",
    });
  });

  it("enterPortal fails fast on structured portal refusal and settles immediately on same-block teleported outcome", async () => {
    const portalGuid = 0x78a02091;
    const portalPos = makeWorldPos(0x8a0201b6, 40, -80, 0.25);
    const selfPos = makeWorldPos(0x8a0201b6, 40.5, -80, 0.25);

    const portalEntity = makeEntity({
      guid: portalGuid,
      name: "Mite Maze",
      category: "portal",
      distanceToSelf: 0.5,
      position: portalPos,
    });

    const makePortalCtx = (useOutcome: LiveApiSchemas["BusyOperationOutcome"]) => {
      const getInfo = vi.fn(async () => ({ lifecycle: "in-world" as const }));
      const ctx = makeTaskContext({
        client: {
          getInfo,
          getSelf: vi.fn(async () => makeSelfView({ position: selfPos, busy: null })),
          getSpells: vi.fn(async () => []),
          getInventory: vi.fn(async () => ({
            containers: [],
            openWorldContainer: null,
            projectileSupply: { kind: "not-applicable" },
          })),
          getEquipment: vi.fn(async () => ({ items: [] })),
          getSelfSheet: vi.fn(async () => null),
          getWorldCells: vi.fn(async () => null),
          getEntities: vi.fn(async () => [portalEntity]),
          getEntityDetail: vi.fn(async () => portalEntity),
          command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
            if (cmd.kind === "use-entity") {
              return {
                accepted: true,
                settled: true,
                timedOut: false,
                outcome: { kind: "busy" as const, ...useOutcome },
              };
            }
            return { accepted: true, settled: true, timedOut: false };
          }),
        },
      });
      return { ctx, getInfo };
    };

    const rejected = makePortalCtx({
      operation: "use",
      succeeded: false,
      timedOut: false,
      teleported: false,
      weenieError: "YouMustCompleteQuestToUsePortal",
      error: "You must complete quest to use portal.",
      messages: ["You must complete quest to use portal."],
    });
    const rejRes = await enterPortal(rejected.ctx, portalGuid);
    expect(rejRes).toEqual({
      entered: false,
      reason: "portal-rejected",
      detail: "You must complete quest to use portal.",
      weenieError: "YouMustCompleteQuestToUsePortal",
    });
    // Must not spin in waitForPortalTransition after a structured portal refusal.
    expect(rejected.getInfo).not.toHaveBeenCalled();

    const sameBlockOk = makePortalCtx({
      operation: "use",
      succeeded: true,
      timedOut: false,
      teleported: true,
    });
    const okRes = await enterPortal(sameBlockOk.ctx, portalGuid);
    expect(okRes).toEqual({ entered: true, reason: "used-portal" });
    expect(sameBlockOk.getInfo).toHaveBeenCalledTimes(1);
  });

  it("openOrPickDoor returns false when use-entity times out without settling", async () => {
    const getEntityDetail = vi.fn(async () => null);
    const ctx = makeTaskContext({
      client: {
        command: vi.fn(async () => ({
          accepted: true,
          settled: false,
          timedOut: true,
          outcome: undefined,
        })),
        getEntityDetail,
      },
    });
    expect(await openOrPickDoor(ctx, 1234, "open-only")).toBe(false);
    expect(getEntityDetail).toHaveBeenCalledWith(1234, undefined, ctx.signal);
  });

  it("openOrPickDoor returns true when use-entity times out but the door is already open", async () => {
    const getEntityDetail = vi.fn(async () => ({
      facts: { isOpen: true, blocksMovement: false },
    }));
    const ctx = makeTaskContext({
      client: {
        command: vi.fn(async () => ({
          accepted: true,
          settled: false,
          timedOut: true,
          outcome: undefined,
        })),
        getEntityDetail,
      },
    });
    expect(await openOrPickDoor(ctx, 1234, "open-only")).toBe(true);
    expect(getEntityDetail).toHaveBeenCalledWith(1234, undefined, ctx.signal);
  });

  it("jumpOffDropLip previews before jumping and executes a single verified jump without wasted hops", async () => {
    const lipPos = makeWorldPos(0x019a0239, 30.0, -54.75, -30.0);
    const landing = makeWorldPos(0x019a0237, 30.0, -51.75, -36.0);
    const command = vi.fn(async () => ({
      accepted: true,
      settled: true,
      timedOut: false,
      outcome: {
        kind: "jump" as const,
        outcome: "landed" as const,
        matchedTarget: true,
        position: landing,
      },
    }));
    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "jump-to" && req.power === null) {
        return { kind: "jump-to" as const, reachable: true, power: 0.001, landedPosition: landing };
      }
      return {
        kind: "jump-to" as const,
        reachable: false,
        reason: "blocked" as const,
        landedPosition: lipPos,
      };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: lipPos })),
        preview,
        command,
      },
    });

    expect(await jumpOffDropLip(ctx, landing)).toBe("cleared");
    expect(command).toHaveBeenCalledTimes(1);
    expect(command).toHaveBeenCalledWith(
      { kind: "jump-to", target: landing, normal: null, power: null },
      { until: "settled", timeoutMs: 8_000 },
      ctx.signal,
    );
  });

  it("escapeEdgeDrop raycasts forward off an outdoor raised dais and respects indoor maxDropHeight", async () => {
    const daisPos = makeWorldPos(0xbae8001d, 60.0, 60.0, 24.0);
    const farWp = makeWorldPos(0xbae8001d, 60.0, 80.0, 20.0);
    const groundHit = makeWorldPos(0xbae8001d, 60.0, 63.5, 20.5);
    const command = vi.fn(async () => ({
      accepted: true,
      settled: true,
      timedOut: false,
      outcome: {
        kind: "jump" as const,
        outcome: "landed" as const,
        matchedTarget: true,
        position: groundHit,
      },
    }));
    const outdoorCtx = makeTaskContext({
      client: {
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "raycast") {
            return {
              kind: "raycast" as const,
              results: [
                { hit: true, position: groundHit, normal: { x: 0, y: 0, z: 1 } },
                { hit: false },
              ],
            };
          }
          return {
            kind: "jump-to" as const,
            reachable: true,
            power: 0.1,
            landedPosition: groundHit,
          };
        }),
        command,
      },
    });
    expect(await escapeEdgeDrop(outdoorCtx, daisPos, [farWp], 1.5)).toBe("escaped");
    expect(command).toHaveBeenCalledTimes(1);

    // Indoors with maxDropHeight=1.5m: refuses a 6m pit drop.
    const indoorLip = makeWorldPos(0x019a0239, 30.0, -54.7, -30.0);
    const deepPit = makeWorldPos(0x019a0237, 30.0, -51.0, -36.0);
    const indoorCmd = vi.fn();
    const indoorCtx = makeTaskContext({
      client: {
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "raycast") {
            return {
              kind: "raycast" as const,
              results: [
                {
                  hit: true,
                  position: makeWorldPos(0x019a0237, 30.0, -51.2, -36.0),
                  normal: { x: 0, y: 0, z: 1 },
                },
                { hit: false },
              ],
            };
          }
          return { kind: "jump-to" as const, reachable: true, landedPosition: deepPit };
        }),
        command: indoorCmd,
      },
    });
    expect(await escapeEdgeDrop(indoorCtx, indoorLip, [deepPit], 1.5)).toBe("failed");
    expect(indoorCmd).not.toHaveBeenCalled();
  });

  it("falls back through OUTDOOR_SLOPE_TIERS to null (retail slope limit) on steep outdoor ramps", async () => {
    const startPos = makeWorldPos(0xa8ac0009, 36.7, 23.2, 82.0);
    const goalPos = makeWorldPos(0xa8ac0009, 51.0, 29.5, 92.5);
    const queriedSlopes: Array<number | null | undefined> = [];

    const { ctx } = createNavHarness({
      startPos,
      preview: (req) => {
        if (req.kind !== "outdoor-path") return { kind: "raycast" as const, results: [] };
        queriedSlopes.push(req.minSlopeNormalZ);
        if (req.minSlopeNormalZ !== null) {
          return {
            kind: "outdoor-path" as const,
            reachable: false,
            reachedGoal: false,
            failureReason: "node-budget-exceeded" as const,
            waypoints: [],
            totalDistance: 0,
          };
        }
        return {
          kind: "outdoor-path" as const,
          reachable: true,
          reachedGoal: true,
          waypoints: [startPos, goalPos],
          totalDistance: 16,
        };
      },
    });

    const result = await navigateToPosition(ctx, goalPos);
    expect(result.reached).toBe(true);
    expect(queriedSlopes).toEqual([...OUTDOOR_SLOPE_TIERS]);
  });

  it("prefers ground-floor doorways over closer-XY elevated turrets and falls back across entrances", async () => {
    const startPos = makeWorldPos(0x5b9c001f, 76.6, 153.9, 14.0);
    const goalCellId = 0x5b9c0104;
    const turretDoorCell = 0x5b9c0107;
    const blockedGroundCell = 0x5b9c0105;
    const openGroundCell = 0x5b9c0106;
    const goalPos = makeWorldPos(goalCellId, 76.0, 140.0, 14.0);
    const outdoorGoalsAttempted: number[] = [];

    const { ctx } = createNavHarness({
      startPos,
      cells: [
        // Rooftop turret is closer in XY (4m away) but 15m higher in Z!
        makeCell(turretDoorCell, 76.6, 150.0, 29.15, [
          {
            otherCellId: null,
            isOutdoor: true,
            fx: 76.6,
            fy: 150.0,
            fz: 29.15,
            traversal: "walk",
            inwardNormal: { x: 0, y: -1, z: 0 },
          },
          { otherCellId: goalCellId, fx: 76.6, fy: 145.0, fz: 20.0, traversal: "walk" },
        ]),
        // Closer ground-floor door whose exterior approach fails `outdoor-path`.
        makeCell(blockedGroundCell, 82.0, 150.0, 14.15, [
          {
            otherCellId: null,
            isOutdoor: true,
            fx: 82.0,
            fy: 150.0,
            fz: 14.15,
            traversal: "walk",
            inwardNormal: { x: 0, y: -1, z: 0 },
          },
          { otherCellId: goalCellId, fx: 80.0, fy: 145.0, fz: 14.15, traversal: "walk" },
        ]),
        // Courtyard ground-floor door slightly farther in XY, reachable outdoors!
        makeCell(openGroundCell, 66.0, 146.0, 14.15, [
          {
            otherCellId: null,
            isOutdoor: true,
            fx: 66.0,
            fy: 146.0,
            fz: 14.15,
            traversal: "walk",
            inwardNormal: { x: 1, y: 0, z: 0 },
          },
          { otherCellId: goalCellId, fx: 71.0, fy: 143.0, fz: 14.15, traversal: "walk" },
        ]),
        makeCell(goalCellId, 76.0, 140.0, 14.15, [
          { otherCellId: openGroundCell, fx: 71.0, fy: 143.0, fz: 14.15, traversal: "walk" },
        ]),
      ],
      preview: (req, selfPos) => {
        if (req.kind === "outdoor-path") {
          outdoorGoalsAttempted.push(Math.round(req.to.coords.x));
          // Fail the blocked ground door (x ~ 82), succeed on the courtyard door (x ~ 64.2).
          if (req.to.coords.x > 75) {
            return {
              kind: "outdoor-path" as const,
              reachable: false,
              reachedGoal: false,
              failureReason: "node-budget-exceeded" as const,
              waypoints: [],
              totalDistance: 0,
            };
          }
          return {
            kind: "outdoor-path" as const,
            reachable: true,
            reachedGoal: true,
            waypoints: [selfPos, req.to],
            totalDistance: 14,
          };
        }
        if (req.kind === "indoor-path") {
          return {
            kind: "indoor-path" as const,
            reachable: true,
            waypoints: [selfPos, goalPos],
            cellIds: [openGroundCell, goalCellId],
            totalDistance: 10,
          };
        }
        return { kind: "raycast" as const, results: [] };
      },
    });

    const result = await navigateToPosition(ctx, goalPos);
    expect(result.reached).toBe(true);
    // Ground door (x=82) was attempted first (not turret x=77!), then fell back to courtyard door (x=64).
    expect(outdoorGoalsAttempted[0]).toBe(82);
    expect(outdoorGoalsAttempted).toContain(64);
    expect(outdoorGoalsAttempted).not.toContain(77);
  });

  it("emits no-building-entrance instead of goal-unreachable when indoor target has no walkable doorway", async () => {
    const startPos = makeWorldPos(0x48230031, 156.2, 11.9, 135.0);
    const goalPos = makeWorldPos(0x48230100, 156.8, 12.6, 130.0);

    const { ctx, preview } = createNavHarness({
      startPos,
      cells: [
        makeCell(0x48230100, 156.8, 12.6, 130.0, [
          {
            otherCellId: null,
            isOutdoor: true,
            fx: 156.8,
            fy: 10.0,
            fz: 130.0,
            traversal: "none",
          },
        ]),
      ],
      preview: () => ({ kind: "raycast" as const, results: [] }),
    });

    const result = await navigateToPosition(ctx, goalPos);
    expect(result.reached).toBe(false);
    expect(result.reason).toBe("no-path");
    expect(result.engineFailureReason).toBe("no-building-entrance");
    expect(preview).not.toHaveBeenCalled();
  });

  it("retries short/elevated outdoor legs with OUTDOOR_FINE_SPACING_M when default spacing fails", async () => {
    const startPos = makeWorldPos(0x5b9c001f, 76.6, 153.9, 14.0);
    const battlementPos = makeWorldPos(0x5b9c001e, 85.3, 122.5, 18.0);
    const queriedSpacings: Array<number | null | undefined> = [];

    const { ctx } = createNavHarness({
      startPos,
      preview: (req) => {
        if (req.kind !== "outdoor-path") return { kind: "raycast" as const, results: [] };
        queriedSpacings.push(req.spacing);
        if (req.spacing !== OUTDOOR_FINE_SPACING_M) {
          return {
            kind: "outdoor-path" as const,
            reachable: false,
            reachedGoal: false,
            failureReason: "node-budget-exceeded" as const,
            waypoints: [],
            totalDistance: 0,
          };
        }
        return {
          kind: "outdoor-path" as const,
          reachable: true,
          reachedGoal: true,
          waypoints: [startPos, battlementPos],
          totalDistance: 113,
        };
      },
    });

    const result = await navigateToPosition(ctx, battlementPos);
    expect(result.reached).toBe(true);
    expect(queriedSpacings).toContain(null);
    expect(queriedSpacings[queriedSpacings.length - 1]).toBe(OUTDOOR_FINE_SPACING_M);
  });

  it("transits outdoor -> indoor -> outdoor through a watchtower to reach a rooftop NPC", async () => {
    const startPos = makeWorldPos(0x5b9c001f, 76.6, 153.9, 14.0);
    const roofNpcPos = makeWorldPos(0x5b9c001f, 84.0, 159.1, 29.2);
    const interiorCell = 0x5b9c0104;
    const groundDoorCell = 0x5b9c0106;
    const roofHatchCell = 0x5b9c0107;

    const { ctx, steerGoals } = createNavHarness({
      startPos,
      cells: [
        makeCell(groundDoorCell, 88.5, 152.9, 14.0, [
          {
            otherCellId: null,
            isOutdoor: true,
            fx: 89.0,
            fy: 152.9,
            fz: 14.15,
            traversal: "walk",
            inwardNormal: { x: -1, y: 0, z: 0 },
          },
          { otherCellId: interiorCell, fx: 88.0, fy: 152.9, fz: 14.15, traversal: "walk" },
        ]),
        makeCell(interiorCell, 84.0, 156.0, 14.15, [
          { otherCellId: groundDoorCell, fx: 88.0, fy: 152.9, fz: 14.15, traversal: "walk" },
          { otherCellId: roofHatchCell, fx: 80.85, fy: 154.4, fz: 29.15, traversal: "walk" },
        ]),
        makeCell(roofHatchCell, 80.85, 154.4, 29.0, [
          { otherCellId: interiorCell, fx: 80.85, fy: 154.4, fz: 29.15, traversal: "walk" },
          {
            otherCellId: null,
            isOutdoor: true,
            fx: 80.85,
            fy: 154.4,
            fz: 29.15,
            traversal: "walk",
          },
        ]),
      ],
      preview: (req, selfPos) => {
        if (req.kind === "outdoor-path") {
          const fromZ = req.from?.coords.z ?? selfPos.coords.z;
          // Direct ground -> roof fails; ground -> ground entrance and roof -> roof NPC succeed.
          if (Math.abs(fromZ - req.to.coords.z) > 4.0) {
            return {
              kind: "outdoor-path" as const,
              reachable: false,
              reachedGoal: false,
              failureReason: "node-budget-exceeded" as const,
              waypoints: [],
              totalDistance: 0,
            };
          }
          return {
            kind: "outdoor-path" as const,
            reachable: true,
            reachedGoal: true,
            waypoints: [req.from ?? selfPos, req.to],
            totalDistance: 10,
          };
        }
        if (req.kind === "indoor-path") {
          return {
            kind: "indoor-path" as const,
            reachable: true,
            waypoints: [selfPos, makeWorldPos(roofHatchCell, 80.85, 154.4, 29.0)],
            cellIds: [groundDoorCell, interiorCell, roofHatchCell],
            totalDistance: 25,
          };
        }
        return { kind: "raycast" as const, results: [] };
      },
    });

    const result = await navigateToPosition(ctx, roofNpcPos, { arrivalDistance: 3.2 });
    expect(result.reached).toBe(true);
    expect(result.reason).toBe("arrived");
    expect(
      steerGoals.some(
        (g) =>
          (g.kind === "move-to" && g.destination.landblockId === roofHatchCell) ||
          (g.kind === "follow-path" && g.waypoints.some((w) => w.landblockId === roofHatchCell)),
      ),
    ).toBe(true);
  });

  it("navigateToEntity stops outside an exterior walk-up service window only when LoS is clear and shorter than the doorway", async () => {
    const shopCellId = 0xe6320118;
    const windowCellId = 0xe632012f;
    const northDoorCellId = 0xe6320119;
    const vendorGuid = 0x7e632010;
    const vendorPos = makeWorldPos(shopCellId, 39.24, 28.32, 28.0);

    const cells: LiveApiSchemas["CellTopologyView"][] = [
      makeCell(
        shopCellId,
        36.11,
        35.85,
        28.0,
        [
          { otherCellId: northDoorCellId, fx: 39.11, fy: 35.85, fz: 28.15, traversal: "walk" },
          {
            otherCellId: windowCellId,
            fx: 39.61,
            fy: 27.61,
            fz: 29.15,
            height: 1.5,
            traversal: "none",
          },
        ],
        { x: 38.58, y: 35.58, z: 28.0 },
      ),
      makeCell(windowCellId, 36.11, 35.85, 28.0, [
        {
          otherCellId: shopCellId,
          fx: 39.61,
          fy: 27.61,
          fz: 29.15,
          height: 1.5,
          traversal: "none",
        },
        {
          otherCellId: null,
          isOutdoor: true,
          fx: 39.61,
          fy: 27.11,
          fz: 29.15,
          height: 1.5,
          traversal: "none",
          inwardNormal: { x: 0, y: 1, z: 0 },
        },
      ]),
      makeCell(
        northDoorCellId,
        36.11,
        35.85,
        28.0,
        [
          { otherCellId: shopCellId, fx: 39.11, fy: 35.85, fz: 28.15, traversal: "walk" },
          {
            otherCellId: null,
            isOutdoor: true,
            fx: 39.11,
            fy: 36.35,
            fz: 28.15,
            height: 2.5,
            traversal: "walk",
            inwardNormal: { x: 0, y: -1, z: 0 },
          },
        ],
        { x: 39.11, y: 36.1, z: 28.0 },
      ),
    ];

    const runScenario = async (opts: {
      startPos: LiveApiSchemas["WorldPosition"];
      windowBlocked: boolean;
    }) => {
      const { ctx, steerGoals } = createNavHarness({
        startPos: opts.startPos,
        cells,
        entities: () => [
          makeEntity({
            guid: vendorGuid,
            name: "Xi Hau-Lai the Weaponsmith",
            category: "vendor",
            isVendor: true,
            position: vendorPos,
            distanceToSelf: 7.0,
          }),
        ],
        preview: (req, selfPos) => {
          if (req.kind === "raycast") {
            return {
              kind: "raycast" as const,
              results: req.rays.map(() => ({ hit: opts.windowBlocked, uncovered: false })),
            };
          }
          if (req.kind === "outdoor-path") {
            return {
              kind: "outdoor-path" as const,
              reachable: true,
              reachedGoal: true,
              waypoints: [req.from ?? selfPos, req.to],
              totalDistance: 5.4,
            };
          }
          if (req.kind === "indoor-path") {
            return {
              kind: "indoor-path" as const,
              reachable: true,
              waypoints: [selfPos, makeWorldPos(shopCellId, 39.24, 30.0, 28.0)],
              cellIds: [northDoorCellId, shopCellId],
              totalDistance: 6.5,
            };
          }
          throw new Error(`Unexpected preview kind: ${req.kind}`);
        },
      });
      const result = await navigateToEntity(ctx, vendorGuid);
      const enteredNorthDoor = steerGoals.some(
        (g) => g.kind === "move-to" && g.destination.landblockId === northDoorCellId,
      );
      return { result, steerGoals, enteredNorthDoor };
    };

    // 1. South side with clear window LoS: stays outdoors right at the service window.
    const southClear = await runScenario({
      startPos: makeWorldPos(0xe6320009, 35.46, 22.43, 28.0),
      windowBlocked: false,
    });
    expect(southClear.result.reached).toBe(true);
    expect(southClear.result.finalDistance ?? 99).toBeLessThanOrEqual(
      DEFAULT_VENDOR_ARRIVAL_DISTANCE_M,
    );
    expect(southClear.enteredNorthDoor).toBe(false);
    expect(southClear.steerGoals.some((g) => g.kind === "approach")).toBe(false);

    // 2. South side with blocked window (shutter/solid wall): falls back to entering the doorway.
    const southBlocked = await runScenario({
      startPos: makeWorldPos(0xe6320009, 35.46, 22.43, 28.0),
      windowBlocked: true,
    });
    expect(southBlocked.result.reached).toBe(true);
    expect(southBlocked.enteredNorthDoor).toBe(true);

    // 3. North side right outside the doorway: enters the doorway instead of circling to the south window.
    const northDoor = await runScenario({
      startPos: makeWorldPos(0xe632000a, 39.11, 38.5, 28.0),
      windowBlocked: false,
    });
    expect(northDoor.result.reached).toBe(true);
    expect(northDoor.enteredNorthDoor).toBe(true);
  });

  it("escapeEdgeDrop probes indoor lateral ramp centerline and falls back to walk move-to when jump-to is rejected", async () => {
    const rampCell = 0x01c60104;
    const startPos = makeWorldPos(rampCell, 10.0, 20.0, 5.0);
    const upcoming = [makeWorldPos(rampCell, 10.0, 10.0, 1.0)];
    let rayCount = 0;

    const { ctx, steerGoals } = createNavHarness({
      startPos,
      cells: [],
      preview: (req) => {
        if (req.kind === "raycast") {
          rayCount = req.rays.length;
          // Forward probes (indices 0, 1) miss or hit steep wall; lateral probe (index 2) hits
          // the ramp centerline 1.0m below startPos.
          return {
            kind: "raycast" as const,
            results: req.rays.map((ray, idx) =>
              idx === 2 && ray.from
                ? {
                    hit: true,
                    position: { ...ray.from, coords: { ...ray.from.coords, z: 4.0 } },
                    normal: { x: 0, y: 0, z: 0.95 },
                  }
                : { hit: false, position: null, normal: null },
            ),
          };
        }
        if (req.kind === "jump-to") {
          return {
            kind: "jump-to" as const,
            reachable: false,
            landedPosition: null,
            failureReason: "low-ceiling",
          };
        }
        return { kind: "raycast" as const, results: [] };
      },
      onSteer: (goal, _corrId, setPos) => {
        if (goal.kind === "move-to") {
          setPos(goal.destination);
        }
      },
      onPollEvents: (_pollIndex, corrId, seq) => ({
        latestSeq: seq,
        events: [
          {
            seq,
            timestampMs: Date.now(),
            topic: "movement" as const,
            event: {
              kind: "navigation-finished" as const,
              finished: { correlationId: corrId, outcome: "arrived" as const },
            },
          },
        ],
      }),
    });

    const outcome = await escapeEdgeDrop(ctx, startPos, upcoming, 3.0);
    expect(outcome).toBe("escaped");
    // 2 forward probes (3.5m, 6.0m) + 2 indoor lateral centerline probes (±1.25m).
    expect(rayCount).toBe(4);
    expect(steerGoals).toHaveLength(1);
    expect(steerGoals[0]).toMatchObject({
      kind: "move-to",
      gait: "walk",
    });
  });
});
