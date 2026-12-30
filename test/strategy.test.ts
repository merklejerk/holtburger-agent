import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  DEFAULT_LOOT_RULES,
  loadLootRules,
  parseLootRulesDocument,
  saveLootRules,
} from "../src/sdk/loot-rules.js";
import { createStateStore } from "../src/sdk/state.js";
import {
  buildStrategistBrief,
  DEFAULT_STRATEGIST_CADENCE_MS,
  detectEquipmentSkillWarnings,
  executeBuildXpSpend,
  loadBuildDocument,
  loadStrategyDocument,
  MIN_BUFF_REMAINING_SECONDS,
  parseBuildDocument,
  parseStrategyDocument,
  planNextXpSpendStep,
  projectStrategistGearDetail,
  resolveStrategistCadenceMs,
  saveBuildDocument,
  saveStrategyDocument,
} from "../src/sdk/strategy.js";

const tmpDirs: string[] = [];

function makeTempStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holtburger-strategy-test-"));
  tmpDirs.push(dir);
  return createStateStore({
    rootDir: dir,
    identity: { worldName: "TestWorld", characterName: "Holtfighter", characterGuid: 0x5000_0001 },
  });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeSheet(overrides?: {
  unassignedXp?: number;
  coordRanks?: number;
  coordSpentXp?: number;
  coordNextXp?: number | null;
  healthRanks?: number;
  healthSpentXp?: number;
  healthNextXp?: number | null;
  missileRanks?: number;
  missileTraining?: "Untrained" | "Trained" | "Specialized";
  missileNextXp?: number | null;
}): LiveApiSchemas["CharacterSheetView"] {
  const attr = (
    attrType: LiveApiSchemas["AttributeType"],
    ranks: number,
    maxRanks: number,
    spentXp: number,
    nextRankXp: number | null,
  ) => ({
    attrType,
    start: 100,
    base: 100 + ranks,
    current: 100 + ranks,
    ranks,
    maxRanks,
    spentXp,
    nextRankXp,
    breakdown: { finalization: {}, modifiers: {} },
  });
  const vital = (
    vitalType: LiveApiSchemas["VitalType"],
    ranks: number,
    maxRanks: number,
    spentXp: number,
    nextRankXp: number | null,
  ) => ({
    vitalType,
    start: 100,
    base: 100 + ranks,
    current: 100 + ranks,
    buffedMax: 100 + ranks,
    ranks,
    maxRanks,
    spentXp,
    nextRankXp,
    breakdown: {},
  });
  return {
    name: "Holtfighter",
    character: 0x5000_0001,
    armor: 100,
    vitae: 0,
    guardedTargets: [],
    resistances: {},
    info: {
      deaths: 0,
      enlightenment: 0,
      chessRank: 0,
      fishingSkill: 0,
      augmentations: [],
      luminanceAugmentations: [],
      masteries: {},
      endurance: {},
    },
    level: {
      level: 40,
      currentXp: "5000000",
      unspentXp: String(overrides?.unassignedXp ?? 50_000),
      unspentSkillPoints: 4,
      availableLuminance: "0",
      nextLevelXp: "6000000",
      xpForNextLevel: "1000000",
      xpIntoLevel: "0",
    },
    attributes: [
      attr("StrengthAttr", 0, 190, 0, 1_000),
      attr("EnduranceAttr", 0, 190, 0, 1_000),
      attr(
        "CoordinationAttr",
        overrides?.coordRanks ?? 10,
        190,
        overrides?.coordSpentXp ?? 100_000,
        overrides?.coordNextXp !== undefined ? overrides.coordNextXp : 105_000,
      ),
      attr("QuicknessAttr", 0, 190, 0, 1_000),
      attr("FocusAttr", 0, 190, 0, 1_000),
      attr("SelfAttr", 0, 190, 0, 1_000),
    ],
    vitals: [
      vital(
        "Health",
        overrides?.healthRanks ?? 5,
        196,
        overrides?.healthSpentXp ?? 10_000,
        overrides?.healthNextXp !== undefined ? overrides.healthNextXp : 13_000,
      ),
      vital("Stamina", 0, 196, 0, 1_000),
      vital("Mana", 0, 196, 0, 1_000),
    ],
    skills: [
      {
        availableInEor: true,
        stat: {
          skillType: "MissileWeapons",
          training: overrides?.missileTraining ?? "Specialized",
          init: 0,
          base: 200,
          current: 200,
          ranks: overrides?.missileRanks ?? 20,
          maxRanks: 226,
          spentXp: 50_000,
          nextRankXp: overrides?.missileNextXp !== undefined ? overrides.missileNextXp : 60_000,
          trainedCost: 6,
          specializedCost: 6,
          breakdown: {},
        },
      },
      {
        availableInEor: true,
        stat: {
          skillType: "WarMagic",
          training: "Untrained",
          init: 0,
          base: 0,
          current: 0,
          ranks: 0,
          maxRanks: 0,
          spentXp: 0,
          nextRankXp: null,
          trainedCost: 8,
          specializedCost: 8,
          breakdown: {},
        },
      },
    ],
  } as unknown as LiveApiSchemas["CharacterSheetView"];
}

describe("strategy durable documents", () => {
  it("validates, persists, and reloads strategy, build, and loot-rules documents", () => {
    const store = makeTempStore();
    expect(loadStrategyDocument(store)).toBeNull();
    expect(loadBuildDocument(store)).toBeNull();
    expect(loadLootRules(store).rules.length).toBe(DEFAULT_LOOT_RULES.rules.length);

    const strategy = parseStrategyDocument({
      activeGoal: "Level 40-50 in Tusker Barracks",
      huntingZone: "Tusker Barracks",
      upgradeTargets: ["Higher AL armor", "Encapsulated Spirit"],
      directives: ["Keep 250 broadhead arrows", "Avoid soloing Guards"],
      lastReviewedTs: 1_700_000_000_000,
    });
    saveStrategyDocument(store, strategy);
    expect(loadStrategyDocument(store)?.activeGoal).toBe("Level 40-50 in Tusker Barracks");

    const build = parseBuildDocument({
      reserveXp: 10_000,
      targets: [
        { kind: "attribute", name: "coordination", targetRanks: 190 },
        { kind: "skill", name: "Missile Weapons", targetRanks: 226 },
      ],
    });
    saveBuildDocument(store, build);
    expect(loadBuildDocument(store)?.targets).toHaveLength(2);

    const rules = parseLootRulesDocument({
      version: 2,
      minValuePerBurden: 25,
      rules: [
        {
          id: "keep-mana",
          action: "keep",
          reason: "mana items",
          match: { nameIncludes: ["Mana Stone", "Salvage"] },
        },
        { id: "skip-mukkir", action: "skip", reason: "junk", match: { nameIncludes: ["Mukkir"] } },
      ],
    });
    saveLootRules(store, rules);
    const loadedRules = loadLootRules(store);
    expect(loadedRules.version).toBe(2);
    expect(loadedRules.minValuePerBurden).toBe(25);
    expect(loadedRules.rules.map((r) => r.id)).toEqual(["keep-mana", "skip-mukkir"]);
  });

  it("rejects invalid strategy and build documents loudly", () => {
    expect(() => parseStrategyDocument({ activeGoal: "" })).toThrow(/activeGoal/i);
    expect(() =>
      parseBuildDocument({ targets: [{ kind: "invalid", name: "x", targetRanks: 5 }] }),
    ).toThrow(/invalid kind/i);
  });
});

describe("planNextXpSpendStep & executeBuildXpSpend", () => {
  it("enforces maxRanks, skips untrained skills, and honors reserveXp", () => {
    const build = parseBuildDocument({
      reserveXp: 20_000,
      targets: [
        { kind: "attribute", name: "coordination", targetRanks: 250 }, // exceeds 190 cap
        { kind: "skill", name: "War Magic", targetRanks: 50 }, // untrained
        { kind: "vital", name: "health", targetRanks: 196 },
      ],
    });

    // Coordination already at maxRanks (190) -> skips to Health (skips untrained War Magic).
    // Cumulative nextRankXp (14_000) - spentXp (10_000) = 4_000 incremental XP cost.
    const sheetAtCap = makeSheet({
      unassignedXp: 25_000,
      coordRanks: 190,
      healthRanks: 10,
      healthSpentXp: 10_000,
      healthNextXp: 14_000,
    });
    const step = planNextXpSpendStep(sheetAtCap, build);
    expect(step?.kind).toBe("vital");
    expect(step?.name).toBe("Health");
    expect(step?.costXp).toBe(4_000);

    // Reserve XP prevents spending when unassignedXp - reserveXp < incremental cost
    const lowXpSheet = makeSheet({
      unassignedXp: 23_000,
      coordRanks: 190,
      healthRanks: 10,
      healthSpentXp: 10_000,
      healthNextXp: 14_000,
    });
    expect(planNextXpSpendStep(lowXpSheet, build)).toBeNull();
  });

  it("steps deterministically through live sheet updates until reserve or target reached", async () => {
    let unassignedXp = 15_000;
    let coordRanks = 188;
    let coordSpentXp = 100_000;
    const client = {
      getSelfSheet: vi.fn(async () =>
        makeSheet({
          unassignedXp,
          coordRanks,
          coordSpentXp,
          coordNextXp: coordSpentXp + 6_000,
        }),
      ),
      command: vi.fn(async () => {
        unassignedXp -= 6_000;
        coordSpentXp += 6_000;
        coordRanks += 1;
        return {
          accepted: true,
          correlationId: "c1",
          settled: true,
          timedOut: false,
          latestEventSeq: 1,
          outcome: {
            kind: "progression",
            succeeded: true,
            creditsSpent: 0,
            xpSpent: 6_000,
            previousRanks: coordRanks - 1,
            resultingRanks: coordRanks,
            target: { kind: "attribute", attribute: "CoordinationAttr" },
          },
        } as unknown as LiveApiSchemas["CommandResponse"];
      }),
    };

    const build = parseBuildDocument({
      reserveXp: 2_000,
      targets: [{ kind: "attribute", name: "coordination", targetRanks: 190 }],
    });

    const dry = await executeBuildXpSpend(client, build, { dryRun: true });
    expect(dry.stoppedReason).toBe("dry-run");
    expect(dry.steps).toHaveLength(1);
    expect(client.command).not.toHaveBeenCalled();

    const live = await executeBuildXpSpend(client, build);
    expect(live.stoppedReason).toBe("complete");
    expect(live.stepsExecuted).toBe(2);
    expect(live.spentXp).toBe(12_000);
    expect(live.remainingUnassignedXp).toBe(3_000);
    expect(coordRanks).toBe(190);
  });

  it("renders a canonical self-contained Strategist brief with goal, notes, and appraisal guidance", () => {
    const prompt = buildStrategistBrief({
      reason: "escalated",
      detail: "dying to Tusker Guards",
      userGoal: "Level 40 to 60 cleanly",
      tacticalNotes: "Pathwarden armor getting chunked; 2 unappraised bows in pack 1",
      sessionFile: "/tmp/session.jsonl",
      lastReviewedTs: 1735350000000,
      hasStrategy: true,
      hasBuild: false,
    });
    expect(prompt).toContain("STRICT BOUNDARY: Read-only toward the live game");
    expect(prompt).toContain("Trigger: escalated — dying to Tusker Guards");
    expect(prompt).toContain("User goal: Level 40 to 60 cleanly");
    expect(prompt).toContain(
      "Raw factual observations (do NOT treat as a proposed plan): Pathwarden armor getting chunked",
    );
    expect(prompt).toContain("Independence mandate:");
    expect(prompt).toContain("`knownSpells`, `warnings`");
    expect(prompt).toContain("5-pillar scorecard");
    expect(prompt).toContain("/tmp/session.jsonl");
    expect(prompt).toContain("ts >= 1735350000000");
    expect(prompt).toContain("./bot strategist appraise");
    expect(prompt).toContain("knowledge/gear-and-economy.md");
    expect(prompt).toContain("strategy=present, build=missing");
  });

  it("preserves optional multi-horizon strategy fields (longTermGoal, milestones, landmarks)", () => {
    const store = makeTempStore();
    const doc = parseStrategyDocument({
      longTermGoal: "Reach lv 100 missile/summoner and unlock Aetheria",
      activeGoal: "Finish Tusker Barracks kill task",
      milestones: {
        done: ["Facility Hub lv 30-45"],
        upcoming: ["Summoning Mastery (lv 50)", "Aetheria slot 1 (lv 75)"],
      },
      landmarks: ["Lifestone: Arwic", "Buff bot: Marketplace Buffie"],
      upgradeTargets: ["Upgrade bow at lv 50"],
      directives: ["Spend XP on level-up"],
    });
    saveStrategyDocument(store, doc);
    const reloaded = loadStrategyDocument(store);
    expect(reloaded?.longTermGoal).toBe("Reach lv 100 missile/summoner and unlock Aetheria");
    expect(reloaded?.milestones).toEqual({
      done: ["Facility Hub lv 30-45"],
      upcoming: ["Summoning Mastery (lv 50)", "Aetheria slot 1 (lv 75)"],
    });
    expect(reloaded?.landmarks).toEqual(["Lifestone: Arwic", "Buff bot: Marketplace Buffie"]);
  });

  it("projects EntityDetail into a compact Strategist gear summary with appraised flag and keyProps", () => {
    const detail = {
      guid: 0x8000_1234,
      name: "Composite Bow",
      weaponProfile: { damageType: 2, weaponTime: 40, weaponSkill: 47, weaponOffense: 1.08 },
      armorProfile: null,
      inspection: { kind: "weapon", details: { spells: ["Blood Drinker VI"] } },
      properties: {
        ints: { Value: 4500, EncumbranceVal: 350, ItemCurMana: 120, ItemMaxMana: 500 },
        floats: { DamageVariance: 0.25, WeaponOffense: 1.08 },
      },
    } as unknown as LiveApiSchemas["EntityDetail"];

    const projected = projectStrategistGearDetail(detail, {
      location: "equipped",
      slots: ["missile-weapon"],
    });
    expect(projected.guid).toBe(0x8000_1234);
    expect(projected.location).toBe("equipped");
    expect(projected.slots).toEqual(["missile-weapon"]);
    expect(projected.appraised).toBe(true);
    expect(projected.keyProps).toEqual({
      Value: 4500,
      EncumbranceVal: 350,
      ItemCurMana: 120,
      ItemMaxMana: 500,
      DamageVariance: 0.25,
      WeaponOffense: 1.08,
    });
  });
});

describe("detectEquipmentSkillWarnings", () => {
  it("flags active Vitae (including 5% 1-death Vitae without float jitter) and untrained equipped weapons/shields", () => {
    const sheet = {
      vitae: 0.8,
      skills: [
        { stat: { skillType: "TwoHandedCombat", training: "Specialized", current: 254 } },
        { stat: { skillType: "HeavyWeapons", training: "Untrained", current: 110 } },
        { stat: { skillType: "Shield", training: "Untrained", current: 165 } },
      ],
    } as unknown as LiveApiSchemas["CharacterSheetView"];
    const equipment = {
      items: [
        { guid: 0x8000_0001, name: "Mace", slots: ["melee-weapon"] },
        { guid: 0x8000_0002, name: "Kite Shield", slots: ["shield"] },
      ],
    } as unknown as LiveApiSchemas["EquipmentView"];
    const details = new Map<number, LiveApiSchemas["EntityDetail"]>([
      [
        0x8000_0001,
        {
          guid: 0x8000_0001,
          weaponProfile: { weaponSkillName: "HeavyWeapons" },
        } as unknown as LiveApiSchemas["EntityDetail"],
      ],
    ]);

    const warnings = detectEquipmentSkillWarnings(sheet, equipment, details);
    expect(warnings).toHaveLength(3);
    expect(warnings[0]).toContain("Vitae -20%");
    expect(warnings[1]).toContain("untrained HeavyWeapons (110)");
    expect(warnings[1]).toContain("TwoHandedCombat (254)");
    expect(warnings[2]).toContain("untrained Shield (165)");

    // Exact 0.95 (5% Vitae) triggers cleanly without depending on f32 rounding.
    const oneDeathSheet = {
      vitae: 0.95,
      skills: [{ stat: { skillType: "TwoHandedCombat", training: "Specialized", current: 300 } }],
    } as unknown as LiveApiSchemas["CharacterSheetView"];
    const oneDeathWarnings = detectEquipmentSkillWarnings(
      oneDeathSheet,
      { items: [] } as unknown as LiveApiSchemas["EquipmentView"],
      new Map(),
    );
    expect(oneDeathWarnings).toHaveLength(1);
    expect(oneDeathWarnings[0]).toContain("Vitae -5%");

    // Properly matched trained weapon & no Vitae produces zero warnings.
    const cleanSheet = {
      vitae: 1.0,
      skills: [{ stat: { skillType: "TwoHandedCombat", training: "Specialized", current: 318 } }],
    } as unknown as LiveApiSchemas["CharacterSheetView"];
    const cleanEquip = {
      items: [{ guid: 0x8000_0003, name: "Flaming Nodachi", slots: ["two-handed-weapon"] }],
    } as unknown as LiveApiSchemas["EquipmentView"];
    const cleanDetails = new Map<number, LiveApiSchemas["EntityDetail"]>([
      [
        0x8000_0003,
        {
          guid: 0x8000_0003,
          weaponProfile: { weaponSkillName: "TwoHandedCombat" },
        } as unknown as LiveApiSchemas["EntityDetail"],
      ],
    ]);
    expect(detectEquipmentSkillWarnings(cleanSheet, cleanEquip, cleanDetails)).toEqual([]);
  });

  it("flags trained buff magic schools that have zero known spells", () => {
    const sheet = {
      vitae: 1.0,
      skills: [
        { stat: { skillType: "CreatureEnchantment", training: "Trained", current: 165 } },
        { stat: { skillType: "ItemEnchantment", training: "Trained", current: 165 } },
        { stat: { skillType: "LifeMagic", training: "Untrained", current: 40 } },
      ],
    } as unknown as LiveApiSchemas["CharacterSheetView"];
    const equip = { items: [] } as unknown as LiveApiSchemas["EquipmentView"];

    const warnings = detectEquipmentSkillWarnings(sheet, equip, new Map(), []);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("CreatureEnchantment (165) has 0 known spells");
    expect(warnings[1]).toContain("ItemEnchantment (165) has 0 known spells");

    const oneSpell = [
      { id: 1, name: "Strength Self I", school: "Creature Enchantment" },
    ] as unknown as LiveApiSchemas["SpellDefinitionView"][];
    const partial = detectEquipmentSkillWarnings(sheet, equip, new Map(), oneSpell);
    expect(partial).toHaveLength(1);
    expect(partial[0]).toContain("ItemEnchantment (165) has 0 known spells");
  });

  it("warns on missing or expiring cast buffs while ignoring permanent buff gems and instant-only spells", () => {
    const sheet = {
      vitae: 1.0,
      skills: [{ stat: { skillType: "CreatureEnchantment", training: "Trained", current: 220 } }],
    } as unknown as LiveApiSchemas["CharacterSheetView"];
    const equip = { items: [] } as unknown as LiveApiSchemas["EquipmentView"];
    const timedBuffSpells = [
      {
        id: 1,
        name: "Strength Self IV",
        school: "Creature Enchantment",
        isBeneficial: true,
        duration: 1800,
      },
    ] as unknown as LiveApiSchemas["SpellDefinitionView"][];

    // Only a 20h permanent buff gem (Blackmoor's Favor) active -> still warns about missing cast buffs.
    const gemOnly = {
      instances: [{ kind: "beneficial", remainingSeconds: 20 * 3600 }],
    } as unknown as LiveApiSchemas["ResolvedEnchantments"];
    const noCast = detectEquipmentSkillWarnings(sheet, equip, new Map(), timedBuffSpells, gemOnly);
    expect(noCast).toHaveLength(1);
    expect(noCast[0]).toContain("No active cast buffs");

    // Expiring cast buff below MIN_BUFF_REMAINING_SECONDS triggers refresh warning.
    const expiring = {
      instances: [
        { kind: "beneficial", remainingSeconds: 20 * 3600 },
        { kind: "beneficial", remainingSeconds: MIN_BUFF_REMAINING_SECONDS - 120 },
      ],
    } as unknown as LiveApiSchemas["ResolvedEnchantments"];
    const expiringWarn = detectEquipmentSkillWarnings(
      sheet,
      equip,
      new Map(),
      timedBuffSpells,
      expiring,
    );
    expect(expiringWarn).toHaveLength(1);
    expect(expiringWarn[0]).toContain("Active buff expiring in");

    // Fresh cast buff >= MIN_BUFF_REMAINING_SECONDS emits zero warnings, even when an
    // overridden lower-layer echo in the same spellCategory is nearly expired.
    const fresh = {
      instances: [
        {
          kind: "beneficial",
          spellCategory: 42,
          key: { spellId: 10, layer: 1 },
          remainingSeconds: 15,
        },
        {
          kind: "beneficial",
          spellCategory: 42,
          key: { spellId: 11, layer: 1 },
          remainingSeconds: MIN_BUFF_REMAINING_SECONDS + 600,
        },
      ],
    } as unknown as LiveApiSchemas["ResolvedEnchantments"];
    expect(detectEquipmentSkillWarnings(sheet, equip, new Map(), timedBuffSpells, fresh)).toEqual(
      [],
    );

    // Character who only knows instant beneficial Life spells (Heal Self, duration 0) gets no false warning.
    const lifeSheet = {
      vitae: 1.0,
      skills: [{ stat: { skillType: "LifeMagic", training: "Trained", current: 220 } }],
    } as unknown as LiveApiSchemas["CharacterSheetView"];
    const healOnlySpells = [
      {
        id: 2,
        name: "Heal Self IV",
        school: "Life Magic",
        isBeneficial: true,
        duration: 0,
      },
    ] as unknown as LiveApiSchemas["SpellDefinitionView"][];
    expect(
      detectEquipmentSkillWarnings(lifeSheet, equip, new Map(), healOnlySpells, {
        instances: [],
      } as unknown as LiveApiSchemas["ResolvedEnchantments"]),
    ).toEqual([]);
  });
});

describe("resolveStrategistCadenceMs", () => {
  it("falls back to default cadence when unset or blank instead of disabling via Number('') === 0", () => {
    expect(resolveStrategistCadenceMs(undefined)).toBe(DEFAULT_STRATEGIST_CADENCE_MS);
    expect(resolveStrategistCadenceMs("")).toBe(DEFAULT_STRATEGIST_CADENCE_MS);
    expect(resolveStrategistCadenceMs("   ")).toBe(DEFAULT_STRATEGIST_CADENCE_MS);
    expect(resolveStrategistCadenceMs("invalid")).toBe(DEFAULT_STRATEGIST_CADENCE_MS);
    expect(resolveStrategistCadenceMs("-1")).toBe(DEFAULT_STRATEGIST_CADENCE_MS);
    expect(resolveStrategistCadenceMs("0")).toBe(0);
    expect(resolveStrategistCadenceMs("300000")).toBe(300_000);
  });
});
