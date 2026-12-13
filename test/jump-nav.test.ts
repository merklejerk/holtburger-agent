import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  clampPointIntoPad,
  collectWalkableComponentToCell,
  DEFAULT_SURFACE_CLEARANCE_M,
  executeJumpChain,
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
});
