import type { LiveApiSchemas } from "../protocol/types.js";
import type { SessionDigest } from "./audit-session.js";
import { inferOwnedAmmoFromItem } from "./loadout.js";
import { formatHexId, toUint32 } from "./spatial.js";
import { extractSkillLevels } from "./spell-helpers.js";

/** AC carry capacity multiplier: 100% burden equals `buffed Strength * 150` burden units. */
export const BURDEN_UNITS_PER_STRENGTH = 150;
/** Vanilla EoR specialization credit budget across all specialized skills. */
export const SPECIALIZATION_CREDITS_CAP = 70;
/** Minimum worn armor pieces before warning that 0 pieces carry active Impenetrability. */
export const MIN_ARMOR_PIECES_FOR_IMPEN_WARNING = 4;
/** Fallback burden units per arrow/quarrel/dart when unappraised (ACE standard/Deadly ammo = 5 BU). */
export const DEFAULT_AMMO_BURDEN_UNITS = 5;
/** Maximum cheapest trainable next-rank entries surfaced in `ProgressionDigest`. */
export const MAX_CHEAPEST_NEXT_RANKS = 10;
/** Minimum unbuffed AL improvement required to flag a backpack armor piece as an upgrade. */
export const MIN_AUDIT_ARMOR_DELTA = 20;
/** Threshold (seconds) below which an active cast buff is flagged as expiring soon (10 min). */
export const EXPIRING_BUFF_THRESHOLD_SEC = 10 * 60;
/** Buffs at or above this remaining duration (6h) are treated as permanent/aura gems. */
export const PERMANENT_BUFF_DURATION_SEC = 6 * 60 * 60;
/** Base Arcane Lore margin below which a minor Vitae penalty can deactivate equipped gear. */
export const MIN_ARCANE_LORE_VITAE_MARGIN = 15;
/** Burden fraction at or above which snapshot and loadout audits warn about loot-cap pressure. */
export const HIGH_BURDEN_WARNING_THRESHOLD = 0.85;
/** Burden fraction at or above which AC severely penalizes movement and jumping (overburdened). */
export const OVERBURDENED_THRESHOLD = 1.0;
/** Vanilla EoR main pack (`Pack0`) item capacity excluding side container slots. */
export const MAX_MAIN_PACK_SLOTS = 102;
/** Maximum wearable/carried side pack count in Vanilla EoR (`Pack0` + 7 side packs). */
export const MAX_SIDE_PACKS = 7;
/** Free inventory slot count at or below which snapshot and loot warn about imminent bag full. */
export const LOW_FREE_SLOTS_WARNING_THRESHOLD = 10;

export interface InventoryBagSlotSummary {
  guid: string;
  name: string;
  used: number;
  capacity: number;
  free: number;
}

export interface InventorySlotSummary {
  used: number;
  capacity: number;
  free: number;
  /** Number of carried side packs (excluding `Pack0`). */
  sidePackCount: number;
  bags: InventoryBagSlotSummary[];
}

/**
 * Summarize carried inventory slot usage across Pack0 and side containers, excluding
 * `openWorldContainer` so an open corpse/chest is never counted as player bag space.
 * Clamps per-bag free space at `0` so an overflowing Pack0 cannot cancel free slots in side packs.
 */
export function summarizeInventorySlots(
  inventory:
    | Pick<LiveApiSchemas["InventoryView"], "containers" | "openWorldContainer">
    | null
    | undefined,
  selfGuid?: number | null,
): InventorySlotSummary | null {
  if (!inventory) return null;
  const openWorld =
    inventory.openWorldContainer !== null && inventory.openWorldContainer !== undefined
      ? toUint32(inventory.openWorldContainer)
      : null;
  const selfU32 = selfGuid !== null && selfGuid !== undefined ? toUint32(selfGuid) : null;
  const bags: InventoryBagSlotSummary[] = [];
  let totalUsed = 0;
  let totalCapacity = 0;
  let totalFree = 0;

  for (const container of inventory.containers) {
    const cGuid = toUint32(container.guid);
    if (openWorld !== null && cGuid === openWorld) continue;
    const isMainPack = selfU32 !== null && cGuid === selfU32;
    const capacity =
      typeof container.itemCapacity === "number" &&
      Number.isFinite(container.itemCapacity) &&
      container.itemCapacity > 0
        ? container.itemCapacity
        : isMainPack
          ? MAX_MAIN_PACK_SLOTS
          : null;
    if (capacity === null) continue;
    const usedItems = container.items.filter(
      (i) => !isMainPack || i.category !== "container",
    ).length;
    const pending =
      typeof container.pendingItemCount === "number" && container.pendingItemCount > 0
        ? container.pendingItemCount
        : 0;
    const used = usedItems + pending;
    const free = Math.max(0, capacity - used);
    bags.push({
      guid: formatHexId(cGuid),
      name: isMainPack ? "Pack0" : container.name || formatHexId(cGuid),
      used,
      capacity,
      free,
    });
    totalUsed += used;
    totalCapacity += capacity;
    totalFree += free;
  }

  if (bags.length === 0) return null;
  const sidePackCount = Math.max(0, bags.length - 1);
  return { used: totalUsed, capacity: totalCapacity, free: totalFree, sidePackCount, bags };
}

/** Format a compact per-bag slot breakdown (e.g. `Pack0 104/102, Pack 1 24/24`). */
export function formatInventorySlotBreakdown(summary: InventorySlotSummary): string {
  return summary.bags.map((b) => `${b.name} ${b.used}/${b.capacity}`).join(", ");
}

/** Format a full/low/overflow inventory-slot warning (plus under-equipped side-pack warning). */
export function formatInventorySlotsWarning(
  summary: InventorySlotSummary | null | undefined,
): string | null {
  if (!summary || summary.capacity <= 0) return null;
  const breakdown = formatInventorySlotBreakdown(summary);
  const warnings: string[] = [];
  if (summary.free === 0) {
    warnings.push(
      `Inventory full: 0 free slot(s) (${breakdown}) — vendor/drop clutter before looting; pickups will fail with "No open inventory slots".`,
    );
  } else if (summary.free <= LOW_FREE_SLOTS_WARNING_THRESHOLD) {
    warnings.push(
      `Low inventory space: ${summary.free} free slot(s) (${breakdown}) — vendor/drop clutter soon.`,
    );
  } else if (summary.bags.some((b) => b.used > b.capacity)) {
    warnings.push(
      `Pack overflow (${breakdown}) — a pack exceeds capacity; ${summary.free} free slot(s) remain in other bags.`,
    );
  }
  if (summary.sidePackCount < MAX_SIDE_PACKS) {
    warnings.push(
      `Only ${summary.sidePackCount}/${MAX_SIDE_PACKS} side packs — buy 65p vendor Packs`,
    );
  }
  return warnings.length > 0 ? warnings.join(" | ") : null;
}

export type BurdenGuardLevel = "ok" | "high" | "overburdened";

export interface BurdenGuardResult {
  level: BurdenGuardLevel;
  /** Raw burden fraction, or `null` when unavailable/non-finite. */
  burden: number | null;
  /** Rounded integer percentage (`Math.round(burden * 100)`), or `null` when unavailable. */
  pct: number | null;
  /** Actionable warning message when `level !== "ok"`, otherwise `null`. */
  warning: string | null;
}

/** Classify player burden against the high-burden (85%) and overburdened (100%) thresholds. */
export function evaluateBurdenGuard(burden: number | null | undefined): BurdenGuardResult {
  if (typeof burden !== "number" || !Number.isFinite(burden)) {
    return { level: "ok", burden: null, pct: null, warning: null };
  }
  const pct = Math.round(burden * 100);
  if (burden >= OVERBURDENED_THRESHOLD) {
    const thresholdPct = Math.round(OVERBURDENED_THRESHOLD * 100);
    return {
      level: "overburdened",
      burden,
      pct,
      warning: `OVERBURDENED: ${pct}% (>=${thresholdPct}%) — movement/jumping severely penalized; drop, vendor, or compact items (or pass --allow-overburdened).`,
    };
  }
  if (burden >= HIGH_BURDEN_WARNING_THRESHOLD) {
    const thresholdPct = Math.round(HIGH_BURDEN_WARNING_THRESHOLD * 100);
    return {
      level: "high",
      burden,
      pct,
      warning: `High burden: ${pct}% (>=${thresholdPct}%) — loot rules may skip items; vendor clutter or compact Pyreals.`,
    };
  }
  return { level: "ok", burden, pct, warning: null };
}

/** Format a high-burden or overburdened warning when `burden` reaches `HIGH_BURDEN_WARNING_THRESHOLD`. */
export function formatHighBurdenWarning(burden: number | null | undefined): string | null {
  return evaluateBurdenGuard(burden).warning;
}

export interface ExpiringBuffEntry {
  spellId: number;
  spellName: string;
  remainingSeconds: number;
}

/** Format a concise warning for active cast buffs expiring within `EXPIRING_BUFF_THRESHOLD_SEC`. */
export function formatExpiringBuffsWarning(
  expiringBuffs: readonly ExpiringBuffEntry[],
): string | null {
  if (expiringBuffs.length === 0) return null;
  return `${expiringBuffs.length} buff(s) expiring <${Math.round(EXPIRING_BUFF_THRESHOLD_SEC / 60)}m (${expiringBuffs
    .slice(0, 3)
    .map((b) => `${b.spellName} ${b.remainingSeconds}s`)
    .join(", ")})`;
}

export interface LaunchWarningsSummary {
  warnings: string[];
  burden: number | null;
  inventorySlots: InventorySlotSummary | null;
  sidePackCount: number | null;
  expiringBuffs: ExpiringBuffEntry[];
}

/**
 * Collect compact, high-signal health warnings (burden, inventory slots, side packs, expiring
 * cast buffs) suitable for echoing on `./bot run` task-launch responses without live appraisals.
 */
export function collectLaunchWarnings(input: {
  self?: Pick<LiveApiSchemas["SelfView"], "guid" | "burden"> | null;
  inventory?:
    | Pick<LiveApiSchemas["InventoryView"], "containers" | "openWorldContainer">
    | null
    | undefined;
  enchantments?: LiveApiSchemas["ResolvedEnchantments"] | null;
  knownSpells?: readonly Pick<LiveApiSchemas["SpellDefinitionView"], "id" | "name">[] | null;
}): LaunchWarningsSummary {
  const warnings: string[] = [];
  const burden =
    typeof input.self?.burden === "number" && Number.isFinite(input.self.burden)
      ? Number(input.self.burden.toFixed(2))
      : null;
  const burdenWarning = formatHighBurdenWarning(input.self?.burden);
  if (burdenWarning) {
    warnings.push(burdenWarning);
  }
  const inventorySlots = summarizeInventorySlots(input.inventory, input.self?.guid ?? null);
  const sidePackCount = inventorySlots?.sidePackCount ?? null;
  const slotsWarning = formatInventorySlotsWarning(inventorySlots);
  if (slotsWarning) {
    warnings.push(slotsWarning);
  }
  const expiringBuffs = getActiveCastBuffsByCategory(input.enchantments, input.knownSpells).filter(
    (entry) => entry.remainingSeconds < EXPIRING_BUFF_THRESHOLD_SEC,
  );
  const buffsWarning = formatExpiringBuffsWarning(expiringBuffs);
  if (buffsWarning) {
    warnings.push(buffsWarning);
  }
  return { warnings, burden, inventorySlots, sidePackCount, expiringBuffs };
}

const ALL_RESISTANCE_ELEMENTS = [
  "acid",
  "bludgeon",
  "cold",
  "electric",
  "fire",
  "pierce",
  "slash",
] as const;

const CORE_ARMOR_COVERAGE_SLOTS = [
  "head",
  "chest",
  "abdomen",
  "upperarms",
  "lowerarms",
  "hands",
  "upperlegs",
  "lowerlegs",
  "feet",
] as const;

const JEWELRY_SLOT_RE = /^(wrist-wear|finger-wear|neck-wear)/i;
const IMPENETRABILITY_SPELL_ID_SET = new Set([1481, 1482, 1483, 1484, 1485, 1486, 2106, 4407]);

export interface AuditArmorSlotSummary {
  guid: string;
  name: string;
  coverage: string[];
  /** Base unbuffed AL, or `null` when h3d omitted `unbuffed` on an actively Impen-buffed item. */
  unbuffedAl: number | null;
  effectiveAl: number | null;
  /** True when `effectiveAl` is currently inflated by an active Impenetrability enchantment. */
  hasImpenetrability: boolean;
}

export interface AuditZeroManaItem {
  guid: string;
  name: string;
  slots: string[];
  currentMana: number;
  maxMana: number;
}

export interface AuditBackpackUpgrade {
  guid: string;
  name: string;
  coverage: string[];
  unbuffedAl: number;
  wornAl: number;
  deltaAl: number;
  burden: number | null;
  activable: boolean;
  missingReqs: string[];
}

export interface AuditDeadJewelry {
  guid: string;
  name: string;
  slots: string[];
  spellIds: number[];
  reason: string;
}

export interface LoadoutDigest {
  vitaePct: number;
  burden: { current: number | null; maxUnits: number | null };
  /** Carried side pack count excluding `Pack0`, or `null` when inventory slots were omitted. */
  sidePackCount: number | null;
  missingProtections: string[];
  expiringBuffs: Array<{ spellId: number; spellName: string; remainingSeconds: number }>;
  armorCoverage: AuditArmorSlotSummary[];
  /** Core body armor slots not covered by any equipped armor item (empty when `equipmentDetails` omitted). */
  missingCoverage: string[];
  /** Equipped items with inherent spells whose cached appraisal shows `0 / maxMana`. */
  zeroManaEquipped: AuditZeroManaItem[];
  backpackArmorUpgrades: AuditBackpackUpgrade[];
  overriddenJewelry: AuditDeadJewelry[];
  arcaneLore: {
    base: number | null;
    maxEquippedReq: number | null;
    margin: number | null;
    limitingItem: string | null;
  };
  warnings: string[];
}

export interface ProgressionNextRankEntry {
  kind: "attribute" | "vital" | "skill";
  name: string;
  ranks: number;
  maxRanks: number | null;
  /** Remaining incremental XP needed to purchase the next single rank (`nextRankXp - spentXp`). */
  nextRankXp: number;
}

export interface ProgressionTrainedSkill {
  name: string;
  training: "trained" | "specialized";
  ranks: number;
  base: number;
  effective: number;
  trainCost: number | null;
  specCost: number | null;
}

export interface ProgressionAmmoStackSummary {
  name: string;
  damageTypes: string[];
  count: number;
  burdenUnits: number;
  /** True when `burdenUnits` used `DEFAULT_AMMO_BURDEN_UNITS` because no appraisal was cached. */
  estimated: boolean;
}

/**
 * Deterministic progression, credit, self-only buff coverage, and ammo-burden summary so Strategist
 * never has to hand-compute XP ROI curves, Item Magic gaps, or arrow encumbrance from raw dumps.
 */
export interface ProgressionDigest {
  unspentXp: number;
  unspentCredits: number;
  specCreditsUsed: number;
  specCreditsCap: number;
  cheapestNextRanks: ProgressionNextRankEntry[];
  trainedSkills: ProgressionTrainedSkill[];
  /** Strictly self-only capabilities that buff bots CANNOT cast on other players. */
  selfOnlyCoverage: {
    hasItemEnchantment: boolean;
    hasManaConversion: boolean;
    hasPortalTieSpell: boolean;
    armorPieceCount: number;
    armorWithImpenCount: number;
    /** Fraction of the recent session window spent in `travel` tasks (0..1), or `null` if < 1m. */
    travelTimeShare: number | null;
  };
  ammoBurden: {
    stacks: ProgressionAmmoStackSummary[];
    totalCount: number;
    totalBurdenUnits: number;
    pctOfMaxBurden: number | null;
  };
}

/** Minimal structural shape shared by `EntityDetail` and `StrategistGearDetail` for inspection readers. */
export interface InspectableItem {
  guid?: number | undefined;
  name?: string | undefined;
  slots?: readonly string[] | undefined;
  inspection?: LiveApiSchemas["ObjectInspectionView"] | null | undefined;
  keyProps?: Readonly<Record<string, number | string | boolean>> | undefined;
  properties?: { ints?: Readonly<Record<string, number>> | null | undefined } | null | undefined;
}

/** Normalize skill/school/stat identifiers across AC views (e.g. `"Two Handed Combat"` -> `"twohandedcombat"`). */
export function normalizeIdentifierKey(raw: string): string {
  return raw.replace(/[^a-z0-9]/gi, "").toLowerCase();
}

/** Compute `100%` AC burden capacity (`buffed Strength * 150`), or `null` if unavailable. */
export function extractMaxBurdenUnits(
  sheet: Pick<LiveApiSchemas["CharacterSheetView"], "attributes"> | null | undefined,
): number | null {
  const attrs = sheet?.attributes;
  if (!Array.isArray(attrs)) return null;
  for (const attr of attrs) {
    const attrType =
      typeof attr?.attrType === "string" ? normalizeIdentifierKey(attr.attrType) : "";
    if (attrType === "strength" || attrType === "strengthattr") {
      if (typeof attr.current === "number" && Number.isFinite(attr.current) && attr.current > 0) {
        return attr.current * BURDEN_UNITS_PER_STRENGTH;
      }
    }
  }
  return null;
}

function readIntProp(item: InspectableItem | null | undefined, key: string): number | null {
  const fromKeyProps = item?.keyProps?.[key];
  if (typeof fromKeyProps === "number" && Number.isFinite(fromKeyProps)) return fromKeyProps;
  const fromInts = item?.properties?.ints?.[key];
  if (typeof fromInts === "number" && Number.isFinite(fromInts)) return fromInts;
  return null;
}

export function readInspectionDetails(
  item: InspectableItem | null | undefined,
): Record<string, unknown> | null {
  const details = item?.inspection?.details;
  return details && typeof details === "object" && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : null;
}

export function readCoverageSlots(item: InspectableItem | null | undefined): string[] {
  const cov = readInspectionDetails(item)?.coverage;
  if (!Array.isArray(cov)) return [];
  return cov.filter((s): s is string => typeof s === "string").map((s) => s.trim().toLowerCase());
}

export function readItemSpells(
  item: InspectableItem | null | undefined,
): Array<{ id: number | null; name: string | null; role: string | null }> {
  const details = readInspectionDetails(item);
  if (!details) return [];
  let rawSpells: unknown[] | null = null;
  if (Array.isArray(details.spells)) {
    rawSpells = details.spells;
  } else {
    for (const nestedKey of ["magic", "enchantment"] as const) {
      const nested = details[nestedKey];
      if (nested && typeof nested === "object" && "spells" in nested) {
        const candidate = (nested as { spells?: unknown }).spells;
        if (Array.isArray(candidate)) {
          rawSpells = candidate;
          break;
        }
      }
    }
  }
  if (!rawSpells) return [];
  const out: Array<{ id: number | null; name: string | null; role: string | null }> = [];
  for (const raw of rawSpells) {
    if (typeof raw === "string") {
      out.push({ id: null, name: raw, role: null });
      continue;
    }
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as { id?: unknown; name?: unknown; role?: unknown };
    const id = typeof obj.id === "number" && Number.isFinite(obj.id) ? obj.id : null;
    const name = typeof obj.name === "string" ? obj.name : null;
    const role = typeof obj.role === "string" ? obj.role : null;
    if (id !== null || name !== null) {
      out.push({ id, name, role });
    }
  }
  return out;
}

/**
 * Read base unbuffed vs effective armor level. Refuses to treat Impenetrability-inflated
 * `effective` AL as `unbuffed` when h3d leaves `armor.unbuffed` null.
 */
export function readArmorLevels(item: InspectableItem | null | undefined): {
  unbuffed: number | null;
  effective: number | null;
  hasActiveImpen: boolean;
} {
  const armor = readInspectionDetails(item)?.armor;
  const armorObj = armor && typeof armor === "object" ? (armor as Record<string, unknown>) : null;
  const unbuffed =
    typeof armorObj?.unbuffed === "number" && Number.isFinite(armorObj.unbuffed)
      ? armorObj.unbuffed
      : null;
  const effective =
    typeof armorObj?.effective === "number" && Number.isFinite(armorObj.effective)
      ? armorObj.effective
      : readIntProp(item, "ArmorLevel");
  // Only active cast enchantments inflate `armor.effective` / `ArmorLevel`; latent `role: "item"`
  // Impenetrability spells are not baked into `ArmorLevel` in AC appraisals.
  const hasActiveImpen =
    armorObj?.enchantment === "beneficial" ||
    readItemSpells(item).some(
      (sp) =>
        sp.role === "active-enchantment" &&
        sp.id !== null &&
        IMPENETRABILITY_SPELL_ID_SET.has(sp.id),
    );
  if (unbuffed !== null) {
    return { unbuffed, effective, hasActiveImpen };
  }
  if (effective !== null && !hasActiveImpen) {
    return { unbuffed: effective, effective, hasActiveImpen: false };
  }
  return { unbuffed: null, effective, hasActiveImpen };
}

export function readItemMana(
  item: InspectableItem | null | undefined,
): { current: number; max: number } | null {
  const manaObj = readInspectionDetails(item)?.mana;
  const obj = manaObj && typeof manaObj === "object" ? (manaObj as Record<string, unknown>) : null;
  const current =
    typeof obj?.current === "number" && Number.isFinite(obj.current)
      ? obj.current
      : readIntProp(item, "ItemCurMana");
  const max =
    typeof obj?.max === "number" && Number.isFinite(obj.max)
      ? obj.max
      : readIntProp(item, "ItemMaxMana");
  if (current === null || max === null || max <= 0) return null;
  return { current, max };
}

export function readItemValueAndBurden(item: InspectableItem | null | undefined): {
  value: number;
  burden: number;
} {
  const detailsObj = readInspectionDetails(item);
  const propValue = readIntProp(item, "Value");
  const propBurden = readIntProp(item, "EncumbranceVal");
  const value =
    propValue !== null
      ? propValue
      : typeof detailsObj?.value === "number" && Number.isFinite(detailsObj.value)
        ? detailsObj.value
        : 0;
  const burden =
    propBurden !== null
      ? propBurden
      : typeof detailsObj?.burden === "number" && Number.isFinite(detailsObj.burden)
        ? detailsObj.burden
        : 0;
  return { value, burden };
}

export function readItemSkillRequirements(
  item: InspectableItem | null | undefined,
): Array<{ skill: string; minimum: number }> {
  const out: Array<{ skill: string; minimum: number }> = [];
  const details = readInspectionDetails(item);
  const useReqs = details?.useRequirements;
  if (Array.isArray(useReqs)) {
    for (const raw of useReqs) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as {
        type?: unknown;
        data?: { skill?: unknown; requirement?: { minimum?: unknown } };
      };
      if (
        entry.type === "skill" &&
        typeof entry.data?.skill === "string" &&
        typeof entry.data?.requirement?.minimum === "number"
      ) {
        out.push({ skill: entry.data.skill, minimum: entry.data.requirement.minimum });
      }
    }
  }
  const wieldReqs = details?.wieldRequirements;
  if (Array.isArray(wieldReqs)) {
    for (const raw of wieldReqs) {
      if (!raw || typeof raw !== "object") continue;
      const entry = raw as { skill?: unknown; value?: unknown; threshold?: unknown };
      const minimum =
        typeof entry.value === "number"
          ? entry.value
          : typeof entry.threshold === "number"
            ? entry.threshold
            : null;
      if (typeof entry.skill === "string" && minimum !== null) {
        out.push({ skill: entry.skill, minimum });
      }
    }
  }
  return out;
}

export function checkItemRequirements(
  item: InspectableItem | null | undefined,
  skillLevels: ReadonlyMap<string, number> | undefined,
): { activable: boolean; missingReqs: string[] } {
  const missingReqs: string[] = [];
  if (!skillLevels || skillLevels.size === 0) return { activable: true, missingReqs };
  for (const req of readItemSkillRequirements(item)) {
    const have = skillLevels.get(normalizeIdentifierKey(req.skill));
    if (have !== undefined && have < req.minimum) {
      missingReqs.push(`${req.skill} ${have}<${req.minimum}`);
    }
  }
  return { activable: missingReqs.length === 0, missingReqs };
}

const ARMOR_BODY_SLOT_RE =
  /^(?:head|chest|abdomen|upper-?arms?|lower-?arms?|hands?|upper-?legs?|lower-?legs?|feet|foot)(?:-armor|-wear)$/i;

/** Return core body armor slots not covered by any equipped armor item (empty when `items` is empty). */
export function findMissingArmorCoverage(items: readonly InspectableItem[]): string[] {
  if (items.length === 0) return [];
  const covered = new Set<string>();
  let hasUnappraisedBodyItem = false;
  for (const item of items) {
    const { unbuffed, effective } = readArmorLevels(item);
    const displayAl = unbuffed ?? effective;
    if (displayAl === null || displayAl <= 0) {
      if (displayAl === null && (item.slots ?? []).some((slot) => ARMOR_BODY_SLOT_RE.test(slot))) {
        hasUnappraisedBodyItem = true;
      }
      continue;
    }
    for (const slot of readCoverageSlots(item)) {
      covered.add(slot);
    }
  }
  // Right after reconnect before appraisals populate, skip false-alarming all 9 slots.
  if (covered.size === 0 && hasUnappraisedBodyItem) return [];
  return CORE_ARMOR_COVERAGE_SLOTS.filter((slot) => !covered.has(slot));
}

/**
 * Collapse active beneficial cast buffs (excluding 0s item passives and >=6h permanent gems) to
 * the longest remaining duration per spell category so overridden lower layers never false-alarm.
 */
export function getActiveCastBuffsByCategory(
  enchantments: LiveApiSchemas["ResolvedEnchantments"] | null | undefined,
  knownSpells?: readonly Pick<LiveApiSchemas["SpellDefinitionView"], "id" | "name">[] | null,
): Array<{ spellId: number; spellName: string; remainingSeconds: number }> {
  if (!enchantments) return [];
  const spellNameById = new Map<number, string>();
  for (const sp of knownSpells ?? []) {
    spellNameById.set(sp.id, sp.name);
  }
  const maxByCat = new Map<
    string | number,
    { spellId: number; spellName: string; remainingSeconds: number }
  >();
  let uncategorizedIdx = 0;
  for (const inst of enchantments.instances ?? []) {
    const rem = inst.remainingSeconds;
    if (
      inst.kind !== "beneficial" ||
      typeof rem !== "number" ||
      rem <= 0 ||
      rem >= PERMANENT_BUFF_DURATION_SEC
    ) {
      continue;
    }
    const spellId = inst.key?.spellId ?? 0;
    const key =
      inst.spellCategory !== undefined && inst.spellCategory !== null
        ? inst.spellCategory
        : spellId > 0
          ? `id:${spellId}`
          : `uncat:${uncategorizedIdx++}`;
    const prev = maxByCat.get(key);
    if (!prev || rem > prev.remainingSeconds) {
      maxByCat.set(key, {
        spellId,
        spellName: spellNameById.get(spellId) ?? `spell#${spellId}`,
        remainingSeconds: Math.round(rem),
      });
    }
  }
  return [...maxByCat.values()].sort((a, b) => a.remainingSeconds - b.remainingSeconds);
}

/**
 * Compute deterministic gear, buff-coverage, dead-jewelry, and Vitae-cliff diagnostics from live
 * snapshot inputs so neither Tactical nor Strategist has to hand-normalize appraised items.
 */
export function buildLoadoutDigest(input: {
  self?: Pick<LiveApiSchemas["SelfView"], "burden"> | null;
  sheet?: LiveApiSchemas["CharacterSheetView"] | null;
  inventorySlots?: InventorySlotSummary | null;
  equipmentDetails?: readonly (InspectableItem & { guid: number; name: string })[];
  backpackGearDetails?: readonly (InspectableItem & { guid: number; name: string })[];
  enchantments?: LiveApiSchemas["ResolvedEnchantments"] | null;
  knownSpells?: readonly Pick<LiveApiSchemas["SpellDefinitionView"], "id" | "name">[] | null;
}): LoadoutDigest {
  const warnings: string[] = [];
  const vitae =
    typeof input.sheet?.vitae === "number" && Number.isFinite(input.sheet.vitae)
      ? input.sheet.vitae
      : 1;
  const vitaePct = Math.round(Math.max(0, 1 - vitae) * 100);
  const burden = {
    current: typeof input.self?.burden === "number" ? Number(input.self.burden.toFixed(3)) : null,
    maxUnits: extractMaxBurdenUnits(input.sheet),
  };
  const burdenWarning = formatHighBurdenWarning(input.self?.burden);
  if (burdenWarning) {
    warnings.push(burdenWarning);
  }
  const sidePackCount = input.inventorySlots?.sidePackCount ?? null;
  const slotsWarning = formatInventorySlotsWarning(input.inventorySlots);
  if (slotsWarning) {
    warnings.push(slotsWarning);
  }

  // Active protection coverage and expiring cast buffs (collapsed by category max remaining).
  const activeResistances = new Set<string>();
  const effectiveBySpellId = new Set<number>();
  const overriddenSpellIds = new Set<number>();
  for (const group of input.enchantments?.groups ?? []) {
    if (group.affectedStat?.kind === "resistance" && typeof group.affectedStat.key === "string") {
      activeResistances.add(group.affectedStat.key.toLowerCase());
    }
    if (typeof group.effective?.spellId === "number") {
      effectiveBySpellId.add(group.effective.spellId);
    }
    for (const ov of group.overridden ?? []) {
      if (typeof ov.spellId === "number") {
        overriddenSpellIds.add(ov.spellId);
      }
    }
  }
  const missingProtections = input.enchantments
    ? ALL_RESISTANCE_ELEMENTS.filter((el) => !activeResistances.has(el))
    : [];
  if (missingProtections.length > 0) {
    warnings.push(`Missing resistances: ${missingProtections.join(", ")}`);
  }

  const expiringBuffs = getActiveCastBuffsByCategory(input.enchantments, input.knownSpells).filter(
    (entry) => entry.remainingSeconds < EXPIRING_BUFF_THRESHOLD_SEC,
  );
  const expiringBuffsWarning = formatExpiringBuffsWarning(expiringBuffs);
  if (expiringBuffsWarning) {
    warnings.push(expiringBuffsWarning);
  }

  // Equipped armor coverage, unbuffed base AL map, and Arcane Lore Vitae margin.
  const skillLevels = input.sheet ? extractSkillLevels(input.sheet) : new Map<string, number>();
  const baseArcaneLore =
    input.sheet?.skills?.find((s) => s.stat?.skillType === "ArcaneLore")?.stat?.base ?? null;
  let maxEquippedArcaneReq: number | null = null;
  let limitingItem: string | null = null;
  const wornAlBySlot = new Map<string, number>();
  const armorCoverage: AuditArmorSlotSummary[] = [];
  const zeroManaEquipped: AuditZeroManaItem[] = [];
  const overriddenJewelry: AuditDeadJewelry[] = [];

  for (const item of input.equipmentDetails ?? []) {
    const coverage = readCoverageSlots(item);
    const { unbuffed, effective, hasActiveImpen } = readArmorLevels(item);
    const itemSpells = readItemSpells(item);
    const displayAl = unbuffed ?? effective;
    if (displayAl !== null && displayAl > 0 && coverage.length > 0) {
      armorCoverage.push({
        guid: formatHexId(item.guid),
        name: item.name,
        coverage,
        unbuffedAl: unbuffed,
        effectiveAl: effective,
        hasImpenetrability: hasActiveImpen,
      });
      for (const slot of coverage) {
        // Use unbuffed AL when known; fall back to effective AL conservatively so actively
        // Impen-buffed worn pieces still anchor coverage/upgrade comparisons when h3d omits `unbuffed`.
        const prev = wornAlBySlot.get(slot);
        if (prev === undefined || displayAl < prev) {
          wornAlBySlot.set(slot, displayAl);
        }
      }
    }
    const inherentIds = itemSpells
      .filter((sp) => sp.role !== "active-enchantment" && sp.id !== null)
      .map((sp) => sp.id as number);
    if (inherentIds.length > 0) {
      const mana = readItemMana(item);
      if (mana !== null && mana.current <= 0) {
        zeroManaEquipped.push({
          guid: formatHexId(item.guid),
          name: item.name,
          slots: [...(item.slots ?? [])],
          currentMana: mana.current,
          maxMana: mana.max,
        });
      }
    }
    for (const req of readItemSkillRequirements(item)) {
      if (normalizeIdentifierKey(req.skill) === "arcanelore") {
        if (maxEquippedArcaneReq === null || req.minimum > maxEquippedArcaneReq) {
          maxEquippedArcaneReq = req.minimum;
          limitingItem = item.name;
        }
      }
    }
    // Flag equipped jewelry whose item spells are entirely overridden by stronger active buffs.
    const isJewelry = (item.slots ?? []).some((s) => JEWELRY_SLOT_RE.test(s));
    if (
      isJewelry &&
      input.enchantments &&
      inherentIds.length > 0 &&
      inherentIds.every((id) => overriddenSpellIds.has(id) && !effectiveBySpellId.has(id))
    ) {
      overriddenJewelry.push({
        guid: formatHexId(item.guid),
        name: item.name,
        slots: [...(item.slots ?? [])],
        spellIds: inherentIds,
        reason: "All item spells are currently overridden by stronger active buffs",
      });
    }
  }
  const missingCoverage = findMissingArmorCoverage(input.equipmentDetails ?? []);
  if (missingCoverage.length > 0) {
    warnings.push(`Uncovered armor slot(s): ${missingCoverage.join(", ")}`);
  }
  const armorWithImpenCount = armorCoverage.filter((a) => a.hasImpenetrability).length;
  if (armorCoverage.length >= MIN_ARMOR_PIECES_FOR_IMPEN_WARNING && armorWithImpenCount === 0) {
    warnings.push(
      `0/${armorCoverage.length} worn armor pieces have Impenetrability (buff bots cast Creature/Life/Weapon buffs only — armor Impen/Banes & Portal Ties require Item Enchantment)`,
    );
  }
  if (zeroManaEquipped.length > 0) {
    warnings.push(
      `0-mana equipped enchanted item(s) (cached appraisal — re-appraise after Mana Stone recharge): ${zeroManaEquipped.map((i) => `${i.name} (${i.guid})`).join(", ")}`,
    );
  }
  if (overriddenJewelry.length > 0) {
    warnings.push(
      `Overridden jewelry slot(s): ${overriddenJewelry.map((j) => `${j.name} (${j.guid})`).join(", ")}`,
    );
  }

  const arcaneLoreMargin =
    baseArcaneLore !== null && maxEquippedArcaneReq !== null
      ? baseArcaneLore - maxEquippedArcaneReq
      : null;
  if (arcaneLoreMargin !== null && arcaneLoreMargin < MIN_ARCANE_LORE_VITAE_MARGIN) {
    warnings.push(
      `Low Arcane Lore Vitae margin: +${arcaneLoreMargin} above ${limitingItem ?? "equipped item"} (req ${maxEquippedArcaneReq}, base ${baseArcaneLore})`,
    );
  }

  // Backpack armor upgrade candidates (normalized to unbuffed base AL).
  const backpackArmorUpgrades: AuditBackpackUpgrade[] = [];
  for (const item of input.backpackGearDetails ?? []) {
    const coverage = readCoverageSlots(item);
    if (coverage.length === 0) continue;
    const { unbuffed } = readArmorLevels(item);
    if (unbuffed === null || unbuffed <= 0) continue;
    let weakestWorn: number | null = null;
    for (const slot of coverage) {
      const worn = wornAlBySlot.get(slot);
      if (worn !== undefined && (weakestWorn === null || worn < weakestWorn)) {
        weakestWorn = worn;
      }
    }
    if (weakestWorn === null) continue;
    const deltaAl = unbuffed - weakestWorn;
    if (deltaAl < MIN_AUDIT_ARMOR_DELTA) continue;
    const { activable, missingReqs } = checkItemRequirements(item, skillLevels);
    const { burden: itemBurden } = readItemValueAndBurden(item);
    backpackArmorUpgrades.push({
      guid: formatHexId(item.guid),
      name: item.name,
      coverage,
      unbuffedAl: unbuffed,
      wornAl: weakestWorn,
      deltaAl,
      burden: itemBurden > 0 ? itemBurden : null,
      activable,
      missingReqs,
    });
  }
  backpackArmorUpgrades.sort((a, b) => {
    if (a.activable !== b.activable) return a.activable ? -1 : 1;
    return b.deltaAl - a.deltaAl;
  });
  const usableUpgrades = backpackArmorUpgrades.filter((u) => u.activable);
  if (usableUpgrades.length > 0) {
    const top = usableUpgrades[0];
    if (top) {
      warnings.push(
        `Usable armor upgrade in pack: ${top.name} (${top.guid}, AL ${top.unbuffedAl} vs ${top.wornAl}, +${top.deltaAl})`,
      );
    }
  }

  return {
    vitaePct,
    burden,
    sidePackCount,
    missingProtections,
    expiringBuffs,
    armorCoverage,
    missingCoverage,
    zeroManaEquipped,
    backpackArmorUpgrades: backpackArmorUpgrades.slice(0, 8),
    overriddenJewelry,
    arcaneLore: {
      base: baseArcaneLore,
      maxEquippedReq: maxEquippedArcaneReq,
      margin: arcaneLoreMargin,
      limitingItem,
    },
    warnings,
  };
}

const PORTAL_TIE_SPELL_RE = /\b(?:Primary|Secondary)\s+Portal\s+Tie\b|\bLifestone\s+Tie\b/i;

function parseUnsignedInt(raw: string | number | null | undefined): number {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  if (typeof raw === "string") {
    const parsed = Number(raw.trim());
    return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : 0;
  }
  return 0;
}

/**
 * Compute deterministic XP ROI, skill-credit investment, self-only Item Enchantment coverage,
 * and carried ammo encumbrance for Strategist reviews.
 */
export function buildProgressionDigest(input: {
  sheet?: LiveApiSchemas["CharacterSheetView"] | null;
  inventory?: Pick<
    LiveApiSchemas["InventoryView"],
    "containers" | "openWorldContainer" | "projectileSupply"
  > | null;
  equipmentDetails?: readonly (InspectableItem & { guid: number; name: string })[];
  backpackGearDetails?: readonly (InspectableItem & { guid: number; name: string })[];
  knownSpells?: readonly Pick<LiveApiSchemas["SpellDefinitionView"], "name">[] | null;
  loadoutDigest?: Pick<LoadoutDigest, "armorCoverage"> | null;
  sessionDigest?: Pick<SessionDigest, "gameplay"> | null;
}): ProgressionDigest {
  const sheet = input.sheet ?? null;
  const unspentXp = parseUnsignedInt(sheet?.level?.unspentXp);
  const unspentCredits = parseUnsignedInt(sheet?.level?.unspentSkillPoints);

  const cheapestNextRanks: ProgressionNextRankEntry[] = [];
  const pushNextRank = (
    kind: ProgressionNextRankEntry["kind"],
    name: string,
    ranks: number,
    maxRanks: number | null,
    spentXp: number,
    nextRankXp: number | null | undefined,
  ): void => {
    if (typeof nextRankXp !== "number" || !Number.isFinite(nextRankXp) || nextRankXp <= 0) return;
    if (maxRanks !== null && ranks >= maxRanks) return;
    const deltaXp = Math.max(0, Math.round(nextRankXp - (Number.isFinite(spentXp) ? spentXp : 0)));
    if (deltaXp <= 0) return;
    cheapestNextRanks.push({ kind, name, ranks, maxRanks, nextRankXp: deltaXp });
  };

  for (const attr of sheet?.attributes ?? []) {
    pushNextRank(
      "attribute",
      String(attr.attrType).replace(/Attr$/i, ""),
      attr.ranks,
      typeof attr.maxRanks === "number" ? attr.maxRanks : null,
      attr.spentXp,
      attr.nextRankXp,
    );
  }
  for (const vital of sheet?.vitals ?? []) {
    pushNextRank(
      "vital",
      String(vital.vitalType),
      vital.ranks,
      typeof vital.maxRanks === "number" ? vital.maxRanks : null,
      vital.spentXp,
      vital.nextRankXp,
    );
  }

  const trainedSkills: ProgressionTrainedSkill[] = [];
  let specCreditsUsed = 0;
  let hasItemEnchantment = false;
  let hasManaConversion = false;
  for (const entry of sheet?.skills ?? []) {
    const stat = entry?.stat;
    if (!stat) continue;
    const trainingKey = normalizeIdentifierKey(String(stat.training ?? ""));
    if (trainingKey !== "trained" && trainingKey !== "specialized") continue;
    const training = trainingKey === "specialized" ? "specialized" : "trained";
    const name = String(stat.skillType);
    const skillKey = normalizeIdentifierKey(name);
    if (skillKey === "itemenchantment") hasItemEnchantment = true;
    if (skillKey === "manaconversion") hasManaConversion = true;
    const trainCost =
      typeof stat.trainedCost === "number" && stat.trainedCost >= 0 && stat.trainedCost < 100
        ? stat.trainedCost
        : null;
    const specCost =
      typeof stat.specializedCost === "number" &&
      stat.specializedCost >= 0 &&
      stat.specializedCost < 100
        ? stat.specializedCost
        : null;
    if (training === "specialized") {
      specCreditsUsed += (trainCost ?? 0) + (specCost ?? 0);
    }
    trainedSkills.push({
      name,
      training,
      ranks: stat.ranks,
      base: stat.base,
      effective: stat.current,
      trainCost,
      specCost,
    });
    pushNextRank(
      "skill",
      name,
      stat.ranks,
      typeof stat.maxRanks === "number" ? stat.maxRanks : null,
      stat.spentXp,
      stat.nextRankXp,
    );
  }

  cheapestNextRanks.sort((a, b) => a.nextRankXp - b.nextRankXp);
  trainedSkills.sort((a, b) => {
    if (a.training !== b.training) return a.training === "specialized" ? -1 : 1;
    return b.effective - a.effective;
  });

  const hasPortalTieSpell = (input.knownSpells ?? []).some((sp) =>
    PORTAL_TIE_SPELL_RE.test(sp.name ?? ""),
  );
  const armorCoverage = input.loadoutDigest?.armorCoverage ?? [];
  const armorPieceCount = armorCoverage.length;
  const armorWithImpenCount = armorCoverage.filter((a) => a.hasImpenetrability).length;

  // Aggregate carried + equipped ammo stacks and total encumbrance units.
  const appraisedByGuid = new Map<number, InspectableItem>();
  for (const item of [...(input.equipmentDetails ?? []), ...(input.backpackGearDetails ?? [])]) {
    appraisedByGuid.set(toUint32(item.guid), item);
  }
  const seenAmmoGuids = new Set<number>();
  const byAmmoName = new Map<string, ProgressionAmmoStackSummary>();
  const recordAmmoItem = (
    guid: number,
    name: string,
    wcid: number | null | undefined,
    stackCount: number | null | undefined,
  ): void => {
    const u32 = toUint32(guid);
    if (seenAmmoGuids.has(u32)) return;
    const ammo = inferOwnedAmmoFromItem({ name, wcid: wcid ?? null });
    if (!ammo) return;
    seenAmmoGuids.add(u32);
    const count =
      typeof stackCount === "number" && Number.isFinite(stackCount) && stackCount > 0
        ? Math.round(stackCount)
        : 1;
    const detail = appraisedByGuid.get(u32);
    const appraisedBurden = detail ? readItemValueAndBurden(detail).burden : 0;
    const estimated = appraisedBurden <= 0;
    const burdenUnits = estimated ? count * DEFAULT_AMMO_BURDEN_UNITS : appraisedBurden;
    const existing = byAmmoName.get(ammo.name);
    if (existing) {
      existing.count += count;
      existing.burdenUnits += burdenUnits;
      existing.estimated = existing.estimated || estimated;
    } else {
      byAmmoName.set(ammo.name, {
        name: ammo.name,
        damageTypes: [...ammo.damageTypes],
        count,
        burdenUnits,
        estimated,
      });
    }
  };

  const openWorld =
    input.inventory?.openWorldContainer !== null &&
    input.inventory?.openWorldContainer !== undefined
      ? toUint32(input.inventory.openWorldContainer)
      : null;
  for (const container of input.inventory?.containers ?? []) {
    if (openWorld !== null && toUint32(container.guid) === openWorld) continue;
    for (const item of container.items ?? []) {
      recordAmmoItem(item.guid, item.name, item.wcid, item.stackCount);
    }
  }
  for (const item of input.equipmentDetails ?? []) {
    const u32 = toUint32(item.guid);
    if (seenAmmoGuids.has(u32)) continue;
    const details = readInspectionDetails(item);
    const stackObj =
      details?.stack && typeof details.stack === "object"
        ? (details.stack as { current?: unknown })
        : null;
    const stackCurrent = typeof stackObj?.current === "number" ? stackObj.current : null;
    const stackCount =
      typeof stackCurrent === "number" && stackCurrent > 0
        ? stackCurrent
        : input.inventory?.projectileSupply?.kind === "finite"
          ? input.inventory.projectileSupply.count
          : 1;
    // Equipped ammo items may not expose `wcid` on `StrategistGearDetail`; pass sentinel `1`
    // because `inferOwnedAmmoFromItem` checks name patterns after validating non-null `wcid`.
    recordAmmoItem(item.guid, item.name, 1, stackCount);
  }

  const stacks = [...byAmmoName.values()].sort((a, b) => b.count - a.count);
  const totalCount = stacks.reduce((sum, s) => sum + s.count, 0);
  const totalBurdenUnits = stacks.reduce((sum, s) => sum + s.burdenUnits, 0);
  const maxBurdenUnits = extractMaxBurdenUnits(sheet);
  const pctOfMaxBurden =
    maxBurdenUnits !== null && maxBurdenUnits > 0
      ? Number(((totalBurdenUnits / maxBurdenUnits) * 100).toFixed(1))
      : null;

  return {
    unspentXp,
    unspentCredits,
    specCreditsUsed,
    specCreditsCap: SPECIALIZATION_CREDITS_CAP,
    cheapestNextRanks: cheapestNextRanks.slice(0, MAX_CHEAPEST_NEXT_RANKS),
    trainedSkills,
    selfOnlyCoverage: {
      hasItemEnchantment,
      hasManaConversion,
      hasPortalTieSpell,
      armorPieceCount,
      armorWithImpenCount,
      travelTimeShare: input.sessionDigest?.gameplay.travelTimeShare ?? null,
    },
    ammoBurden: {
      stacks,
      totalCount,
      totalBurdenUnits,
      pctOfMaxBurden,
    },
  };
}
