import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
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
    otherCellId: number;
    fx: number;
    fy: number;
    fz?: number;
    traversal?: "walk" | "drop" | "none";
    dropHeight?: number | null;
  }>,
): LiveApiSchemas["CellTopologyView"] {
  return {
    cellId,
    origin: { x, y, z },
    seenOutside: false,
    visibleCells: [],
    portals: portals.map((p) => ({
      center: { x: p.fx, y: p.fy, z: (p.fz ?? z) + 1 },
      floorCenter: { x: p.fx, y: p.fy, z: p.fz ?? z },
      height: 3,
      minZ: p.fz ?? z,
      isOutdoor: false,
      otherCellId: p.otherCellId,
      traversal: p.traversal ?? "walk",
      dropHeight: p.dropHeight ?? null,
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
});
