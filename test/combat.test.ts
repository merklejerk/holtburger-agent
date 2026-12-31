import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  ACTION_CANCELLED_FAILED_MIN_COUNT,
  ACTION_CANCELLED_STALL_COUNT,
  CASTER_THREAT_MEMORY_MS,
  computeAmmoDelta,
  countMissileEnvironmentHits,
  DEFAULT_FLEE_ATTACKER_THRESHOLD,
  ENGAGED_LOS_MISS_STREAK_LIMIT,
  engageCombat,
  extractEntityLevel,
  findLatestOutOfAmmoTs,
  findLatestSummonFailTs,
  findLatestSummonRejectEvent,
  hasSelfDeathEvent,
  inferCombatStyle,
  isStickyEngagedTarget,
  LOW_HP_LOS_MISS_STREAK_LIMIT,
  MISSILE_ENV_HIT_ABORT_THRESHOLD,
  MISSILE_ENV_HIT_REPOSITION_THRESHOLD,
  OUTLEVELED_LEVEL_GAP,
  OVERWHELMED_HP_THRESHOLD,
  readCarriedAmmoCount,
  recordObservedCasterThreat,
  reduceCombatActionCancelledStreak,
  resolveCombatTactic,
  selectOffensiveSpell,
  shouldCastVulnAfterOpeningHit,
  shouldFleeCombat,
  shouldStrafeRangedTarget,
  updateMissileMissStreak,
  VULN_MIN_HP_FRACTION,
} from "../src/sdk/combat.js";
import {
  buildCurvedOrbitArc,
  chooseClearStrafeDirection,
  collectIndoorSafeCandidates,
  computeAttackerCentroid,
  evaluateMeleeCornerRays,
  findLoSCoverDestination,
  isFacingTarget,
  KITE_ANCHOR_SOFT_LEASH_M,
  MELEE_CORNER_MAX_WALL_DIST_M,
  UNAGGROED_ADD_BUFFER_M,
} from "../src/sdk/combat-positioning.js";
import {
  assessNearbyThreats,
  checkTargetsLineOfSight,
  classifyThreatHostiles,
  hasSameFloorHostile,
  rankHostileCandidates,
} from "../src/sdk/combat-threats.js";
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

  it("scans beyond default maxRange when given an explicit targetGuid spotted at PVS range", async () => {
    const requestedMaxDistances: number[] = [];
    const farBoss = makeEntity({
      guid: 0x813b3fca,
      name: "Master Alizari",
      category: "monster",
      isHostile: true,
      distanceToSelf: 55,
      position: makeWorldPos(0x00400117, 55, 0, 0),
    });
    let calls = 0;
    const { ctx } = makeMagicCombatContext({
      getEntities: async () => {
        calls++;
        return calls <= 2 ? [farBoss] : [];
      },
      raycastResults: [{ hit: false, distance: 55 }],
    });
    const origGetEntities = ctx.client.getEntities;
    ctx.client.getEntities = vi.fn(async (opts, signal) => {
      if (typeof opts?.maxDistance === "number") {
        requestedMaxDistances.push(opts.maxDistance);
      }
      return origGetEntities(opts, signal);
    });

    const res = await engageCombat(ctx, {
      targetGuid: farBoss.guid,
      singleOnly: true,
      tactic: "stand",
      maxRange: 30,
    });
    expect(requestedMaxDistances.some((d) => d >= 55)).toBe(true);
    expect(res.lastTargetGuid).toBe(farBoss.guid);
    expect(res.kills).toBe(1);
    expect(res.reason).toBe("single-done");
  });

  it("emits Engaged beat on tick 1 and retains an explicit targetGuid across a brief LoS dip", async () => {
    const boss = makeEntity({
      guid: 0x81ad81f8,
      name: "Northern Overseer",
      category: "monster",
      isHostile: true,
      isTargetingSelf: true,
      healthFraction: 0.9,
      distanceToSelf: 10,
      position: makeWorldPos(0x0004031d, 10, 0, 0),
    });
    const hps = [0.9, 0.6, 0.3];
    const beats: string[] = [];
    let tick = 0;
    const { ctx } = makeMagicCombatContext({
      getEntities: async () => {
        tick++;
        const hp = hps[tick - 1];
        return hp !== undefined ? [{ ...boss, healthFraction: hp }] : [];
      },
      // Tick 1 clear, Tick 2 brief LoS dip (e.g. pillar clip), Tick 3 clear again.
      raycastResults: [{ hit: false, distance: 10 }],
    });
    let rayCall = 0;
    ctx.client.preview = vi.fn(async (spec) => {
      if (spec.kind === "raycast") {
        rayCall++;
        const blocked = rayCall === 2;
        return {
          kind: "raycast" as const,
          results: spec.rays.map(() => ({ hit: blocked, distance: blocked ? 4 : 10 })),
        };
      }
      return {
        kind: "path" as const,
        reachable: false,
        reachedGoal: false,
        totalDistance: 0,
        failureReason: "goal-unreachable" as const,
        waypoints: [],
      };
    });
    ctx.beat = (_cat, msg) => {
      beats.push(msg);
    };

    const res = await engageCombat(ctx, {
      targetGuid: boss.guid,
      singleOnly: true,
      tactic: "stand",
      maxRange: 30,
      disableLoadoutSwap: true,
      disableSummon: true,
    });
    expect(res).toMatchObject({ kills: 1, reason: "single-done" });
    expect(beats.some((b) => /Engaged Northern Overseer/i.test(b))).toBe(true);
  });

  it("returns reason 'obstructed' (not 'cleared') when a sole explicit targetGuid is alive but suppressed by env hits", async () => {
    const boss = makeEntity({
      guid: 0x81ad81f8,
      name: "Northern Overseer",
      category: "monster",
      isHostile: true,
      isTargetingSelf: true,
      healthFraction: 0.85,
      distanceToSelf: 12,
      position: makeWorldPos(0x0004031d, 12, 0, 0),
    });
    const envHitEvents = Array.from({ length: MISSILE_ENV_HIT_ABORT_THRESHOLD }, (_, i) => ({
      seq: i + 1,
      timestampMs: Date.now() + 100 + i,
      topic: "chat" as const,
      event: {
        kind: "chat" as const,
        channel: "system",
        speaker: null,
        message: "Your missile attack hit the environment.",
      },
    }));
    const beats: string[] = [];
    const { ctx } = makeMagicCombatContext({
      getEntities: async () => [boss],
      raycastResults: [{ hit: false, distance: 12 }],
    });
    ctx.client.getEvents = vi
      .fn()
      .mockResolvedValueOnce({ events: [], nextSeq: 1 })
      .mockResolvedValue({ events: envHitEvents, nextSeq: envHitEvents.length + 1 });
    ctx.client.preview = vi.fn(async (spec) => {
      if (spec.kind === "raycast") {
        // Force vertical/corridor block so reposition returns false and triggers abort threshold.
        return {
          kind: "raycast" as const,
          results: spec.rays.map(() => ({ hit: true, distance: 1 })),
        };
      }
      return {
        kind: "path" as const,
        reachable: false,
        reachedGoal: false,
        totalDistance: 0,
        failureReason: "goal-unreachable" as const,
        waypoints: [],
      };
    });
    ctx.beat = (_cat, msg) => {
      beats.push(msg);
    };

    const res = await engageCombat(ctx, {
      explicitMode: "missile",
      targetGuid: boss.guid,
      singleOnly: true,
      tactic: "kite",
      maxRange: 30,
      disableLoadoutSwap: true,
      disableSummon: true,
    });
    expect(res.kills).toBe(0);
    expect(res.reason).toBe("obstructed");
    expect(res.lastTargetGuid).toBe(boss.guid);
    expect(beats.some((b) => /still alive but obstructed\/unreachable/i.test(b))).toBe(true);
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

  it("extracts entity levels from inspection, raw ints, or creatureProfile", () => {
    const base = makeEntity({
      guid: 4001,
      name: "Mosswart Cynic",
    }) as unknown as LiveApiSchemas["EntityDetail"];
    expect(extractEntityLevel(null)).toBeNull();
    expect(
      extractEntityLevel({ ...base, inspection: null, properties: null, creatureProfile: null }),
    ).toBeNull();
    expect(
      extractEntityLevel({
        ...base,
        inspection: {
          guid: 4001,
          kind: "creature",
          name: "Mosswart Cynic",
          level: 240,
          details: {},
        },
      }),
    ).toBe(240);
    expect(
      extractEntityLevel({
        ...base,
        inspection: null,
        properties: {
          ints: { Level: 180 },
          int64s: {},
          floats: {},
          bools: {},
          strings: {},
          dids: {},
          iids: {},
        },
      }),
    ).toBe(180);
    expect(
      extractEntityLevel({
        ...base,
        inspection: null,
        properties: null,
        creatureProfile: { level: 95 },
      }),
    ).toBe(95);
    expect(
      extractEntityLevel({
        ...base,
        inspection: { guid: 4001, kind: "creature", name: "Mosswart Cynic", level: 0, details: {} },
      }),
    ).toBeNull();
  });

  it("bails with outleveled only when known target level exceeds selfLevel by OUTLEVELED_LEVEL_GAP", () => {
    const healthySelf = { health: 215, healthMax: 215, stamina: 240, staminaMax: 240 };
    const selfLevel = 52;
    // Extreme seasonal spawn (Lv 240 vs Lv 52) -> outleveled immediately even at full HP.
    expect(
      shouldFleeCombat(healthySelf, 1, true, DEFAULT_FLEE_ATTACKER_THRESHOLD, {
        selfLevel,
        targetLevel: 240,
      }),
    ).toBe("outleveled");
    // Exact boundary -> outleveled.
    expect(
      shouldFleeCombat(healthySelf, 1, true, DEFAULT_FLEE_ATTACKER_THRESHOLD, {
        selfLevel,
        targetLevel: selfLevel + OUTLEVELED_LEVEL_GAP,
      }),
    ).toBe("outleveled");
    // Below boundary (normal buffed quests like Lv 52 vs Lv 100 Olthoi) -> stay and fight.
    expect(
      shouldFleeCombat(healthySelf, 1, true, DEFAULT_FLEE_ATTACKER_THRESHOLD, {
        selfLevel,
        targetLevel: 100,
      }),
    ).toBeNull();
    expect(
      shouldFleeCombat(healthySelf, 1, true, DEFAULT_FLEE_ATTACKER_THRESHOLD, {
        selfLevel,
        targetLevel: selfLevel + OUTLEVELED_LEVEL_GAP - 1,
      }),
    ).toBeNull();
    // Missing level from appraisal RNG -> stay and rely on attacker/burst detectors.
    expect(
      shouldFleeCombat(healthySelf, 1, true, DEFAULT_FLEE_ATTACKER_THRESHOLD, {
        selfLevel,
        targetLevel: null,
      }),
    ).toBeNull();
    expect(
      shouldFleeCombat(healthySelf, 1, true, DEFAULT_FLEE_ATTACKER_THRESHOLD, {
        selfLevel: null,
        targetLevel: 240,
      }),
    ).toBeNull();
  });

  it("engageCombat appraises once per target and flees immediately on extreme level gap", async () => {
    const mob = makeEntity({
      guid: 9601,
      wcid: 99999,
      name: "Mosswart Cynic",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 10,
      position: makeWorldPos(0xc95b001e, 10, 10, 0),
    });
    const appraiseEntityProperties = vi.fn(async () => ({
      ...mob,
      inspection: { guid: mob.guid, kind: "creature", name: mob.name, level: 240, details: {} },
      properties: null,
      creatureProfile: null,
    }));
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "missile",
            position: makeWorldPos(0xc95b001e, 0, 10, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelection: vi.fn(async () => ({ guid: mob.guid })),
        getCombat: vi.fn(async () => ({
          state: "idle",
          target: mob.guid,
          recentAttackers: [mob.guid],
        })),
        getEntities: vi.fn(async () => [mob]),
        getEntityDetail: vi.fn(async () => null),
        appraiseEntityProperties,
        getSelfSheet: vi.fn(async () => ({ level: { level: 52 }, skills: [] })),
        getWorldCells: vi.fn(async () => null),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [],
        })),
        getSpells: vi.fn(async () => []),
        preview: vi.fn(async () => ({ kind: "raycast" as const, results: [] })),
        command: vi.fn(async () => ({ accepted: true, outcome: null })),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "missile",
      fleeOnOverwhelmed: true,
      disableLoadoutSwap: true,
      disableSummon: true,
    });
    expect(res.reason).toBe("flee-needed");
    expect(res.fleeReason).toBe("outleveled");
    expect(appraiseEntityProperties).toHaveBeenCalledTimes(1);
  });

  it("engageCombat caches null target level so RNG appraisal misses are not spammed", async () => {
    const mob = makeEntity({
      guid: 9602,
      wcid: 99998,
      name: "Mystery Event Mob",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 10,
      position: makeWorldPos(0xc95b001e, 10, 10, 0),
    });
    let ticks = 0;
    const appraiseEntityProperties = vi.fn(async () => ({
      ...mob,
      inspection: { guid: mob.guid, kind: "creature", name: mob.name, level: null, details: {} },
      properties: { ints: { CreatureType: 1 } },
      creatureProfile: null,
    }));
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "melee",
            position: makeWorldPos(0xc95b001e, 0, 10, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelection: vi.fn(async () => ({ guid: mob.guid })),
        getCombat: vi.fn(async () => ({
          state: "idle",
          target: mob.guid,
          recentAttackers: [mob.guid],
        })),
        getEntities: vi.fn(async () => {
          ticks++;
          if (ticks >= 4) return [{ ...mob, isDead: true }];
          return [mob];
        }),
        getEntityDetail: vi.fn(async () => null),
        appraiseEntityProperties,
        getSelfSheet: vi.fn(async () => ({ level: { level: 52 }, skills: [] })),
        getWorldCells: vi.fn(async () => null),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [],
        })),
        getSpells: vi.fn(async () => []),
        preview: vi.fn(async () => ({ kind: "raycast" as const, results: [] })),
        command: vi.fn(async () => ({ accepted: true, outcome: null })),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "melee",
      fleeOnOverwhelmed: true,
      disableLoadoutSwap: true,
      disableSummon: true,
    });
    expect(res.reason).toBe("cleared");
    expect(appraiseEntityProperties).toHaveBeenCalledTimes(1);
  });
});

describe("melee-vs-caster auto-strafe gate", () => {
  const makeFeedbackEnvelope = (
    timestampMs: number,
    detail: Extract<
      LiveApiSchemas["ApiEventEnvelope"]["event"],
      { kind: "combat-feedback" }
    >["detail"],
  ): LiveApiSchemas["ApiEventEnvelope"] => ({
    seq: timestampMs,
    timestampMs,
    topic: "combat",
    event: { kind: "combat-feedback", detail },
  });

  it("records caster keys from self-resisted spells and incoming spell damage only", () => {
    const witch = makeEntity({ guid: 1, wcid: 5001, name: "Mosswart Mire-Witch" });
    const cynic = makeEntity({ guid: 2, wcid: 5002, name: "Mosswart Cynic" });
    const shortName = makeEntity({ guid: 3, wcid: 5003, name: "Mosswart" });

    const res = recordObservedCasterThreat(
      [
        makeFeedbackEnvelope(1_000, {
          kind: "spell-resisted",
          message: "You resist the spell cast by Mosswart Mire-Witch",
          selfResisted: true,
        }),
        makeFeedbackEnvelope(1_100, {
          kind: "spell-resisted",
          message: "Mosswart resists your spell",
          selfResisted: false,
        }),
        makeFeedbackEnvelope(1_200, {
          kind: "spell-damage",
          amount: 52,
          criticalHit: false,
          message: "Mosswart Cynic chills you for 52 points with Incantation of Frost Bolt.",
        }),
        makeFeedbackEnvelope(1_300, {
          kind: "spell-damage",
          amount: 90,
          criticalHit: false,
          message: "You burn Mosswart for 90 points with Flame Bolt.",
        }),
        makeFeedbackEnvelope(900, {
          kind: "spell-damage",
          amount: 40,
          criticalHit: false,
          message: "Mosswart hits you for 40 points with Frost Bolt.",
        }),
      ],
      1_000,
      [shortName, witch, cynic],
      0,
    );

    expect(res.matchedCasterKeys).toEqual(["wcid:5001", "wcid:5002"]);
    expect(res.lastIncomingSpellAt).toBe(1_200);
  });

  it("gates missile strafing behind explicit kite, observed casters, or recent spell memory", () => {
    const meleeMob = makeEntity({ guid: 10, wcid: 6001, name: "Olthoi Eviscerator" });
    const casterMob = makeEntity({ guid: 11, wcid: 6002, name: "Mosswart Mire-Witch" });
    const observed = new Set(["wcid:6002"]);
    const now = 50_000;

    expect(
      shouldStrafeRangedTarget("missile", "kite", meleeMob, [meleeMob], new Set(), 0, now),
    ).toBe(true);
    expect(
      shouldStrafeRangedTarget("missile", "stand", casterMob, [casterMob], observed, now, now),
    ).toBe(false);
    expect(
      shouldStrafeRangedTarget("melee", "auto", casterMob, [casterMob], observed, now, now),
    ).toBe(false);
    expect(shouldStrafeRangedTarget("magic", "auto", meleeMob, [meleeMob], new Set(), 0, now)).toBe(
      false,
    );
    expect(
      shouldStrafeRangedTarget("magic", "auto", casterMob, [casterMob], observed, 0, now),
    ).toBe(true);
    expect(
      shouldStrafeRangedTarget("missile", "auto", meleeMob, [meleeMob], new Set(), 0, now),
    ).toBe(false);
    expect(
      shouldStrafeRangedTarget("missile", "auto", casterMob, [casterMob], observed, 0, now),
    ).toBe(true);
    expect(
      shouldStrafeRangedTarget(
        "missile",
        "auto",
        meleeMob,
        [meleeMob, casterMob],
        observed,
        0,
        now,
      ),
    ).toBe(true);
    expect(
      shouldStrafeRangedTarget(
        "missile",
        "auto",
        meleeMob,
        [meleeMob],
        new Set(),
        now - CASTER_THREAT_MEMORY_MS + 1,
        now,
      ),
    ).toBe(true);
    expect(
      shouldStrafeRangedTarget(
        "missile",
        "auto",
        meleeMob,
        [meleeMob],
        new Set(),
        now - CASTER_THREAT_MEMORY_MS,
        now,
      ),
    ).toBe(false);
  });

  it("counts only recent system chat missile-environment hits", () => {
    const makeChat = (
      timestampMs: number,
      channel: string,
      message: string,
    ): LiveApiSchemas["ApiEventEnvelope"] => ({
      seq: timestampMs,
      timestampMs,
      topic: "chat",
      event: { kind: "chat", channel, speaker: null, message, chatTypeId: 0 },
    });

    const count = countMissileEnvironmentHits(
      [
        makeChat(900, "system", "Your missile attack hit the environment."),
        makeChat(1_000, "system", "Your missile attack hit the environment."),
        makeChat(1_100, "general", "Your missile attack hit the environment."),
        makeChat(1_200, "system", "Your missile attack hit the environment."),
      ],
      1_000,
      0,
    );
    expect(count).toBe(MISSILE_ENV_HIT_REPOSITION_THRESHOLD);
  });

  it("engageCombat only clears missile env-hit streak and emits nudge beat after a movement command fires", async () => {
    const mob = makeEntity({
      guid: 9701,
      wcid: 11111,
      name: "Copper Golem",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 10,
      position: makeWorldPos(0x5d47011f, 10, 10, 6),
    });
    const makeEnvHit = (seq: number, timestampMs: number): LiveApiSchemas["ApiEventEnvelope"] => ({
      seq,
      timestampMs,
      topic: "chat",
      event: {
        kind: "chat",
        channel: "system",
        speaker: null,
        message: "Your missile attack hit the environment.",
        chatTypeId: 0,
      },
    });
    let eventPoll = 0;
    const runScenario = async (tactic: "stand" | "kite") => {
      eventPoll = 0;
      const beats: string[] = [];
      const commands: LiveApiSchemas["ApiCommand"][] = [];
      const ctx = makeTaskContext({
        client: {
          getSelf: vi.fn(async () =>
            makeSelfView({
              combatMode: "missile",
              position: makeWorldPos(0x5d47011f, 0, 10, 6),
            }),
          ),
          getEquipment: vi.fn(async () => ({ items: [] })),
          getSelection: vi.fn(async () => ({ guid: mob.guid })),
          getCombat: vi.fn(async () => ({
            state: "idle",
            target: mob.guid,
            recentAttackers: [mob.guid],
          })),
          getEntities: vi.fn(async () => [mob]),
          getEntityDetail: vi.fn(async () => null),
          getSelfSheet: vi.fn(async () => ({ level: { level: 52 }, skills: [] })),
          getWorldCells: vi.fn(async () => ({ cells: [] })),
          getInventory: vi.fn(async () => ({
            openWorldContainer: null,
            projectileSupply: { kind: "not-applicable" },
            containers: [],
          })),
          getSpells: vi.fn(async () => []),
          getEvents: vi.fn(async () => {
            eventPoll++;
            if (eventPoll === 1) return { nextSeq: 10, events: [] };
            if (eventPoll === 2) {
              const t = Date.now();
              return {
                nextSeq: 12,
                events: [makeEnvHit(11, t + 10), makeEnvHit(12, t + 20)],
              };
            }
            return { nextSeq: 12, events: [] };
          }),
          preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) =>
            req.kind === "raycast"
              ? {
                  kind: "raycast" as const,
                  results: req.rays.map(() => ({ hit: false, distance: null })),
                }
              : { kind: "path" as const, reachable: false, waypoints: [] },
          ),
          command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
            commands.push(cmd);
            return { accepted: true, outcome: null };
          }),
        },
      });
      ctx.beat = (_cat, summary) => {
        beats.push(summary);
      };
      vi.spyOn(ctx, "sleep").mockResolvedValue();
      await engageCombat(ctx, {
        explicitMode: "missile",
        tactic,
        maxDurationMs: 600,
        disableLoadoutSwap: true,
        disableSummon: true,
      });
      return { beats, commands };
    };

    const standRes = await runScenario("stand");
    expect(standRes.commands.some((c) => c.kind === "drive-pulse")).toBe(false);
    expect(standRes.beats.some((b) => b.includes("nudging sideways"))).toBe(false);

    const kiteRes = await runScenario("kite");
    expect(kiteRes.commands.some((c) => c.kind === "drive-pulse")).toBe(true);
    expect(kiteRes.beats.some((b) => b.includes("nudging sideways"))).toBe(true);
  });

  it("checks horizontal missile facing accurately across same-cell and cross-block positions", () => {
    // Identity quaternion faces +Y.
    const selfPos = makeWorldPos(0x01550106, 10, 10, 0);
    expect(isFacingTarget(selfPos, makeWorldPos(0x01550106, 10, 20, 0))).toBe(true);
    expect(isFacingTarget(selfPos, makeWorldPos(0x01550106, 12, 20, 0))).toBe(true);
    expect(isFacingTarget(selfPos, makeWorldPos(0x01550106, 20, 10, 0))).toBe(false);
    expect(isFacingTarget(selfPos, makeWorldPos(0x01550106, 10, 0, 0))).toBe(false);
    // Cross-landblock outdoor shot forces snap-facing instead of comparing wrapped local coords.
    expect(
      isFacingTarget(makeWorldPos(0x977b0010, 10, 10, 0), makeWorldPos(0x977c0010, 10, 20, 0)),
    ).toBe(false);
  });

  it("classifies threats by LoS, recentAttackers, and active HP drop", async () => {
    const behindWall = makeEntity({
      guid: 101,
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 8,
      position: makeWorldPos(0x01550106, 8, 0, 0),
    });
    const visibleAttacker = makeEntity({
      guid: 102,
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 10,
      position: makeWorldPos(0x01550106, 0, 10, 0),
    });
    const recentBehindDoor = makeEntity({
      guid: 103,
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 7,
      position: makeWorldPos(0x01550106, -7, 0, 0),
    });
    const losMap = new Map<number, boolean>([
      [101, false],
      [102, true],
      [103, false],
    ]);

    // Default (combat/loot): walled-off un-hitting mob is dropped; recent attacker behind door stays.
    const combatView = classifyThreatHostiles([behindWall, visibleAttacker, recentBehindDoor], 0, {
      indoor: true,
      recentAttackers: new Set([103]),
      losMap,
    });
    expect(combatView.trackedAttackers.map((e) => e.guid)).toEqual([101, 102, 103]);
    expect(combatView.immediateAttackers.map((e) => e.guid)).toEqual([102, 103]);
    expect(combatView.visibleHostiles.map((e) => e.guid)).toEqual([102]);
    expect(combatView.isThreatened).toBe(true);

    // Flee exit mode: breaking LoS clears recentBehindDoor when HP is NOT dropping,
    // but an active unseen HP drop keeps isThreatened true.
    const escapedView = classifyThreatHostiles([behindWall, recentBehindDoor], 0, {
      indoor: true,
      recentAttackers: new Set([103]),
      losMap,
      includeRecentWithoutLos: false,
      hpDropping: false,
    });
    expect(escapedView.immediateAttackers).toEqual([]);
    expect(escapedView.visibleHostiles).toEqual([]);
    expect(escapedView.isThreatened).toBe(false);

    const drainView = classifyThreatHostiles([behindWall, recentBehindDoor], 0, {
      indoor: true,
      recentAttackers: new Set([103]),
      losMap,
      includeRecentWithoutLos: false,
      hpDropping: true,
    });
    expect(drainView.isThreatened).toBe(true);

    // Same-floor hasSameFloorHostile respects explicit false in losMap.
    expect(hasSameFloorHostile([behindWall], 0, { losMap })).toBe(false);
    expect(hasSameFloorHostile([visibleAttacker], 0, { losMap })).toBe(true);

    // assessNearbyThreats skips preview RPC when every candidate is already in existingLosMap.
    const preview = vi.fn(async () => ({ kind: "raycast" as const, results: [] }));
    const cached = await assessNearbyThreats(
      { preview },
      makeWorldPos(0x01550106, 0, 0, 0),
      [behindWall],
      { existingLosMap: losMap },
    );
    expect(preview).toHaveBeenCalledTimes(0);
    expect(cached.immediateAttackers).toEqual([]);
  });

  it("engageCombat suppresses a vertically obstructed missile target after repeated env-hits with no lateral escape", async () => {
    const mob = makeEntity({
      guid: 9702,
      wcid: 11112,
      name: "K'nath Di'vda",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 8,
      position: makeWorldPos(0x0164018f, 5, 5, 0),
    });
    const makeEnvHit = (seq: number, timestampMs: number): LiveApiSchemas["ApiEventEnvelope"] => ({
      seq,
      timestampMs,
      topic: "chat",
      event: {
        kind: "chat",
        channel: "system",
        speaker: null,
        message: "Your missile attack hit the environment.",
        chatTypeId: 0,
      },
    });
    let poll = 0;
    const beats: string[] = [];
    const commands: LiveApiSchemas["ApiCommand"][] = [];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "missile",
            position: makeWorldPos(0x0164018f, 0, 0, 6),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelection: vi.fn(async () => ({ guid: mob.guid })),
        getCombat: vi.fn(async () => ({
          state: "idle",
          target: mob.guid,
          recentAttackers: [mob.guid],
        })),
        getEntities: vi.fn(async () => [mob]),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => ({ level: { level: 55 }, skills: [] })),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [],
        })),
        getEnchantments: vi.fn(async () => ({ enchantments: [], cooldowns: [] })),
        getSpells: vi.fn(async () => []),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) =>
          req.kind === "raycast"
            ? {
                kind: "raycast" as const,
                results: req.rays.map(() => ({ hit: false, distance: null })),
              }
            : { kind: "path" as const, reachable: false, waypoints: [] },
        ),
        getEvents: vi.fn(async () => {
          poll += 1;
          const now = Date.now();
          if (poll === 1) return { nextSeq: 10, events: [] };
          if (poll === 2) {
            return {
              nextSeq: 12,
              events: Array.from({ length: MISSILE_ENV_HIT_ABORT_THRESHOLD }, (_, idx) =>
                makeEnvHit(10 + idx, now + idx),
              ),
            };
          }
          return { nextSeq: 12, events: [] };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          commands.push(cmd);
          return { accepted: true, settled: true, timedOut: false, latestEventSeq: 1 };
        }),
      },
    });
    ctx.beat = (_cat, msg) => {
      beats.push(msg);
    };
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "missile",
      tactic: "stand",
      maxDurationMs: 2_000,
      noProgressTimeoutMs: 10_000,
      disableLoadoutSwap: true,
      disableSummon: true,
    });
    expect(res.reason).toBe("cleared");
    expect(
      beats.some((b) => /Missile blocked by environment.*suppressing K'nath Di'vda/i.test(b)),
    ).toBe(true);
    expect(commands.some((c) => c.kind === "stop-combat")).toBe(true);
  });

  it("findLatestOutOfAmmoTs returns the latest system out-of-ammo chat timestamp >= sinceTs", () => {
    const makeChat = (
      timestampMs: number,
      channel: string,
      message: string,
    ): LiveApiSchemas["ApiEventEnvelope"] => ({
      seq: timestampMs,
      timestampMs,
      topic: "chat",
      event: { kind: "chat", channel, speaker: null, message, chatTypeId: 0 },
    });

    expect(
      findLatestOutOfAmmoTs(
        [
          makeChat(900, "system", "You are out of ammunition!"),
          makeChat(1_000, "system", "You are out of ammunition!"),
          makeChat(1_400, "general", "You are out of ammunition!"),
          makeChat(1_250, "system", "You are out of ammunition!"),
        ],
        1_000,
      ),
    ).toBe(1_250);
    expect(
      findLatestOutOfAmmoTs([makeChat(900, "system", "You are out of ammunition!")], 1_000),
    ).toBeNull();
  });

  it("engageCombat bypasses loadout recheck cache on out-of-ammo and swaps immediately", async () => {
    const mob = makeEntity({
      guid: 9801,
      wcid: 22222,
      name: "Viamontian Knight",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 10,
      position: makeWorldPos(0x00400165, 10, 10, 6),
    });
    const bow = { guid: 4001, name: "Composite Bow", slots: ["missile-weapon"] };
    let equippedAmmo = { guid: 4002, name: "Broadhead Arrow", slots: ["ammo"] };
    const packAmmo = {
      guid: 4003,
      wcid: 55002,
      name: "Armor Piercing Arrow",
      category: "ammo",
      slots: ["ammo"],
    };
    const beats: string[] = [];
    const commands: LiveApiSchemas["ApiCommand"][] = [];
    let poll = 0;

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "missile",
            position: makeWorldPos(0x00400165, 2, 10, 6),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [bow, equippedAmmo] })),
        getSelection: vi.fn(async () => ({ selected: mob.guid })),
        getCombat: vi.fn(async () => ({
          state: "idle",
          target: mob.guid,
          recentAttackers: [mob.guid],
        })),
        getEntities: vi.fn(async () => [mob]),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => ({ level: { level: 55 }, skills: [] })),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [{ guid: 100, items: [packAmmo] }],
        })),
        getEnchantments: vi.fn(async () => ({ enchantments: [], cooldowns: [] })),
        getSpells: vi.fn(async () => []),
        appraiseEntityProperties: vi.fn(async () => null),
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [{ hit: false, distance: null }],
        })),
        getEvents: vi.fn(async () => {
          poll += 1;
          const now = Date.now();
          if (poll === 1) return { nextSeq: 10, events: [] };
          if (poll === 3) {
            return {
              nextSeq: 11,
              events: [
                {
                  seq: 10,
                  timestampMs: now,
                  topic: "chat",
                  event: {
                    kind: "chat",
                    channel: "system",
                    speaker: null,
                    message: "You are out of ammunition!",
                    chatTypeId: 0,
                  },
                },
              ],
            };
          }
          return { nextSeq: 11, events: [] };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          commands.push(cmd);
          if (cmd.kind === "inventory" && cmd.target.kind === "equip-preferred") {
            equippedAmmo = { guid: packAmmo.guid, name: packAmmo.name, slots: ["ammo"] };
          }
          return { accepted: true, settled: true, timedOut: false, latestEventSeq: 1 };
        }),
      },
    });
    ctx.beat = (_cat, msg) => {
      beats.push(msg);
    };
    ctx.state.set("character", "loadout", {
      schemaVersion: 1,
      weapons: [],
      ammo: [
        {
          wcid: 55001,
          name: "Broadhead Arrow",
          damageTypes: ["pierce"],
          ammoType: 1,
          preferred: true,
        },
        { wcid: 55002, name: "Armor Piercing Arrow", damageTypes: ["pierce"], ammoType: 1 },
      ],
      shield: null,
      summons: [],
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    await engageCombat(ctx, {
      explicitMode: "missile",
      tactic: "stand",
      maxDurationMs: 1_500,
      noProgressTimeoutMs: 10_000,
      disableSummon: true,
    });

    expect(
      commands.some(
        (c) =>
          c.kind === "inventory" && c.target.kind === "equip-preferred" && c.item === packAmmo.guid,
      ),
    ).toBe(true);
    expect(beats.some((b) => /Loadout swap: Armor Piercing Arrow/i.test(b))).toBe(true);
  });

  it("engageCombat emits a one-time beat when out of ammo with no replacement stack", async () => {
    const mob = makeEntity({
      guid: 9802,
      wcid: 22223,
      name: "Viamontian Knight",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 10,
      position: makeWorldPos(0x00400165, 10, 10, 6),
    });
    const bow = { guid: 4101, name: "Composite Bow", slots: ["missile-weapon"] };
    const equippedAmmo = { guid: 4102, name: "Broadhead Arrow", slots: ["ammo"] };
    const beats: string[] = [];
    let poll = 0;

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "missile",
            position: makeWorldPos(0x00400165, 2, 10, 6),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [bow, equippedAmmo] })),
        getSelection: vi.fn(async () => ({ selected: mob.guid })),
        getCombat: vi.fn(async () => ({
          state: "idle",
          target: mob.guid,
          recentAttackers: [mob.guid],
        })),
        getEntities: vi.fn(async () => [mob]),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => ({ level: { level: 55 }, skills: [] })),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getInventory: vi.fn(async () => ({ openWorldContainer: null, containers: [] })),
        getEnchantments: vi.fn(async () => ({ enchantments: [], cooldowns: [] })),
        getSpells: vi.fn(async () => []),
        appraiseEntityProperties: vi.fn(async () => null),
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [{ hit: false, distance: null }],
        })),
        getEvents: vi.fn(async () => {
          poll += 1;
          if (poll === 1) return { nextSeq: 10, events: [] };
          if (poll === 2) {
            return {
              nextSeq: 11,
              events: [
                {
                  seq: 10,
                  timestampMs: Date.now(),
                  topic: "chat",
                  event: {
                    kind: "chat",
                    channel: "system",
                    speaker: null,
                    message: "You are out of ammunition!",
                    chatTypeId: 0,
                  },
                },
              ],
            };
          }
          return { nextSeq: 11, events: [] };
        }),
        command: vi.fn(async () => ({
          accepted: true,
          settled: true,
          timedOut: false,
          latestEventSeq: 1,
        })),
      },
    });
    ctx.beat = (_cat, msg) => {
      beats.push(msg);
    };
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    await engageCombat(ctx, {
      explicitMode: "missile",
      tactic: "stand",
      maxDurationMs: 1_000,
      noProgressTimeoutMs: 10_000,
      disableSummon: true,
    });

    const outBeats = beats.filter((b) => /Out of ammunition with no replacement ammo/i.test(b));
    expect(outBeats).toHaveLength(1);
  });

  it("engageCombat reports reflexInterrupts when a fight stalls after survival reflex heals", async () => {
    const mob = makeEntity({
      guid: 9803,
      wcid: 22224,
      name: "Viamontian Knight",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 1.8,
      healthFraction: 0.16,
      position: makeWorldPos(0x00400165, 3, 10, 6),
    });
    const bow = { guid: 4201, name: "Composite Bow", slots: ["missile-weapon"] };
    const kit = { guid: 4202, name: "Treated Healing Kit", category: "healing_kit" };
    const beats: string[] = [];
    let nowMs = 100_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    let healed = false;

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "missile",
            health: healed ? 190 : 110,
            healthMax: 219,
            stamina: 200,
            staminaMax: 280,
            position: makeWorldPos(0x00400165, 2, 10, 6),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [bow] })),
        getSelection: vi.fn(async () => ({ selected: mob.guid })),
        getCombat: vi.fn(async () => ({
          state: "idle",
          target: mob.guid,
          recentAttackers: [mob.guid],
        })),
        getEntities: vi.fn(async () => [mob]),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => ({ level: { level: 55 }, skills: [] })),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [{ guid: 100, items: [kit] }],
        })),
        getEnchantments: vi.fn(async () => ({ enchantments: [], cooldowns: [] })),
        getSpells: vi.fn(async () => []),
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [{ hit: false, distance: null }],
        })),
        getEvents: vi.fn(async () => ({ nextSeq: 1, events: [] })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "use-item") {
            healed = true;
            nowMs += 1_000;
            return {
              accepted: true,
              settled: true,
              timedOut: false,
              latestEventSeq: 1,
              outcome: {
                kind: "item-use",
                messages: [
                  "You heal yourself for 80 Health points. Your Treated Healing Kit has 3 uses left.",
                ],
                removedItems: [],
                completion: { kind: "completed" },
              },
            };
          }
          return { accepted: true, settled: true, timedOut: false, latestEventSeq: 1 };
        }),
      },
    });
    ctx.beat = (_cat, msg) => {
      beats.push(msg);
    };
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      nowMs += 500;
    });

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "missile",
        tactic: "stand",
        maxDurationMs: 20_000,
        noProgressTimeoutMs: 5_000,
        disableLoadoutSwap: true,
        disableSummon: true,
      });
      expect(res.reason).toBe("stalled");
      expect(res.stallDetails?.reflexInterrupts).toBe(1);
      expect(beats.some((b) => /Combat stalled .*reflex x1\)/i.test(b))).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe("findLatestSummonFailTs & updateMissileMissStreak", () => {
  it("detects async ACE 'Couldn't spawn' system notices after sinceTs", () => {
    const events: LiveApiSchemas["ApiEventEnvelope"][] = [
      {
        seq: 1,
        timestampMs: 1_000,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "system",
          speaker: null,
          message: "Couldn't spawn Clank Hill's Spectre",
        },
      },
      {
        seq: 2,
        timestampMs: 2_500,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "system",
          speaker: null,
          message: "Couldn't spawn Clank Hill's Spectre",
        },
      },
    ];
    expect(findLatestSummonFailTs(events, 2_000)).toBe(2_500);
    expect(findLatestSummonFailTs(events, 3_000)).toBeNull();
  });

  it("detects async summoning mastery rejection notices and ignores unrelated chat", () => {
    const events: LiveApiSchemas["ApiEventEnvelope"][] = [
      {
        seq: 1,
        timestampMs: 1_500,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "system",
          speaker: null,
          message: "You cannot use this door.",
        },
      },
      {
        seq: 2,
        timestampMs: 2_200,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "system",
          speaker: null,
          message: "You must be a Primalist to use the Lightning Wisp Essence (50)",
        },
      },
    ];
    expect(findLatestSummonRejectEvent(events, 1_000)).toEqual({
      timestampMs: 2_200,
      message: "You must be a Primalist to use the Lightning Wisp Essence (50)",
    });
    expect(findLatestSummonRejectEvent(events, 2_500)).toBeNull();
  });

  it("tracks consecutive evasion-attacker misses and resets on hit for the active target", () => {
    const events: LiveApiSchemas["ApiEventEnvelope"][] = [
      {
        seq: 1,
        timestampMs: 1_100,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "evasion-attacker", defenderName: "Viamontian Knight" },
        },
      },
      {
        seq: 2,
        timestampMs: 1_200,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "evasion-attacker", defenderName: "Other Mob" },
        },
      },
      {
        seq: 3,
        timestampMs: 1_300,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "evasion-attacker", defenderName: "Viamontian Knight" },
        },
      },
    ];
    const r1 = updateMissileMissStreak(events, 1_000, "Viamontian Knight", 0);
    expect(r1).toEqual({ streak: 2, latestTs: 1_300 });

    const hitEvents: LiveApiSchemas["ApiEventEnvelope"][] = [
      {
        seq: 4,
        timestampMs: 1_500,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "attacker-notification",
            defenderName: "Viamontian Knight",
            damage: 24,
            damageType: "pierce",
            criticalHit: true,
            healthPercent: 0.4,
          },
        },
      },
    ];
    const r2 = updateMissileMissStreak(hitEvents, r1.latestTs, "Viamontian Knight", r1.streak);
    expect(r2).toEqual({ streak: 0, latestTs: 1_500 });
  });

  it("hasSelfDeathEvent detects victim-notification and self player-killed only after sinceTs", () => {
    const selfGuid = 0x80001234;
    const otherGuid = 0x80005678;
    const makeDeath = (
      timestampMs: number,
      detail: LiveApiSchemas["CombatFeedbackDetail"],
    ): LiveApiSchemas["ApiEventEnvelope"] => ({
      seq: 1,
      timestampMs,
      topic: "combat",
      event: { kind: "combat-feedback", detail },
    });

    expect(
      hasSelfDeathEvent(
        [
          makeDeath(900, { kind: "victim-notification", deathMessage: "old death" }),
          makeDeath(1_100, {
            kind: "player-killed",
            killerId: 1,
            victimId: otherGuid,
            deathMessage: "other player died",
          }),
        ],
        1_000,
        selfGuid,
      ),
    ).toBe(false);
    expect(
      hasSelfDeathEvent(
        [
          makeDeath(1_050, {
            kind: "victim-notification",
            deathMessage: "You are utterly destroyed!",
          }),
        ],
        1_000,
        selfGuid,
      ),
    ).toBe(true);
    expect(
      hasSelfDeathEvent(
        [
          makeDeath(1_050, {
            kind: "player-killed",
            killerId: 1,
            victimId: selfGuid,
            deathMessage: "slain",
          }),
        ],
        1_000,
        selfGuid,
      ),
    ).toBe(true);
  });

  it("engageCombat exits with reason died without running reflex heals after victim-notification", async () => {
    const selfGuid = 0x50000001;
    const mob = makeEntity({
      guid: 0x80000010,
      name: "Viamontian Man-at-Arms",
      isHostile: true,
      distanceToSelf: 2,
      position: makeWorldPos(0x001802b7, 1, 0, 0),
    });
    const commands: LiveApiSchemas["ApiCommand"][] = [];
    let poll = 0;
    const potion = {
      guid: 0x80000099,
      name: "Potion of Healing",
      category: "consumable",
      containerGuid: 100,
      stackSize: 3,
      wcid: 100,
      slots: [],
    };
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            guid: selfGuid,
            health: poll >= 1 ? 9 : 219,
            healthMax: 219,
            combatMode: "missile",
            position: makeWorldPos(0x001802b7, 0, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({
          items: [{ guid: 1, name: "Bow", slots: ["missile-weapon"] }],
        })),
        getSelection: vi.fn(async () => ({ selected: mob.guid })),
        getCombat: vi.fn(async () => ({
          state: "idle",
          target: mob.guid,
          recentAttackers: [mob.guid],
        })),
        getEntities: vi.fn(async () => [mob]),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => ({ level: { level: 55 }, skills: [] })),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [{ guid: 100, items: [potion] }],
        })),
        getEnchantments: vi.fn(async () => ({ enchantments: [], cooldowns: [] })),
        getSpells: vi.fn(async () => []),
        appraiseEntityProperties: vi.fn(async () => null),
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [{ hit: false, distance: null }],
        })),
        getEvents: vi.fn(async () => {
          poll += 1;
          if (poll === 1) return { nextSeq: 1, events: [] };
          return {
            nextSeq: 2,
            events: [
              {
                seq: 1,
                timestampMs: Date.now(),
                topic: "combat",
                event: {
                  kind: "combat-feedback",
                  detail: {
                    kind: "victim-notification",
                    deathMessage: "You are utterly destroyed!",
                  },
                },
              },
            ],
          };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          commands.push(cmd);
          return { accepted: true, settled: true, timedOut: false, latestEventSeq: 1 };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const result = await engageCombat(ctx, { targetGuid: mob.guid, singleOnly: true });
    expect(result.reason).toBe("died");
    expect(commands.some((c) => c.kind === "use-entity")).toBe(false);
    expect(commands.some((c) => c.kind === "use-item")).toBe(false);
  });

  it("keeps a close/low-HP engaged target sticky and re-acquires LoS before switching to a distant add", async () => {
    const boss = makeEntity({
      guid: 0x81a1ddaf,
      name: "Northern Overseer",
      distanceToSelf: 2.1,
      healthFraction: 0.4,
      isTargetingSelf: true,
      position: makeWorldPos(0x0004033f, 2, 0, 0),
    });
    const distantAdd = makeEntity({
      guid: 0x81a1e3e7,
      name: "Augmented Drudge",
      distanceToSelf: 20.4,
      healthFraction: 1.0,
      isTargetingSelf: true,
      position: makeWorldPos(0x0004033f, 20.4, 0, 0),
    });
    expect(isStickyEngagedTarget(boss)).toBe(true);
    expect(isStickyEngagedTarget(distantAdd)).toBe(false);

    let raycastBatchCalls = 0;
    let nudged = false;
    let bossDead = false;
    const engagedTargets: number[] = [];
    const sentCommands: LiveApiSchemas["ApiCommand"][] = [];

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "missile",
            position: makeWorldPos(0x0004033f, 0, nudged ? 1.5 : 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({
          items: [{ guid: 1, name: "Bow", slots: ["missile-weapon"] }],
        })),
        getSelection: vi.fn(async () => ({ guid: boss.guid })),
        getCombat: vi.fn(async () => ({
          state: "idle",
          target: null,
          recentAttackers: [boss.guid, distantAdd.guid],
        })),
        getEntities: vi.fn(async () => [bossDead ? { ...boss, isDead: true } : boss, distantAdd]),
        getEntityDetail: vi.fn(async (guid: number) =>
          guid === boss.guid ? (bossDead ? { ...boss, isDead: true } : boss) : distantAdd,
        ),
        getSelfSheet: vi.fn(async () => ({ level: { level: 55 }, skills: [] })),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [],
        })),
        getSpells: vi.fn(async () => []),
        getEvents: vi.fn(async () => ({ nextSeq: 1, events: [] })),
        appraiseEntityProperties: vi.fn(async () => null),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind !== "raycast") {
            return { kind: "raycast" as const, results: [] };
          }
          // Strafe clearance probe sends 5 rays.
          if (req.rays.length === 5) {
            return {
              kind: "raycast" as const,
              results: req.rays.map(() => ({
                hit: false,
                distance: 5.5,
                position: null,
                normal: null,
              })),
            };
          }
          // Post-nudge re-check on [boss].
          if (nudged && req.rays.length === 1) {
            return {
              kind: "raycast" as const,
              results: [{ hit: false, distance: 2.1, position: null, normal: null }],
            };
          }
          raycastBatchCalls++;
          // Tick 1: boss has clear LoS so it becomes the already-engaged target.
          // Ticks 2..LOW_HP_LOS_MISS_STREAK_LIMIT+1: boss is temporarily clipped, distant add is clear.
          const bossBlocked = raycastBatchCalls >= 2;
          return {
            kind: "raycast" as const,
            results: [
              { hit: bossBlocked, distance: bossBlocked ? 0.8 : 2.1, position: null, normal: null },
              { hit: false, distance: 20.4, position: null, normal: null },
            ],
          };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          sentCommands.push(cmd);
          if (cmd.kind === "drive-pulse") {
            nudged = true;
          }
          if (cmd.kind === "begin-combat") {
            engagedTargets.push(cmd.target);
            if (nudged && cmd.target === boss.guid) {
              bossDead = true;
            }
          }
          return { accepted: true, settled: true, timedOut: false, latestEventSeq: 1 };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, { maxRange: 30, singleOnly: true });
    expect(res.kills).toBe(1);
    expect(res.lastTargetGuid).toBe(boss.guid);
    expect(nudged).toBe(true);
    // Must stay above ENGAGED_LOS_MISS_STREAK_LIMIT and tolerate up to LOW_HP_LOS_MISS_STREAK_LIMIT.
    expect(raycastBatchCalls).toBeGreaterThanOrEqual(LOW_HP_LOS_MISS_STREAK_LIMIT + 1);
    expect(LOW_HP_LOS_MISS_STREAK_LIMIT).toBeGreaterThan(ENGAGED_LOS_MISS_STREAK_LIMIT);
    expect(engagedTargets.every((g) => g === boss.guid)).toBe(true);
    expect(engagedTargets).not.toContain(distantAdd.guid);
  });

  it("runs bounded post-combat auto-loot on clean exit, respects --no-loot, and skips when threatened", async () => {
    const { default: combatTask } = await import("../src/tasks/combat.js");
    const mob = makeEntity({
      guid: 0x80001234,
      name: "Drudge Slink",
      distanceToSelf: 3,
      isHostile: true,
      position: makeWorldPos(0xa9b40019, 3, 0, 0),
    });
    const corpse = makeEntity({
      guid: 0x80005678,
      name: "Corpse of Drudge Slink",
      category: "corpse",
      distanceToSelf: 2,
      position: makeWorldPos(0xa9b40019, 2, 0, 0),
    });
    const threatMob = makeEntity({
      guid: 0x80009999,
      name: "Drudge Skulker",
      distanceToSelf: 8,
      isHostile: true,
      isTargetingSelf: true,
      position: makeWorldPos(0xa9b40019, 8, 0, 0),
    });

    const runScenario = async (opts: { noLoot?: boolean; remainingThreat?: boolean }) => {
      let killed = false;
      let lootOpened = false;
      const ctx = makeTaskContext({
        client: {
          getSelf: vi.fn(async () =>
            makeSelfView({
              combatMode: "missile",
              position: makeWorldPos(0xa9b40019, 0, 0, 0),
            }),
          ),
          getEquipment: vi.fn(async () => ({
            items: [{ guid: 1, name: "Bow", slots: ["missile-weapon"] }],
          })),
          getSelection: vi.fn(async () => ({ guid: mob.guid })),
          getCombat: vi.fn(async () => ({
            state: "idle",
            target: null,
            recentAttackers: killed && opts.remainingThreat ? [threatMob.guid] : [],
          })),
          getEntities: vi.fn(async (query?: { category?: string }) => {
            if (query?.category === "corpse") return killed ? [corpse] : [];
            if (!killed) return [mob];
            return opts.remainingThreat
              ? [{ ...mob, isDead: true }, threatMob]
              : [{ ...mob, isDead: true }];
          }),
          getEntityDetail: vi.fn(async () => ({ ...mob, isDead: killed })),
          getSelfSheet: vi.fn(async () => ({ level: { level: 55 }, skills: [] })),
          getWorldCells: vi.fn(async () => ({ cells: [] })),
          getInventory: vi.fn(async () => ({
            openWorldContainer: lootOpened ? corpse.guid : null,
            projectileSupply: { kind: "not-applicable" },
            containers: [
              { guid: 100, name: "Player", itemCapacity: 20, pendingItemCount: 0, items: [] },
              ...(lootOpened
                ? [
                    {
                      guid: corpse.guid,
                      name: corpse.name,
                      pendingItemCount: 0,
                      items: [
                        {
                          guid: 9001,
                          container: corpse.guid,
                          category: "money",
                          isRare: false,
                          name: "Pyreal",
                          useCapability: "none" as const,
                        },
                      ],
                    },
                  ]
                : []),
            ],
          })),
          getSpells: vi.fn(async () => []),
          getEvents: vi.fn(async () => ({ nextSeq: 1, events: [] })),
          appraiseEntityProperties: vi.fn(async () => null),
          preview: vi.fn(async () => ({
            kind: "raycast" as const,
            results: [{ hit: false, distance: null, position: null, normal: null }],
          })),
          command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
            if (cmd.kind === "begin-combat") {
              killed = true;
            }
            if (cmd.kind === "use-entity" && cmd.guid === corpse.guid) {
              lootOpened = true;
              return {
                accepted: true,
                outcome: { kind: "busy" as const, operation: "use" as const, succeeded: true },
              };
            }
            if (cmd.kind === "inventory") {
              return {
                accepted: true,
                outcome: {
                  kind: "inventory" as const,
                  item: cmd.item,
                  settledBy: "updated" as const,
                },
              };
            }
            return { accepted: true, settled: true, timedOut: false, latestEventSeq: 1 };
          }),
        },
      });
      ctx.sayLocal = vi.fn(async () => {});
      vi.spyOn(ctx, "sleep").mockResolvedValue();
      const res = await combatTask.run(ctx, {
        single: true,
        ...(opts.noLoot ? { "no-loot": true } : {}),
      });
      return { res, lootOpened };
    };

    const clean = await runScenario({});
    expect(clean.lootOpened).toBe(true);
    expect(clean.res.summary).toContain("Looted 1 item(s) from 1 corpse(s)");

    const optedOut = await runScenario({ noLoot: true });
    expect(optedOut.lootOpened).toBe(false);
    expect(optedOut.res.summary).not.toContain("Looted");

    const threatened = await runScenario({ remainingThreat: true });
    expect(threatened.lootOpened).toBe(false);
    expect(threatened.res.summary).not.toContain("Looted");
  });
});

describe("missile ammo telemetry", () => {
  it("computes finite non-negative ammo deltas and rejects pickups or unknowns", () => {
    expect(computeAmmoDelta(250, 243)).toBe(7);
    expect(computeAmmoDelta(200, 200)).toBe(0);
    expect(computeAmmoDelta(100, 250)).toBeUndefined();
    expect(computeAmmoDelta(null, 200)).toBeUndefined();
    expect(computeAmmoDelta(200, null)).toBeUndefined();
    expect(computeAmmoDelta(Number.NaN, 200)).toBeUndefined();
  });

  it("sums carried and equipped ammo without double-counting and fails closed when equipped stackCount is missing", async () => {
    const equippedAmmoGuid = 0x80004001;
    const packAmmoGuid = 0x80004002;
    const corpseGuid = 0x80999999;

    const okCtx = makeTaskContext({
      client: {
        getInventory: vi.fn(async () => ({
          openWorldContainer: corpseGuid,
          containers: [
            {
              guid: 1,
              name: "Player",
              items: [
                {
                  guid: packAmmoGuid,
                  name: "Armor Piercing Arrow",
                  category: "ammo",
                  container: 1,
                  isRare: false,
                  useCapability: "unsupported",
                  stackCount: 250,
                  wcid: 55002,
                },
                {
                  guid: 0x80004003,
                  name: "Arrowhead",
                  category: "crafting",
                  container: 1,
                  isRare: false,
                  useCapability: "unsupported",
                  stackCount: 100,
                },
                // Duplicate of equipped item must not double-count.
                {
                  guid: equippedAmmoGuid,
                  name: "Broadhead Arrow",
                  category: "ammo",
                  container: 1,
                  isRare: false,
                  useCapability: "unsupported",
                  stackCount: 120,
                  wcid: 55001,
                },
              ],
            },
            {
              guid: corpseGuid,
              name: "Corpse",
              items: [
                {
                  guid: 0x80004099,
                  name: "Broadhead Arrow",
                  category: "ammo",
                  container: corpseGuid,
                  isRare: false,
                  useCapability: "unsupported",
                  stackCount: 50,
                },
              ],
            },
          ],
        })),
        getEquipment: vi.fn(async () => ({
          items: [
            { guid: equippedAmmoGuid, name: "Broadhead Arrow", slots: ["ammo"], equipMask: 0 },
          ],
        })),
        getEntityDetail: vi.fn(async () => ({ stackCount: 120 })),
      },
    });
    expect(await readCarriedAmmoCount(okCtx)).toBe(370);

    const missingEqCountCtx = makeTaskContext({
      client: {
        getInventory: vi.fn(async () => ({ openWorldContainer: null, containers: [] })),
        getEquipment: vi.fn(async () => ({
          items: [{ guid: 0x80005001, name: "Broadhead Arrow", slots: ["ammo"], equipMask: 0 }],
        })),
        getEntityDetail: vi.fn(async () => ({ stackCount: null })),
      },
    });
    expect(await readCarriedAmmoCount(missingEqCountCtx)).toBeNull();
  });

  it("emits structured targetGuid, targetName, and finite arrowsUsed on missile kill beats", async () => {
    let ammoRemaining = 180;
    let entityReads = 0;
    const targetGuid = 0x80007777;
    const beats: Array<{ cat: string; summary: string; data?: Record<string, unknown> }> = [];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ combatMode: "missile" })),
        getSelfSheet: vi.fn(async () => ({ attributes: [], skills: [], vitals: [] })),
        getSpells: vi.fn(async () => []),
        getSelection: vi.fn(async () => ({ selected: null })),
        getCombat: vi.fn(async () => ({ recentAttackers: [] })),
        getActionBar: vi.fn(async () => ({ slots: [] })),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        preview: vi.fn(async () => ({ kind: "raycast", results: [] })),
        getEquipment: vi.fn(async () => ({
          items: [
            { guid: 0x80006001, name: "Composite Bow", slots: ["missile-weapon"], equipMask: 0 },
            { guid: 0x80006002, name: "Fire Arrow", slots: ["ammo"], equipMask: 0 },
          ],
        })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [
            {
              guid: 1,
              name: "Player",
              items: [
                {
                  guid: 0x80006003,
                  name: "Armor Piercing Arrow",
                  category: "ammo",
                  container: 1,
                  isRare: false,
                  useCapability: "unsupported",
                  stackCount: 200,
                  wcid: 55002,
                },
              ],
            },
          ],
        })),
        getEntityDetail: vi.fn(async (guid: number) => {
          if (guid === 0x80006002) {
            return { guid, stackCount: ammoRemaining };
          }
          return { guid, name: "Drudge Slinker", isDead: true };
        }),
        getEntities: vi.fn(async () => {
          entityReads++;
          if (entityReads === 1) {
            return [
              makeEntity({
                guid: targetGuid,
                name: "Drudge Slinker",
                distanceToSelf: 10,
                healthFraction: 1,
                isDead: false,
              }),
            ];
          }
          // After first tick, 5 arrows were fired and target dies.
          ammoRemaining = 175;
          return [
            makeEntity({
              guid: targetGuid,
              name: "Drudge Slinker",
              distanceToSelf: 10,
              healthFraction: 0,
              isDead: true,
            }),
          ];
        }),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        command: vi.fn(async () => ({ accepted: true })),
      },
    });
    ctx.beat = (cat, summary, data) => {
      beats.push({ cat, summary, ...(data ? { data } : {}) });
    };

    const res = await engageCombat(ctx, {
      explicitMode: "missile",
      tactic: "stand",
      disableLoadoutSwap: true,
      disableSummon: true,
    });
    expect(res.kills).toBe(1);
    expect(res.arrowsUsed).toBe(5);
    const engaged = beats.find((b) => b.summary.startsWith("Engaged "));
    expect(engaged?.data).toMatchObject({
      targetGuid: "0x80007777",
      targetName: "Drudge Slinker",
    });
    const cleared = beats.find((b) => b.summary.startsWith("Cleared "));
    expect(cleared?.data).toMatchObject({
      targetGuid: "0x80007777",
      targetName: "Drudge Slinker",
      arrowsUsed: 5,
    });
  });
});
