import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { LiveApiError } from "../src/sdk/client.js";
import { DEFAULT_NOCLIP_PROFILE } from "../src/sdk/client-profile.js";
import {
  ACTION_CANCELLED_FAILED_MIN_COUNT,
  ACTION_CANCELLED_STALL_COUNT,
  AIRBORNE_MAGIC_NO_PROGRESS_MS,
  CASTER_THREAT_MEMORY_MS,
  computeAmmoDelta,
  countMissileEnvironmentHits,
  countOutOfManaEvents,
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
  NO_PROGRESS_FAILED_RETRY_MS,
  NO_PROGRESS_REPOSITION_COOLDOWN_MS,
  OUT_OF_MANA_MAX_FRAC,
  OUT_OF_MANA_RETRY_BACKOFF_MS,
  OUT_OF_MANA_STALL_COUNT,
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
  UNLOOTED_CORPSE_WARN_KILLS,
  updateMagicOutcomeWatch,
  updateMissileMissStreak,
  VULN_MIN_HP_FRACTION,
  ZERO_OUTCOME_REPOSITION_STREAK,
} from "../src/sdk/combat.js";
import { ZERO_OUTCOME_CAST_WINDOW_MS } from "../src/sdk/combat-outcomes.js";
import {
  buildCurvedOrbitArc,
  chooseClearStrafeDirection,
  chooseSafeNoclipStrafeDestination,
  collectIndoorSafeCandidates,
  computeAttackerCentroid,
  evaluateMeleeCornerRays,
  findIndoorVoidFloorRecovery,
  findLoSCoverDestination,
  isFacingTarget,
  KITE_ANCHOR_SOFT_LEASH_M,
  MELEE_CORNER_MAX_WALL_DIST_M,
  NOCLIP_MAX_STEP_M,
  NOCLIP_MIN_STEP_M,
  NOCLIP_WALL_MARGIN_M,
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
        getSelfSheet: vi.fn(async () => null),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 200,
            name: "Incantation of Frost Bolt",
            school: "War Magic",
            castingRoute: "selected-target",
            isBeneficial: false,
          }),
        ]),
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
        getSelfSheet: vi.fn(async () => null),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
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
    expect(secondCall?.rays[0]?.from).toBeNull();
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
    // Outdoor shots across adjacent sub-cells and 192m landblock borders use continuous global XY.
    expect(
      isFacingTarget(makeWorldPos(0x977b0010, 10, 10, 0), makeWorldPos(0x977b0011, 10, 20, 0)),
    ).toBe(true);
    expect(
      isFacingTarget(makeWorldPos(0x977b0010, 10, 10, 0), makeWorldPos(0x977c0010, 10, 20, 0)),
    ).toBe(true);
    expect(
      isFacingTarget(makeWorldPos(0x977b0010, 10, 10, 0), makeWorldPos(0x977a0010, 10, 20, 0)),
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

describe("magic combat, noclip positioning, and recovery", () => {
  it("keeps close sticky magic target across transient rejected casts and resets streak on accepted cast", async () => {
    const closeRobber = makeEntity({
      guid: 0x802779cd,
      name: "Drudge Robber",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 1.4,
      healthFraction: 1,
      position: makeWorldPos(0x019e012e, 11.4, 0, 0),
    });
    const farSlinker = makeEntity({
      guid: 0x818d46e2,
      name: "Drudge Slinker",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 4.6,
      healthFraction: 1,
      position: makeWorldPos(0x019e012e, 14.6, 0, 0),
    });
    let castAttempts = 0;
    let robberDead = false;
    let robberHp = 1;
    const castTargets: number[] = [];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            position: makeWorldPos(0x019e012e, 10, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 42,
            name: "Nether Bolt I",
            school: "Void Magic",
            power: 100,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () => [
          { ...closeRobber, healthFraction: robberHp, isDead: robberDead },
          farSlinker,
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: closeRobber.guid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [closeRobber.guid] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => {
          if (req.kind === "raycast") {
            return {
              kind: "raycast" as const,
              results: (req.rays ?? []).map(() => ({
                hit: false,
                distance: 1.4,
                position: null,
                normal: null,
              })),
            };
          }
          return { kind: "raycast" as const, results: [] };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell" && cmd.aim.kind === "normal" && cmd.aim.selection != null) {
            castAttempts++;
            castTargets.push(cmd.aim.selection);
            // Reject the first ENGAGED_LOS_MISS_STREAK_LIMIT (3) casts, then accept cast #4 and
            // reject #5..#6; a sticky close target must never switch to farSlinker.
            if (castAttempts <= ENGAGED_LOS_MISS_STREAK_LIMIT) {
              return { accepted: false };
            }
            if (castAttempts === ENGAGED_LOS_MISS_STREAK_LIMIT + 1) {
              robberHp = 0.5;
              return { accepted: true };
            }
            if (castAttempts >= ENGAGED_LOS_MISS_STREAK_LIMIT + 3) {
              robberHp = 0;
              robberDead = true;
            }
            return { accepted: false };
          }
          return { accepted: true };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "stand",
      singleOnly: true,
      maxDurationMs: 2_000,
      disableLoadoutSwap: true,
      disableSummon: true,
    });
    expect(res.kills).toBe(1);
    expect(res.lastTargetGuid).toBe(closeRobber.guid);
    expect(castTargets.every((g) => g === closeRobber.guid)).toBe(true);
    expect(castTargets.length).toBeGreaterThan(ENGAGED_LOS_MISS_STREAK_LIMIT);
  });

  it("throttles long-range magic steer(approach), skips strafing while closing, and refreshes watchdog progress", async () => {
    let dist = 83.1;
    let muckerDead = false;
    let steerCalls = 0;
    let strafePulses = 0;
    let castCalls = 0;
    const muckerGuid = 0x81a3028d;

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            position: makeWorldPos(0x8a0201dd, 10, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 42,
            name: "Nether Bolt I",
            school: "Void Magic",
            power: 100,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: muckerGuid,
            name: "Mosswart Mucker",
            isHostile: true,
            isTargetingSelf: false,
            isDead: muckerDead,
            distanceToSelf: dist,
            healthFraction: 1,
            position: makeWorldPos(0x8a0201dd, 10 + dist, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: muckerGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({
            hit: false,
            distance: dist,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer" && cmd.goal.kind === "approach") {
            steerCalls++;
          } else if (cmd.kind === "drive-pulse") {
            strafePulses++;
          } else if (cmd.kind === "cast-spell") {
            castCalls++;
            muckerDead = true;
          }
          return { accepted: true };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      if (dist > 20) {
        dist = Math.max(19, dist - 16);
      }
    });

    const res = await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "kite",
      targetGuid: muckerGuid,
      singleOnly: true,
      maxDurationMs: 2_000,
      disableLoadoutSwap: true,
      disableSummon: true,
    });

    expect(res.kills).toBe(1);
    expect(castCalls).toBe(1);
    // Closing 83.1m -> 19m across 4 immediate ticks must only issue 1 throttled steer(approach).
    expect(steerCalls).toBe(1);
    expect(strafePulses).toBe(0);
  });

  it("refreshes castable spells mid-fight on missing-component error and falls back to lower tier", async () => {
    const targetGuid = 0x809731d5;
    const netherBolt4 = makeSpellDef({
      id: 4004,
      name: "Nether Bolt IV",
      school: "Void Magic",
      power: 150,
      castingRoute: "selected-target",
      isBeneficial: false,
      baseMana: 20,
    });
    const netherBolt1 = makeSpellDef({
      id: 4001,
      name: "Nether Bolt I",
      school: "Void Magic",
      power: 1,
      castingRoute: "selected-target",
      isBeneficial: false,
      baseMana: 10,
    });
    let spellReads = 0;
    let castCount = 0;
    let targetDead = false;
    let targetHp = 1;
    let eventPoll = 0;
    const castSpellIds: number[] = [];
    const beats: string[] = [];

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            position: makeWorldPos(0x01ae0250, 10, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => {
          spellReads++;
          // After running out of Silver Scarabs, only Nether Bolt I remains castable.
          return castCount === 0 ? [netherBolt4, netherBolt1] : [netherBolt1];
        }),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: targetGuid,
            name: "Baron of Colier",
            isHostile: true,
            isTargetingSelf: true,
            isDead: targetDead,
            distanceToSelf: 3.5,
            healthFraction: targetHp,
            position: makeWorldPos(0x01ae0250, 13.5, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: targetGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [targetGuid] })),
        getEvents: vi.fn(async () => {
          eventPoll++;
          // Poll 1 initializes head cursor; poll 3 delivers wire error-notice after cast #1 fails.
          if (eventPoll === 3) {
            return {
              events: [
                {
                  seq: 10,
                  timestampMs: Date.now() + 1,
                  topic: "errors" as const,
                  event: {
                    kind: "error-notice" as const,
                    source: "wire",
                    message: "You don't have all the components.",
                  },
                },
              ],
              nextSeq: 11,
              droppedBefore: null,
            };
          }
          return { events: [], nextSeq: eventPoll === 1 ? 5 : 11, droppedBefore: null };
        }),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({
            hit: false,
            distance: 3.5,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell" && cmd.spellId !== undefined) {
            castCount++;
            castSpellIds.push(cmd.spellId);
            if (cmd.spellId === netherBolt4.id) {
              targetHp = 0.8;
            }
            if (cmd.spellId === netherBolt1.id) {
              targetHp = 0;
              targetDead = true;
            }
          }
          return { accepted: true };
        }),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push(summary);
    };
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "stand",
      targetGuid,
      singleOnly: true,
      maxDurationMs: 2_000,
      disableLoadoutSwap: true,
      disableSummon: true,
    });

    expect(res.kills).toBe(1);
    expect(spellReads).toBeGreaterThanOrEqual(2);
    expect(castSpellIds).toContain(netherBolt4.id);
    expect(castSpellIds).toContain(netherBolt1.id);
    expect(beats.some((b) => b.includes("Out of spell components"))).toBe(true);
  });

  it("keeps casting a mage's sole damage kind instead of poisoning the WCID and thrashing targets on resists", async () => {
    const sharedWcid = 0x1234;
    const mobA = 0x818630e8;
    const mobB = 0x8185f671;
    const netherBolt5 = makeSpellDef({
      id: 4005,
      name: "Nether Bolt V",
      school: "Void Magic",
      power: 200,
      castingRoute: "selected-target",
      isBeneficial: false,
      baseMana: 25,
    });
    const castTargets: number[] = [];
    const beats: string[] = [];
    const controller = new AbortController();

    const ctx = makeTaskContext({
      signal: controller.signal,
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 200,
            manaMax: 200,
            position: makeWorldPos(0x0282012b, 0, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [netherBolt5]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: mobA,
            wcid: sharedWcid,
            name: "Olthoi Soldier",
            isHostile: true,
            isTargetingSelf: true,
            distanceToSelf: 2.0,
            healthFraction: 1.0,
            position: makeWorldPos(0x0282012b, 2.0, 0, 0),
          }),
          makeEntity({
            guid: mobB,
            wcid: sharedWcid,
            name: "Olthoi Soldier",
            isHostile: true,
            isTargetingSelf: true,
            distanceToSelf: 2.5,
            healthFraction: 1.0,
            position: makeWorldPos(0x0282012b, 2.5, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: mobA })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [mobA, mobB] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 1, droppedBefore: null })),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({
            hit: false,
            distance: 2.0,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell" && cmd.aim?.kind === "normal") {
            castTargets.push(cmd.aim.selection ?? -1);
            if (castTargets.length >= 4) {
              controller.abort();
            }
          }
          return { accepted: true };
        }),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push(summary);
    };
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "stand",
      maxDurationMs: 2_000,
      disableLoadoutSwap: true,
      disableSummon: true,
    });

    // All 4 casts stay locked on mobA rather than rotating to mobB after zeroDamageStreak === 2.
    expect(castTargets).toEqual([mobA, mobA, mobA, mobA]);
    expect(beats.filter((b) => b.startsWith("Engaged "))).toHaveLength(1);
  });

  it("never drops close same-floor active attackers into No hostiles in range on clipped LoS and yields off-floor targets", async () => {
    const closeTuskers = [0, 1, 2, 3, 4].map((i) =>
      makeEntity({
        guid: 0x80ceb100 + i,
        name: "Male Tusker",
        isHostile: true,
        isTargetingSelf: true,
        distanceToSelf: 1.8 + i * 0.6,
        healthFraction: 1,
        position: makeWorldPos(0x574901dd, 10 + 1.8 + i * 0.6, 0, 18.01),
      }),
    );
    const farOffFloor = makeEntity({
      guid: 0x80ceb0d1,
      name: "Male Tusker",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 15.1,
      healthFraction: 1,
      position: makeWorldPos(0x574901dd, 25.1, 0, 12.01),
    });
    let firstDead = false;
    const castTargets: number[] = [];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            position: makeWorldPos(0x574901dd, 10, 0, 18.0315),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4001,
            name: "Nether Bolt I",
            school: "Void Magic",
            power: 1,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () => [
          farOffFloor,
          ...closeTuskers.map((t, idx) => ({ ...t, isDead: idx === 0 ? firstDead : false })),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        // Simulate selection starting on far off-floor target while 5 Tuskers hit player in melee.
        getSelection: vi.fn(async () => ({ guid: farOffFloor.guid })),
        getCombat: vi.fn(async () => ({
          state: "idle",
          recentAttackers: [farOffFloor.guid, ...closeTuskers.map((t) => t.guid)],
        })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        // Simulate clipped chest-height LoS (hit: true) for every entity due to airborne jitter.
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({
            hit: true,
            distance: 0.5,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell" && cmd.aim.kind === "normal" && cmd.aim.selection != null) {
            castTargets.push(cmd.aim.selection);
            if (cmd.aim.selection === closeTuskers[0]?.guid) {
              firstDead = true;
            }
          }
          return { accepted: true };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "stand",
      maxKills: 1,
      maxDurationMs: 2_000,
      disableLoadoutSwap: true,
      disableSummon: true,
    });

    expect(res.kills).toBe(1);
    expect(res.lastTargetGuid).toBe(closeTuskers[0]?.guid);
    expect(castTargets).toContain(closeTuskers[0]?.guid);
    expect(castTargets).not.toContain(farOffFloor.guid);
  });

  it("repositions off an airborne stuck magic-cast tile only after AIRBORNE_MAGIC_NO_PROGRESS_MS", async () => {
    const targetGuid = 0x80ee81d5;
    let airborne = true;
    let nudged = false;
    let castsWhileAirborne = 0;
    let targetDead = false;
    let fakeNow = 1_798_764_700_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const beats: string[] = [];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            airborne,
            contact: airborne ? "airborne" : "grounded",
            position: makeWorldPos(airborne ? 0x57490193 : 0x57490194, 10, 0, 12.005),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4001,
            name: "Nether Bolt I",
            school: "Void Magic",
            power: 1,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: targetGuid,
            name: "Male Tusker",
            isHostile: true,
            isTargetingSelf: true,
            isDead: targetDead,
            distanceToSelf: 3.4,
            healthFraction: 1,
            position: makeWorldPos(0x57490194, 13.4, 0, 12.01),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: targetGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [targetGuid] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({
            hit: false,
            distance: 3.4,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "drive-pulse") {
            nudged = true;
            airborne = false;
          } else if (cmd.kind === "cast-spell") {
            if (airborne) {
              castsWhileAirborne += 1;
              fakeNow += AIRBORNE_MAGIC_NO_PROGRESS_MS + 100;
            } else {
              targetDead = true;
            }
          }
          return { accepted: true };
        }),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push(summary);
    };
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "stand",
        targetGuid,
        singleOnly: true,
        maxDurationMs: AIRBORNE_MAGIC_NO_PROGRESS_MS * 3,
        disableLoadoutSwap: true,
        disableSummon: true,
      });

      expect(res.kills).toBe(1);
      // Must allow at least one cast attempt before interrupting an airborne tile.
      expect(castsWhileAirborne).toBeGreaterThanOrEqual(1);
      expect(nudged).toBe(true);
      expect(beats.some((b) => b.includes("repositioning to clear stuck cast tile"))).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("resets no-progress watchdog when switching to a brand-new target so prior stall time does not carry over", async () => {
    const mobA = 0x812234ee;
    const mobB = 0x813bcc6a;
    let fakeNow = 1_798_766_600_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    let activeTarget = mobA;
    let mobBDead = false;
    let castCountB = 0;

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            position: makeWorldPos(0x5b47016a, 0, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4001,
            name: "Nether Bolt IV",
            school: "Void Magic",
            power: 4,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: mobA,
            name: "Tusker Redeemer",
            isHostile: true,
            isDead: false,
            distanceToSelf: activeTarget === mobB ? 60 : 10,
            healthFraction: 1,
            position: makeWorldPos(0x5b47016a, 10, 0, 0),
          }),
          makeEntity({
            guid: mobB,
            name: "Tusker Redeemer",
            isHostile: true,
            isDead: mobBDead,
            distanceToSelf: 5,
            healthFraction: 1,
            position: makeWorldPos(0x5b47016a, 5, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: activeTarget })),
        getCombat: vi.fn(async () => ({
          state: "idle",
          recentAttackers: activeTarget === mobA ? [mobA] : [mobB],
        })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({
            hit: false,
            distance: 5,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell" && cmd.aim.kind === "normal") {
            if (cmd.aim.selection === mobA) {
              // Simulate 19s of no progress on mobA, then switch to fresh mobB (mobA moves out of range).
              fakeNow += 19_000;
              activeTarget = mobB;
            } else if (cmd.aim.selection === mobB) {
              castCountB += 1;
              fakeNow += 1_500;
              mobBDead = true;
            }
          }
          return { accepted: true };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "stand",
        maxKills: 1,
        noProgressTimeoutMs: 20_000,
        disableLoadoutSwap: true,
        disableSummon: true,
      });

      expect(res.reason).toBe("max-kills");
      expect(res.kills).toBe(1);
      expect(castCountB).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("honors maxRange for explicit target name filters instead of expanding to 90m PVS range", async () => {
    const nearMob = 0x8142c9b8;
    const farMob = 0x81177b96;
    let nearDead = false;
    const castTargets: number[] = [];

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            position: makeWorldPos(0x5c450118, 0, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4004,
            name: "Nether Bolt IV",
            school: "Void Magic",
            power: 4,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: farMob,
            name: "Tusker Redeemer",
            isHostile: true,
            isTargetingSelf: true,
            isDead: false,
            distanceToSelf: 32.3,
            healthFraction: 0.5,
            position: makeWorldPos(0x5c450118, 32.3, 0, 0),
          }),
          makeEntity({
            guid: nearMob,
            name: "Tusker Redeemer",
            isHostile: true,
            isTargetingSelf: false,
            isDead: nearDead,
            distanceToSelf: 10,
            healthFraction: 1,
            position: makeWorldPos(0x5c450118, 10, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: null })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [farMob] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({
            hit: false,
            distance: 10,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell" && cmd.aim.kind === "normal" && cmd.aim.selection != null) {
            castTargets.push(cmd.aim.selection);
            if (cmd.aim.selection === nearMob) {
              nearDead = true;
            }
          }
          return { accepted: true };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "stand",
      targetName: "Tusker Redeemer",
      maxRange: 22,
      disableLoadoutSwap: true,
      disableSummon: true,
    });

    // Must kill the in-range nearMob and clear cleanly without chasing the 32.3m farMob.
    expect(res.reason).toBe("cleared");
    expect(res.kills).toBe(1);
    expect(castTargets).toEqual([nearMob]);
  });

  it("rotates a non-sticky magic target after rejected casts even when raycast LoS is clear", async () => {
    const blockedMob = 0x8123eba5;
    const clearMob = 0x81569e2b;
    let clearDead = false;
    const castTargets: number[] = [];

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            position: makeWorldPos(0x5c450118, 0, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4004,
            name: "Nether Bolt IV",
            school: "Void Magic",
            power: 4,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: blockedMob,
            name: "Tusker Redeemer",
            isHostile: true,
            isTargetingSelf: false,
            isDead: false,
            distanceToSelf: 10,
            healthFraction: 1,
            position: makeWorldPos(0x5c450118, 10, 0, 0),
          }),
          makeEntity({
            guid: clearMob,
            name: "Tusker Redeemer",
            isHostile: true,
            isTargetingSelf: false,
            isDead: clearDead,
            distanceToSelf: 12,
            healthFraction: 1,
            position: makeWorldPos(0x5c450118, 12, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: null })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({
            hit: false,
            distance: 10,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell" && cmd.aim.kind === "normal" && cmd.aim.selection != null) {
            castTargets.push(cmd.aim.selection);
            if (cmd.aim.selection === blockedMob) {
              return { accepted: false };
            }
            if (cmd.aim.selection === clearMob) {
              clearDead = true;
            }
          }
          return { accepted: true };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "stand",
      targetName: "Tusker Redeemer",
      maxRange: 22,
      maxKills: 1,
      disableLoadoutSwap: true,
      disableSummon: true,
    });

    expect(res.kills).toBe(1);
    const blockedAttempts = castTargets.filter((g) => g === blockedMob).length;
    expect(blockedAttempts).toBe(ENGAGED_LOS_MISS_STREAK_LIMIT);
    expect(castTargets.at(-1)).toBe(clearMob);
  });

  it("skips 5s airborne magic reposition nudges on TUI noclip profile", async () => {
    const targetGuid = 0x8153e3b9;
    let fakeNow = 1_798_767_600_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    let targetDead = false;
    let casts = 0;
    const beats: string[] = [];

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            airborne: true,
            contact: "airborne",
            position: makeWorldPos(0x5c450118, 10, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4004,
            name: "Nether Bolt IV",
            school: "Void Magic",
            power: 4,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: targetGuid,
            name: "Tusker Redeemer",
            isHostile: true,
            isTargetingSelf: true,
            isDead: targetDead,
            distanceToSelf: 4,
            healthFraction: 1,
            position: makeWorldPos(0x5c450118, 14, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: targetGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [targetGuid] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({
            hit: false,
            distance: 4,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell") {
            casts += 1;
            if (casts === 1) {
              // Advance just past AIRBORNE_MAGIC_NO_PROGRESS_MS (5s) without reaching halfWatchdog (8s).
              fakeNow += AIRBORNE_MAGIC_NO_PROGRESS_MS + 200;
            } else {
              targetDead = true;
            }
          }
          return { accepted: true };
        }),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push(summary);
    };
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "stand",
        targetGuid,
        singleOnly: true,
        noProgressTimeoutMs: 20_000,
        disableLoadoutSwap: true,
        disableSummon: true,
      });

      expect(res.kills).toBe(1);
      expect(beats.some((b) => b.includes("repositioning to clear stuck cast tile"))).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("warns every UNLOOTED_CORPSE_WARN_KILLS kills in unbounded combat", async () => {
    const mobs = Array.from({ length: UNLOOTED_CORPSE_WARN_KILLS }, (_, i) => ({
      guid: 0x81000001 + i,
      dead: false,
    }));
    const beats: string[] = [];

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            position: makeWorldPos(0x5c450118, 0, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4004,
            name: "Nether Bolt IV",
            school: "Void Magic",
            power: 4,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () =>
          mobs.map((m, i) =>
            makeEntity({
              guid: m.guid,
              name: "Tusker Redeemer",
              isHostile: true,
              isTargetingSelf: false,
              isDead: m.dead,
              distanceToSelf: 5 + i,
              healthFraction: 1,
              position: makeWorldPos(0x5c450118, 5 + i, 0, 0),
            }),
          ),
        ),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: null })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({
            hit: false,
            distance: 5,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell" && cmd.aim.kind === "normal") {
            const sel = cmd.aim.selection;
            const mob = mobs.find((m) => m.guid === sel);
            if (mob) mob.dead = true;
          }
          return { accepted: true };
        }),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push(summary);
    };
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "stand",
      maxRange: 22,
      disableLoadoutSwap: true,
      disableSummon: true,
    });

    expect(res.kills).toBe(UNLOOTED_CORPSE_WARN_KILLS);
    expect(
      beats.some((b) =>
        b.includes(
          `${UNLOOTED_CORPSE_WARN_KILLS} kills accumulated without an unthreatened loot break`,
        ),
      ),
    ).toBe(true);
  });

  it("selects a close same-floor active attacker when primary matching targetName fails LoS instead of escalating obstructed", async () => {
    const blockedPrimary = 0x815bb5a6;
    const closeAttacker = 0x810abd78;
    let closeDead = false;
    const castTargets: number[] = [];

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            position: makeWorldPos(0x5c450151, 0, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4004,
            name: "Nether Bolt IV",
            school: "Void Magic",
            power: 4,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: blockedPrimary,
            name: "Tusker Redeemer",
            isHostile: true,
            isTargetingSelf: false,
            isDead: false,
            distanceToSelf: 15.6,
            healthFraction: 0.5,
            position: makeWorldPos(0x5c450151, 15.6, 0, 0),
          }),
          makeEntity({
            guid: closeAttacker,
            name: "Tusker Redeemer",
            isHostile: true,
            isTargetingSelf: true,
            isDead: closeDead,
            distanceToSelf: 2.4,
            healthFraction: 1,
            position: makeWorldPos(0x5c450151, 2.4, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: blockedPrimary })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [closeAttacker] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map((_r, idx) => ({
            // Index 0 is `blockedPrimary` (behind wall); index 1 is `closeAttacker` (clear LoS).
            hit: idx === 0,
            distance: idx === 0 ? 5 : 2.4,
            position: null,
            normal: null,
          })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell" && cmd.aim.kind === "normal") {
            const sel = cmd.aim.selection;
            if (typeof sel === "number") castTargets.push(sel);
            if (sel === closeAttacker) closeDead = true;
          }
          return { accepted: true };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "stand",
      targetName: "Tusker Redeemer",
      maxRange: 22,
      disableLoadoutSwap: true,
      disableSummon: true,
    });

    // Kills closeAttacker cleanly, then returns "cleared" instead of escalating obstructed on unaggroed blockedPrimary.
    expect(res.kills).toBe(1);
    expect(res.reason).toBe("cleared");
    expect(castTargets).toEqual([closeAttacker]);
  });

  it("exits with reason teleported when a collision-scene error occurs in portal-space", async () => {
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => {
          throw new LiveApiError(
            409,
            "conflict",
            "placed-motion EnvCell 0x8A020212 is absent from the collision scene",
          );
        }),
        getInfo: vi.fn(async () => ({
          lifecycle: "portal-space" as const,
          latestEventSeq: 1,
        })),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4004,
            name: "Nether Bolt IV",
            school: "Void Magic",
            power: 4,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getSelection: vi.fn(async () => ({ guid: null })),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [] })),
        getEntities: vi.fn(async () => []),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        command: vi.fn(async () => ({ accepted: true })),
      },
    });
    // First call (initialSelf) succeeds; loop call throws scene-swap error.
    let selfCalls = 0;
    (ctx.client.getSelf as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      selfCalls++;
      if (selfCalls === 1) {
        return makeSelfView({
          combatMode: "magic",
          position: makeWorldPos(0x02820234, 0, 0, 0),
        });
      }
      throw new LiveApiError(
        409,
        "conflict",
        "placed-motion EnvCell 0x8A020212 is absent from the collision scene",
      );
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await engageCombat(ctx, {
      explicitMode: "magic",
      disableLoadoutSwap: true,
      disableSummon: true,
    });
    expect(res.reason).toBe("teleported");
  });

  it("retries transient collision-scene errors in-world and rethrows if persistent", async () => {
    let calls = 0;
    const makeSceneCtx = (failTimes: number) =>
      makeTaskContext({
        client: {
          getSelf: vi.fn(async () => {
            calls++;
            if (calls > 1 && calls <= 1 + failTimes) {
              throw new LiveApiError(
                409,
                "conflict",
                "placed-motion EnvCell 0x8A020212 is absent from the collision scene",
              );
            }
            return makeSelfView({
              combatMode: "magic",
              position: makeWorldPos(0x8a020212, 0, 0, 0),
            });
          }),
          getInfo: vi.fn(async () => ({
            lifecycle: "in-world" as const,
            latestEventSeq: 1,
          })),
          getEquipment: vi.fn(async () => ({ items: [] })),
          getInventory: vi.fn(async () => ({ containers: [] })),
          getSelfSheet: vi.fn(async () => null),
          getSpells: vi.fn(async () => [
            makeSpellDef({
              id: 4004,
              name: "Nether Bolt IV",
              school: "Void Magic",
              power: 4,
              castingRoute: "selected-target",
              isBeneficial: false,
              baseMana: 10,
            }),
          ]),
          getSelection: vi.fn(async () => ({ guid: null })),
          getWorldCells: vi.fn(async () => ({ cells: [] })),
          getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [] })),
          getEntities: vi.fn(async () => []),
          getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
          command: vi.fn(async () => ({ accepted: true })),
        },
      });

    // Transient (2 ticks) recovers cleanly.
    calls = 0;
    const transientCtx = makeSceneCtx(2);
    vi.spyOn(transientCtx, "sleep").mockResolvedValue();
    const okRes = await engageCombat(transientCtx, {
      explicitMode: "magic",
      disableLoadoutSwap: true,
      disableSummon: true,
    });
    expect(okRes.reason).toBe("cleared");

    // Persistent (> MAX_SCENE_SWAP_RETRIES) still fails loudly.
    calls = 0;
    const persistCtx = makeSceneCtx(10);
    vi.spyOn(persistCtx, "sleep").mockResolvedValue();
    await expect(
      engageCombat(persistCtx, {
        explicitMode: "magic",
        disableLoadoutSwap: true,
        disableSummon: true,
      }),
    ).rejects.toThrow(/absent from the collision scene/i);
  });

  it("clamps noclip strafe steps inside walls and rejects destinations breaking target LoS", async () => {
    const selfPos = makeWorldPos(0xdf610019, 100, 100, 20);
    const targetPos = makeWorldPos(0xdf610019, 100, 104, 20); // target north -> right=+X, left=-X, back=-Y

    // Right wall at 3.8m (would be crossed by a 4.5m blind pulse!), left wall too close, back clear.
    // Even if right is clear of walls, simulate right breaking target LoS (e.g. spire pillar/parapet).
    let callIdx = 0;
    const preview = vi.fn(async () => {
      callIdx++;
      if (callIdx === 1) {
        return {
          kind: "raycast" as const,
          results: [
            { hit: true, distance: 3.8 }, // right: 3.8 - 1.5 = 2.3m (valid step)
            { hit: true, distance: NOCLIP_WALL_MARGIN_M + NOCLIP_MIN_STEP_M - 0.1 }, // left: blocked
            { hit: true, distance: 3.2 }, // back: 3.2 - 1.5 = 1.7m (valid step)
          ],
        };
      }
      // Pass 2 (target LoS): right breaks LoS, back keeps clear LoS.
      return {
        kind: "raycast" as const,
        results: [{ hit: true, distance: 1.2 }, { hit: false }],
      };
    });
    const ctx = makeTaskContext({ profile: DEFAULT_NOCLIP_PROFILE, client: { preview } });

    const res = await chooseSafeNoclipStrafeDestination(ctx, selfPos, targetPos, 1, {
      allowBackpedal: true,
      requireTargetLos: true,
    });
    expect(res.direction).toBe("back");
    expect(res.destination).not.toBeNull();
    if (!res.destination) throw new Error("expected destination");
    const movedM = distance2d(selfPos.coords, res.destination.coords);
    expect(movedM).toBeCloseTo(3.2 - NOCLIP_WALL_MARGIN_M, 2);
    expect(movedM).toBeLessThanOrEqual(NOCLIP_MAX_STEP_M);

    // When all wall rays are too tight (< margin + min step), returns null (stand & cast safely).
    const boxedCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [
            { hit: true, distance: 1.8 },
            { hit: true, distance: 1.2 },
            { hit: true, distance: 2.0 },
          ],
        })),
      },
    });
    const boxed = await chooseSafeNoclipStrafeDestination(boxedCtx, selfPos, targetPos, 1);
    expect(boxed.destination).toBeNull();
    expect(boxed.direction).toBeNull();
  });

  it("uses bounded steer move-to instead of drive-pulse during noclip magic kiting", async () => {
    const commands: LiveApiSchemas["ApiCommand"][] = [];
    const target = makeEntity({
      guid: 0x8182d205,
      name: "Baron Nuvillus",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 1.1,
      position: makeWorldPos(0xdf610019, 100, 101.1, 20),
    });
    const ctx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            position: makeWorldPos(0xdf610019, 100, 100, 20),
            navigation: null,
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [], openWorldContainer: null })),
        getSelfSheet: vi.fn(async () => null),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 200,
            name: "Incantation of Frost Bolt",
            school: "War Magic",
            castingRoute: "selected-target",
            isBeneficial: false,
            power: 8,
            baseMana: 20,
          }),
        ]),
        getEntities: vi.fn(async () => [target]),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [target.guid] })),
        getSelection: vi.fn(async () => ({ guid: target.guid })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "raycast") {
            return {
              kind: "raycast" as const,
              results: req.rays.map(() => ({ hit: false })),
            };
          }
          return { kind: "path" as const, reachable: true, waypoints: [] };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          commands.push(cmd);
          return { accepted: true, outcome: null };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "kite",
      targetGuid: target.guid,
      maxDurationMs: 500,
      disableLoadoutSwap: true,
      disableSummon: true,
    });

    expect(commands.some((c) => c.kind === "drive-pulse")).toBe(false);
    const kiteSteer = commands.find(
      (c): c is Extract<LiveApiSchemas["ApiCommand"], { kind: "steer" }> =>
        c.kind === "steer" && c.goal.kind === "move-to",
    );
    expect(kiteSteer).toBeDefined();
    expect(kiteSteer?.goal.kind).toBe("move-to");
    expect(kiteSteer?.maxDurationMs).toBeGreaterThanOrEqual(3_000);
    expect(kiteSteer?.stuckTimeoutMs).toBeGreaterThanOrEqual(2_000);
    // Do not overlap `cast-spell` on the exact same tick a noclip combat move-to step launches.
    const firstSteerIdx = commands.findIndex(
      (c) => c.kind === "steer" && c.goal.kind === "move-to",
    );
    const firstCastIdx = commands.findIndex((c) => c.kind === "cast-spell");
    if (firstCastIdx >= 0) {
      expect(firstCastIdx).toBeGreaterThan(firstSteerIdx);
    }
  });

  it("skips noclip combat move-to steps while a magic cast animation is active (self.busy)", async () => {
    const commands: LiveApiSchemas["ApiCommand"][] = [];
    const target = makeEntity({
      guid: 0x8182d205,
      name: "Baron Nuvillus",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 1.5,
      position: makeWorldPos(0xdf610019, 100, 101.5, 20),
    });
    const ctx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            busy: "spell-cast",
            position: makeWorldPos(0xdf610019, 100, 100, 20),
            navigation: null,
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [], openWorldContainer: null })),
        getSelfSheet: vi.fn(async () => null),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 200,
            name: "Incantation of Frost Bolt",
            school: "War Magic",
            castingRoute: "selected-target",
            isBeneficial: false,
            power: 8,
            baseMana: 20,
          }),
        ]),
        getEntities: vi.fn(async () => [target]),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [target.guid] })),
        getSelection: vi.fn(async () => ({ guid: target.guid })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "raycast") {
            return { kind: "raycast" as const, results: req.rays.map(() => ({ hit: false })) };
          }
          return { kind: "path" as const, reachable: true, waypoints: [] };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          commands.push(cmd);
          return { accepted: true, outcome: null };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    await engageCombat(ctx, {
      explicitMode: "magic",
      tactic: "kite",
      targetGuid: target.guid,
      maxDurationMs: 500,
      disableLoadoutSwap: true,
      disableSummon: true,
    });

    expect(commands.some((c) => c.kind === "steer" && c.goal.kind === "move-to")).toBe(false);
  });

  it("waits for an in-flight noclip move-to steer before casting and alternates step -> cast -> step", async () => {
    let fakeNow = 1_798_782_340_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const events: Array<{ tick: number; kind: string; navigating: boolean }> = [];
    let tick = 0;
    let activeNavTicksLeft = 0;
    let targetDead = false;
    let castCount = 0;
    const target = makeEntity({
      guid: 0x806220b4,
      name: "Augmented Drudge",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 2.0,
      position: makeWorldPos(0x0165011f, 100, 102, 0),
    });

    const ctx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        getSelf: vi.fn(async () => {
          tick++;
          const nav: LiveApiSchemas["LocalSteeringStatus"] | null =
            activeNavTicksLeft > 0
              ? {
                  correlationId: 1,
                  goal: {
                    kind: "move-to",
                    destination: makeWorldPos(0x0165011f, 103, 100, 0),
                    arrivalDistance: 0.6,
                    gait: "run",
                    finalHeading: null,
                  },
                  origin: "automation",
                  settled: false,
                }
              : null;
          if (activeNavTicksLeft > 0) activeNavTicksLeft--;
          return makeSelfView({
            combatMode: "magic",
            busy: null,
            position: makeWorldPos(0x0165011f, 100, 100, 0),
            navigation: nav,
          });
        }),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [], openWorldContainer: null })),
        getSelfSheet: vi.fn(async () => null),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 200,
            name: "Nether Bolt VI",
            school: "Void Magic",
            castingRoute: "selected-target",
            isBeneficial: false,
            power: 6,
            baseMana: 20,
          }),
        ]),
        getEntities: vi.fn(async () => [{ ...target, isDead: targetDead }]),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [target.guid] })),
        getSelection: vi.fn(async () => ({ guid: target.guid })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "raycast") {
            return { kind: "raycast" as const, results: req.rays.map(() => ({ hit: false })) };
          }
          return { kind: "path" as const, reachable: true, waypoints: [] };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer" && cmd.goal.kind === "move-to") {
            events.push({ tick, kind: "steer", navigating: activeNavTicksLeft > 0 });
            activeNavTicksLeft = 3;
          } else if (cmd.kind === "cast-spell") {
            castCount++;
            events.push({ tick, kind: "cast", navigating: activeNavTicksLeft > 0 });
            if (castCount >= 2) targetDead = true;
          }
          return { accepted: true, outcome: null };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockImplementation(async (ms: number) => {
      fakeNow += ms;
    });

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "kite",
        targetGuid: target.guid,
        maxDurationMs: 10_000,
        disableLoadoutSwap: true,
        disableSummon: true,
      });

      expect(res.kills).toBe(1);
      expect(events.map((e) => e.kind)).toEqual(["steer", "cast", "steer", "cast"]);
      expect(events.every((e) => !e.navigating)).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("skips half-watchdog noclip magic reposition nudges while self.busy is active", async () => {
    let fakeNow = 1_798_782_330_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const commands: LiveApiSchemas["ApiCommand"][] = [];
    const target = makeEntity({
      guid: 0x806220b4,
      name: "Augmented Drudge",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 1.8,
      healthFraction: 1.0,
      position: makeWorldPos(0x0165011f, 100, 101.8, 0),
    });

    const ctx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            busy: "spell-cast",
            position: makeWorldPos(0x0165011f, 100, 100, 0),
            navigation: null,
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [], openWorldContainer: null })),
        getSelfSheet: vi.fn(async () => null),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 200,
            name: "Nether Bolt VI",
            school: "Void Magic",
            castingRoute: "selected-target",
            isBeneficial: false,
            power: 6,
            baseMana: 20,
          }),
        ]),
        getEntities: vi.fn(async () => [target]),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [target.guid] })),
        getSelection: vi.fn(async () => ({ guid: target.guid })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "raycast") {
            return { kind: "raycast" as const, results: req.rays.map(() => ({ hit: false })) };
          }
          return { kind: "path" as const, reachable: true, waypoints: [] };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          commands.push(cmd);
          return { accepted: true, outcome: null };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      // Jump straight past the 8s half-watchdog threshold while staying mid-cast (`busy`).
      fakeNow += 9_000;
    });

    try {
      await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "pull",
        targetGuid: target.guid,
        noProgressTimeoutMs: 20_000,
        maxDurationMs: 12_000,
        disableLoadoutSwap: true,
        disableSummon: true,
      });

      expect(commands.some((c) => c.kind === "steer" && c.goal.kind === "move-to")).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not false-escalate an explicit distant target as obstructed after ~1s of approach polls", async () => {
    let nowMs = 10_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => nowMs);
    let selfDist = 39.0;
    const target = makeEntity({
      guid: 0x819dca10,
      name: "Olthoi Legionary",
      isHostile: true,
      distanceToSelf: selfDist,
      position: makeWorldPos(0x027c0161, 100, 100 + selfDist, 20),
    });
    let killed = false;
    const ctx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            position: makeWorldPos(0x027c014e, 100, 100, 20),
            navigation: null,
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [], openWorldContainer: null })),
        getSelfSheet: vi.fn(async () => null),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 201,
            name: "Nether Bolt V",
            school: "Void Magic",
            castingRoute: "selected-target",
            isBeneficial: false,
            power: 5,
            baseMana: 15,
          }),
        ]),
        getEntities: vi.fn(async () => {
          if (killed) return [];
          return [
            {
              ...target,
              distanceToSelf: selfDist,
              position: makeWorldPos(0x027c0161, 100, 100 + selfDist, 20),
            },
          ];
        }),
        getEntityDetail: vi.fn(async () => ({
          ...target,
          isDead: killed,
        })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [] })),
        getSelection: vi.fn(async () => ({ guid: target.guid })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "raycast") {
            return { kind: "raycast" as const, results: req.rays.map(() => ({ hit: false })) };
          }
          return { kind: "path" as const, reachable: true, waypoints: [] };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell") {
            killed = true;
          }
          return { accepted: true, outcome: null };
        }),
      },
    });
    let poll = 0;
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      poll += 1;
      nowMs += 260;
      // Stay stuck at 39m for 5 polls (1.3s — previously triggered tick-count stall at 4 polls),
      // then start closing smoothly once steer accelerates.
      if (poll >= 6) {
        selfDist = 18;
      }
    });

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "pull",
        targetGuid: target.guid,
        maxRange: 45,
        maxKills: 1,
        disableLoadoutSwap: true,
        disableSummon: true,
      });
      expect(res.reason).toBe("max-kills");
      expect(res.kills).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("counts ACE out-of-mana notices strictly after afterTs", () => {
    const events: LiveApiSchemas["ApiEventEnvelope"][] = [
      {
        seq: 1,
        topic: "errors",
        timestampMs: 1_000,
        event: {
          kind: "error-notice",
          source: "wire",
          message: "You dont have enough mana to cast.",
          weenieError: null,
        },
      },
      {
        seq: 2,
        topic: "errors",
        timestampMs: 2_000,
        event: {
          kind: "error-notice",
          source: "wire",
          message: "You dont have enough mana to cast.",
          weenieError: null,
        },
      },
      {
        seq: 3,
        topic: "chat",
        timestampMs: 3_000,
        event: {
          kind: "chat",
          channel: "magic",
          message: "You don't have enough mana to cast.",
        },
      },
    ];
    expect(countOutOfManaEvents(events, 1_000)).toEqual({ count: 2, latestTs: 3_000 });
    expect(countOutOfManaEvents(events, 3_000)).toEqual({ count: 0, latestTs: 3_000 });
  });

  it("tracks zero-outcome offensive casts and resets streak on outgoing outcomes", () => {
    const selfGuid = 0x50000001;
    const targetGuid = 0x807adb7f;
    const watch = {
      lastTargetedCastAt: null as number | null,
      pendingCasts: [] as number[],
      zeroOutcomeStreak: 0,
    };

    // Self-cast component burn must not accrue zeroOutcomeStreak.
    updateMagicOutcomeWatch(
      watch,
      [
        {
          seq: 1,
          topic: "magic",
          timestampMs: 1_000,
          event: { kind: "spell-cast-target-updated", target: selfGuid },
        },
        {
          seq: 2,
          topic: "chat",
          timestampMs: 2_000,
          event: {
            kind: "chat",
            channel: "magic",
            message: "The spell consumed the following components: Prismatic Taper",
          },
        },
      ],
      selfGuid,
      0,
      2_000 + ZERO_OUTCOME_CAST_WINDOW_MS + 10,
    );
    expect(watch.zeroOutcomeStreak).toBe(0);

    // Targeted offensive burn expires into zeroOutcomeStreak after ZERO_OUTCOME_CAST_WINDOW_MS.
    updateMagicOutcomeWatch(
      watch,
      [
        {
          seq: 3,
          topic: "magic",
          timestampMs: 10_000,
          event: { kind: "spell-cast-target-updated", target: targetGuid },
        },
        {
          seq: 4,
          topic: "chat",
          timestampMs: 12_000,
          event: {
            kind: "chat",
            channel: "magic",
            message: "The spell consumed the following components: Prismatic Taper",
          },
        },
      ],
      selfGuid,
      0,
      12_000 + ZERO_OUTCOME_CAST_WINDOW_MS,
    );
    expect(watch.zeroOutcomeStreak).toBe(1);

    // Outgoing spell hit clears the streak.
    const hitRes = updateMagicOutcomeWatch(
      watch,
      [
        {
          seq: 5,
          topic: "chat",
          timestampMs: 17_000,
          event: {
            kind: "chat",
            channel: "magic",
            message: "You eradicate Burun Ruuk Ruffian for 141 points with Nether Bolt VI.",
          },
        },
      ],
      selfGuid,
      0,
      17_000,
    );
    expect(hitRes.didResolve).toBe(true);
    expect(hitRes.resistedTargetNames).toEqual([]);
    expect(hitRes.hasUnnamedResist).toBe(false);
    expect(watch.zeroOutcomeStreak).toBe(0);

    // Outgoing resists (chat and combat-feedback) report target names and ignore self-resists.
    const resistRes = updateMagicOutcomeWatch(
      watch,
      [
        {
          seq: 6,
          topic: "chat",
          timestampMs: 18_000,
          event: {
            kind: "chat",
            channel: "magic",
            message: "Olthoi Warrior resists your spell",
          },
        },
        {
          seq: 7,
          topic: "combat",
          timestampMs: 18_100,
          event: {
            kind: "combat-feedback",
            detail: {
              kind: "spell-resisted",
              selfResisted: false,
              message: "Tumerok High Priest resists your spell",
            },
          },
        },
        {
          seq: 8,
          topic: "combat",
          timestampMs: 18_200,
          event: {
            kind: "combat-feedback",
            detail: {
              kind: "spell-resisted",
              selfResisted: true,
              message: "You resist the spell cast by Olthoi Warrior",
            },
          },
        },
      ],
      selfGuid,
      0,
      18_200,
    );
    expect(resistRes.didResolve).toBe(true);
    expect(resistRes.resistedTargetNames).toEqual(["Olthoi Warrior", "Tumerok High Priest"]);
    expect(resistRes.hasUnnamedResist).toBe(false);

    // Unparseable outgoing combat-feedback resist sets hasUnnamedResist instead of dropping.
    const unnamedRes = updateMagicOutcomeWatch(
      watch,
      [
        {
          seq: 9,
          topic: "combat",
          timestampMs: 19_000,
          event: {
            kind: "combat-feedback",
            detail: {
              kind: "spell-resisted",
              selfResisted: false,
              message: "Spell resisted.",
            },
          },
        },
      ],
      selfGuid,
      0,
      19_000,
    );
    expect(unnamedRes.didResolve).toBe(true);
    expect(unnamedRes.resistedTargetNames).toEqual([]);
    expect(unnamedRes.hasUnnamedResist).toBe(true);
  });

  it("credits current-target outgoing spell resists up to the bounded 2x watchdog ceiling", async () => {
    const targetGuid = 0x817baab6;
    const timeoutMs = 20_000;
    const startNow = 1_798_795_250_000;
    let fakeNow = startNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    let eventPollCount = 0;
    let nextSeq = 1;
    let lastResistEmit = startNow;
    const beats: Array<{ elapsed: number; summary: string }> = [];

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 300,
            manaMax: 360,
            position: makeWorldPos(0x2380003b, 10, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4006,
            name: "Nether Bolt VI",
            school: "Void Magic",
            power: 6,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 40,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: targetGuid,
            name: "Olthoi Warrior",
            isHostile: true,
            isDead: false,
            isTargetingSelf: true,
            healthFraction: 0.66,
            distanceToSelf: 3.8,
            position: makeWorldPos(0x2380003b, 13.8, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: targetGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [targetGuid] })),
        getEvents: vi.fn(async () => {
          eventPollCount += 1;
          // Poll 1 syncs to live event head; subsequent ticks simulate a resist every 6s.
          if (eventPollCount === 1) {
            return { events: [], nextSeq: 0, droppedBefore: null };
          }
          if (fakeNow - lastResistEmit >= 6_000) {
            lastResistEmit = fakeNow;
            const seq = nextSeq++;
            return {
              events: [
                {
                  seq,
                  topic: "chat" as const,
                  timestampMs: fakeNow,
                  event: {
                    kind: "chat" as const,
                    channel: "magic" as const,
                    message: "Olthoi Warrior resists your spell",
                  },
                },
              ],
              nextSeq: seq,
              droppedBefore: null,
            };
          }
          return { events: [], nextSeq: nextSeq - 1, droppedBefore: null };
        }),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({ hit: false })),
        })),
        command: vi.fn(async () => ({ accepted: true })),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push({ elapsed: fakeNow - startNow, summary });
    };
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      fakeNow += 2_000;
    });

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "stand",
        targetGuid,
        singleOnly: true,
        disableLoadoutSwap: true,
        disableSummon: true,
        noProgressTimeoutMs: timeoutMs,
        maxDurationMs: 120_000,
      });
      // Must NOT stall or reposition while resists arrive inside the bounded ceiling, AND must still stall at 2x ceiling (40s).
      expect(res.reason).toBe("stalled");
      expect(fakeNow - startNow).toBe(timeoutMs * 2);
      expect(
        beats.filter((b) => b.elapsed <= timeoutMs && b.summary.includes("No HP progress")),
      ).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not mask a stall when a different mob resists a spell", async () => {
    const targetGuid = 0x817baab6;
    const timeoutMs = 20_000;
    const startNow = 1_798_795_300_000;
    let fakeNow = startNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    let eventPollCount = 0;
    let nextSeq = 1;
    let lastResistEmit = startNow;

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 300,
            manaMax: 360,
            position: makeWorldPos(0x2380003b, 10, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4006,
            name: "Nether Bolt VI",
            school: "Void Magic",
            power: 6,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 40,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: targetGuid,
            name: "Olthoi Warrior",
            isHostile: true,
            isDead: false,
            isTargetingSelf: true,
            healthFraction: 0.66,
            distanceToSelf: 3.8,
            position: makeWorldPos(0x2380003b, 13.8, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: targetGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [targetGuid] })),
        getEvents: vi.fn(async () => {
          eventPollCount += 1;
          if (eventPollCount === 1) {
            return { events: [], nextSeq: 0, droppedBefore: null };
          }
          if (fakeNow - lastResistEmit >= 6_000) {
            lastResistEmit = fakeNow;
            const seq = nextSeq++;
            return {
              events: [
                {
                  seq,
                  topic: "chat" as const,
                  timestampMs: fakeNow,
                  event: {
                    kind: "chat" as const,
                    channel: "magic" as const,
                    message: "Banderling Scout resists your spell",
                  },
                },
              ],
              nextSeq: seq,
              droppedBefore: null,
            };
          }
          return { events: [], nextSeq: nextSeq - 1, droppedBefore: null };
        }),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({ hit: false })),
        })),
        command: vi.fn(async () => ({ accepted: true })),
      },
    });
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      fakeNow += 2_000;
    });

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "stand",
        targetGuid,
        singleOnly: true,
        disableLoadoutSwap: true,
        disableSummon: true,
        noProgressTimeoutMs: timeoutMs,
        maxDurationMs: 120_000,
      });
      expect(res.reason).toBe("stalled");
      expect(fakeNow - startNow).toBe(timeoutMs);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("backs off cast-spell and stalls early on repeated OOM notices with mana details", async () => {
    const targetGuid = 0x807adb7f;
    let fakeNow = 1_798_780_600_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    const manaMax = 328;
    const mana = Math.floor(manaMax * OUT_OF_MANA_MAX_FRAC) - 1;
    let eventPollCount = 0;
    let nextSeq = 1;
    let castCount = 0;
    const beats: string[] = [];

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana,
            manaMax,
            position: makeWorldPos(0xbb640003, 10, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4006,
            name: "Nether Bolt VI",
            school: "Void Magic",
            power: 6,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 40,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: targetGuid,
            name: "Burun Ruuk Ruffian",
            isHostile: true,
            isTargetingSelf: true,
            distanceToSelf: 10,
            healthFraction: 0.5,
            position: makeWorldPos(0xbb640003, 20, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: targetGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [targetGuid] })),
        getEvents: vi.fn(async () => {
          eventPollCount += 1;
          // Poll 1 advances cursor to head; subsequent polls emit OOM notices.
          if (eventPollCount === 1) {
            return { events: [], nextSeq: 0, droppedBefore: null };
          }
          if (eventPollCount - 1 <= OUT_OF_MANA_STALL_COUNT) {
            const seq = nextSeq++;
            return {
              events: [
                {
                  seq,
                  topic: "errors" as const,
                  timestampMs: fakeNow,
                  event: {
                    kind: "error-notice" as const,
                    source: "wire" as const,
                    message: "You dont have enough mana to cast.",
                    weenieError: null,
                  },
                },
              ],
              nextSeq: seq,
              droppedBefore: null,
            };
          }
          return { events: [], nextSeq: nextSeq - 1, droppedBefore: null };
        }),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({ hit: false })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "cast-spell") {
            castCount += 1;
          }
          return { accepted: true };
        }),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push(summary);
    };
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      fakeNow += 260;
    });

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "stand",
        targetGuid,
        singleOnly: true,
        noProgressTimeoutMs: OUT_OF_MANA_RETRY_BACKOFF_MS * 20,
        disableLoadoutSwap: true,
        disableSummon: true,
      });

      expect(res.reason).toBe("stalled");
      expect(res.stallDetails?.outOfManaCount).toBe(OUT_OF_MANA_STALL_COUNT);
      expect(res.stallDetails?.mana).toBe(mana);
      expect(res.stallDetails?.manaMax).toBe(manaMax);
      // Tick 1 advances event cursor and fires the initial cast; OOM backoff blocks subsequent retries.
      expect(castCount).toBe(1);
      expect(beats.some((b) => b.includes(`OOM x${OUT_OF_MANA_STALL_COUNT}`))).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("repositions after ZERO_OUTCOME_REPOSITION_STREAK silent burns even when target HP drops", async () => {
    const selfGuid = 0x50000001;
    const targetGuid = 0x807adb7f;
    let fakeNow = 1_798_780_560_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    let eventPollCount = 0;
    let nextSeq = 1;
    let targetHp = 1.0;
    let targetDead = false;
    let moved = false;
    const beats: string[] = [];

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            guid: selfGuid,
            combatMode: "magic",
            mana: 200,
            manaMax: 328,
            position: makeWorldPos(0xbb640003, 10, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4006,
            name: "Nether Bolt VI",
            school: "Void Magic",
            power: 6,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 40,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: targetGuid,
            name: "Burun Ruuk Ruffian",
            isHostile: true,
            isTargetingSelf: true,
            isDead: targetDead,
            distanceToSelf: 12,
            healthFraction: targetHp,
            position: makeWorldPos(0xbb640003, 22, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: targetGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [targetGuid] })),
        getEvents: vi.fn(async () => {
          eventPollCount += 1;
          // Simulate pet slowly chipping HP every tick so HP watchdog never fires.
          targetHp = Math.max(0.2, targetHp - 0.05);
          if (eventPollCount === 1) {
            return { events: [], nextSeq: 0, droppedBefore: null };
          }
          if (eventPollCount - 1 <= ZERO_OUTCOME_REPOSITION_STREAK) {
            const castTs = fakeNow;
            fakeNow += ZERO_OUTCOME_CAST_WINDOW_MS + 50;
            const seqA = nextSeq++;
            const seqB = nextSeq++;
            return {
              events: [
                {
                  seq: seqA,
                  topic: "magic" as const,
                  timestampMs: castTs,
                  event: { kind: "spell-cast-target-updated" as const, target: targetGuid },
                },
                {
                  seq: seqB,
                  topic: "chat" as const,
                  timestampMs: castTs + 10,
                  event: {
                    kind: "chat" as const,
                    channel: "magic" as const,
                    message: "The spell consumed the following components: Prismatic Taper",
                  },
                },
              ],
              nextSeq: seqB,
              droppedBefore: null,
            };
          }
          return { events: [], nextSeq: nextSeq - 1, droppedBefore: null };
        }),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => ({
          kind: "raycast" as const,
          results: (req.rays ?? []).map(() => ({ hit: false })),
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer") {
            moved = true;
            targetDead = true;
          }
          return { accepted: true };
        }),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push(summary);
    };
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      fakeNow += 260;
    });

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "stand",
        targetGuid,
        singleOnly: true,
        noProgressTimeoutMs: 60_000,
        disableLoadoutSwap: true,
        disableSummon: true,
      });

      expect(moved).toBe(true);
      expect(res.kills).toBe(1);
      expect(
        beats.some((b) => b.includes(`No own-spell outcome x${ZERO_OUTCOME_REPOSITION_STREAK}`)),
      ).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("rejects uncovered void raycasts in LoS checks and noclip strafe probes", async () => {
    const selfPos = makeWorldPos(0x5a480126, 77.05, -7.06, -11.93);
    const targetPos = makeWorldPos(0x5a48010b, 61.75, -8.22, -11.99);
    const target = makeEntity({
      guid: 0x810a5680,
      name: "Tusker Guard",
      position: targetPos,
    });

    // Pass 1 returns uncovered: true -> must be treated as blocked (and skip ramp fallback).
    const losPreview = vi.fn(async () => ({
      kind: "raycast" as const,
      results: [{ hit: false, distance: null, position: null, normal: null, uncovered: true }],
    }));
    const losCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: { preview: losPreview },
    });
    const losMap = await checkTargetsLineOfSight(losCtx, [target], selfPos);
    expect(losMap.get(target.guid)).toBe(false);
    expect(losPreview).toHaveBeenCalledTimes(1);

    // Ramp fallback Pass 2 returning uncovered: true must also be treated as blocked.
    const rampTarget = makeEntity({
      guid: 0x810a5681,
      name: "Tusker Guard",
      position: makeWorldPos(0x5a48010b, 61.75, -8.22, -9.0),
    });
    let rampCall = 0;
    const rampCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi.fn(async () => {
          rampCall++;
          if (rampCall === 1) {
            return {
              kind: "raycast" as const,
              results: [{ hit: true, distance: 2.0, uncovered: false }],
            };
          }
          return { kind: "raycast" as const, results: [{ hit: false, uncovered: true }] };
        }),
      },
    });
    expect(
      (await checkTargetsLineOfSight(rampCtx, [rampTarget], selfPos)).get(rampTarget.guid),
    ).toBe(false);

    // Noclip strafe wall feelers returning uncovered: true must return null (never step into rock).
    const voidStrafeCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [
            { hit: false, uncovered: true },
            { hit: false, uncovered: true },
            { hit: false, uncovered: true },
          ],
        })),
      },
    });
    const voidRes = await chooseSafeNoclipStrafeDestination(voidStrafeCtx, selfPos, targetPos, 1);
    expect(voidRes.destination).toBeNull();

    // Pass 2 target LoS returning uncovered: true must also reject the candidate step.
    let losStepCall = 0;
    const uncoveredLosStrafeCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi.fn(async () => {
          losStepCall++;
          if (losStepCall === 1) {
            return {
              kind: "raycast" as const,
              results: [
                { hit: false, uncovered: false },
                { hit: true, distance: 1.0, uncovered: false },
                { hit: true, distance: 1.0, uncovered: false },
              ],
            };
          }
          return { kind: "raycast" as const, results: [{ hit: false, uncovered: true }] };
        }),
      },
    });
    const uncoveredLosRes = await chooseSafeNoclipStrafeDestination(
      uncoveredLosStrafeCtx,
      selfPos,
      targetPos,
      1,
      { allowBackpedal: false, requireTargetLos: true },
    );
    expect(uncoveredLosRes.destination).toBeNull();
  });

  it("recovers a noclip fighter clipped over uncovered indoor void back to the cell floorPoint", async () => {
    const voidPos = makeWorldPos(0x5a480126, 77.05, -7.06, -11.93);
    const topology: LiveApiSchemas["WorldCellsView"] = {
      isOutdoor: false,
      landblockId: 0x5a480000,
      cells: [
        {
          cellId: 0x5a480126,
          origin: { x: 80, y: -10, z: -12 },
          floorPoint: { x: 80, y: -10, z: -12 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
      ],
    };

    const voidCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [{ hit: false, distance: null, position: null, normal: null, uncovered: true }],
        })),
      },
    });
    const recovered = await findIndoorVoidFloorRecovery(voidCtx, voidPos, topology);
    expect(recovered).not.toBeNull();
    expect(recovered?.landblockId).toBe(0x5a480126);
    expect(recovered?.coords).toEqual({ x: 80, y: -10, z: -12 });

    // Grounded (covered) cells must return null so normal fights never trigger recovery steps.
    const groundedCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [{ hit: true, distance: 1.0, uncovered: false }],
        })),
      },
    });
    expect(await findIndoorVoidFloorRecovery(groundedCtx, voidPos, topology)).toBeNull();

    // Missing curCell.floorPoint falls back to nearest same-floor topology cell within 15m.
    const fallbackTopology: LiveApiSchemas["WorldCellsView"] = {
      isOutdoor: false,
      landblockId: 0x5a480000,
      cells: [
        {
          cellId: 0x5a480126,
          origin: { x: 80, y: -10, z: -12 },
          floorPoint: null,
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
        {
          cellId: 0x5a480125,
          origin: { x: 80, y: -14, z: -12 },
          floorPoint: { x: 80, y: -14, z: -12 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
      ],
    };
    const fallback = await findIndoorVoidFloorRecovery(voidCtx, voidPos, fallbackTopology);
    expect(fallback?.landblockId).toBe(0x5a480125);
    expect(fallback?.coords).toEqual({ x: 80, y: -14, z: -12 });
  });

  it("steers airborne noclip magic out of uncovered void back to valid cell floor", async () => {
    const targetGuid = 0x810a5680;
    const cellId = 0x5a480126;
    const steerDestinations: LiveApiSchemas["WorldPosition"][] = [];
    const beats: string[] = [];
    let fakeNow = 2_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    let recovered = false;

    const ctx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            airborne: true,
            contact: "airborne",
            busy: null,
            navigation: null,
            position: makeWorldPos(cellId, 77.05, -7.06, -11.93),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [], openWorldContainer: null })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4006,
            name: "Nether Bolt VI",
            school: "Void Magic",
            power: 6,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 40,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: targetGuid,
            name: "Tusker Guard",
            isHostile: true,
            isTargetingSelf: true,
            isDead: recovered,
            distanceToSelf: 15.3,
            healthFraction: 1,
            position: makeWorldPos(0x5a48010b, 61.75, -8.22, -11.99),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({
          isOutdoor: false,
          landblockId: 0x5a480000,
          cells: [
            {
              cellId,
              origin: { x: 80, y: -10, z: -12 },
              floorPoint: { x: 80, y: -10, z: -12 },
              seenOutside: false,
              visibleCells: [],
              portals: [],
            },
          ],
        })),
        getSelection: vi.fn(async () => ({ guid: targetGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [targetGuid] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "raycast") {
            return {
              kind: "raycast" as const,
              results: req.rays.map(() => ({ hit: false, uncovered: true })),
            };
          }
          return { kind: "path" as const, reachable: true, waypoints: [] };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer" && cmd.goal.kind === "move-to") {
            steerDestinations.push(cmd.goal.destination);
            recovered = true;
          }
          return { accepted: true };
        }),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push(summary);
    };
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      fakeNow += AIRBORNE_MAGIC_NO_PROGRESS_MS;
    });

    try {
      await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "stand",
        targetGuid,
        singleOnly: true,
        noProgressTimeoutMs: 20_000,
        disableLoadoutSwap: true,
        disableSummon: true,
      });

      expect(steerDestinations.length).toBeGreaterThanOrEqual(1);
      expect(steerDestinations[0]?.coords).toEqual({ x: 80, y: -10, z: -12 });
      expect(beats.some((b) => b.includes("stepping back to valid cell floor"))).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("recovers airborne noclip from a covered non-walkable window cell (0xDA740103) via connected portal neighbor and casts void rays from feet height", async () => {
    const windowPos = makeWorldPos(0xda740103, 176.28, 65.4, 20.23);
    const topology: LiveApiSchemas["WorldCellsView"] = {
      isOutdoor: false,
      landblockId: 0xda74ffff,
      cells: [
        {
          cellId: 0xda740103,
          origin: { x: 180, y: 60, z: 18 },
          floorPoint: null,
          seenOutside: true,
          visibleCells: [],
          portals: [
            {
              otherCellId: 0xda740102,
              isOutdoor: false,
              center: { x: 176.55, y: 65.15, z: 19.75 },
              floorCenter: { x: 176.55, y: 65.15, z: 19.15 },
              minZ: 19,
              height: 1.5,
              width: 1.1,
              walkable: false,
              traversal: "none",
              vertices: [],
            },
            {
              otherCellId: null,
              isOutdoor: true,
              center: { x: 176.55, y: 65.65, z: 19.75 },
              floorCenter: { x: 176.55, y: 65.65, z: 19.15 },
              minZ: 19,
              height: 1.5,
              width: 1.1,
              walkable: false,
              traversal: "none",
              vertices: [],
            },
          ],
        },
        {
          // Connected interior room (farther than 0xDA740106, but directly linked via portal).
          cellId: 0xda740102,
          origin: { x: 180, y: 60, z: 18 },
          floorPoint: { x: 180, y: 60, z: 18 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
        {
          // Closer doorway cell not connected to window cell 0xDA740103.
          cellId: 0xda740106,
          origin: { x: 179.65, y: 65.4, z: 18 },
          floorPoint: { x: 179.65, y: 65.4, z: 18 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
      ],
    };

    const previewFn = vi.fn(async () => ({
      kind: "raycast" as const,
      results: [{ hit: true, distance: 1.23, position: null, normal: null, uncovered: false }],
    }));
    const ctx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: { preview: previewFn },
    });

    // Airborne inside the non-walkable window cell must recover to connected room 0xDA740102.
    const recovered = await findIndoorVoidFloorRecovery(ctx, windowPos, topology, {
      airborne: true,
    });
    expect(recovered?.landblockId).toBe(0xda740102);
    expect(recovered?.coords).toEqual({ x: 180, y: 60, z: 18 });

    // Non-airborne call falls through to downward raycast starting near feet (z + 0.1, not z + 1.0).
    // A hit 1.23m below z+0.1 (feet 1.13m above sill) is floating even with airborne=false, so it recovers.
    const floatingNonAirborne = await findIndoorVoidFloorRecovery(ctx, windowPos, topology, {
      airborne: false,
    });
    expect(floatingNonAirborne?.landblockId).toBe(0xda740102);
    expect(previewFn).toHaveBeenCalledTimes(1);
    const firstRay = (
      previewFn.mock.calls[0] as unknown as [LiveApiSchemas["ApiPreviewRequest"]]
    )[0];
    expect(firstRay.kind).toBe("raycast");
    if (firstRay.kind === "raycast") {
      expect(firstRay.rays[0]?.from?.coords.z).toBeCloseTo(20.33, 2);
    }

    // Truly grounded sill contact (distance ~0.1m from z+0.1) returns null.
    const groundedSillCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [{ hit: true, distance: 0.1, position: null, normal: null, uncovered: false }],
        })),
      },
    });
    expect(
      await findIndoorVoidFloorRecovery(groundedSillCtx, windowPos, topology, {
        airborne: false,
      }),
    ).toBeNull();
  });

  it("lazily refreshes indoor cell topology when outdoor combat steps into an overworld building cell", async () => {
    const targetGuid = 0x81155e16;
    const windowCellId = 0xda740103;
    const steerDestinations: LiveApiSchemas["WorldPosition"][] = [];
    let tick = 0;
    let fakeNow = 3_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    let recovered = false;

    const getWorldCells = vi.fn(async () => ({
      isOutdoor: false,
      landblockId: 0xda74ffff,
      cells: [
        {
          cellId: windowCellId,
          origin: { x: 180, y: 60, z: 18 },
          floorPoint: null,
          seenOutside: true,
          visibleCells: [],
          portals: [
            {
              otherCellId: 0xda740102,
              isOutdoor: false,
              center: { x: 176.55, y: 65.15, z: 19.75 },
              floorCenter: { x: 176.55, y: 65.15, z: 19.15 },
              minZ: 19,
              height: 1.5,
              width: 1.1,
              walkable: false,
              traversal: "none",
              vertices: [],
            },
          ],
        },
        {
          cellId: 0xda740102,
          origin: { x: 180, y: 60, z: 18 },
          floorPoint: { x: 180, y: 60, z: 18 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
      ],
    }));

    const ctx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        getSelf: vi.fn(async () => {
          tick += 1;
          // Initial self call is outdoors (0xDA740037); loop enters building window cell (0xDA740103).
          const pos =
            tick === 1
              ? makeWorldPos(0xda740037, 176.28, 70.0, 18.0)
              : makeWorldPos(windowCellId, 176.28, 65.4, 20.23);
          return makeSelfView({
            combatMode: "magic",
            airborne: tick > 1,
            contact: tick > 1 ? "airborne" : "grounded",
            busy: null,
            navigation: null,
            position: pos,
          });
        }),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [], openWorldContainer: null })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4006,
            name: "Nether Bolt VI",
            school: "Void Magic",
            power: 6,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 40,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: targetGuid,
            name: "Tumerok Gladiator",
            isHostile: true,
            isTargetingSelf: true,
            isDead: recovered,
            distanceToSelf: 3.9,
            healthFraction: 1,
            position: makeWorldPos(0xda740104, 176.7, 63.3, 21.0),
          }),
        ]),
        getWorldCells,
        getSelection: vi.fn(async () => ({ guid: targetGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [targetGuid] })),
        getEvents: vi.fn(async () => ({ events: [], nextSeq: 0, droppedBefore: null })),
        preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
          if (req.kind === "raycast") {
            return {
              kind: "raycast" as const,
              results: req.rays.map(() => ({ hit: false, uncovered: false })),
            };
          }
          return { kind: "path" as const, reachable: true, waypoints: [] };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer" && cmd.goal.kind === "move-to") {
            steerDestinations.push(cmd.goal.destination);
            recovered = true;
          }
          return { accepted: true };
        }),
      },
    });
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      fakeNow += AIRBORNE_MAGIC_NO_PROGRESS_MS;
    });

    try {
      await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "stand",
        targetGuid,
        singleOnly: true,
        noProgressTimeoutMs: 20_000,
        disableLoadoutSwap: true,
        disableSummon: true,
      });

      expect(getWorldCells).toHaveBeenCalledTimes(1);
      expect(steerDestinations.length).toBeGreaterThanOrEqual(1);
      expect(steerDestinations[0]?.landblockId).toBe(0xda740102);
      expect(steerDestinations[0]?.coords).toEqual({ x: 180, y: 60, z: 18 });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("trusts v3.2.0 from:null ceiling clamping in one raycast pass and rejects explicit rays whose resolvedOrigin punched out of cell", async () => {
    const floatingPos = makeWorldPos(0xda740102, 179.91, 59.7, 19.74);
    const upperFloorGlad = makeEntity({
      guid: 0x81155e16,
      name: "Tumerok Gladiator",
      position: makeWorldPos(0xda740104, 179.7, 59.37, 21.006),
    });
    const sameFloorMob = makeEntity({
      guid: 0x81155e99,
      name: "Floor Tumerok",
      position: makeWorldPos(0xda740102, 183.0, 59.7, 18.0),
    });

    const losPreview = vi.fn(async () => ({
      kind: "raycast" as const,
      results: [
        {
          hit: true,
          distance: 0.26,
          position: makeWorldPos(0xda740102, 179.8, 59.5, 20.8),
          normal: { x: 0, y: 0, z: -1 },
          uncovered: false,
          resolvedOrigin: makeWorldPos(0xda740102, 179.91, 59.7, 20.75),
        },
        {
          hit: false,
          distance: null,
          position: null,
          normal: null,
          uncovered: false,
          resolvedOrigin: makeWorldPos(0xda740102, 179.91, 59.7, 20.75),
        },
      ],
    }));
    const losCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: { preview: losPreview },
    });

    const losMap = await checkTargetsLineOfSight(
      losCtx,
      [upperFloorGlad, sameFloorMob],
      floatingPos,
    );
    expect(losMap.get(upperFloorGlad.guid)).toBe(false);
    expect(losMap.get(sameFloorMob.guid)).toBe(true);
    // Single pass: v3.2.0 auto-clamps `from: null` and confirmed ceiling hits (`normal.z < -0.5`) skip ramp fallback.
    expect(losPreview).toHaveBeenCalledTimes(1);

    // Noclip strafe wall feelers reject explicit chest rays when `resolvedOrigin` punched into another cell.
    const punchedOrigin = makeWorldPos(0xda740104, 179.91, 59.7, 20.94);
    const strafeCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [
            { hit: false, uncovered: false, resolvedOrigin: punchedOrigin },
            { hit: false, uncovered: false, resolvedOrigin: punchedOrigin },
            { hit: false, uncovered: false, resolvedOrigin: punchedOrigin },
          ],
        })),
      },
    });
    const strafeRes = await chooseSafeNoclipStrafeDestination(
      strafeCtx,
      floatingPos,
      upperFloorGlad.position,
      1,
    );
    expect(strafeRes.destination).toBeNull();

    // Candidate LoS check rejects hypothetical spots whose explicit `+1.2m` origin punched into another cell.
    const losPunchCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi
          .fn()
          .mockResolvedValueOnce({
            kind: "raycast" as const,
            results: [
              { hit: false, uncovered: false },
              { hit: false, uncovered: false },
              { hit: false, uncovered: false },
            ],
          })
          .mockResolvedValueOnce({
            kind: "raycast" as const,
            results: [
              { hit: false, uncovered: false, resolvedOrigin: punchedOrigin },
              { hit: false, uncovered: false },
              { hit: false, uncovered: false },
            ],
          }),
      },
    });
    const losPunchRes = await chooseSafeNoclipStrafeDestination(
      losPunchCtx,
      makeWorldPos(0xda740102, 180, 60, 18),
      sameFloorMob.position,
      1,
    );
    // Preferred right candidate punched out of cell -> selects left candidate instead.
    expect(losPunchRes.direction).toBe("left");
  });

  it("recovers floating-grounded indoor poses (airborne=false, feet 1.74m above floor) via connected walkable neighbor", async () => {
    const floatingPos = makeWorldPos(0xda740102, 179.91, 59.7, 19.74);
    const topology: LiveApiSchemas["WorldCellsView"] = {
      isOutdoor: false,
      landblockId: 0xda74ffff,
      cells: [
        {
          cellId: 0xda740102,
          origin: { x: 180, y: 60, z: 18 },
          floorPoint: { x: 180, y: 60, z: 18 },
          seenOutside: true,
          visibleCells: [],
          portals: [
            {
              otherCellId: 0xda740103,
              isOutdoor: false,
              center: { x: 176.55, y: 65.15, z: 19.75 },
              floorCenter: { x: 176.55, y: 65.15, z: 19.15 },
              minZ: 19,
              height: 1.5,
              width: 1.1,
              walkable: false,
              traversal: "none",
              vertices: [],
            },
            {
              otherCellId: 0xda740106,
              isOutdoor: false,
              center: { x: 179.65, y: 65.15, z: 19.25 },
              floorCenter: { x: 179.65, y: 65.15, z: 18.15 },
              minZ: 18,
              height: 2.5,
              width: 1.5,
              walkable: true,
              traversal: "walk",
              vertices: [],
            },
            {
              otherCellId: 0xda740107,
              isOutdoor: false,
              center: { x: 180, y: 60, z: 20.8 },
              floorCenter: { x: 180, y: 60, z: 20.8 },
              minZ: 20.8,
              height: 0,
              width: 2,
              walkable: true,
              traversal: "walk",
              vertices: [],
            },
          ],
        },
        {
          cellId: 0xda740106,
          origin: { x: 179.65, y: 65.5, z: 18 },
          floorPoint: { x: 179.65, y: 65.5, z: 18 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
        {
          cellId: 0xda740107,
          origin: { x: 180, y: 60, z: 21 },
          floorPoint: { x: 180.2, y: 60.1, z: 21 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
      ],
    };

    // Floating 1.74m above z=18.0 floor (ray starts at z+0.1=19.84, hits at dist=1.84, normal.z=+1).
    const floatingCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [
            {
              hit: true,
              distance: 1.84,
              position: makeWorldPos(0xda740102, 179.91, 59.7, 18.0),
              normal: { x: 0, y: 0, z: 1 },
              uncovered: false,
            },
          ],
        })),
      },
    });
    const recovered = await findIndoorVoidFloorRecovery(floatingCtx, floatingPos, topology, {
      airborne: false,
    });
    expect(recovered?.landblockId).toBe(0xda740106);
    expect(recovered?.coords).toEqual({ x: 179.65, y: 65.5, z: 18 });

    // Normally grounded pose (feet 0.0m above floor, dist=0.1m) must return null.
    const groundedCtx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [
            {
              hit: true,
              distance: 0.1,
              position: makeWorldPos(0xda740102, 179.91, 59.7, 18.0),
              normal: { x: 0, y: 0, z: 1 },
              uncovered: false,
            },
          ],
        })),
      },
    });
    expect(
      await findIndoorVoidFloorRecovery(
        groundedCtx,
        makeWorldPos(0xda740102, 179.91, 59.7, 18.0),
        topology,
        {
          airborne: false,
        },
      ),
    ).toBeNull();
  });

  it("triggers zero-outcome noclip reposition despite stale navigation, falls back to wall-clear step without LoS, and uses short retry backoff when unnudged", async () => {
    const targetGuid = 0x819c2c50;
    let fakeNow = 1_798_797_300_000;
    const origStartTs = fakeNow;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);
    let targetDead = false;
    let eventPollCount = 0;
    let nextSeq = 1;
    let steerCount = 0;
    let failedAttemptAt = 0;
    let steerAt = 0;
    const steerAttempts: number[] = [];
    const beats: string[] = [];

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 100,
            manaMax: 100,
            busy: null,
            // Simulate stale navigation: true flag that previously suppressed zeroOutcomeTriggered.
            navigation: { kind: "move-to" } as unknown as NonNullable<
              LiveApiSchemas["SelfView"]["navigation"]
            >,
            position: makeWorldPos(0x644a0173, 10, 0, 0),
          }),
        ),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => null),
        getSpells: vi.fn(async () => [
          makeSpellDef({
            id: 4006,
            name: "Nether Streak VI",
            school: "Void Magic",
            power: 6,
            castingRoute: "selected-target",
            isBeneficial: false,
            baseMana: 10,
          }),
        ]),
        getEntities: vi.fn(async () => [
          makeEntity({
            guid: targetGuid,
            name: "Shadow",
            isHostile: true,
            isTargetingSelf: true,
            isDead: targetDead,
            distanceToSelf: 11,
            healthFraction: 1,
            position: makeWorldPos(0x644a0173, 21, 0, 0),
          }),
        ]),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        getSelection: vi.fn(async () => ({ guid: targetGuid })),
        getCombat: vi.fn(async () => ({ state: "idle", recentAttackers: [targetGuid] })),
        getEvents: vi.fn(async () => {
          eventPollCount += 1;
          if (eventPollCount === 2) {
            // Emit all ZERO_OUTCOME_REPOSITION_STREAK silent burns at once so the test isolates
            // reposition backoff from per-poll fake-clock jumps.
            const events = [];
            for (let i = 0; i < ZERO_OUTCOME_REPOSITION_STREAK; i++) {
              const castTs = origStartTs + i * 20;
              const seqA = nextSeq++;
              const seqB = nextSeq++;
              events.push(
                {
                  seq: seqA,
                  topic: "magic" as const,
                  timestampMs: castTs,
                  event: { kind: "spell-cast-target-updated" as const, target: targetGuid },
                },
                {
                  seq: seqB,
                  topic: "chat" as const,
                  timestampMs: castTs + 10,
                  event: {
                    kind: "chat" as const,
                    channel: "magic" as const,
                    message: "The spell consumed the following components: Prismatic Taper",
                  },
                },
              );
            }
            fakeNow = origStartTs + ZERO_OUTCOME_CAST_WINDOW_MS + 500;
            return { events, nextSeq: nextSeq - 1, droppedBefore: null };
          }
          return { events: [], nextSeq: Math.max(0, nextSeq - 1), droppedBefore: null };
        }),
        preview: vi.fn(async (req: { kind: string; rays?: unknown[] }) => {
          const n = (req.rays ?? []).length;
          // While on the first zero-outcome tick, block every wall/floor ray so `nudged === false`.
          const zeroOutcomeTickNow = origStartTs + ZERO_OUTCOME_CAST_WINDOW_MS + 500;
          if (fakeNow === zeroOutcomeTickNow) {
            failedAttemptAt = fakeNow;
            return {
              kind: "raycast" as const,
              results: Array.from({ length: n }, () => ({ hit: true, distance: 0.2 })),
            };
          }
          // Retry tick (after NO_PROGRESS_FAILED_RETRY_MS): walls are clear while candidate LoS
          // rays (second 3-ray batch on the retry tick) report blocked -> `losPreference: "prefer"` moves.
          const isLoSCheck = n === 3 && steerAttempts.length > 0;
          if (fakeNow > zeroOutcomeTickNow && n === 3) {
            steerAttempts.push(fakeNow);
          }
          return {
            kind: "raycast" as const,
            results: Array.from({ length: n }, () =>
              isLoSCheck ? { hit: true, distance: 2 } : { hit: false, distance: 5 },
            ),
          };
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer") {
            steerCount += 1;
            steerAt = fakeNow;
            targetDead = true;
          }
          return { accepted: true };
        }),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push(summary);
    };
    const origSleepMs = NO_PROGRESS_FAILED_RETRY_MS + 100;
    vi.spyOn(ctx, "sleep").mockImplementation(async () => {
      fakeNow += origSleepMs;
    });

    try {
      const res = await engageCombat(ctx, {
        explicitMode: "magic",
        tactic: "stand",
        targetGuid,
        singleOnly: true,
        noProgressTimeoutMs: 60_000,
        disableLoadoutSwap: true,
        disableSummon: true,
      });

      expect(steerCount).toBe(1);
      expect(res.reason).toBe("single-done");
      expect(
        beats.some((b) => b.includes(`No own-spell outcome x${ZERO_OUTCOME_REPOSITION_STREAK}`)),
      ).toBe(true);
      // Confirm retry happened via short NO_PROGRESS_FAILED_RETRY_MS backoff (< full cooldown).
      expect(failedAttemptAt).toBeGreaterThan(0);
      expect(steerAt - failedAttemptAt).toBeGreaterThanOrEqual(NO_PROGRESS_FAILED_RETRY_MS);
      expect(steerAt - failedAttemptAt).toBeLessThan(NO_PROGRESS_REPOSITION_COOLDOWN_MS);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("dedupes paired chat and combat-feedback events in updateMagicOutcomeWatch and ignores own spell crits in recordObservedCasterThreat", () => {
    const selfGuid = 0x50000001;
    const t0 = 1_700_000_000_000;
    const watch = {
      lastTargetedCastAt: null as number | null,
      pendingCasts: [t0, t0 + 1_000],
      zeroOutcomeStreak: 0,
    };
    // Paired chat + combat-feedback for one landed cast must pop exactly 1 entry, leaving the second pending.
    const res = updateMagicOutcomeWatch(
      watch,
      [
        {
          seq: 1,
          timestampMs: t0 + 1_200,
          topic: "chat",
          event: {
            kind: "chat",
            channel: "magic",
            message: "You sear Lugian Raider for 120 points with Nether Bolt VI.",
          },
        },
        {
          seq: 2,
          timestampMs: t0 + 1_250,
          topic: "combat",
          event: {
            kind: "combat-feedback",
            detail: {
              kind: "spell-damage",
              amount: 120,
              criticalHit: false,
              message: "You sear Lugian Raider for 120 points with Nether Bolt VI.",
            },
          },
        },
      ],
      selfGuid,
      t0,
      t0 + 1_300,
    );
    expect(res.didResolve).toBe(true);
    expect(watch.pendingCasts).toHaveLength(1);

    // Own critical/overpower spell hits must not be misclassified as incoming hostile casts.
    const threat = recordObservedCasterThreat(
      [
        {
          seq: 3,
          timestampMs: t0 + 2_000,
          topic: "combat",
          event: {
            kind: "combat-feedback",
            detail: {
              kind: "spell-damage",
              amount: 240,
              criticalHit: true,
              message: "Critical hit! You sear Lugian Raider for 240 points with Nether Bolt VI.",
            },
          },
        },
      ],
      t0,
      [makeEntity({ guid: 0x80000009, name: "Lugian Raider", isHostile: true })],
      0,
    );
    expect(threat.lastIncomingSpellAt).toBe(0);
    expect(threat.matchedCasterKeys).toEqual([]);
  });
});
