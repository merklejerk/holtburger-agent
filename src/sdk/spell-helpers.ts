import type { LiveApiSchemas } from "../protocol/types.js";

/** Collect all carried inventory items, strictly excluding any open world container (chest/corpse). */
export function getOwnedInventoryItems(
  inventory: LiveApiSchemas["InventoryView"],
): LiveApiSchemas["InventoryItemView"][] {
  const openWorld = inventory.openWorldContainer ?? null;
  const items: LiveApiSchemas["InventoryItemView"][] = [];
  for (const container of inventory.containers) {
    if (openWorld !== null && container.guid === openWorld) {
      continue;
    }
    items.push(...container.items);
  }
  return items;
}

/** Build a WCID -> total owned unit count map from carried inventory. */
export function countOwnedByWcid(inventory: LiveApiSchemas["InventoryView"]): Map<number, number> {
  const counts = new Map<number, number>();
  for (const item of getOwnedInventoryItems(inventory)) {
    if (item.wcid === null || item.wcid === undefined) {
      continue;
    }
    const qty = item.stackCount ?? 1;
    counts.set(item.wcid, (counts.get(item.wcid) ?? 0) + qty);
  }
  return counts;
}

export interface ComponentShortfallSummary {
  wcid: number;
  name: string;
  required: number;
  owned: number;
  missing: number;
}

/**
 * Verify whether carried inventory has enough spell components to cast a list of spells once each.
 * Uses each spell's resolved `effectiveComponents` (accounts for foci, augmentations, personalization).
 */
export function computeComponentShortfalls(
  spells: LiveApiSchemas["SpellDefinitionView"][],
  ownedByWcid: Map<number, number>,
): ComponentShortfallSummary[] {
  const needed = new Map<number, { name: string; required: number }>();

  for (const spell of spells) {
    const formula = spell.effectiveComponents;
    if (formula?.kind !== "ready" || !formula.ingredients) {
      continue;
    }
    for (const ingredient of formula.ingredients) {
      if (ingredient.wcid === null || ingredient.wcid === undefined) {
        continue;
      }
      const existing = needed.get(ingredient.wcid);
      if (existing) {
        existing.required += ingredient.unitsPerCast;
      } else {
        needed.set(ingredient.wcid, {
          name: ingredient.name ?? `Component #${ingredient.wcid}`,
          required: ingredient.unitsPerCast,
        });
      }
    }
  }

  const shortfalls: ComponentShortfallSummary[] = [];
  for (const [wcid, req] of needed) {
    const owned = ownedByWcid.get(wcid) ?? 0;
    if (owned < req.required) {
      shortfalls.push({
        wcid,
        name: req.name,
        required: req.required,
        owned,
        missing: req.required - owned,
      });
    }
  }
  return shortfalls;
}

/**
 * Filter candidate beneficial spells down to those missing or expiring within `minRemainingSeconds`,
 * comparing by `spellCategory` and `powerLevel` against active self enchantments.
 */
export function filterSpellsNeedingRefresh(
  candidates: LiveApiSchemas["SpellDefinitionView"][],
  enchantments: LiveApiSchemas["ResolvedEnchantments"],
  minRemainingSeconds = 120,
): LiveApiSchemas["SpellDefinitionView"][] {
  // Best active enchantment per spellCategory.
  const activeByCategory = new Map<number, { powerLevel: number; remainingSeconds: number }>();
  for (const inst of enchantments.instances) {
    const prev = activeByCategory.get(inst.spellCategory);
    const rem = inst.remainingSeconds ?? Number.POSITIVE_INFINITY;
    if (
      !prev ||
      inst.powerLevel > prev.powerLevel ||
      (inst.powerLevel === prev.powerLevel && rem > prev.remainingSeconds)
    ) {
      activeByCategory.set(inst.spellCategory, {
        powerLevel: inst.powerLevel,
        remainingSeconds: rem,
      });
    }
  }

  return candidates.filter((spell) => {
    const active = activeByCategory.get(spell.category);
    if (!active) {
      return true;
    }
    if (active.powerLevel < spell.power) {
      return true;
    }
    return active.remainingSeconds < minRemainingSeconds;
  });
}

/** Canonicalize a skill/school name so `"LifeMagic"` and `"Life Magic"` match identically. */
export function normalizeSchoolKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z]/g, "");
}

/** Extract effective buffed skill levels keyed by normalized school/skill name. */
export function extractSkillLevels(
  sheet: Pick<LiveApiSchemas["CharacterSheetView"], "skills">,
): Map<string, number> {
  const map = new Map<string, number>();
  for (const entry of sheet.skills) {
    map.set(normalizeSchoolKey(entry.stat.skillType), entry.stat.current);
  }
  return map;
}

/** Default skill-over-power margin (+20) required for ~95%+ reliable spell casting in AC. */
export const DEFAULT_SPELL_SKILL_MARGIN = 20;

/** Extract normalized keys of skills that are currently trained or specialized on `sheet`. */
export function extractTrainedSkills(
  sheet: Pick<LiveApiSchemas["CharacterSheetView"], "skills">,
): Set<string> {
  const trained = new Set<string>();
  for (const entry of sheet.skills) {
    const training = String(entry.stat.training ?? "").toLowerCase();
    if (training === "trained" || training === "specialized") {
      trained.add(normalizeSchoolKey(entry.stat.skillType));
    }
  }
  return trained;
}

/**
 * Filter spells to those reliably castable given current buffed skill levels.
 * In AC, ~95%+ cast reliability requires `skill >= spell.power + minSkillMargin` (default `+20`).
 */
export function filterSpellsBySkill(
  spells: readonly LiveApiSchemas["SpellDefinitionView"][],
  skillLevels: ReadonlyMap<string, number>,
  minSkillMargin = DEFAULT_SPELL_SKILL_MARGIN,
): LiveApiSchemas["SpellDefinitionView"][] {
  return spells.filter((spell) => {
    const skill =
      skillLevels.get(normalizeSchoolKey(spell.school)) ?? skillLevels.get(spell.school);
    if (skill === undefined) {
      return true;
    }
    return spell.power <= skill - minSkillMargin;
  });
}

/**
 * Pick the highest-power known spell whose name matches a pattern and optional filter.
 * When `skillLevels` is provided, prefers spells reliably castable for the character's school skill.
 */
export function pickBestSpell(
  spells: LiveApiSchemas["SpellDefinitionView"][],
  namePattern: RegExp,
  predicate?: (spell: LiveApiSchemas["SpellDefinitionView"]) => boolean,
  skillLevels?: ReadonlyMap<string, number>,
): LiveApiSchemas["SpellDefinitionView"] | null {
  const pool = skillLevels ? filterSpellsBySkill(spells, skillLevels) : spells;
  let best: LiveApiSchemas["SpellDefinitionView"] | null = null;
  for (const spell of pool) {
    if (!namePattern.test(spell.name)) {
      continue;
    }
    if (predicate && !predicate(spell)) {
      continue;
    }
    if (!best || spell.power > best.power) {
      best = spell;
    }
  }
  return best;
}

/** Deduplicate spells by `category`, keeping only the highest-power castable spell per category. */
export function highestPowerPerCategory(
  spells: LiveApiSchemas["SpellDefinitionView"][],
  skillLevels?: ReadonlyMap<string, number>,
): LiveApiSchemas["SpellDefinitionView"][] {
  const pool = skillLevels ? filterSpellsBySkill(spells, skillLevels) : spells;
  const bestByCategory = new Map<number, LiveApiSchemas["SpellDefinitionView"]>();
  for (const spell of pool) {
    const prev = bestByCategory.get(spell.category);
    if (!prev || spell.power > prev.power) {
      bestByCategory.set(spell.category, spell);
    }
  }
  return Array.from(bestByCategory.values()).sort((a, b) => a.name.localeCompare(b.name));
}
