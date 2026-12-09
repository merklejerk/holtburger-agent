import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  buildCurvedOrbitArc,
  chooseClearStrafeDirection,
  collectIndoorSafeCandidates,
  engageCombat,
  findLoSCoverDestination,
  resolveCombatTactic,
} from "../src/sdk/combat.js";
import { distance2d } from "../src/sdk/spatial.js";
import {
  makeEntity,
  makeSelfView,
  makeSpellDef,
  makeTaskContext,
  makeWorldPos,
} from "./helpers.js";

describe("dynamic combat positioning", () => {
  it("resolves combat tactics cleanly by style, pack density, and explicit overrides", () => {
    expect(resolveCombatTactic("melee", "auto", 6, true)).toBe("stand");
    expect(resolveCombatTactic("magic", "auto", 2, true)).toBe("kite");
    expect(resolveCombatTactic("magic", "auto", 5, true)).toBe("pull");
    expect(resolveCombatTactic("magic", "auto", 5, false)).toBe("kite");
    expect(resolveCombatTactic("magic", "stand", 5, true)).toBe("stand");
    expect(resolveCombatTactic("missile", "pull", 1, false)).toBe("pull");
  });

  it("restricts indoor safe candidates to visited cells and empty 1-hop neighbors", () => {
    const cellA = 0x01f50101;
    const cellB = 0x01f50102; // empty safe hallway
    const cellC = 0x01f50103; // unexplored room with hostile
    const makeCell = (
      cellId: number,
      x: number,
      y: number,
      neighbors: Array<{ id: number; fx: number; fy: number }>,
    ): LiveApiSchemas["CellTopologyView"] => ({
      cellId,
      origin: { x, y, z: 0 },
      seenOutside: false,
      visibleCells: [],
      portals: neighbors.map((n) => ({
        center: { x: n.fx, y: n.fy, z: 1 },
        floorCenter: { x: n.fx, y: n.fy, z: 0 },
        height: 3,
        minZ: 0,
        isOutdoor: false,
        otherCellId: n.id,
        traversal: "walk",
        dropHeight: null,
        vertices: [],
        walkable: true,
        width: 3,
      })),
    });

    const topology: LiveApiSchemas["WorldCellsView"] = {
      landblockId: cellA,
      isOutdoor: false,
      cells: [
        makeCell(cellA, 0, 0, [
          { id: cellB, fx: -10, fy: 0 },
          { id: cellC, fx: 10, fy: 0 },
        ]),
        makeCell(cellB, -16, 0, [{ id: cellA, fx: -10, fy: 0 }]),
        makeCell(cellC, 16, 0, [{ id: cellA, fx: 10, fy: 0 }]),
      ],
    };

    const hostiles = [makeEntity({ guid: 1, position: makeWorldPos(cellC, 16, 0) })];
    const candidates = collectIndoorSafeCandidates(topology, cellA, new Set([cellA]), hostiles);

    // Must never include cellC (occupied unexplored neighbor), must include cellB.
    expect(candidates.some((c) => c.landblockId === cellC)).toBe(false);
    expect(candidates.some((c) => c.landblockId === cellB)).toBe(true);
  });

  it("picks the closest zero-LoS cover candidate via batched raycast", async () => {
    const selfPos = makeWorldPos(0x01f50101, 0, 0);
    const exposed = makeWorldPos(0x01f50101, 5, 0);
    const covered = makeWorldPos(0x01f50102, -8, 4);
    const attackers = [
      makeEntity({ guid: 1, isTargetingSelf: true, position: makeWorldPos(0x01f50101, 12, 0) }),
      makeEntity({ guid: 2, isTargetingSelf: true, position: makeWorldPos(0x01f50101, 14, 2) }),
    ];

    const preview = vi.fn(async () => ({
      kind: "raycast" as const,
      results: [
        // Candidate 0 (`exposed`, dist 5): ray 0 clear, ray 1 blocked -> NOT cover
        { hit: false, distance: 7, point: null, normal: null },
        { hit: true, distance: 4, point: null, normal: null },
        // Candidate 1 (`covered`, dist 8.9): both rays blocked -> TRUE cover
        { hit: true, distance: 3, point: null, normal: null },
        { hit: true, distance: 3.5, point: null, normal: null },
      ],
    }));

    const ctx = makeTaskContext({ client: { preview } });
    const cover = await findLoSCoverDestination(ctx, selfPos, attackers, [exposed, covered]);
    expect(cover).toEqual(covered);
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it("builds <= 25 deg curved orbit arcs converging smoothly toward desiredRadius", () => {
    const selfPos = makeWorldPos(0x80800025, 100, 100, 10);
    const targetPos = makeWorldPos(0x80800025, 108, 100, 10); // 8m away
    const arc = buildCurvedOrbitArc(selfPos, targetPos, 1, 14, 5);

    expect(arc).toHaveLength(5);
    const lastDist = distance2d(arc[4]?.coords ?? selfPos.coords, targetPos.coords);
    expect(lastDist).toBeCloseTo(14, 1);
  });

  it("flips strafe direction cleanly when the preferred lateral feeler hits a wall", async () => {
    const preview = vi.fn(async () => ({
      kind: "raycast" as const,
      results: [
        { hit: true, distance: 1.0, point: null, normal: null }, // right blocked
        { hit: false, distance: 4.5, point: null, normal: null }, // left clear
        { hit: false, distance: 4.5, point: null, normal: null }, // back clear
      ],
    }));
    const ctx = makeTaskContext({ client: { preview } });

    const res = await chooseClearStrafeDirection(
      ctx,
      makeWorldPos(0x01f50101, 0, 0),
      makeWorldPos(0x01f50101, 10, 0),
      1, // preferred = right
    );
    expect(res).toEqual({ lateral: "left", canBackpedal: true, nextSign: -1 });
  });

  it("does not count a kill when an engaged target moves past maxRange while still alive", async () => {
    const aliveTarget = makeEntity({
      guid: 500,
      name: "Wandering Drudge",
      distanceToSelf: 12,
      position: makeWorldPos(0x80800025, 12, 0, 0),
    });
    let scanCount = 0;
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ combatMode: "magic", position: makeWorldPos(0x80800025, 0, 0, 0) }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [], openWorldContainer: null })),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 200,
            name: "Incantation of Frost Bolt",
            school: "War Magic",
            castingRoute: "selected-target",
            isBeneficial: false,
          }),
        ]),
        getSelfSheet: vi.fn(async () => null),
        getSelection: vi.fn(async () => ({ guid: null })),
        getCombat: vi.fn(async () => ({ recentAttackers: [] })),
        getEntities: vi.fn(async () => (++scanCount === 1 ? [aliveTarget] : [])),
        getEntityDetail: vi.fn(async () => ({
          summary: { ...aliveTarget, distanceToSelf: 36, isDead: false },
          spellBook: [],
        })),
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [{ hit: false, distance: 12, point: null, normal: null }],
        })),
      },
    });

    const result = await engageCombat(ctx, { singleOnly: true, tactic: "stand", maxRange: 30 });
    expect(result.kills).toBe(0);
    expect(result.reason).toBe("cleared");
  });
});
