import { describe, expect, it } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  computeComponentShortfalls,
  countOwnedByWcid,
  extractSkillLevels,
  filterSpellsBySkill,
  filterSpellsNeedingRefresh,
  getOwnedInventoryItems,
  highestPowerPerCategory,
} from "../src/sdk/spell-helpers.js";
import { selectCandidateBuffs } from "../src/tasks/buff.js";
import { makeInventoryItem, makeSpellDef } from "./helpers.js";

function makeSpell(
  id: number,
  name: string,
  category: number,
  power: number,
  ingredients: Array<{ wcid: number; name: string; unitsPerCast: number }> = [],
): LiveApiSchemas["SpellDefinitionView"] {
  return makeSpellDef({
    id,
    name,
    school: "Creature Enchantment",
    category,
    power,
    baseMana: 50,
    baseRangeConstant: 25,
    duration: 1800,
    effectiveComponents: {
      kind: "ready",
      character: 1,
      components: [0, 0, 0, 0, 0, 0, 0, 0],
      ingredients: ingredients.map((ing) => ({
        componentId: ing.wcid,
        name: ing.name,
        wcid: ing.wcid,
        unitsPerCast: ing.unitsPerCast,
      })),
    },
  });
}

describe("spell-helpers", () => {
  it("excludes openWorldContainer when counting carried inventory items", () => {
    const inv: LiveApiSchemas["InventoryView"] = {
      openWorldContainer: 999,
      projectileSupply: { kind: "not-applicable" },
      containers: [
        {
          guid: 100,
          name: "Main Pack",
          itemCapacity: 102,
          pendingItemCount: 0,
          items: [
            makeInventoryItem({
              guid: 1,
              name: "Platinum Scarab",
              container: 100,
              category: "spell_component",
              wcid: 2001,
              stackCount: 10,
              useCapability: "unsupported",
            }),
          ],
        },
        {
          guid: 999,
          name: "Corpse",
          itemCapacity: 50,
          pendingItemCount: 0,
          items: [
            makeInventoryItem({
              guid: 2,
              name: "Platinum Scarab",
              container: 999,
              category: "spell_component",
              wcid: 2001,
              stackCount: 50,
              useCapability: "unsupported",
            }),
          ],
        },
      ],
    };

    expect(getOwnedInventoryItems(inv)).toHaveLength(1);
    expect(countOwnedByWcid(inv).get(2001)).toBe(10);
  });

  it("computes component shortfalls across multiple planned spells", () => {
    const s1 = makeSpell(1, "Strength Self VII", 10, 350, [
      { wcid: 2001, name: "Platinum Scarab", unitsPerCast: 1 },
      { wcid: 2002, name: "Prismatic Taper", unitsPerCast: 2 },
    ]);
    const s2 = makeSpell(2, "Endurance Self VII", 11, 350, [
      { wcid: 2001, name: "Platinum Scarab", unitsPerCast: 1 },
      { wcid: 2002, name: "Prismatic Taper", unitsPerCast: 2 },
    ]);

    const owned = new Map<number, number>([
      [2001, 5],
      [2002, 3],
    ]);

    const shortfalls = computeComponentShortfalls([s1, s2], owned);
    expect(shortfalls).toEqual([
      { wcid: 2002, name: "Prismatic Taper", required: 4, owned: 3, missing: 1 },
    ]);
  });

  it("filters out fresh equal-or-stronger enchantments and flags missing/expiring/weaker ones", () => {
    const freshSpell = makeSpell(1, "Strength VII", 10, 350);
    const expiringSpell = makeSpell(2, "Endurance VII", 11, 350);
    const upgradeSpell = makeSpell(3, "Focus VII", 12, 350);
    const missingSpell = makeSpell(4, "Self VII", 13, 350);

    const enchantments: LiveApiSchemas["ResolvedEnchantments"] = {
      cooldowns: [],
      groups: [],
      instances: [
        {
          key: { layer: 1, spellId: 1 },
          kind: "beneficial",
          powerLevel: 350,
          remainingSeconds: 1200,
          spellCategory: 10,
          statModKey: 1,
          statModType: 1,
          statModValue: 40,
        },
        {
          key: { layer: 1, spellId: 2 },
          kind: "beneficial",
          powerLevel: 350,
          remainingSeconds: 45,
          spellCategory: 11,
          statModKey: 2,
          statModType: 1,
          statModValue: 40,
        },
        {
          key: { layer: 1, spellId: 3 },
          kind: "beneficial",
          powerLevel: 250,
          remainingSeconds: 1500,
          spellCategory: 12,
          statModKey: 3,
          statModType: 1,
          statModValue: 30,
        },
      ],
    };

    const needed = filterSpellsNeedingRefresh(
      [freshSpell, expiringSpell, upgradeSpell, missingSpell],
      enchantments,
      120,
    );
    expect(needed.map((s) => s.id)).toEqual([2, 3, 4]);
  });

  it("picks highest-power spell per category", () => {
    const low = makeSpell(1, "Strength Self V", 10, 200);
    const high = makeSpell(2, "Strength Self VII", 10, 350);
    expect(highestPowerPerCategory([low, high]).map((s) => s.id)).toEqual([2]);
  });

  it("matches PascalCase skill types against spaced or PascalCase spell schools", () => {
    const levels = extractSkillLevels({
      skills: [
        {
          stat: {
            skillType: "LifeMagic",
            current: 320,
            base: 300,
            training: "Specialized",
            xpInvested: 0,
            pointsRaised: 0,
          },
          formula: "",
        } as unknown as LiveApiSchemas["CharacterSheetView"]["skills"][number],
      ],
    });
    const castable = makeSpellDef({
      id: 1,
      name: "Heal Self VII",
      school: "Life Magic",
      power: 300,
    });
    const tooHigh = makeSpellDef({ id: 2, name: "Incantation", school: "LifeMagic", power: 400 });

    expect(filterSpellsBySkill([castable, tooHigh], levels).map((s) => s.id)).toEqual([1]);
  });

  it("filters buff profiles cleanly: keeps self-target ItemEnchantment auras on self, excludes item-targeted spells and ally item buffs", () => {
    const spells = [
      makeSpellDef({
        id: 1,
        name: "Incantation of Strength Self",
        school: "CreatureEnchantment",
        category: 1,
        power: 400,
        isBeneficial: true,
        duration: 5400,
        castingRoute: "self-target",
      }),
      makeSpellDef({
        id: 2,
        name: "Incantation of Acid Protection Self",
        school: "LifeMagic",
        category: 101,
        power: 400,
        isBeneficial: true,
        duration: 5400,
        castingRoute: "self-target",
      }),
      makeSpellDef({
        id: 3,
        name: "Augmented Stamina I",
        school: "LifeMagic",
        category: 613,
        power: 1,
        isBeneficial: true,
        duration: 510,
        castingRoute: "self-target",
      }),
      makeSpellDef({
        id: 4,
        name: "Incantation of Strengthen Lock",
        school: "ItemEnchantment",
        category: 192,
        power: 400,
        isBeneficial: true,
        duration: 300,
        castingRoute: "selected-target",
      }),
      makeSpellDef({
        id: 5,
        name: "Incantation of Cooking Mastery Self",
        school: "CreatureEnchantment",
        category: 77,
        power: 400,
        isBeneficial: true,
        duration: 5400,
        castingRoute: "self-target",
      }),
      makeSpellDef({
        id: 6,
        name: "Impenetrability VI",
        school: "ItemEnchantment",
        category: 11,
        power: 300,
        isBeneficial: true,
        duration: 2700,
        castingRoute: "selected-target",
      }),
      makeSpellDef({
        id: 7,
        name: "Blade Bane VI",
        school: "ItemEnchantment",
        category: 12,
        power: 300,
        isBeneficial: true,
        duration: 2700,
        castingRoute: "selected-target",
      }),
      makeSpellDef({
        id: 8,
        name: "Aura of Blood Drinker Self VI",
        school: "ItemEnchantment",
        category: 13,
        power: 300,
        isBeneficial: true,
        duration: 2700,
        castingRoute: "self-target",
      }),
    ];

    const basic = selectCandidateBuffs(spells, {
      isOtherTarget: false,
      profile: "basic",
      explicitTerms: [],
    });
    expect(basic.map((s) => s.id)).toEqual([8, 1]);

    const full = selectCandidateBuffs(spells, {
      isOtherTarget: false,
      profile: "full",
      explicitTerms: [],
    });
    expect(full.map((s) => s.id)).toEqual([8, 2, 1]);

    const other = selectCandidateBuffs(spells, {
      isOtherTarget: true,
      profile: "basic",
      explicitTerms: [],
    });
    expect(other.map((s) => s.id)).toEqual([]);
  });
});
