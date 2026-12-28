import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  clampPointIntoPad,
  collectWalkableComponentToCell,
  DEFAULT_SURFACE_CLEARANCE_M,
  executeJumpChain,
  findIndoorJumpGap,
  isGoalSurface,
  MAX_GOAL_FLOOR_Z_DELTA_M,
  planJumpChain,
} from "../src/sdk/jump-nav.js";
import { makeSelfView, makeTaskContext, makeWorldPos } from "./helpers.js";

function makePad(
  cellId: number,
  x: number,
  y: number,
  z: number,
  halfX = 1.0,
  halfY = 1.0,
): LiveApiSchemas["WalkableSurfaceView"] {
  return {
    position: makeWorldPos(cellId, x, y, z),
    normal: { x: 0, y: 0, z: 1 },
    area: halfX * 2 * halfY * 2,
    boundsMin: { x: x - halfX, y: y - halfY, z },
    boundsMax: { x: x + halfX, y: y + halfY, z },
    jump: null,
  };
}

describe("jump-nav vertical surface solver", () => {
  it("collects reverse walkable cell components without crossing drop or non-walkable portals", () => {
    const mkCell = (
      cellId: number,
      portals: Array<{ otherCellId: number; traversal: "walk" | "drop" | "none" }>,
    ): LiveApiSchemas["WorldCellsView"]["cells"][number] => ({
      cellId,
      origin: { x: 0, y: 0, z: 0 },
      floorPoint: { x: 0, y: 0, z: 0 },
      seenOutside: false,
      visibleCells: [],
      portals: portals.map((p) => ({
        otherCellId: p.otherCellId,
        isOutdoor: false,
        center: { x: 0, y: 0, z: 0 },
        floorCenter: { x: 0, y: 0, z: 0 },
        minZ: 0,
        height: 3,
        width: 3,
        walkable: p.traversal === "walk",
        traversal: p.traversal,
        vertices: [],
      })),
    });

    const cells = [
      mkCell(0x586002cd, [
        { otherCellId: 0x586002d8, traversal: "walk" },
        { otherCellId: 0x58600297, traversal: "drop" },
      ]),
      mkCell(0x586002d8, [{ otherCellId: 0x586002cd, traversal: "walk" }]),
      mkCell(0x58600297, [{ otherCellId: 0x586002cd, traversal: "none" }]),
    ];

    const comp = collectWalkableComponentToCell(cells, 0x586002d8);
    expect(comp.has(0x586002d8)).toBe(true);
    expect(comp.has(0x586002cd)).toBe(true);
    expect(comp.has(0x58600297)).toBe(false);
  });

  it("clamps edge takeoff points inside wide pads and preserves narrow pad centers", () => {
    const widePad = makePad(0x58600214, 40, -60, 7.85, 2.5, 2.5);
    const edge = clampPointIntoPad(widePad, { x: 55, y: -70, z: 13.0 }, 0.35);
    expect(edge.coords.x).toBeCloseTo(42.15, 2);
    expect(edge.coords.y).toBeCloseTo(-62.15, 2);
    expect(edge.coords.z).toBeCloseTo(7.85, 2);

    const narrowPad = makePad(0x5860013a, 51.4, -55.8, 4.95, 0.3, 0.3);
    const kept = clampPointIntoPad(narrowPad, { x: 40, y: -60, z: 7.85 }, 0.35);
    expect(kept.coords.x).toBeCloseTo(51.4, 2);
    expect(kept.coords.y).toBeCloseTo(-55.8, 2);
  });

  it("plans a multi-hop jump chain via walkable-surfaces and jump-to previews with hypothetical from", async () => {
    const pad1 = makePad(0x5860013a, 51.4, -55.8, 4.95, 0.5, 1.5);
    const pad2 = makePad(0x58600214, 39.2, -61.4, 7.85, 2.5, 2.5);
    const goalPad = makePad(0x586002cd, 53.3, -70.0, 30.03, 0.5, 2.5);
    // Keep pad2 -> goalPad within MAX_HOP_RISE_M for a clean 3-hop unit test.
    const padGoalReachable = { ...goalPad, position: makeWorldPos(0x586002cd, 53.3, -70.0, 12.5) };

    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "walkable-surfaces") {
        return {
          kind: "walkable-surfaces" as const,
          surfaces: [pad1, pad2, padGoalReachable],
          truncated: false,
        };
      }
      if (req.kind === "jump-to") {
        const fromZ = req.from?.coords.z ?? 0;
        const toZ = req.target.coords.z;
        // Floor -> pad1 (0 -> 4.95), pad1 -> pad2 (4.95 -> 7.85), pad2 edge -> goal (7.85 -> 12.5)
        if (fromZ < 1 && Math.abs(toZ - 4.95) < 0.2) {
          return { kind: "jump-to" as const, reachable: true, attempts: 1, power: 0.9, apexZ: 6.1 };
        }
        if (Math.abs(fromZ - 4.95) < 0.2 && Math.abs(toZ - 7.85) < 0.2) {
          return { kind: "jump-to" as const, reachable: true, attempts: 1, power: 0.5, apexZ: 8.3 };
        }
        if (
          Math.abs(fromZ - 7.85) < 0.2 &&
          Math.abs(toZ - 12.5) < 0.2 &&
          (req.from?.coords.x ?? 0) > 40.5
        ) {
          return {
            kind: "jump-to" as const,
            reachable: true,
            attempts: 1,
            power: 0.85,
            apexZ: 13.4,
          };
        }
        return {
          kind: "jump-to" as const,
          reachable: false,
          attempts: 1,
          reason: "out-of-range" as const,
        };
      }
      throw new Error(`Unexpected preview: ${req.kind}`);
    });

    const ctx = makeTaskContext({
      client: {
        preview,
        getWorldCells: vi.fn(async () => ({
          landblockId: 0x58600000,
          isOutdoor: false,
          cells: [],
        })),
      },
    });

    const plan = await planJumpChain(
      ctx,
      makeWorldPos(0x5860013b, 49.4, -71.6, 0.0),
      {
        kind: "cells",
        cellIds: new Set([0x586002cd, 0x586002d8]),
        targetPos: padGoalReachable.position,
      },
      { topology: { landblockId: 0x58600000, isOutdoor: false, cells: [] } },
    );

    expect(plan).not.toBeNull();
    expect(plan?.hops).toHaveLength(3);
    expect(plan?.hops.map((h) => h.target.landblockId)).toEqual([
      0x5860013a, 0x58600214, 0x586002cd,
    ]);
    // Hop 3 must have used pad2's edge-clamped takeoff (> 40.5) after center returned out-of-range.
    expect(plan?.hops[2]?.takeoff.coords.x).toBeGreaterThan(40.5);
  });

  it("executes a verified jump chain and re-plans cleanly after a missed hop", async () => {
    let curPos = makeWorldPos(0x5860013b, 50.0, -58.0, 0.0);
    let jumpCalls = 0;
    const goalPad = makePad(0x586002cd, 51.0, -56.0, 4.95, 1.0, 1.0);

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: curPos })),
        getSpells: vi.fn(async () => []),
        getInventory: vi.fn(async () => ({
          containers: [],
          mainPack: [],
          openWorldContainer: null,
        })),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        getWorldCells: vi.fn(async () => ({
          landblockId: 0x58600000,
          isOutdoor: false,
          cells: [],
        })),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "walkable-surfaces") {
            return { kind: "walkable-surfaces" as const, surfaces: [goalPad], truncated: false };
          }
          if (req.kind === "jump-to") {
            return {
              kind: "jump-to" as const,
              reachable: true,
              attempts: 1,
              power: 0.7,
              apexZ: 6.0,
            };
          }
          throw new Error(`Unexpected preview: ${req.kind}`);
        }),
        command: vi.fn(async (cmd: { kind: string; target?: LiveApiSchemas["WorldPosition"] }) => {
          if (cmd.kind === "jump-to" && cmd.target) {
            jumpCalls++;
            if (jumpCalls === 1) {
              // Simulate slipping back to the floor on attempt 1.
              return { accepted: true, outcome: { kind: "jump", outcome: "missed" } };
            }
            curPos = cmd.target;
            return {
              accepted: true,
              outcome: { kind: "jump", outcome: "landed", position: cmd.target },
            };
          }
          return { accepted: true };
        }),
      },
    });

    const result = await executeJumpChain(
      ctx,
      { kind: "cells", cellIds: new Set([0x586002cd]), targetPos: goalPad.position },
      { topology: { landblockId: 0x58600000, isOutdoor: false, cells: [] }, maxAttempts: 3 },
    );

    expect(result.reached).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.hopsExecuted).toBe(2);
  });

  it("scales surface search radius with vertical climb, tries standoff floor takeoffs, and lands on near edges", async () => {
    const startPos = makeWorldPos(0x5860013a, 51.0, -56.0, 0.0);
    const lowLedge = makePad(0x5860013a, 51.4, -55.8, 4.95, 0.5, 1.5);
    const highGoal = makePad(0x586002cd, 54.4, -70.0, 12.0, 2.0, 2.5);
    const flatFloorNoise = makePad(0x5860013b, 50.0, -70.0, 0.0, 5.0, 5.0);

    const floorCells: LiveApiSchemas["WorldCellsView"]["cells"] = [
      {
        cellId: 0x5860013a,
        origin: { x: 50, y: -60, z: 0 },
        floorPoint: { x: 51.0, y: -56.0, z: 0 },
        seenOutside: false,
        visibleCells: [],
        portals: [
          {
            otherCellId: 0x5860013b,
            isOutdoor: false,
            center: { x: 50, y: -65, z: 0 },
            floorCenter: { x: 50, y: -65, z: 0 },
            minZ: 0,
            height: 3,
            width: 3,
            walkable: true,
            traversal: "walk",
            vertices: [],
          },
        ],
      },
      {
        cellId: 0x5860013b,
        origin: { x: 50, y: -62, z: 0 },
        floorPoint: { x: 51.0, y: -62.0, z: 0 },
        seenOutside: false,
        visibleCells: [],
        portals: [],
      },
    ];

    let capturedRadius = 0;
    let capturedClearance: number | null | undefined;
    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "walkable-surfaces") {
        capturedRadius = req.radius ?? 0;
        capturedClearance = req.clearanceRadius;
        return {
          kind: "walkable-surfaces" as const,
          surfaces: [flatFloorNoise, lowLedge, highGoal],
          truncated: false,
        };
      }
      if (req.kind === "jump-to") {
        const fromY = req.from?.coords.y ?? 0;
        const fromZ = req.from?.coords.z ?? 0;
        // Hop 1: only succeeds from the standoff floor cell (y <= -61), blocked right underneath (y > -58).
        if (fromZ < 1 && Math.abs(req.target.coords.z - 4.95) < 0.2) {
          return fromY <= -61
            ? { kind: "jump-to" as const, reachable: true, attempts: 1, power: 0.9, apexZ: 6.0 }
            : {
                kind: "jump-to" as const,
                reachable: false,
                attempts: 1,
                reason: "obstructed" as const,
              };
        }
        // Hop 2: pad center (y = -70) is out of range, near-edge landing (y > -68.5) succeeds.
        if (Math.abs(fromZ - 4.95) < 0.2 && Math.abs(req.target.coords.z - 12.0) < 0.2) {
          return req.target.coords.y > -68.5
            ? { kind: "jump-to" as const, reachable: true, attempts: 1, power: 0.8, apexZ: 13.0 }
            : {
                kind: "jump-to" as const,
                reachable: false,
                attempts: 1,
                reason: "out-of-range" as const,
              };
        }
        return {
          kind: "jump-to" as const,
          reachable: false,
          attempts: 1,
          reason: "out-of-range" as const,
        };
      }
      throw new Error(`Unexpected preview: ${req.kind}`);
    });

    const ctx = makeTaskContext({
      client: {
        preview,
        getWorldCells: vi.fn(async () => ({
          landblockId: 0x58600000,
          isOutdoor: false,
          cells: floorCells,
        })),
      },
    });

    const plan = await planJumpChain(
      ctx,
      startPos,
      {
        kind: "cells",
        cellIds: new Set([0x586002cd]),
        targetPos: makeWorldPos(0x586002cd, 51.0, -56.0, 30.0),
      },
      { topology: { landblockId: 0x58600000, isOutdoor: false, cells: floorCells } },
    );

    expect(capturedClearance).toBe(DEFAULT_SURFACE_CLEARANCE_M);
    // Even with zero planar span (standing directly beneath goal), 30m climb expands radius to cover room walls.
    expect(capturedRadius).toBeGreaterThanOrEqual(42);
    expect(plan).not.toBeNull();
    expect(plan?.hops).toHaveLength(2);
    expect(plan?.hops[0]?.takeoff.coords.y).toBeLessThanOrEqual(-61);
    expect(plan?.hops[1]?.target.coords.y).toBeGreaterThan(-68.5);
  });

  it("uses batch checkJumpReachable to find a stepping-stone chain despite many closer unreachable goal pads", async () => {
    const startPos = makeWorldPos(0x88020224, 60.0, -30.0, -6.5);
    const goalCellId = 0x8802024d;
    const goalTarget = makeWorldPos(goalCellId, 48.0, -60.0, -3.5);

    // 20 unreachable far-side surfaces in the goal cell that used to starve BFS budget.
    const farUnreachableGoalPads = Array.from({ length: 20 }, (_, i) => ({
      ...makePad(goalCellId, 48.0 + (i % 5), -58.0 - Math.floor(i / 5), -3.5, 1.0, 1.0),
      jump: { reachable: false, power: null, landedPosition: null, apexZ: null },
    }));
    const reachableGoalDeck = {
      ...makePad(goalCellId, 48.0, -52.0, -3.5, 3.0, 3.0),
      jump: { reachable: false, power: null, landedPosition: null, apexZ: null },
    };
    const fading1 = {
      ...makePad(0x880201fa, 54.6, -34.6, -4.9, 1.0, 1.0),
      jump: { reachable: true, power: 0.72, landedPosition: null, apexZ: -3.2 },
    };
    const fading2 = {
      ...makePad(0x880201fa, 51.0, -44.0, -4.2, 1.0, 1.0),
      jump: { reachable: false, power: null, landedPosition: null, apexZ: null },
    };

    let sawBatchFlag = false;
    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "walkable-surfaces") {
        sawBatchFlag = req.checkJumpReachable === true && req.from !== null;
        return {
          kind: "walkable-surfaces" as const,
          surfaces: [...farUnreachableGoalPads, reachableGoalDeck, fading2, fading1],
          truncated: false,
        };
      }
      if (req.kind === "jump-to") {
        const fromY = req.from?.coords.y ?? 0;
        const toY = req.target.coords.y;
        // fading1 (-34.6) -> fading2 (-44.0) -> reachableGoalDeck (-52.0)
        if (Math.abs(fromY - -34.6) < 1.5 && Math.abs(toY - -44.0) < 1.5) {
          return {
            kind: "jump-to" as const,
            reachable: true,
            attempts: 1,
            power: 0.8,
            apexZ: -2.8,
          };
        }
        if (Math.abs(fromY - -44.0) < 1.5 && Math.abs(toY - -52.0) < 4.0) {
          return {
            kind: "jump-to" as const,
            reachable: true,
            attempts: 1,
            power: 0.85,
            apexZ: -2.1,
          };
        }
        return {
          kind: "jump-to" as const,
          reachable: false,
          attempts: 1,
          reason: "out-of-range" as const,
        };
      }
      throw new Error(`Unexpected preview: ${req.kind}`);
    });

    const ctx = makeTaskContext({ client: { preview } });
    const plan = await planJumpChain(
      ctx,
      startPos,
      { kind: "cells", cellIds: new Set([goalCellId]), targetPos: goalTarget },
      { topology: { landblockId: 0x88020000, isOutdoor: false, cells: [] }, maxPreviews: 40 },
    );

    expect(sawBatchFlag).toBe(true);
    expect(plan).not.toBeNull();
    expect(plan?.hops).toHaveLength(3);
    expect(plan?.hops[0]?.target.coords.y).toBeCloseTo(-34.6, 1);
    expect(plan?.hops[1]?.target.coords.y).toBeCloseTo(-44.0, 1);
    expect(plan?.hops[2]?.target.landblockId).toBe(goalCellId);
    expect(plan?.previewsEvaluated ?? 999).toBeLessThan(20);
  });

  it("rejects elevated bridge railings above cell floorPoint.z as terminal goal surfaces", () => {
    const bridgeCell = 0x8802025e;
    const floorZ = new Map([[bridgeCell, 0.0]]);
    const goal = {
      kind: "cells" as const,
      cellIds: new Set([bridgeCell]),
      targetPos: makeWorldPos(bridgeCell, 50, -20, 0.0),
      cellFloorZ: floorZ,
    };

    const railingPad = makePad(bridgeCell, 50, -20, MAX_GOAL_FLOOR_Z_DELTA_M + 1.4, 0.5, 0.5);
    const deckPad = makePad(bridgeCell, 50, -20, 0.0, 3.0, 3.0);

    expect(isGoalSurface(railingPad, goal)).toBe(false);
    expect(isGoalSurface(deckPad, goal)).toBe(true);
  });

  it("escapes an enclosed furniture pocket inside a goal-component cell via escapeFromCellId", async () => {
    const tavernCell = 0x880202e0;
    const hallwayCell = 0x880202eb;
    let curPos = makeWorldPos(tavernCell, 316.4, -14.5, 0.0);
    const otherEndBehindBar = {
      ...makePad(tavernCell, 316.4, -10.5, 0.0, 0.8, 0.8),
      jump: { reachable: true, power: 0.4, landedPosition: null, apexZ: 1.0 },
    };
    const openTavernFloor = {
      ...makePad(tavernCell, 312.5, -14.5, 0.0, 3.0, 3.0),
      jump: { reachable: true, power: 0.55, landedPosition: null, apexZ: 1.5 },
    };
    const topology: LiveApiSchemas["WorldCellsView"] = {
      landblockId: 0x88020000,
      isOutdoor: false,
      cells: [
        {
          cellId: tavernCell,
          origin: { x: 312, y: -14, z: 0 },
          floorPoint: { x: 312.5, y: -14.5, z: 0 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
      ],
    };

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: curPos })),
        getSpells: vi.fn(async () => []),
        getInventory: vi.fn(async () => ({
          containers: [],
          mainPack: [],
          openWorldContainer: null,
        })),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "walkable-surfaces") {
            return {
              kind: "walkable-surfaces" as const,
              surfaces: [otherEndBehindBar, openTavernFloor],
              truncated: false,
            };
          }
          if (req.kind === "path") {
            // Only the open floor (x < 314) has a walkable path to the hallway; behind-bar (x > 315) is still trapped.
            const escaped = (req.from?.coords.x ?? 999) < 314;
            return {
              kind: "path" as const,
              reachable: escaped,
              reachedGoal: escaped,
              waypoints: escaped ? [req.from ?? curPos, req.to] : [],
              totalDistance: escaped ? 8 : 0,
            };
          }
          if (req.kind === "jump-to") {
            return {
              kind: "jump-to" as const,
              reachable: true,
              attempts: 1,
              power: 0.55,
              apexZ: 1.5,
            };
          }
          throw new Error(`Unexpected preview: ${req.kind}`);
        }),
        command: vi.fn(async (cmd: { kind: string; target?: LiveApiSchemas["WorldPosition"] }) => {
          if (cmd.kind === "jump-to" && cmd.target) {
            curPos = cmd.target;
            return {
              accepted: true,
              outcome: { kind: "jump", outcome: "landed", position: cmd.target },
            };
          }
          return { accepted: true };
        }),
      },
    });

    const res = await executeJumpChain(
      ctx,
      {
        kind: "cells",
        cellIds: new Set([tavernCell, hallwayCell]),
        targetPos: makeWorldPos(hallwayCell, 305.0, -14.5, 0.0),
        escapeFromCellId: tavernCell,
      },
      { topology },
    );

    expect(res.reached).toBe(true);
    expect(res.hopsExecuted).toBe(1);
    expect(curPos.coords.x).toBeCloseTo(312.5, 1);
  });

  it("localizes a remote indoor jumping shaft via cell-portal graph, skipping mid-shaft ledges", () => {
    const mkCell = (
      cellId: number,
      floorPoint: LiveApiSchemas["Vector3"] | null,
      portals: Array<{ otherCellId: number; traversal: "walk" | "drop" | "ledge" | "none" }>,
    ): LiveApiSchemas["WorldCellsView"]["cells"][number] => ({
      cellId,
      origin: floorPoint ?? { x: 50, y: -70, z: 12 },
      floorPoint,
      seenOutside: false,
      visibleCells: [],
      portals: portals.map((p) => ({
        otherCellId: p.otherCellId,
        isOutdoor: false,
        center: { x: 0, y: 0, z: 0 },
        floorCenter: { x: 0, y: 0, z: 0 },
        minZ: 0,
        height: 3,
        width: 3,
        walkable: p.traversal === "walk",
        traversal: p.traversal,
        vertices: [],
      })),
    });

    const cells = [
      // Lower corridor -> shaft base
      mkCell(0x58600104, { x: 14, y: -70, z: 0 }, [{ otherCellId: 0x5860013b, traversal: "walk" }]),
      mkCell(0x5860013b, { x: 50, y: -70, z: 0 }, [
        { otherCellId: 0x58600104, traversal: "walk" },
        { otherCellId: 0x58600221, traversal: "none" },
      ]),
      // Vertical shaft with floorless air cell and mid-shaft ledge (z=13)
      mkCell(0x58600221, null, [
        { otherCellId: 0x5860013b, traversal: "drop" },
        { otherCellId: 0x58600253, traversal: "none" },
      ]),
      mkCell(0x58600253, { x: 54.6, y: -70.4, z: 13.05 }, [
        { otherCellId: 0x58600221, traversal: "drop" },
        { otherCellId: 0x586002cd, traversal: "none" },
      ]),
      // Top rim -> upper hallway -> deep goal
      mkCell(0x586002cd, { x: 54.6, y: -70, z: 30.03 }, [
        { otherCellId: 0x58600253, traversal: "drop" },
        { otherCellId: 0x586002d8, traversal: "walk" },
      ]),
      mkCell(0x586002d8, { x: 60, y: -70, z: 30 }, [
        { otherCellId: 0x586002cd, traversal: "walk" },
        { otherCellId: 0x586002ee, traversal: "walk" },
      ]),
      mkCell(0x586002ee, { x: 90, y: -70, z: 30 }, [
        { otherCellId: 0x586002d8, traversal: "walk" },
      ]),
    ];

    const gap = findIndoorJumpGap(cells, 0x58600104, 0x586002ee);
    expect(gap).not.toBeNull();
    expect(gap?.approachCell.cellId).toBe(0x5860013b);
    expect(gap?.exitCell.cellId).toBe(0x586002cd);

    // Purely walkable routes return null (no bogus jump gap).
    expect(findIndoorJumpGap(cells, 0x58600104, 0x5860013b)).toBeNull();
    expect(findIndoorJumpGap(cells, 0x586002cd, 0x586002ee)).toBeNull();
  });

  it("allows high-rise vertical hops (>10.5m) supported by maxed Jump skill", async () => {
    const startPos = makeWorldPos(0x58600274, 35.5, -70.5, 18.2);
    const upperHall = {
      ...makePad(0x586002d8, 58.3, -70.0, 30.0, 3.0, 3.0),
      jump: { reachable: false, power: null, landedPosition: null, apexZ: null },
    };

    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "walkable-surfaces") {
        return { kind: "walkable-surfaces" as const, surfaces: [upperHall], truncated: false };
      }
      if (req.kind === "jump-to") {
        // +11.8m vertical climb succeeds at 61% power.
        return { kind: "jump-to" as const, reachable: true, attempts: 1, power: 0.61, apexZ: 31.2 };
      }
      throw new Error(`Unexpected preview: ${req.kind}`);
    });

    const ctx = makeTaskContext({ client: { preview } });
    const plan = await planJumpChain(
      ctx,
      startPos,
      { kind: "cells", cellIds: new Set([0x586002d8]), targetPos: upperHall.position },
      { topology: { landblockId: 0x58600000, isOutdoor: false, cells: [] } },
    );

    expect(plan).not.toBeNull();
    expect(plan?.hops).toHaveLength(1);
    expect(plan?.hops[0]?.target.landblockId).toBe(0x586002d8);
  });
});
