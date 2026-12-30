import { describe, expect, it } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  BURDEN_UNITS_PER_STRENGTH,
  buildWornBaseArmorBySlot,
  checkBurdenLimit,
  DEFAULT_LOOT_RULES,
  evaluateLootCandidate,
  extractMaxBurdenUnits,
  MIN_GAP_FILLER_SPELL_POWER,
  parseLootRulesDocument,
  removeLootRule,
  upsertLootRule,
} from "../src/sdk/loot-rules.js";
import { makeInventoryItem } from "./helpers.js";

function makeDetail(
  details: Record<string, unknown>,
  ints: Record<string, number> = {},
  extra: Partial<LiveApiSchemas["EntityDetail"]> = {},
) {
  return {
    properties: { ints, bools: {}, dids: {}, floats: {}, iids: {}, int64s: {}, strings: {} },
    inspection: { guid: 1, kind: "item", name: "Test", details },
    ...extra,
  } as unknown as LiveApiSchemas["EntityDetail"];
}

describe("loot-rules v2", () => {
  it("supports idempotent upsert, remove, and expiresAt pruning", () => {
    const base = parseLootRulesDocument({
      version: 2,
      minValuePerBurden: 12,
      maxBurden: 0.85,
      rules: [
        {
          id: "old-quest",
          action: "keep",
          reason: "expired quest",
          expiresAt: "2020-01-01T00:00:00.000Z",
          match: { nameIncludes: ["Old Key"] },
        },
        {
          id: "falcon-parts",
          action: "keep",
          reason: "Falcon quest",
          match: { nameIncludes: ["Banner Haft"] },
        },
      ],
    });

    const updated = upsertLootRule(
      base,
      {
        id: "falcon-parts",
        action: "keep",
        reason: "Assault Greatsword",
        source: "tactical",
        match: { nameIncludes: ["Banner Haft", "Falcon Crest"] },
      },
      "2026-12-29T22:00:00.000Z",
    );
    expect(updated.rules).toHaveLength(1);
    expect(updated.rules[0]).toMatchObject({
      id: "falcon-parts",
      reason: "Assault Greatsword",
      source: "tactical",
    });

    const removed = removeLootRule(updated, "falcon-parts", "2026-12-29T22:01:00.000Z");
    expect(removed.removed).toBe(true);
    expect(removed.doc.rules).toHaveLength(0);
  });

  it("rejects v1, malformed rules, or out-of-range thresholds loudly", () => {
    expect(() => parseLootRulesDocument({ version: 1, rules: [] })).toThrow(/version.*2/i);
    expect(() =>
      parseLootRulesDocument({
        version: 2,
        rules: [{ id: "empty", action: "keep", reason: "none", match: {} }],
      }),
    ).toThrow(/at least one predicate/i);
    expect(() => parseLootRulesDocument({ version: 2, minValuePerBurden: 0, rules: [] })).toThrow(
      /minValuePerBurden/i,
    );
    expect(() => parseLootRulesDocument({ version: 2, maxBurden: 1.5, rules: [] })).toThrow(
      /maxBurden/i,
    );
  });

  it("evaluates fast-path rules, spell IDs, untrained gap fillers, AL delta, weapon dmg, and activation reqs", () => {
    const spellCatalog = new Map([
      [
        2583,
        { name: "Minor Strength", school: "CreatureEnchantment", isBeneficial: true, power: 5 },
      ],
      [
        1092,
        {
          name: "Fire Protection Self IV",
          school: "LifeMagic",
          isBeneficial: true,
          power: MIN_GAP_FILLER_SPELL_POWER + 50,
        },
      ],
    ]);
    const wornBaseArmorBySlot = buildWornBaseArmorBySlot([
      makeDetail({ armor: { unbuffed: 100, effective: 250 }, coverage: ["Chest"] }),
    ]);
    const rules = [
      ...DEFAULT_LOOT_RULES.rules,
      {
        id: "armor-upgrade",
        action: "keep" as const,
        reason: "AL+20 upgrade",
        match: { minArmorDelta: 20, requireActivable: true },
      },
      {
        id: "2h-upgrade",
        action: "keep" as const,
        reason: "2H dmg upgrade",
        match: { weaponSkill: ["TwoHandedCombat"], minWeaponMaxDamage: 26 },
      },
    ];
    const ctx = {
      minValuePerBurden: 12,
      bestCarriedKitRank: 0,
      rules,
      spellCatalog,
      untrainedSchools: new Set(["LifeMagic"]),
      wornBaseArmorBySlot,
      skillLevels: new Map([["arcanelore", 120]]),
      nowMs: Date.parse("2026-12-29T22:00:00.000Z"),
    };

    // Fast path
    expect(
      evaluateLootCandidate(
        makeInventoryItem({ guid: 1, name: "Cracked Shield", category: "apparel" }),
        null,
        ctx,
      ),
    ).toMatchObject({ action: "skip", ruleId: "skip-cracked" });
    expect(
      evaluateLootCandidate(
        makeInventoryItem({ guid: 2, name: "Silken Cloak", category: "apparel" }),
        null,
        ctx,
      ),
    ).toMatchObject({ action: "keep", ruleId: "keep-cloaks" });
    expect(
      evaluateLootCandidate(
        makeInventoryItem({ guid: 3, name: "Ruby", category: "gem" }),
        null,
        ctx,
      ),
    ).toMatchObject({ action: "appraise" });

    // Spell-ID cantrip + untrained LifeMagic gap filler
    expect(
      evaluateLootCandidate(
        makeInventoryItem({ guid: 4, name: "Bracers", category: "apparel" }),
        makeDetail({ value: 100, burden: 300, spells: [{ id: 2583 }] }),
        ctx,
      ),
    ).toMatchObject({ action: "keep", ruleId: "keep-cantrips", isCantrip: true });
    expect(
      evaluateLootCandidate(
        makeInventoryItem({ guid: 5, name: "Pants", category: "apparel" }),
        makeDetail({ value: 100, burden: 300, spells: [{ id: 1092 }] }),
        ctx,
      ),
    ).toMatchObject({ action: "keep", ruleId: "keep-untrained-buff-spells" });

    // Unbuffed AL delta (130 vs worn unbuffed 100, ignoring worn buffed 250!)
    expect(
      evaluateLootCandidate(
        makeInventoryItem({ guid: 6, name: "Breastplate", category: "apparel" }),
        makeDetail({ value: 100, burden: 500, armor: { unbuffed: 130 }, coverage: ["Chest"] }),
        ctx,
      ),
    ).toMatchObject({ action: "keep", ruleId: "armor-upgrade" });

    // Activation req blocks armor-upgrade on both `wieldRequirements` and `useRequirements`
    expect(
      evaluateLootCandidate(
        makeInventoryItem({ guid: 7, name: "Arcane Plate", category: "apparel" }),
        makeDetail({
          value: 100,
          burden: 500,
          armor: { unbuffed: 180 },
          coverage: ["Chest"],
          useRequirements: [
            { type: "skill", data: { skill: "ArcaneLore", requirement: { minimum: 200 } } },
          ],
        }),
        ctx,
      ),
    ).toMatchObject({ action: "skip" });

    // Active-Impen armor with null unbuffed AL must NOT falsely match minArmorDelta
    expect(
      evaluateLootCandidate(
        makeInventoryItem({ guid: 9, name: "Buffed Plate", category: "apparel" }),
        makeDetail({
          value: 100,
          burden: 500,
          armor: { effective: 350, enchantment: "beneficial", unbuffed: null },
          coverage: ["Chest"],
        }),
        ctx,
      ),
    ).toMatchObject({ action: "skip" });

    // 2H weapon upgrade read directly from real Live API `weaponProfile`
    expect(
      evaluateLootCandidate(
        makeInventoryItem({ guid: 8, name: "Greatblade", category: "weapon" }),
        makeDetail(
          { value: 100, burden: 600 },
          {},
          {
            weaponProfile: {
              weaponSkillName: "TwoHandedCombat",
              damage: 32,
            } as LiveApiSchemas["WeaponProfileView"],
          },
        ),
        ctx,
      ),
    ).toMatchObject({ action: "keep", ruleId: "2h-upgrade", itemBurden: 600 });
  });

  it("enforces first-matching-rule precedence when an appraisal rule precedes a fast-path rule", () => {
    const orderedRules = [
      {
        id: "keep-cantrip-first",
        action: "keep" as const,
        reason: "cantrip beats skip",
        match: { cantripOnly: true },
      },
      {
        id: "skip-tattered-after",
        action: "skip" as const,
        reason: "tattered junk",
        match: { nameIncludes: ["Tattered"] },
      },
    ];
    const item = makeInventoryItem({ guid: 10, name: "Tattered Tunic", category: "apparel" });
    const ctx = {
      minValuePerBurden: 10,
      bestCarriedKitRank: 0,
      rules: orderedRules,
    };

    // Pass 1 must request appraisal instead of letting the later fast-path rule shadow cantripOnly.
    expect(evaluateLootCandidate(item, null, ctx)).toEqual({ action: "appraise" });

    // Pass 2 keeps a cantrip Tattered Tunic and skips a non-cantrip Tattered Tunic via rule #2.
    expect(
      evaluateLootCandidate(
        item,
        makeDetail({ value: 500, burden: 10, spells: [{ name: "Major Strength" }] }),
        ctx,
      ),
    ).toMatchObject({ action: "keep", ruleId: "keep-cantrip-first", isCantrip: true });
    expect(
      evaluateLootCandidate(item, makeDetail({ value: 500, burden: 10, spells: [] }), ctx),
    ).toMatchObject({ action: "skip", ruleId: "skip-tattered-after" });
  });

  it("computes max burden units from Strength and blocks pickups that would cross maxBurden", () => {
    const maxUnits = extractMaxBurdenUnits({
      attributes: [{ attrType: "StrengthAttr", current: 200 }],
    } as unknown as LiveApiSchemas["CharacterSheetView"]);
    expect(maxUnits).toBe(200 * BURDEN_UNITS_PER_STRENGTH);
    expect(extractMaxBurdenUnits(null)).toBeNull();

    // 0.88 + (1500 / 30000 = 0.05) = 0.93 > 0.90
    expect(checkBurdenLimit(0.88, 1500, maxUnits, 0.9)).toMatchObject({
      exceeds: true,
    });
    // 0.85 + (1500 / 30000 = 0.05) = 0.90 <= 0.90
    expect(checkBurdenLimit(0.85, 1500, maxUnits, 0.9)).toMatchObject({
      exceeds: false,
    });
    // Already at/above cap blocks even when item burden is unknown.
    expect(checkBurdenLimit(0.9, null, maxUnits, 0.9)).toMatchObject({
      exceeds: true,
    });
  });
});
