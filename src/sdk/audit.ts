import fs from "node:fs";
import type { LiveApiSchemas } from "../protocol/types.js";
import { formatHexId } from "./spatial.js";
import { extractSkillLevels } from "./spell-helpers.js";

/** AC carry capacity multiplier: 100% burden equals `buffed Strength * 150` burden units. */
export const BURDEN_UNITS_PER_STRENGTH = 150;
/** Minimum unbuffed AL improvement required to flag a backpack armor piece as an upgrade. */
export const MIN_AUDIT_ARMOR_DELTA = 20;
/** Threshold (seconds) below which an active cast buff is flagged as expiring soon (10 min). */
export const EXPIRING_BUFF_THRESHOLD_SEC = 10 * 60;
/** Buffs at or above this remaining duration (6h) are treated as permanent/aura gems. */
export const PERMANENT_BUFF_DURATION_SEC = 6 * 60 * 60;
/** Base Arcane Lore margin below which a minor Vitae penalty can deactivate equipped gear. */
export const MIN_ARCANE_LORE_VITAE_MARGIN = 15;
/** Anomaly repeat count in a window that recommends waking SRE. */
export const SRE_ANOMALY_SPIKE_THRESHOLD = 3;
/** Combat-stall re-engage count in a window that recommends waking SRE. */
export const SRE_COMBAT_STALL_THRESHOLD = 2;

/** Default dedupe window (ms) collapsing AC's paired `victim-notification` + `player-killed` death events. */
export const DEATH_DEDUPE_MS = 3_000;
/** Burden fraction at or above which snapshot and loadout audits warn about loot-cap pressure. */
export const HIGH_BURDEN_WARNING_THRESHOLD = 0.85;
/** Vanilla EoR main pack (`Pack0`) item capacity excluding side container slots. */
export const MAX_MAIN_PACK_SLOTS = 102;
/** Window (ms) matching an interrupted melee `ActionCancelled` ahead of a survival reflex beat. */
const REFLEX_CANCEL_CORRELATION_MS = 5_000;
/** Window (ms) matching an interrupted melee `ActionCancelled` right after a non-blocking reflex beat. */
const REFLEX_CANCEL_POST_BEAT_MS = 1_500;

/** Format a high-burden warning when `burden` reaches `HIGH_BURDEN_WARNING_THRESHOLD`. */
export function formatHighBurdenWarning(burden: number | null | undefined): string | null {
  if (typeof burden !== "number" || !Number.isFinite(burden)) return null;
  if (burden < HIGH_BURDEN_WARNING_THRESHOLD) return null;
  const pct = Math.round(burden * 100);
  const thresholdPct = Math.round(HIGH_BURDEN_WARNING_THRESHOLD * 100);
  return `High burden: ${pct}% (>=${thresholdPct}%) — loot rules may skip items; vendor clutter or compact Pyreals.`;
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

export interface AnomalySample {
  ts: number;
  summary: string;
  landblockId?: string | null;
}

export interface SessionDigest {
  window: {
    sinceTs: number;
    latestTs: number;
    durationMin: number;
    eventCount: number;
  };
  gameplay: {
    deaths: number;
    overwhelmedAborts: number;
    kills: number;
    killsPerHour: number | null;
    avgTtkSec: number | null;
    ttkByCreature: Record<string, { kills: number; avgSec: number }>;
  };
  anomalies: {
    counts: Record<string, number>;
    repros: Record<string, AnomalySample[]>;
  };
  shouldTriggerSre: boolean;
  sreReasons: string[];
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
  if (expiringBuffs.length > 0) {
    warnings.push(
      `${expiringBuffs.length} buff(s) expiring <${Math.round(EXPIRING_BUFF_THRESHOLD_SEC / 60)}m (${expiringBuffs
        .slice(0, 3)
        .map((b) => `${b.spellName} ${b.remainingSeconds}s`)
        .join(", ")})`,
    );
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

function recordAnomaly(
  counts: Record<string, number>,
  repros: Record<string, AnomalySample[]>,
  key: string,
  sample: AnomalySample,
): void {
  counts[key] = (counts[key] ?? 0) + 1;
  const list = repros[key] ?? [];
  if (list.length < 3 && !list.some((s) => s.summary === sample.summary)) {
    list.push(sample);
    repros[key] = list;
  }
}

/**
 * Aggregate raw session JSONL events since `sinceTs` into exact gameplay metrics and deduplicated
 * engineering anomaly repros so Strategist and SRE each read only their own slice.
 */
export function buildSessionDigest(
  events: readonly Record<string, unknown>[],
  sinceTs = 0,
): SessionDigest {
  const counts: Record<string, number> = {};
  const repros: Record<string, AnomalySample[]> = {};
  const engagedAtByGuid = new Map<string, { name: string; ts: number }>();
  const ttkSamples: number[] = [];
  const ttkByCreatureRaw = new Map<string, number[]>();

  let firstEventTs: number | null = null;
  let latestTs = sinceTs;
  let eventCount = 0;
  let deaths = 0;
  let lastDeathTs: number | null = null;
  let overwhelmedAborts = 0;
  let kills = 0;
  // Defer `outcome !== "failed"` combat ActionCancelled events briefly so intentional swing cancels
  // caused by survival-reflex heals/spells do not trigger false SRE anomaly spikes.
  const pendingActionCancels: { ts: number; summary: string; landblockId: string | null }[] = [];
  let lastUnmatchedReflexTs: number | null = null;

  const flushExpiredCancels = (nowTs: number | null): void => {
    while (pendingActionCancels.length > 0) {
      const head = pendingActionCancels[0];
      if (!head) break;
      if (nowTs !== null && nowTs - head.ts <= REFLEX_CANCEL_CORRELATION_MS) break;
      pendingActionCancels.shift();
      recordAnomaly(counts, repros, "action-cancelled", head);
    }
  };

  for (const ev of events) {
    const ts = typeof ev.ts === "number" ? ev.ts : 0;
    if (ts < sinceTs) continue;
    flushExpiredCancels(ts);
    eventCount++;
    if (ts > 0 && (firstEventTs === null || ts < firstEventTs)) firstEventTs = ts;
    if (ts > latestTs) latestTs = ts;

    const kind = typeof ev.kind === "string" ? ev.kind : "";
    const summary = typeof ev.summary === "string" ? ev.summary : "";
    const details =
      ev.details && typeof ev.details === "object" ? (ev.details as Record<string, unknown>) : null;
    const data =
      ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : null;
    const landblockId =
      typeof details?.landblockId === "string"
        ? details.landblockId
        : typeof data?.landblockId === "string"
          ? data.landblockId
          : null;

    if (kind === "struggle") {
      const category = typeof ev.category === "string" ? ev.category : "";
      if (category === "death") {
        // Legacy logs and AC paired notifications emit both victim-notification + player-killed.
        if (lastDeathTs === null || ts - lastDeathTs >= DEATH_DEDUPE_MS) {
          deaths++;
          lastDeathTs = ts;
        }
      } else if (category === "nav") {
        const stuckDetail = details?.stuckDetail as { reason?: unknown } | undefined;
        const navReason =
          typeof stuckDetail?.reason === "string" ? stuckDetail.reason : "nav-stuck";
        recordAnomaly(counts, repros, navReason, { ts, summary, landblockId });
      } else if (category === "combat") {
        const err = typeof details?.error === "string" ? details.error : summary;
        if (/action\s*cancelled/i.test(err)) {
          if (details?.outcome === "failed") {
            recordAnomaly(counts, repros, "action-cancelled", { ts, summary, landblockId });
          } else if (
            lastUnmatchedReflexTs !== null &&
            ts - lastUnmatchedReflexTs <= REFLEX_CANCEL_POST_BEAT_MS
          ) {
            lastUnmatchedReflexTs = null;
          } else {
            pendingActionCancels.push({ ts, summary, landblockId });
          }
        } else if (/too busy|YoureTooBusy/i.test(err)) {
          recordAnomaly(counts, repros, "YoureTooBusy", { ts, summary, landblockId });
        }
      } else if (category === "error-notice") {
        const msg = typeof details?.message === "string" ? details.message : summary;
        if (/too busy/i.test(msg)) {
          recordAnomaly(counts, repros, "YoureTooBusy", { ts, summary: msg, landblockId });
        } else if (/action cancelled/i.test(msg)) {
          recordAnomaly(counts, repros, "action-cancelled", { ts, summary: msg, landblockId });
        } else if (/inventory save failed/i.test(msg)) {
          recordAnomaly(counts, repros, "inventory-save-failed", { ts, summary: msg, landblockId });
        }
      } else if (category === "task-escalated") {
        const engineReason =
          typeof details?.engineReason === "string" ? details.engineReason : null;
        const key =
          engineReason && /node-budget|goal-off-mesh|goal-unreachable/.test(engineReason)
            ? engineReason
            : "task-escalated";
        recordAnomaly(counts, repros, key, { ts, summary, landblockId });
      } else if (category === "task-failed") {
        recordAnomaly(counts, repros, "task-failed", { ts, summary, landblockId });
      }
      continue;
    }

    if (kind === "task-beat") {
      const cat = typeof ev.category === "string" ? ev.category : "";
      if (cat === "reflex") {
        // Absorb at most the most recent interrupted cancel per reflex beat so a single heal
        // cannot mask a genuine multi-cancel combat loop.
        if (pendingActionCancels.length > 0) {
          pendingActionCancels.pop();
        } else {
          lastUnmatchedReflexTs = ts;
        }
        continue;
      }
      if (cat !== "combat") continue;
      if (summary.startsWith("Overwhelmed ")) {
        overwhelmedAborts++;
      } else if (summary.startsWith("Re-engaging stalled melee target")) {
        recordAnomaly(counts, repros, "combat-stall-reengage", { ts, summary, landblockId });
      } else if (summary.startsWith("Engaged ") && typeof data?.targetGuid === "string") {
        const targetName = typeof data.target === "string" ? data.target : "unknown";
        engagedAtByGuid.set(data.targetGuid, { name: targetName, ts });
      } else if (summary.startsWith("Cleared ") && typeof data?.targetGuid === "string") {
        kills++;
        const engaged = engagedAtByGuid.get(data.targetGuid);
        if (engaged && ts >= engaged.ts) {
          const sec = Number(((ts - engaged.ts) / 1000).toFixed(1));
          ttkSamples.push(sec);
          const list = ttkByCreatureRaw.get(engaged.name) ?? [];
          list.push(sec);
          ttkByCreatureRaw.set(engaged.name, list);
          engagedAtByGuid.delete(data.targetGuid);
        }
      }
    }
  }
  flushExpiredCancels(null);

  const effectiveStartTs = sinceTs > 0 ? sinceTs : (firstEventTs ?? latestTs);
  const durationMin =
    latestTs > effectiveStartTs ? Number(((latestTs - effectiveStartTs) / 60_000).toFixed(1)) : 0;
  const killsPerHour = durationMin >= 1 ? Math.round((kills / durationMin) * 60) : null;
  const avgTtkSec =
    ttkSamples.length > 0
      ? Number((ttkSamples.reduce((a, b) => a + b, 0) / ttkSamples.length).toFixed(1))
      : null;
  const ttkByCreature: Record<string, { kills: number; avgSec: number }> = {};
  for (const [name, list] of ttkByCreatureRaw) {
    ttkByCreature[name] = {
      kills: list.length,
      avgSec: Number((list.reduce((a, b) => a + b, 0) / list.length).toFixed(1)),
    };
  }

  const sreReasons: string[] = [];
  if ((counts["task-failed"] ?? 0) > 0) {
    sreReasons.push(`${counts["task-failed"]} task-failed event(s)`);
  }
  if ((counts["combat-stall-reengage"] ?? 0) >= SRE_COMBAT_STALL_THRESHOLD) {
    sreReasons.push(`${counts["combat-stall-reengage"]} combat-stall re-engage(s)`);
  }
  for (const [key, count] of Object.entries(counts)) {
    if (key === "task-failed" || key === "combat-stall-reengage" || key === "task-escalated") {
      continue;
    }
    if (count >= SRE_ANOMALY_SPIKE_THRESHOLD) {
      sreReasons.push(`${count}x ${key}`);
    }
  }

  return {
    window: { sinceTs, latestTs, durationMin, eventCount },
    gameplay: {
      deaths,
      overwhelmedAborts,
      kills,
      killsPerHour,
      avgTtkSec,
      ttkByCreature,
    },
    anomalies: { counts, repros },
    shouldTriggerSre: sreReasons.length > 0,
    sreReasons,
  };
}

/** Read and parse JSONL events from one or more session log files (ignoring corrupt trailing lines). */
export function readSessionJsonlEvents(
  filePaths: readonly string[],
  sinceTs = 0,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const filePath of filePaths) {
    if (!fs.existsSync(filePath)) continue;
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        if (typeof parsed.ts === "number" && parsed.ts >= sinceTs) {
          out.push(parsed);
        }
      } catch {
        // Ignore partially flushed trailing lines from the active daemon log.
      }
    }
  }
  out.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
  return out;
}
