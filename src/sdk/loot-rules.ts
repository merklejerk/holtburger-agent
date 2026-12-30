import type { LiveApiSchemas } from "../protocol/types.js";
import {
  BURDEN_UNITS_PER_STRENGTH,
  checkItemRequirements,
  extractMaxBurdenUnits,
  normalizeIdentifierKey,
  readArmorLevels,
  readCoverageSlots,
  readInspectionDetails,
  readItemSpells,
  readItemValueAndBurden,
} from "./audit.js";
import { healingKitTierRank } from "./reflex.js";
import type { StateStore } from "./state.js";

export { BURDEN_UNITS_PER_STRENGTH, extractMaxBurdenUnits };

export const LOOT_RULES_NAMESPACE = "loot-rules";

/** Minimum spell power treated as a useful untrained-school gap filler (tier III+ = 100+). */
export const MIN_GAP_FILLER_SPELL_POWER = 100;
/** Default minimum pyreal-value-per-burden ratio for appraised items. */
export const DEFAULT_MIN_VALUE_PER_BURDEN = 10;
/** Default burden ceiling above which non-weightless pickups are skipped. */
export const DEFAULT_MAX_LOOT_BURDEN = 0.9;
/** Minimum healing-kit tier auto-picked when the player carries no healing kit at all. */
export const MIN_AUTO_PICKUP_KIT_RANK = healingKitTierRank("Handy Healing Kit");

const CANTRIP_SPELL_RE = /\b(minor|moderate|major|epic|legendary)\b/i;

/** Match keys evaluable from `InventoryItemView` without server appraisal. */
const FAST_PATH_MATCH_KEYS: ReadonlySet<keyof LootRuleMatch> = new Set([
  "nameIncludes",
  "category",
  "isRare",
]);

const STRING_ARRAY_MATCH_KEYS = [
  "nameIncludes",
  "category",
  "spellSchools",
  "weaponSkill",
] as const;

const NUMBER_MATCH_KEYS = [
  "maxItemBurden",
  "minValuePerBurden",
  "minSpellPower",
  "minArmorDelta",
  "minWeaponMaxDamage",
] as const;

const BOOLEAN_MATCH_KEYS = [
  "isRare",
  "cantripOnly",
  "beneficialSpellOnly",
  "untrainedSchoolsOnly",
  "requireActivable",
] as const;

export type LootRuleAction = "keep" | "skip";
export type LootRuleSource = "user" | "strategist" | "tactical" | "default";

/**
 * Declarative matcher for a single `LootRule`. Every specified field must match (AND);
 * string arrays match if any element matches (OR).
 */
export interface LootRuleMatch {
  /** Case-insensitive item name substrings (any match). Fast-path (no appraisal). */
  nameIncludes?: string[];
  /** Item categories (e.g. `"weapon"`, `"apparel"`, `"gem"`). Fast-path (no appraisal). */
  category?: string[];
  /** Match only rare (`isRare === true`) or non-rare items. Fast-path (no appraisal). */
  isRare?: boolean;
  /** Maximum item burden (`EncumbranceVal` / `details.burden`). Requires appraisal. */
  maxItemBurden?: number;
  /** Override minimum `value / max(1, burden)` ratio. Requires appraisal. */
  minValuePerBurden?: number;
  /** Match items with a Minor/Moderate/Major/Epic/Legendary cantrip spell. Requires appraisal. */
  cantripOnly?: boolean;
  /** Match items with at least one beneficial spell. Requires appraisal. */
  beneficialSpellOnly?: boolean;
  /** Match items carrying a spell in any of these schools (e.g. `"LifeMagic"`). Requires appraisal. */
  spellSchools?: string[];
  /** Match items carrying a spell in a school currently untrained on the character. Requires appraisal. */
  untrainedSchoolsOnly?: boolean;
  /** Minimum spell `power` (e.g. `100` for Tier III+, `150` for Tier IV+). Requires appraisal. */
  minSpellPower?: number;
  /** Minimum unbuffed AL increase over the weakest worn item covering the same slot(s). Requires appraisal. */
  minArmorDelta?: number;
  /** Weapon skill name(s) (e.g. `"TwoHandedCombat"`). Requires appraisal. */
  weaponSkill?: string[];
  /** Minimum weapon max damage (`weaponProfile.damage` or `details.weapon.damage`). Requires appraisal. */
  minWeaponMaxDamage?: number;
  /** When `true`, skip items whose skill/Arcane Lore activation requirements exceed live stats. Requires appraisal. */
  requireActivable?: boolean;
}

/** Single ordered loot rule persisted in `character/loot-rules.json` (`version: 2`). */
export interface LootRule {
  /** Stable identifier for idempotent upsert/remove and HUD telemetry. */
  id: string;
  action: LootRuleAction;
  /** Short human-readable rationale displayed in loot beats and Strategist audits. */
  reason: string;
  source?: LootRuleSource;
  /** Optional ISO timestamp after which the rule is ignored and pruned on mutation. */
  expiresAt?: string;
  match: LootRuleMatch;
}

/** Durable declarative corpse looting document (`version: 2`). */
export interface LootRulesDocument {
  version: 2;
  updatedAt: string;
  /** Baseline minimum pyreal value per burden point for appraised items. */
  minValuePerBurden: number;
  /** Maximum player burden fraction (`0.2..1.0`) above which non-weightless pickups are skipped. */
  maxBurden: number;
  /** Ordered rules; first matching rule wins. */
  rules: LootRule[];
}

export interface SpellCatalogEntry {
  name: string;
  school?: string;
  isBeneficial?: boolean;
  power?: number;
}

export interface LootEvaluationContext {
  minValuePerBurden: number;
  bestCarriedKitRank: number;
  rules?: readonly LootRule[];
  spellCatalog?: ReadonlyMap<number, SpellCatalogEntry>;
  untrainedSchools?: ReadonlySet<string>;
  /** Weakest unbuffed armor level currently worn per coverage slot name (lowercase). */
  wornBaseArmorBySlot?: ReadonlyMap<string, number>;
  /** Live effective skill levels keyed by normalized lowercase skill name (no spaces/underscores). */
  skillLevels?: ReadonlyMap<string, number>;
  /** Override current clock (ms) for deterministic expiration checks in tests. */
  nowMs?: number;
}

export type LootCandidateDecision =
  | {
      action: "keep";
      reason: string;
      ruleId?: string;
      /** True for rares, currency/Trade Notes, and 0-burden valuables that ignore `--max-burden`. */
      weightless: boolean;
      /** Appraised item burden in AC burden units (when available) for projected-burden checks. */
      itemBurden?: number;
      isCantrip?: boolean;
      kitRank?: number;
    }
  | { action: "appraise" }
  | { action: "skip"; reason: string; ruleId?: string; kitRank?: number };

/** Baseline v2 seed rules used when no `character/loot-rules.json` file exists. */
export const DEFAULT_LOOT_RULES: Readonly<Omit<LootRulesDocument, "updatedAt">> = {
  version: 2,
  minValuePerBurden: DEFAULT_MIN_VALUE_PER_BURDEN,
  maxBurden: DEFAULT_MAX_LOOT_BURDEN,
  rules: [
    {
      id: "skip-cracked",
      action: "skip",
      reason: "cracked junk",
      source: "default",
      match: { nameIncludes: ["Cracked"] },
    },
    {
      id: "keep-cloaks",
      action: "keep",
      reason: "cloak",
      source: "default",
      match: { category: ["apparel"], nameIncludes: ["Cloak"] },
    },
    {
      id: "keep-summon-gear",
      action: "keep",
      reason: "summon gear",
      source: "default",
      match: { nameIncludes: ["Encapsulated Spirit", "Essence"] },
    },
    {
      id: "keep-cantrips",
      action: "keep",
      reason: "cantrip",
      source: "default",
      match: { cantripOnly: true },
    },
    {
      id: "keep-untrained-buff-spells",
      action: "keep",
      reason: "untrained-school buff III+",
      source: "default",
      match: {
        beneficialSpellOnly: true,
        untrainedSchoolsOnly: true,
        minSpellPower: MIN_GAP_FILLER_SPELL_POWER,
      },
    },
  ],
};

function asStringArray(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new Error(`Expected "${field}" to be an array of strings.`);
  }
  const cleaned = value.map((v) => v.trim()).filter((v) => v.length > 0);
  return cleaned.length > 0 ? cleaned : undefined;
}

function asOptionalFiniteNumber(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Expected "${field}" to be a finite number.`);
  }
  return value;
}

function asOptionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new Error(`Expected "${field}" to be a boolean.`);
  }
  return value;
}

function parseRuleMatch(raw: unknown, ruleId: string): LootRuleMatch {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`Loot rule "${ruleId}" field "match" must be a JSON object.`);
  }
  const obj = raw as Record<string, unknown>;
  const match: LootRuleMatch = {};
  for (const key of STRING_ARRAY_MATCH_KEYS) {
    const val = asStringArray(obj[key], `rules[${ruleId}].match.${key}`);
    if (val) match[key] = val;
  }
  for (const key of NUMBER_MATCH_KEYS) {
    const val = asOptionalFiniteNumber(obj[key], `rules[${ruleId}].match.${key}`);
    if (val !== undefined) match[key] = val;
  }
  for (const key of BOOLEAN_MATCH_KEYS) {
    const val = asOptionalBoolean(obj[key], `rules[${ruleId}].match.${key}`);
    if (val !== undefined) match[key] = val;
  }
  if (Object.keys(match).length === 0) {
    throw new Error(`Loot rule "${ruleId}" must define at least one predicate in "match".`);
  }
  return match;
}

/** Validate and normalize a single `LootRule` JSON object. */
export function parseLootRule(raw: unknown): LootRule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Loot rule must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim() : "";
  if (!id) {
    throw new Error('Loot rule requires a non-empty string "id".');
  }
  if (obj.action !== "keep" && obj.action !== "skip") {
    throw new Error(`Loot rule "${id}" requires "action" to be "keep" or "skip".`);
  }
  const reason = typeof obj.reason === "string" ? obj.reason.trim() : "";
  if (!reason) {
    throw new Error(`Loot rule "${id}" requires a non-empty string "reason".`);
  }
  let source: LootRuleSource | undefined;
  if (obj.source !== undefined && obj.source !== null) {
    if (
      obj.source !== "user" &&
      obj.source !== "strategist" &&
      obj.source !== "tactical" &&
      obj.source !== "default"
    ) {
      throw new Error(
        `Loot rule "${id}" has invalid "source": expected user, strategist, tactical, or default.`,
      );
    }
    source = obj.source;
  }
  let expiresAt: string | undefined;
  if (obj.expiresAt !== undefined && obj.expiresAt !== null) {
    if (typeof obj.expiresAt !== "string" || Number.isNaN(Date.parse(obj.expiresAt))) {
      throw new Error(`Loot rule "${id}" has invalid ISO timestamp "expiresAt".`);
    }
    expiresAt = new Date(obj.expiresAt).toISOString();
  }
  const match = parseRuleMatch(obj.match, id);
  return {
    id,
    action: obj.action,
    reason,
    ...(source ? { source } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    match,
  };
}

/** Validate and normalize a raw JSON object into a canonical v2 `LootRulesDocument`. */
export function parseLootRulesDocument(raw: unknown, nowIso?: string): LootRulesDocument {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Loot rules document must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 2) {
    throw new Error(`Loot rules document must have "version": 2 (got ${String(obj.version)}).`);
  }
  let minValuePerBurden = DEFAULT_LOOT_RULES.minValuePerBurden;
  if (obj.minValuePerBurden !== undefined && obj.minValuePerBurden !== null) {
    if (
      typeof obj.minValuePerBurden !== "number" ||
      !Number.isFinite(obj.minValuePerBurden) ||
      obj.minValuePerBurden < 1
    ) {
      throw new Error('Loot rules document "minValuePerBurden" must be a finite number >= 1.');
    }
    minValuePerBurden = obj.minValuePerBurden;
  }
  let maxBurden = DEFAULT_LOOT_RULES.maxBurden;
  if (obj.maxBurden !== undefined && obj.maxBurden !== null) {
    if (
      typeof obj.maxBurden !== "number" ||
      !Number.isFinite(obj.maxBurden) ||
      obj.maxBurden < 0.2 ||
      obj.maxBurden > 1.0
    ) {
      throw new Error(
        'Loot rules document "maxBurden" must be a finite number between 0.2 and 1.0.',
      );
    }
    maxBurden = obj.maxBurden;
  }
  if (!Array.isArray(obj.rules)) {
    throw new Error('Loot rules document requires an array "rules".');
  }
  const rules = obj.rules.map(parseLootRule);
  const seen = new Set<string>();
  for (const r of rules) {
    if (seen.has(r.id)) {
      throw new Error(`Duplicate loot rule id "${r.id}".`);
    }
    seen.add(r.id);
  }
  const updatedAt =
    typeof obj.updatedAt === "string" && obj.updatedAt.trim().length > 0
      ? obj.updatedAt.trim()
      : (nowIso ?? new Date().toISOString());
  return { version: 2, updatedAt, minValuePerBurden, maxBurden, rules };
}

function cloneDefaultLootRules(nowIso?: string): LootRulesDocument {
  return {
    version: 2,
    updatedAt: nowIso ?? new Date().toISOString(),
    minValuePerBurden: DEFAULT_LOOT_RULES.minValuePerBurden,
    maxBurden: DEFAULT_LOOT_RULES.maxBurden,
    rules: DEFAULT_LOOT_RULES.rules.map((r) => ({ ...r, match: { ...r.match } })),
  };
}

/** Return a copy of `doc` with expired rules removed. */
export function pruneExpiredLootRules(
  doc: LootRulesDocument,
  nowMs: number = Date.now(),
): LootRulesDocument {
  const rules = doc.rules.filter((r) => !r.expiresAt || Date.parse(r.expiresAt) > nowMs);
  return rules.length === doc.rules.length ? doc : { ...doc, rules };
}

/** Idempotently insert or replace a rule by `id`, pruning expired rules along the way. */
export function upsertLootRule(
  doc: LootRulesDocument,
  ruleInput: unknown,
  nowIso: string = new Date().toISOString(),
): LootRulesDocument {
  const rule = parseLootRule(ruleInput);
  const nowMs = Date.parse(nowIso);
  const pruned = pruneExpiredLootRules(doc, nowMs);
  const idx = pruned.rules.findIndex((r) => r.id === rule.id);
  const rules =
    idx >= 0
      ? pruned.rules.map((existing, i) => (i === idx ? rule : existing))
      : [...pruned.rules, rule];
  return { ...pruned, updatedAt: nowIso, rules };
}

/** Remove a rule by `id`, pruning expired rules along the way. */
export function removeLootRule(
  doc: LootRulesDocument,
  id: string,
  nowIso: string = new Date().toISOString(),
): { doc: LootRulesDocument; removed: boolean } {
  const nowMs = Date.parse(nowIso);
  const pruned = pruneExpiredLootRules(doc, nowMs);
  const rules = pruned.rules.filter((r) => r.id !== id);
  return {
    doc: { ...pruned, updatedAt: nowIso, rules },
    removed: rules.length !== pruned.rules.length,
  };
}

export function loadLootRules(store: StateStore): LootRulesDocument {
  if (store.hasScope("character")) {
    const raw = store.get("character", LOOT_RULES_NAMESPACE);
    if (raw) {
      return parseLootRulesDocument(raw);
    }
  }
  return cloneDefaultLootRules();
}

/** Load `character/loot-rules.json` defensively, returning v2 defaults if absent or malformed. */
export function tryLoadLootRules(store: StateStore): LootRulesDocument {
  try {
    return loadLootRules(store);
  } catch {
    return cloneDefaultLootRules();
  }
}

export function saveLootRules(store: StateStore, doc: LootRulesDocument): void {
  store.set("character", LOOT_RULES_NAMESPACE, doc);
}

function isRuleFastPathOnly(match: LootRuleMatch): boolean {
  return (Object.keys(match) as (keyof LootRuleMatch)[]).every((key) =>
    FAST_PATH_MATCH_KEYS.has(key),
  );
}

function resolveItemSpells(
  detail: LiveApiSchemas["EntityDetail"] | null | undefined,
  spellCatalog?: ReadonlyMap<number, SpellCatalogEntry>,
): SpellCatalogEntry[] {
  const resolved: SpellCatalogEntry[] = [];
  for (const sp of readItemSpells(detail)) {
    if (sp.id !== null) {
      const catalogEntry = spellCatalog?.get(sp.id);
      if (catalogEntry) {
        resolved.push(catalogEntry);
        continue;
      }
    }
    if (sp.name !== null) {
      resolved.push({ name: sp.name });
    }
  }
  return resolved;
}

/**
 * Extract unbuffed base armor level via `readArmorLevels`, avoiding inflated comparisons
 * when worn gear carries active `Impenetrability` buffs.
 */
export function extractBaseArmorLevel(
  detail: LiveApiSchemas["EntityDetail"] | null | undefined,
): number | null {
  return readArmorLevels(detail).unbuffed;
}

/** Build a `slot -> weakest worn unbuffed AL` lookup map from appraised equipped items. */
export function buildWornBaseArmorBySlot(
  equippedDetails: readonly (LiveApiSchemas["EntityDetail"] | null | undefined)[],
): Map<string, number> {
  const bySlot = new Map<string, number>();
  for (const detail of equippedDetails) {
    const al = extractBaseArmorLevel(detail);
    if (al === null || al <= 0) continue;
    for (const slot of readCoverageSlots(detail)) {
      const prev = bySlot.get(slot);
      if (prev === undefined || al < prev) {
        bySlot.set(slot, al);
      }
    }
  }
  return bySlot;
}

function extractWeaponInfo(detail: LiveApiSchemas["EntityDetail"] | null | undefined): {
  skill: string | null;
  maxDamage: number | null;
} {
  const profile = detail?.weaponProfile;
  const profileSkill =
    typeof profile?.weaponSkillName === "string" && profile.weaponSkillName.trim().length > 0
      ? profile.weaponSkillName
      : null;
  const profileDamage =
    typeof profile?.damage === "number" && Number.isFinite(profile.damage) && profile.damage > 0
      ? profile.damage
      : null;
  if (profileSkill !== null && profileDamage !== null) {
    return { skill: profileSkill, maxDamage: profileDamage };
  }
  const weapon = readInspectionDetails(detail)?.weapon;
  const obj =
    weapon && typeof weapon === "object"
      ? (weapon as {
          skill?: unknown;
          damage?: { max?: unknown; unbuffedMax?: unknown } | null;
          maxDamage?: unknown;
        })
      : null;
  const skill = profileSkill ?? (typeof obj?.skill === "string" ? obj.skill : null);
  const maxDamage =
    profileDamage ??
    (typeof obj?.damage?.unbuffedMax === "number"
      ? obj.damage.unbuffedMax
      : typeof obj?.damage?.max === "number"
        ? obj.damage.max
        : typeof obj?.maxDamage === "number"
          ? obj.maxDamage
          : null);
  return { skill, maxDamage };
}

/** Check whether picking up an item would keep the player at or above `maxBurden`. */
export function checkBurdenLimit(
  currentBurden: number,
  itemBurdenUnits: number | null | undefined,
  maxBurdenUnits: number | null | undefined,
  maxBurden: number,
): { exceeds: boolean; projectedBurden: number } {
  const cur = Number.isFinite(currentBurden) ? currentBurden : 0;
  if (cur >= maxBurden) {
    return { exceeds: true, projectedBurden: cur };
  }
  if (
    typeof itemBurdenUnits === "number" &&
    itemBurdenUnits > 0 &&
    typeof maxBurdenUnits === "number" &&
    maxBurdenUnits > 0
  ) {
    const projectedBurden = cur + itemBurdenUnits / maxBurdenUnits;
    return { exceeds: projectedBurden > maxBurden, projectedBurden };
  }
  return { exceeds: false, projectedBurden: cur };
}

function matchesFastPathPredicates(
  m: LootRuleMatch,
  item: Pick<LiveApiSchemas["InventoryItemView"], "name" | "category" | "isRare">,
): boolean {
  if (m.nameIncludes) {
    const lower = item.name.toLowerCase();
    if (!m.nameIncludes.some((p) => lower.includes(p.toLowerCase()))) return false;
  }
  if (m.category) {
    const cat = (item.category ?? "").toLowerCase();
    if (!m.category.some((c) => cat === c.toLowerCase())) return false;
  }
  if (m.isRare !== undefined && Boolean(item.isRare) !== m.isRare) {
    return false;
  }
  return true;
}

function matchesRule(
  rule: LootRule,
  item: Pick<LiveApiSchemas["InventoryItemView"], "name" | "category" | "isRare">,
  detail: LiveApiSchemas["EntityDetail"] | null,
  ctx: LootEvaluationContext,
): boolean {
  const m = rule.match;
  if (!matchesFastPathPredicates(m, item)) {
    return false;
  }
  if (!detail) {
    return isRuleFastPathOnly(m);
  }

  const { value, burden } = readItemValueAndBurden(detail);
  if (m.maxItemBurden !== undefined && burden > m.maxItemBurden) {
    return false;
  }
  if (m.minValuePerBurden !== undefined) {
    const ratio = value / Math.max(1, burden);
    if (value <= 0 || ratio < m.minValuePerBurden) return false;
  }
  if (m.requireActivable === true && !checkItemRequirements(detail, ctx.skillLevels).activable) {
    return false;
  }

  if (
    m.cantripOnly !== undefined ||
    m.beneficialSpellOnly !== undefined ||
    m.spellSchools !== undefined ||
    m.untrainedSchoolsOnly !== undefined ||
    m.minSpellPower !== undefined
  ) {
    const spells = resolveItemSpells(detail, ctx.spellCatalog);
    const schoolFilter = m.spellSchools
      ? new Set(m.spellSchools.map((s) => normalizeIdentifierKey(s)))
      : null;
    const untrainedNorm = ctx.untrainedSchools
      ? new Set([...ctx.untrainedSchools].map((s) => normalizeIdentifierKey(s)))
      : null;
    const matchedSpell = spells.some((sp) => {
      if (m.cantripOnly === true && !CANTRIP_SPELL_RE.test(sp.name)) return false;
      if (m.beneficialSpellOnly === true && sp.isBeneficial !== true) return false;
      if (m.minSpellPower !== undefined && (sp.power ?? 0) < m.minSpellPower) return false;
      if (schoolFilter) {
        if (!sp.school || !schoolFilter.has(normalizeIdentifierKey(sp.school))) return false;
      }
      if (m.untrainedSchoolsOnly === true) {
        if (!untrainedNorm || untrainedNorm.size === 0) return false;
        if (!sp.school || !untrainedNorm.has(normalizeIdentifierKey(sp.school))) return false;
      }
      return true;
    });
    if (!matchedSpell) return false;
  }

  if (m.minArmorDelta !== undefined) {
    const itemAl = extractBaseArmorLevel(detail);
    const slots = readCoverageSlots(detail);
    if (itemAl === null || itemAl <= 0 || slots.length === 0) return false;
    const worn = ctx.wornBaseArmorBySlot;
    const qualifies = slots.some((slot) => {
      const currentAl = worn?.get(slot) ?? 0;
      return itemAl - currentAl >= (m.minArmorDelta as number);
    });
    if (!qualifies) return false;
  }

  if (m.weaponSkill !== undefined || m.minWeaponMaxDamage !== undefined) {
    const { skill, maxDamage } = extractWeaponInfo(detail);
    if (m.weaponSkill) {
      if (!skill) return false;
      const skillNorm = normalizeIdentifierKey(skill);
      if (!m.weaponSkill.some((ws) => normalizeIdentifierKey(ws) === skillNorm)) return false;
    }
    if (m.minWeaponMaxDamage !== undefined) {
      if (maxDamage === null || maxDamage < m.minWeaponMaxDamage) return false;
    }
  }

  return true;
}

function evaluateHealingKit(
  itemName: string,
  bestCarriedKitRank: number,
): LootCandidateDecision | null {
  const kitRank = healingKitTierRank(itemName);
  if (kitRank <= 0) return null;
  if (
    kitRank > bestCarriedKitRank ||
    (bestCarriedKitRank === 0 && kitRank >= MIN_AUTO_PICKUP_KIT_RANK)
  ) {
    return { action: "keep", reason: "kit-upgrade", weightless: false, kitRank };
  }
  return { action: "skip", reason: "inferior-kit", kitRank };
}

/**
 * Pure deterministic loot classifier shared by `src/tasks/loot.ts` and any future auto-loot hook.
 * Evaluates ordered rules strictly top-down (first matching rule wins): when `detail` is `null`,
 * stops at the first non-fast-path rule whose fast-path predicates match and requests appraisal
 * instead of letting a later fast-path rule shadow it.
 */
export function evaluateLootCandidate(
  item: Pick<LiveApiSchemas["InventoryItemView"], "name" | "category" | "isRare" | "stackCount">,
  detail: LiveApiSchemas["EntityDetail"] | null,
  ctx: LootEvaluationContext,
): LootCandidateDecision {
  const nowMs = ctx.nowMs ?? Date.now();
  const activeRules = (ctx.rules ?? DEFAULT_LOOT_RULES.rules).filter(
    (r) => !r.expiresAt || Date.parse(r.expiresAt) > nowMs,
  );

  // Built-in zero-appraisal rares and currency are always kept unconditionally before rules.
  if (detail === null) {
    if (item.isRare) {
      return { action: "keep", reason: "rare", weightless: true };
    }
    if (item.category === "money" || /\btrade note\b|\bpyreal\b/i.test(item.name)) {
      return { action: "keep", reason: "currency", weightless: true };
    }
    for (const rule of activeRules) {
      if (!matchesFastPathPredicates(rule.match, item)) continue;
      if (isRuleFastPathOnly(rule.match)) {
        return rule.action === "keep"
          ? { action: "keep", reason: rule.reason, ruleId: rule.id, weightless: false }
          : { action: "skip", reason: rule.reason, ruleId: rule.id };
      }
      // An earlier appraisal-dependent rule might match; healing kits never carry spells/armor/
      // weapons, so resolve built-in kit upgrades without wasting an appraisal RTT unless an
      // explicit fast-path rule above already handled them.
      const kitDecision = evaluateHealingKit(item.name, ctx.bestCarriedKitRank);
      return kitDecision ?? { action: "appraise" };
    }
    return evaluateHealingKit(item.name, ctx.bestCarriedKitRank) ?? { action: "appraise" };
  }

  const { value, burden } = readItemValueAndBurden(detail);
  for (const rule of activeRules) {
    if (matchesRule(rule, item, detail, ctx)) {
      const isCantrip = rule.match.cantripOnly === true;
      return rule.action === "keep"
        ? {
            action: "keep",
            reason: rule.reason,
            ruleId: rule.id,
            weightless: burden === 0,
            ...(burden > 0 ? { itemBurden: burden } : {}),
            ...(isCantrip ? { isCantrip: true } : {}),
          }
        : { action: "skip", reason: rule.reason, ruleId: rule.id };
    }
  }
  const kitDecision = evaluateHealingKit(item.name, ctx.bestCarriedKitRank);
  if (kitDecision) return kitDecision;
  if (value <= 0) {
    return { action: "skip", reason: "no-value" };
  }
  if (burden === 0) {
    return { action: "keep", reason: "weightless-valuable", weightless: true };
  }
  const ratio = value / Math.max(1, burden);
  if (ratio >= ctx.minValuePerBurden) {
    return {
      action: "keep",
      reason: `value/bu=${Math.round(ratio)}`,
      weightless: false,
      itemBurden: burden,
    };
  }
  return { action: "skip", reason: `low-ratio(${Math.round(ratio)})` };
}
