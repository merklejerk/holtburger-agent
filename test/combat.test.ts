import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  ACTION_CANCELLED_FAILED_MIN_COUNT,
  ACTION_CANCELLED_STALL_COUNT,
  buildCurvedOrbitArc,
  checkTargetsLineOfSight,
  chooseClearStrafeDirection,
  collectIndoorSafeCandidates,
  computeAttackerCentroid,
  DEFAULT_FLEE_ATTACKER_THRESHOLD,
  engageCombat,
  evaluateMeleeCornerRays,
  findLoSCoverDestination,
  hasSameFloorHostile,
  inferCombatStyle,
  KITE_ANCHOR_SOFT_LEASH_M,
  MELEE_CORNER_MAX_WALL_DIST_M,
  OVERWHELMED_HP_THRESHOLD,
  rankHostileCandidates,
  reduceCombatActionCancelledStreak,
  resolveCombatTactic,
  selectOffensiveSpell,
  shouldCastVulnAfterOpeningHit,
  shouldFleeCombat,
  UNAGGROED_ADD_BUFFER_M,
  VULN_MIN_HP_FRACTION,
} from "../src/sdk/combat.js";
import { distance2d } from "../src/sdk/spatial.js";
import type { ResolvedCreatureIntel } from "../src/sdk/weaknesses.js";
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

  it("retains an explicit --target even when defensiveOnly is enabled", () => {
    const boss = makeEntity({
      guid: 9001,
      name: "Apostate Nexus Master",
      isHostile: true,
      isTargetingSelf: false,
      distanceToSelf: 12,
    });
    const bystander = makeEntity({
      guid: 9002,
      name: "Apostate Servant",
      isHostile: true,
      isTargetingSelf: false,
      distanceToSelf: 8,
    });

    const byGuid = rankHostileCandidates([boss, bystander], {
      selfGuid: 1,
      preferredGuid: 9001,
      maxDistance: 30,
      defensiveOnly: true,
    });
    expect(byGuid.map((e) => e.guid)).toEqual([9001]);

    const byName = rankHostileCandidates([boss, bystander], {
      selfGuid: 1,
      preferredName: "Nexus Master",
      maxDistance: 30,
      defensiveOnly: true,
    });
    expect(byName.map((e) => e.guid)).toEqual([9001]);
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
        { hit: false, distance: 5.5, point: null, normal: null }, // left clear
        { hit: false, distance: 5.5, point: null, normal: null }, // back clear
        { hit: true, distance: 1.5, point: null, normal: null }, // back-right blocked
        { hit: false, distance: 5.5, point: null, normal: null }, // back-left clear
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
          ...aliveTarget,
          distanceToSelf: 36,
          isDead: false,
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

  it("picks the highest-power spell within a tied top weakness tier and avoids immune elements", () => {
    const spells = [
      makeSpellDef({
        id: 1,
        name: "Incantation of Flame Bolt",
        school: "War Magic",
        power: 400,
        castingRoute: "selected-target",
        isBeneficial: false,
      }),
      makeSpellDef({
        id: 2,
        name: "Frost Bolt VI",
        school: "War Magic",
        power: 250,
        castingRoute: "selected-target",
        isBeneficial: false,
      }),
      makeSpellDef({
        id: 3,
        name: "Incantation of Shock Wave",
        school: "War Magic",
        power: 350,
        castingRoute: "selected-target",
        isBeneficial: false,
      }),
      makeSpellDef({
        id: 4,
        name: "Incantation of Nether Bolt",
        school: "Void Magic",
        power: 360,
        castingRoute: "selected-target",
        isBeneficial: false,
      }),
    ];

    const fireImmuneIntel: ResolvedCreatureIntel = {
      source: "wcid",
      wcid: 100,
      creatureType: 13,
      creatureTypeName: "Elemental",
      magic: { tiers: [["cold", "bludgeon"], ["pierce"]], immune: new Set(["fire"]) },
      phys: { tiers: [["cold", "bludgeon"], ["pierce"]], immune: new Set(["fire"]) },
      nether: "neutral",
      nonProjectileMagicImmune: false,
      bypassesMagicDefense: false,
      flags: [],
    };

    // Cold and Bludgeon are tied in tier 0: Shock Wave (power 350) beats Frost Bolt VI (250), and Fire (400) is immune.
    const skills = new Map([
      ["warmagic", 450],
      ["voidmagic", 400],
    ]);
    expect(selectOffensiveSpell(spells, skills, undefined, fireImmuneIntel)?.id).toBe(3);

    // When target is Nether-weak, prioritize Nether Bolt.
    const netherWeakIntel: ResolvedCreatureIntel = { ...fireImmuneIntel, nether: "weak" };
    expect(selectOffensiveSpell(spells, skills, undefined, netherWeakIntel)?.id).toBe(4);

    // When target is Nether-immune, never select Nether Bolt even if Void is primary skill.
    const netherImmuneIntel: ResolvedCreatureIntel = { ...fireImmuneIntel, nether: "immune" };
    const voidPrimarySkills = new Map([
      ["warmagic", 400],
      ["voidmagic", 500],
    ]);
    expect(selectOffensiveSpell(spells, voidPrimarySkills, undefined, netherImmuneIntel)?.id).toBe(
      3,
    );
  });

  it("skips Elemental Vulnerability when target has nonProjectileMagicImmune flag", async () => {
    const castIds: number[] = [];
    let scanCount = 0;
    // WCID 7418 carries the nonProjectileMagicImmune flag in assets/creature-weaknesses.json.
    const flaggedTarget = makeEntity({
      guid: 900,
      wcid: 7418,
      name: "Non-Projectile Immune Mob",
      distanceToSelf: 10,
      position: makeWorldPos(0x80800025, 10, 0, 0),
    });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ combatMode: "magic", position: makeWorldPos(0x80800025, 0, 0, 0) }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [], openWorldContainer: null })),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 301,
            name: "Incantation of Frost Bolt",
            school: "War Magic",
            power: 350,
            castingRoute: "selected-target",
            isBeneficial: false,
          }),
          makeSpellDef({
            id: 302,
            name: "Cold Vulnerability Other VII",
            school: "Life Magic",
            power: 300,
            castingRoute: "selected-target",
            isBeneficial: false,
          }),
        ]),
        getSelfSheet: vi.fn(async () => null),
        getSelection: vi.fn(async () => ({ guid: null })),
        getCombat: vi.fn(async () => ({ recentAttackers: [] })),
        getEntities: vi.fn(async () => {
          scanCount++;
          if (scanCount === 1) return [flaggedTarget];
          // Keep mob alive and tanky (>65% HP) on scan 2 so cast #2 would normally trigger Vulnerability.
          if (scanCount === 2) return [{ ...flaggedTarget, healthFraction: 0.9 }];
          return [];
        }),
        getEntityDetail: vi.fn(async () => ({
          ...flaggedTarget,
          isDead: true,
          spellBook: [],
        })),
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [{ hit: false, distance: 10, point: null, normal: null }],
        })),
        command: vi.fn(async (cmd: { kind: string; spellId?: number }) => {
          if (cmd.kind === "cast-spell" && cmd.spellId !== undefined) {
            castIds.push(cmd.spellId);
          }
          return { accepted: true };
        }),
      },
    });

    await engageCombat(ctx, { singleOnly: true, tactic: "stand", maxRange: 30 });
    // Both opening cast and post-probe cast #2 must stay on the offensive spell (301), never Vulnerability (302).
    expect(castIds).toEqual([301, 301]);
  });

  it("never picks Blade Vulnerability Other as an offensive spell and never casts into known immunity", () => {
    const slashWeakIntel: ResolvedCreatureIntel = {
      source: "wcid",
      wcid: 101,
      creatureType: 1,
      creatureTypeName: "Olthoi",
      magic: { tiers: [["slash"], ["cold"]], immune: new Set(["fire"]) },
      phys: { tiers: [["slash"], ["cold"]], immune: new Set(["fire"]) },
      nether: "neutral",
      nonProjectileMagicImmune: false,
      bypassesMagicDefense: false,
      flags: [],
    };
    const spells = [
      makeSpellDef({
        id: 10,
        name: "Blade Vulnerability Other VII",
        school: "Life Magic",
        power: 350,
        castingRoute: "selected-target",
        isBeneficial: false,
      }),
      makeSpellDef({
        id: 11,
        name: "Frost Bolt VI",
        school: "War Magic",
        power: 250,
        castingRoute: "selected-target",
        isBeneficial: false,
      }),
    ];
    expect(selectOffensiveSpell(spells, undefined, undefined, slashWeakIntel)?.id).toBe(11);

    // A mage who only knows Fire spells gets null (must not cast Fire into fire-immune target).
    const fireOnly = [
      makeSpellDef({
        id: 12,
        name: "Incantation of Flame Bolt",
        school: "War Magic",
        power: 400,
        castingRoute: "selected-target",
        isBeneficial: false,
      }),
    ];
    expect(selectOffensiveSpell(fireOnly, undefined, undefined, slashWeakIntel)).toBeNull();
  });

  it("infers combat style from EquipmentView.slots before item-name heuristics", () => {
    const peaceSelf = makeSelfView({ combatMode: "peace" });
    // A melee Quarterstaff contains "staff" in its name, but occupies melee-weapon/two-handed slot.
    expect(
      inferCombatStyle(peaceSelf, {
        items: [{ guid: 1, name: "Quarterstaff", equipMask: 0x100000, slots: ["melee-weapon"] }],
      }),
    ).toBe("melee");
    expect(
      inferCombatStyle(peaceSelf, {
        items: [{ guid: 2, name: "Lightning Orb", equipMask: 0x1000000, slots: ["caster"] }],
      }),
    ).toBe("magic");
  });

  function makeMagicCombatContext(options: {
    getEntities: () => Promise<LiveApiSchemas["EntitySummary"][]>;
    raycastResults: Array<{ hit: boolean; distance: number }>;
  }) {
    const castTargets: number[] = [];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ combatMode: "magic", position: makeWorldPos(0x00a40105, 10, 10, 0) }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelection: vi.fn(async () => ({ guid: null })),
        getCombat: vi.fn(async () => ({ recentAttackers: [] })),
        getEntities: vi.fn(options.getEntities),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => ({ skills: [] })),
        getWorldCells: vi.fn(async () => null),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [],
        })),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 50,
            name: "Incantation of Flame Bolt",
            school: "War Magic",
            power: 400,
            castingRoute: "selected-target",
            isBeneficial: false,
          }),
        ]),
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: options.raycastResults.map((r) => ({ ...r, position: null, normal: null })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell" && cmd.aim.kind === "normal" && cmd.aim.selection != null) {
            castTargets.push(cmd.aim.selection);
          }
          return { accepted: true, settled: true, timedOut: false };
        }),
      },
    });
    return { ctx, castTargets };
  }

  it("immediately rejects newly acquired obstructed targets (e.g. below a floor) without casting", async () => {
    const belowFloorMob = makeEntity({
      guid: 901,
      name: "Underfloor Desecrator",
      distanceToSelf: 7,
      isTargetingSelf: true,
      position: makeWorldPos(0x00a40101, 10, 10, -6),
    });

    const { ctx, castTargets } = makeMagicCombatContext({
      getEntities: async () => [belowFloorMob],
      raycastResults: [{ hit: true, distance: 1.5 }],
    });

    const res = await engageCombat(ctx, { tactic: "stand", maxRange: 25 });
    expect(res.reason).toBe("cleared");
    expect(res.kills).toBe(0);
    // Must not cast any spell into the floor on tick 1.
    expect(castTargets).toHaveLength(0);
  });

  it("approaches an indoor active attacker whose chest-height LoS is obstructed instead of giving up", async () => {
    const cornerAttacker = makeEntity({
      guid: 902,
      name: "Mosswart Shaman",
      distanceToSelf: 20,
      isTargetingSelf: true,
      position: makeWorldPos(0x00a40105, 30, 10, 0),
    });
    const sentCommands: LiveApiSchemas["ApiCommand"][] = [];
    let approached = false;
    let killed = false;
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            position: makeWorldPos(0x00a40105, approached ? 22 : 10, 10, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelection: vi.fn(async () => ({ guid: null })),
        getCombat: vi.fn(async () => ({ recentAttackers: [cornerAttacker.guid] })),
        getEntities: vi.fn(async () => [
          killed
            ? { ...cornerAttacker, isDead: true }
            : approached
              ? { ...cornerAttacker, distanceToSelf: 8 }
              : cornerAttacker,
        ]),
        getEntityDetail: vi.fn(async () =>
          killed ? null : approached ? { ...cornerAttacker, distanceToSelf: 8 } : cornerAttacker,
        ),
        getSelfSheet: vi.fn(async () => ({ skills: [] })),
        getWorldCells: vi.fn(async () => null),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [],
        })),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 50,
            name: "Incantation of Flame Bolt",
            school: "War Magic",
            power: 400,
            castingRoute: "selected-target",
            isBeneficial: false,
          }),
        ]),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "path") {
            return {
              kind: "path" as const,
              reachable: true,
              reachedGoal: true,
              waypoints: [makeWorldPos(0x00a40105, 22, 10, 0)],
              totalDistance: 12,
            };
          }
          return {
            kind: "raycast" as const,
            results: [{ hit: !approached, distance: 1.5, position: null, normal: null }],
          };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          sentCommands.push(cmd);
          if (cmd.kind === "steer") {
            approached = true;
            return {
              accepted: true,
              settled: true,
              timedOut: false,
              latestEventSeq: 1,
              outcome: {
                kind: "navigation" as const,
                correlationId: 1,
                outcome: "arrived" as const,
              },
            };
          }
          if (cmd.kind === "cast-spell") {
            killed = true;
          }
          return { accepted: true, settled: true, timedOut: false, latestEventSeq: 1 };
        }),
      },
    });
    ctx.sleep = vi.fn(async () => {
      if (sentCommands.length > 10) {
        throw new Error(`test loop exceeded 10 commands: ${sentCommands.map((c) => c.kind)}`);
      }
    });

    const res = await engageCombat(ctx, { tactic: "stand", maxRange: 25, maxKills: 1 });
    expect(res.kills).toBe(1);
    expect(sentCommands.some((cmd) => cmd.kind === "steer")).toBe(true);
  });

  it("skips a closer obstructed mob and immediately engages the next clear-LoS target", async () => {
    const blockedMob = makeEntity({
      guid: 910,
      name: "Below Floor Mob",
      distanceToSelf: 6,
      position: makeWorldPos(0x00a40101, 10, 10, -6),
    });
    const clearMob = makeEntity({
      guid: 911,
      name: "Same Floor Mob",
      distanceToSelf: 12,
      position: makeWorldPos(0x00a40105, 22, 10, 0),
    });

    let scans = 0;
    const { ctx, castTargets } = makeMagicCombatContext({
      getEntities: async () => {
        scans++;
        return scans === 1 ? [blockedMob, clearMob] : [blockedMob, { ...clearMob, isDead: true }];
      },
      raycastResults: [
        // index 0: blockedMob (closer, dist 6) -> hit: true (no LoS)
        { hit: true, distance: 1.5 },
        // index 1: clearMob (dist 12) -> hit: false (clear LoS)
        { hit: false, distance: 12 },
      ],
    });

    const res = await engageCombat(ctx, {
      tactic: "stand",
      maxRange: 25,
      maxKills: 1,
    });
    expect(res.kills).toBe(1);
    expect(castTargets).toEqual([911]);
  });

  it("credits an explicit targetGuid kill when the target dies before the first cast (e.g. summon kill)", async () => {
    const { ctx } = makeMagicCombatContext({
      getEntities: async () => [],
      raycastResults: [],
    });

    const res = await engageCombat(ctx, {
      targetGuid: 999,
      singleOnly: true,
      tactic: "stand",
      maxRange: 30,
    });
    expect(res.kills).toBe(1);
    expect(res.reason).toBe("single-done");
  });

  it("gates Elemental Vulnerability on remaining target HP after the opening nuke", () => {
    // Opening cast (unprobed) always fires a direct nuke first.
    expect(shouldCastVulnAfterOpeningHit(false, 1.0)).toBe(false);
    expect(shouldCastVulnAfterOpeningHit(false, null)).toBe(false);

    // Probed target still tanky (> VULN_MIN_HP_FRACTION) -> cast Vulnerability on cast #2.
    expect(shouldCastVulnAfterOpeningHit(true, VULN_MIN_HP_FRACTION + 0.05)).toBe(true);

    // Probed target chunked to/below threshold (low-level / 1-2 shot mob) or unknown HP -> skip Vulnerability.
    expect(shouldCastVulnAfterOpeningHit(true, VULN_MIN_HP_FRACTION)).toBe(false);
    expect(shouldCastVulnAfterOpeningHit(true, 0.25)).toBe(false);
    expect(shouldCastVulnAfterOpeningHit(true, null)).toBe(false);
  });

  it("escalates as stalled when melee makes no HP progress and skips redundant begin-combat calls", async () => {
    const mob = makeEntity({
      guid: 0x80009001,
      wcid: 777,
      name: "Training Golem",
      category: "creature",
      isHostile: true,
      distanceToSelf: 2.0,
      healthFraction: 1.0,
      position: makeWorldPos(0x019a0101, 2, 0, 0),
    });
    const command = vi.fn(async (_cmd: LiveApiSchemas["ApiCommand"]) => ({ accepted: true }));
    let engaged = false;
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "melee",
            position: makeWorldPos(0x019a0101, 0, 0, 0),
          }),
        ),
        getCombat: vi.fn(async () => ({
          combatMode: "melee" as const,
          state: engaged ? ("charging" as const) : ("idle" as const),
          target: engaged ? mob.guid : null,
          profile: null,
          recentAttackers: [],
        })),
        getEntities: vi.fn(async () => [mob]),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({
          containers: [],
          mainPack: [],
          openWorldContainer: null,
        })),
        getSpells: vi.fn(async () => []),
        getSelfSheet: vi.fn(async () => null),
        getSelection: vi.fn(async () => ({ guid: null })),
        getEntityDetail: vi.fn(async () => null),
        getWorldCells: vi.fn(async () => ({
          landblockId: 0x019a0000,
          isOutdoor: false,
          cells: [],
        })),
        preview: vi.fn(async () => ({ kind: "raycast" as const, results: [{ hit: false }] })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "begin-combat") engaged = true;
          return command(cmd);
        }),
      },
    });
    ctx.sleep = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
    });

    const res = await engageCombat(ctx, {
      targetGuid: mob.guid,
      singleOnly: true,
      noProgressTimeoutMs: 50,
    });
    expect(res.reason).toBe("stalled");
    expect(res.kills).toBe(0);
    // `begin-combat` is sent once while `combatState.state === "idle"` and skipped once `charging`.
    expect(command.mock.calls.filter(([cmd]) => cmd.kind === "begin-combat")).toHaveLength(1);
  });

  it("tracks consecutive ActionCancelled attack-done events and aborts stalled melee early", async () => {
    const t0 = 10_000;
    const cancelEvent = (
      seq: number,
      ts: number,
      outcome: "interrupted" | "failed" = "interrupted",
    ): LiveApiSchemas["ApiEventEnvelope"] => ({
      seq,
      timestampMs: ts,
      topic: "combat",
      event: {
        kind: "combat-feedback",
        detail: { kind: "attack-done", outcome, error: "ActionCancelled", ok: false },
      },
    });
    const commencedEvent = (seq: number, ts: number): LiveApiSchemas["ApiEventEnvelope"] => ({
      seq,
      timestampMs: ts,
      topic: "combat",
      event: {
        kind: "combat-feedback",
        detail: { kind: "attack-commenced" },
      },
    });

    // Stale events before sinceTs are ignored.
    expect(
      reduceCombatActionCancelledStreak(
        Array.from({ length: ACTION_CANCELLED_STALL_COUNT }, (_, i) => cancelEvent(i + 1, t0 - 1)),
        t0,
        0,
        false,
      ),
    ).toEqual({ streak: 0, failed: false, lastError: null, triggered: false });

    // Commenced swing resets streak.
    expect(
      reduceCombatActionCancelledStreak(
        [
          cancelEvent(1, t0 + 10),
          cancelEvent(2, t0 + 20),
          commencedEvent(3, t0 + 30),
          cancelEvent(4, t0 + 40),
        ],
        t0,
        0,
        false,
      ),
    ).toEqual({ streak: 1, failed: false, lastError: "ActionCancelled", triggered: false });

    // `outcome: "failed"` trips early at ACTION_CANCELLED_FAILED_MIN_COUNT.
    const failedBurst = reduceCombatActionCancelledStreak(
      Array.from({ length: ACTION_CANCELLED_FAILED_MIN_COUNT }, (_, i) =>
        cancelEvent(
          i + 1,
          t0 + i * 100,
          i === ACTION_CANCELLED_FAILED_MIN_COUNT - 1 ? "failed" : "interrupted",
        ),
      ),
      t0,
      0,
      false,
    );
    expect(failedBurst.triggered).toBe(true);
    expect(failedBurst.failed).toBe(true);
    expect(failedBurst.streak).toBe(ACTION_CANCELLED_FAILED_MIN_COUNT);

    // End-to-end inside engageCombat: aborts before noProgressTimeoutMs expires.
    const mob = makeEntity({
      guid: 0x80007d05,
      wcid: 888,
      name: "Tusker Guard",
      category: "monster",
      isHostile: true,
      distanceToSelf: 2.0,
      healthFraction: 1.0,
      position: makeWorldPos(0x5a4801d8, 2, 0, 0),
    });
    const now = Date.now();
    const getEvents = vi
      .fn()
      .mockResolvedValueOnce({ events: [], nextSeq: 100, droppedBefore: null })
      .mockResolvedValueOnce({
        events: Array.from({ length: ACTION_CANCELLED_STALL_COUNT }, (_, i) =>
          cancelEvent(101 + i, now + 10 + i * 100),
        ),
        nextSeq: 100 + ACTION_CANCELLED_STALL_COUNT,
        droppedBefore: null,
      });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ combatMode: "melee", position: makeWorldPos(0x5a4801d8, 0, 0, 0) }),
        ),
        getCombat: vi.fn(async () => ({
          combatMode: "melee" as const,
          state: "active" as const,
          target: mob.guid,
          profile: null,
          recentAttackers: [mob.guid],
        })),
        getEntities: vi.fn(async () => [mob]),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({
          containers: [],
          mainPack: [],
          openWorldContainer: null,
        })),
        getSpells: vi.fn(async () => []),
        getSelfSheet: vi.fn(async () => null),
        getSelection: vi.fn(async () => ({ guid: mob.guid })),
        getEntityDetail: vi.fn(async () => null),
        getWorldCells: vi.fn(async () => ({
          landblockId: 0x5a480000,
          isOutdoor: false,
          cells: [],
        })),
        getEvents,
        preview: vi.fn(async () => ({ kind: "raycast" as const, results: [{ hit: false }] })),
        command: vi.fn(async () => ({ accepted: true })),
      },
    });

    const res = await engageCombat(ctx, {
      targetGuid: mob.guid,
      singleOnly: true,
      noProgressTimeoutMs: 60_000,
    });
    expect(res.reason).toBe("stalled");
    expect(res.stallDetails?.actionCancelledCount).toBe(ACTION_CANCELLED_STALL_COUNT);
    expect(res.stallDetails?.lastAttackError).toBe("ActionCancelled");
  });

  it("steers circle-strafing away from unaggroed add bubbles and bends back toward anchor past soft leash", async () => {
    const clearCtx = makeTaskContext({
      client: {
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: Array.from({ length: 5 }, () => ({ hit: false })),
        })),
      },
    });
    // Self at (50, 50), facing target north at (50, 60) -> right is +X, left is -X, back is -Y.
    const selfPos = makeWorldPos(0x312f000c, 50, 50, 10);
    const targetPos = makeWorldPos(0x312f000c, 50, 60, 10);

    // 1. Unaggroed add to the east (+X) within aggro buffer -> flips from preferred right to left.
    const addEast = await chooseClearStrafeDirection(clearCtx, selfPos, targetPos, 1, 5.5, {
      unaggroedHostiles: [makeWorldPos(0x312f000c, 50 + UNAGGROED_ADD_BUFFER_M - 3, 50, 10)],
    });
    expect(addEast.lateral).toBe("left");
    expect(addEast.nextSign).toBe(-1);

    // 2. Unaggroed add directly behind (-Y) -> blocks backpedaling while allowing lateral strafe.
    const addBehind = await chooseClearStrafeDirection(clearCtx, selfPos, targetPos, 1, 5.5, {
      unaggroedHostiles: [makeWorldPos(0x312f000c, 50, 50 - (UNAGGROED_ADD_BUFFER_M - 3), 10)],
    });
    expect(addBehind.lateral).toBe("right");
    expect(addBehind.canBackpedal).toBe(false);

    // 3. Unaggroed adds on both flanks -> stands tight instead of pulling adds.
    const addBothFlanks = await chooseClearStrafeDirection(clearCtx, selfPos, targetPos, 1, 5.5, {
      unaggroedHostiles: [
        makeWorldPos(0x312f000c, 50 + UNAGGROED_ADD_BUFFER_M - 4, 50, 10),
        makeWorldPos(0x312f000c, 50 - (UNAGGROED_ADD_BUFFER_M - 4), 50, 10),
      ],
    });
    expect(addBothFlanks.lateral).toBeNull();

    // 4. Drifted well east of anchorPos (> KITE_ANCHOR_SOFT_LEASH_M) -> bends orbit left back toward anchor.
    const anchorWest = makeWorldPos(0x312f000c, 50 - (KITE_ANCHOR_SOFT_LEASH_M + 8), 50, 10);
    const leashReturn = await chooseClearStrafeDirection(clearCtx, selfPos, targetPos, 1, 5.5, {
      unaggroedHostiles: [],
      anchorPos: anchorWest,
    });
    expect(leashReturn.lateral).toBe("left");
    expect(leashReturn.nextSign).toBe(-1);
  });

  it("triggers combat disengage when overwhelmed by attackers or stamina-exhausted at low HP", () => {
    // Healthy / manageable pack -> stay and fight.
    expect(
      shouldFleeCombat(
        { health: 220, healthMax: 240, stamina: 300, staminaMax: 375 },
        DEFAULT_FLEE_ATTACKER_THRESHOLD,
        false,
      ),
    ).toBeNull();
    // 5+ attackers while HP < OVERWHELMED_HP_THRESHOLD -> overwhelmed.
    const overwhelmedHp = Math.floor(240 * OVERWHELMED_HP_THRESHOLD) - 4;
    expect(
      shouldFleeCombat(
        { health: overwhelmedHp, healthMax: 240, stamina: 200, staminaMax: 375 },
        DEFAULT_FLEE_ATTACKER_THRESHOLD,
        true,
      ),
    ).toBe("overwhelmed");
    // Critically low stamina (< 12%) with no stamina recovery + HP < 55% + 2+ attackers -> exhausted.
    expect(
      shouldFleeCombat({ health: 110, healthMax: 240, stamina: 30, staminaMax: 375 }, 2, false),
    ).toBe("exhausted");
    // Same vitals WITH stamina recovery available -> stay and recover instead of fleeing.
    expect(
      shouldFleeCombat({ health: 110, healthMax: 240, stamina: 30, staminaMax: 375 }, 2, true),
    ).toBeNull();
    // Critically low stamina (< 12%) with even 1 attacker and no recovery -> disengage before 0 stamina zeroes defenses.
    expect(
      shouldFleeCombat({ health: 220, healthMax: 240, stamina: 30, staminaMax: 375 }, 1, false),
    ).toBe("exhausted");
  });

  it("recognizes open-air ramp hostiles via LoS while rejecting sealed-floor hostiles", () => {
    const rampMob = makeEntity({
      guid: 777,
      name: "Ramp Tusker",
      isHostile: true,
      isDead: false,
      isTargetingSelf: true,
      position: makeWorldPos(0x5a4a0102, 10, 10, 6.0),
    });
    // Without LoS confirmation, dz=6.0m > 3.5m is treated as another floor.
    expect(hasSameFloorHostile([rampMob], 0)).toBe(false);
    // With blocked LoS (sealed floor), still false.
    expect(hasSameFloorHostile([rampMob], 0, { losMap: new Map([[777, false]]) })).toBe(false);
    // With clear open-air LoS within 12m vertical, recognized as reachable threat.
    expect(hasSameFloorHostile([rampMob], 0, { losMap: new Map([[777, true]]) })).toBe(true);
  });

  it("retries an angled head-to-upper-torso ray when chest LoS clips a dungeon ramp lip", async () => {
    const selfPos = makeWorldPos(0x5a4a0101, 10, 10, 4.0);
    const rampMob = makeEntity({
      guid: 888,
      name: "Ramp Drudge",
      position: makeWorldPos(0x5a4a0102, 18, 10, 0.5),
    });
    const flatBlockedMob = makeEntity({
      guid: 889,
      name: "Wall Drudge",
      position: makeWorldPos(0x5a4a0101, 18, 15, 4.0),
    });
    const preview = vi
      .fn()
      .mockResolvedValueOnce({
        kind: "raycast",
        results: [{ hit: true }, { hit: true }],
      })
      .mockResolvedValueOnce({
        kind: "raycast",
        results: [{ hit: false }],
      });
    const ctx = makeTaskContext({ client: { preview } });

    const losMap = await checkTargetsLineOfSight(ctx, [rampMob, flatBlockedMob], selfPos);
    expect(losMap.get(888)).toBe(true);
    expect(losMap.get(889)).toBe(false);
    expect(preview).toHaveBeenCalledTimes(2);
    const secondCall = preview.mock.calls[1]?.[0];
    expect(secondCall?.kind).toBe("raycast");
    expect(secondCall?.rays).toHaveLength(1);
    expect(secondCall?.rays[0]?.from?.coords.z).toBeCloseTo(5.55, 2);
    expect(secondCall?.rays[0]?.to?.coords.z).toBeCloseTo(1.95, 2);
  });
});

describe("computeAttackerCentroid", () => {
  it("averages same-cell attacker XY coordinates and ignores other cells", () => {
    const selfPos = makeWorldPos(0x027c0161, 10, 10, -6);
    const centroid = computeAttackerCentroid(selfPos, [
      makeEntity({ guid: 1, name: "Olthoi A", position: makeWorldPos(0x027c0161, 14, 12, -6) }),
      makeEntity({ guid: 2, name: "Olthoi B", position: makeWorldPos(0x027c0161, 18, 16, -6) }),
      makeEntity({ guid: 3, name: "Other Cell", position: makeWorldPos(0x027c015c, 99, 99, -6) }),
    ]);
    expect(centroid).toEqual({ x: 16, y: 14 });
  });

  it("returns null when no attackers share the player's cell", () => {
    const selfPos = makeWorldPos(0x027c0161, 10, 10, -6);
    expect(
      computeAttackerCentroid(selfPos, [
        makeEntity({ guid: 3, name: "Other Cell", position: makeWorldPos(0x027c015c, 20, 20, -6) }),
      ]),
    ).toBeNull();
  });
});

describe("evaluateMeleeCornerRays", () => {
  it("detects a pinned orthogonal corner (E+N) and faces outward (SW)", () => {
    // [E, NE, N, NW, W, SW, S, SE]
    const corner = evaluateMeleeCornerRays([1.1, 1.4, 1.2, null, null, null, null, null]);
    expect(corner?.pinned).toBe(true);
    expect(corner?.faceAngleRad).toBeCloseTo((5 * Math.PI) / 4, 4);
    expect(corner?.backAngleRad).toBeCloseTo(Math.PI / 4, 4);
  });

  it("rejects a flat wall with open flanks (never mistakes a flat wall for a corner)", () => {
    const flatWall = evaluateMeleeCornerRays([1.0, null, null, null, null, null, null, null]);
    expect(flatWall).toBeNull();
  });

  it("detects a 45-degree rotated corner (NE+NW) and backs into it facing South", () => {
    const corner = evaluateMeleeCornerRays([null, 3.2, 2.4, 3.0, null, null, null, null]);
    expect(corner?.pinned).toBe(false);
    expect(corner?.backAngleRad).toBeCloseTo(Math.PI / 2, 4);
    expect(corner?.faceAngleRad).toBeCloseTo((3 * Math.PI) / 2, 4);
  });

  it("rejects a narrow corridor where opposite walls leave no open room", () => {
    const corridor = evaluateMeleeCornerRays([1.0, 1.2, 1.0, 1.2, 1.0, 1.2, 1.0, 1.2]);
    expect(corridor).toBeNull();
  });

  it("rejects distant room walls beyond MELEE_CORNER_MAX_WALL_DIST_M", () => {
    const far = MELEE_CORNER_MAX_WALL_DIST_M + 1.5;
    expect(evaluateMeleeCornerRays([far, far, far, null, null, null, null, null])).toBeNull();
  });

  it("prefers a corner away from the attacker direction", () => {
    // NE corner slightly closer (5m, 5m) but SW is directly away from NE attackers.
    const evalRes = evaluateMeleeCornerRays(
      [5.0, 6.0, 5.0, null, 6.0, 7.0, 6.0, null],
      (5 * Math.PI) / 4,
    );
    expect(evalRes?.pinned).toBe(false);
    expect(evalRes?.backAngleRad).toBeCloseTo((5 * Math.PI) / 4, 4);
    expect(evalRes?.faceAngleRad).toBeCloseTo(Math.PI / 4, 4);
  });

  it("does not interrupt an active/charging indoor melee attack with a corner-back pulse", async () => {
    const mob1 = makeEntity({
      guid: 951,
      name: "Tumerok Major",
      distanceToSelf: 1.8,
      isTargetingSelf: true,
      position: makeWorldPos(0x57770269, 12, 10, 0),
    });
    const mob2 = makeEntity({
      guid: 952,
      name: "Tumerok Lieutenant",
      distanceToSelf: 2.2,
      isTargetingSelf: true,
      position: makeWorldPos(0x57770269, 10, 12, 0),
    });
    const runScenario = async (
      combatStateName: "idle" | "charging",
    ): Promise<LiveApiSchemas["ApiCommand"][]> => {
      const sent: LiveApiSchemas["ApiCommand"][] = [];
      let ticks = 0;
      const ctx = makeTaskContext({
        client: {
          getSelf: vi.fn(async () =>
            makeSelfView({
              combatMode: "melee",
              busy: null,
              position: makeWorldPos(0x57770269, 10, 10, 0),
            }),
          ),
          getEquipment: vi.fn(async () => ({ items: [] })),
          getSelection: vi.fn(async () => ({ guid: mob1.guid })),
          getCombat: vi.fn(async () => ({
            state: combatStateName,
            target: mob1.guid,
            recentAttackers: [mob1.guid, mob2.guid],
          })),
          getEntities: vi.fn(async () => {
            ticks++;
            if (ticks >= 2) {
              return [
                { ...mob1, isDead: true },
                { ...mob2, isDead: true },
              ];
            }
            return [mob1, mob2];
          }),
          getEntityDetail: vi.fn(async () => null),
          getSelfSheet: vi.fn(async () => ({ skills: [] })),
          getWorldCells: vi.fn(async () => null),
          getInventory: vi.fn(async () => ({
            openWorldContainer: null,
            projectileSupply: { kind: "not-applicable" },
            containers: [],
          })),
          getSpells: vi.fn(async () => []),
          preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
            if (req.kind === "raycast") {
              // Open NE/N/NW corner to back into (`[E, NE, N, NW, W, SW, S, SE]`).
              const dists = [3.2, 2.4, 3.0, null, null, null, null, null];
              return {
                kind: "raycast" as const,
                results: req.rays.map((_, i) => ({
                  hit: dists[i] !== null,
                  distance: dists[i],
                  position: null,
                  normal: null,
                })),
              };
            }
            return { kind: "raycast" as const, results: [] };
          }),
          command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
            sent.push(cmd);
            return { accepted: true, outcome: null };
          }),
        },
      });
      vi.spyOn(ctx, "sleep").mockResolvedValue();
      await engageCombat(ctx, { explicitMode: "melee", maxKills: 2, disableLoadoutSwap: true });
      return sent;
    };

    const chargingCmds = await runScenario("charging");
    expect(chargingCmds.some((c) => c.kind === "drive-pulse")).toBe(false);
    expect(chargingCmds.some((c) => c.kind === "snap-facing")).toBe(false);

    const idleCmds = await runScenario("idle");
    expect(idleCmds.some((c) => c.kind === "drive-pulse")).toBe(true);
    expect(idleCmds.some((c) => c.kind === "snap-facing")).toBe(true);
  });
});
