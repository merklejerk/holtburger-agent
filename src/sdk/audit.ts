import fs from "node:fs";
import type { LiveApiSchemas } from "../protocol/types.js";
import { inferOwnedAmmoFromItem, isSummonRejectNotice } from "./loadout.js";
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
/** Anomaly repeat count in a window that recommends waking SRE. */
export const SRE_ANOMALY_SPIKE_THRESHOLD = 3;
/** Combat-stall re-engage count in a window that recommends waking SRE. */
export const SRE_COMBAT_STALL_THRESHOLD = 2;
/** Target switches per kill ratio at or above which `target-thrashing` wakes SRE (with >= min kills). */
export const SRE_TARGET_THRASH_RATIO = 2.0;
/** Minimum confirmed kills required before `target-thrashing` fires. */
export const SRE_TARGET_THRASH_MIN_KILLS = 3;

/** Default dedupe window (ms) collapsing AC's paired `victim-notification` + `player-killed` death events. */
export const DEATH_DEDUPE_MS = 3_000;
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
/** Window (ms) matching an interrupted melee `ActionCancelled` ahead of a survival reflex beat. */
const REFLEX_CANCEL_CORRELATION_MS = 5_000;
/** Window (ms) matching an interrupted melee `ActionCancelled` right after a non-blocking reflex beat. */
const REFLEX_CANCEL_POST_BEAT_MS = 2_000;
/** Window (ms) matching a `YoureTooBusy` notice emitted right after a survival reflex action (e.g. tincture). */
const REFLEX_BUSY_POST_BEAT_MS = 1_000;
/** Dedupe window (ms) collapsing paired `error-notice` + `combat` `YoureTooBusy` rows from one rejected action. */
export const YOURE_TOO_BUSY_DEDUPE_MS = 500;
/** Window (ms) matching a bare `Inventory save failed` wire notice to its paired expected-rejection notice. */
const INVENTORY_REJECTION_CORRELATION_MS = 500;
/** Window (ms) matching a `navigation-finished` struggle event to its trailing manual `caller: "cli"` `steer` result. */
export const CLI_STEER_CORRELATION_MS = 250;
/** Rolling window (ms) detecting intra- and cross-flee A->B->A cell ping-pong (2 min). */
export const FLEE_PING_PONG_WINDOW_MS = 2 * 60_000;
/** Default maximum chronological playback lines produced by `buildSessionTimeline`. */
export const MAX_TIMELINE_LINES = 60;
/** Gap (ms) between consecutive session events rendered explicitly as an `idle-gap` timeline line. */
export const TIMELINE_IDLE_GAP_MS = 45_000;
/** Unwatched standby duration (ms) before the daemon flags a dropped-waiter `brain-stall`. */
export const BRAIN_STALL_WATCHDOG_MS = 60_000;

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

export interface AnomalySample {
  ts: number;
  summary: string;
  landblockId?: string | null;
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
    /** Engaged beats that switched `targetGuid` before the previous target died or disengaged. */
    targetSwitches: number;
    targetSwitchesPerKill: number | null;
    /** Confirmed kills without a matching `loot` beat (by corpse GUID or normalized name). */
    unlootedKills: number;
    /** Average arrows used per kill from structured numeric `arrowsUsed` deltas. */
    arrowsPerKill: number | null;
    /** Total milliseconds spent inside completed `travel` tasks during the window. */
    travelMs: number;
    /** Fraction of window elapsed time spent inside completed `travel` tasks (`0..1`). */
    travelTimeShare: number | null;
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

/**
 * Return true for expected AC game-rule inventory save rejections that do not indicate a
 * harness or API bug (attuned drop blocks, quest-item pickup cooldowns/limits).
 */
function isExpectedInventoryRejection(message: string): boolean {
  return /attuned item|solved this quest too (?:recently|many times)|too busy to accept gifts/i.test(
    message,
  );
}

function normalizeCorpseName(raw: string): string {
  return raw
    .trim()
    .replace(/^corpse of\s+/i, "")
    .toLowerCase();
}

function readBeatTargetName(data: Record<string, unknown> | null): string | null {
  if (typeof data?.targetName === "string" && data.targetName.trim()) return data.targetName;
  if (typeof data?.target === "string" && data.target.trim()) return data.target;
  return null;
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
  const unmatchedKills: Array<{ guid: string; normalizedName: string }> = [];
  const ttkSamples: number[] = [];
  const ttkByCreatureRaw = new Map<string, number[]>();

  let firstEventTs: number | null = null;
  let latestTs = sinceTs;
  let eventCount = 0;
  let deaths = 0;
  let lastDeathTs: number | null = null;
  let overwhelmedAborts = 0;
  let kills = 0;
  let activeTargetGuid: string | null = null;
  let targetSwitches = 0;
  let totalArrowsUsed = 0;
  let killsWithArrows = 0;
  let travelMs = 0;
  // Defer `outcome !== "failed"` combat ActionCancelled events briefly so intentional swing cancels
  // caused by survival-reflex heals/spells do not trigger false SRE anomaly spikes.
  const pendingActionCancels: { ts: number; summary: string; landblockId: string | null }[] = [];
  // Defer `struggle/nav` events briefly so manual CLI `steer` failures are attributed separately
  // (`cli-steer-stuck`) instead of masquerading as autonomous `nav.ts` bugs. Also keep a short
  // buffer of recent CLI steer failures because HTTP `command-result` and WS `navigation-finished`
  // can log in either order within the same tick.
  const pendingNavStruggles: {
    ts: number;
    reason: string;
    summary: string;
    landblockId: string | null;
  }[] = [];
  const unmatchedCliSteerFailures: { ts: number; reason: string }[] = [];
  const pendingInventoryFailures: { ts: number; summary: string; landblockId: string | null }[] =
    [];
  const recentFleeCells = new Map<string, number>();
  const currentFleeCells = new Set<string>();
  const pruneRecentFleeCells = (nowTs: number): void => {
    for (const [cell, seenTs] of recentFleeCells) {
      if (nowTs - seenTs > FLEE_PING_PONG_WINDOW_MS) {
        recentFleeCells.delete(cell);
      }
    }
  };
  let lastUnmatchedReflexTs: number | null = null;
  let lastReflexBeatTs: number | null = null;
  let lastBusyTs: number | null = null;

  const recordBusyAnomaly = (sample: AnomalySample): void => {
    if (lastReflexBeatTs !== null && sample.ts - lastReflexBeatTs <= REFLEX_BUSY_POST_BEAT_MS) {
      return;
    }
    if (lastBusyTs !== null && sample.ts - lastBusyTs <= YOURE_TOO_BUSY_DEDUPE_MS) {
      return;
    }
    lastBusyTs = sample.ts;
    recordAnomaly(counts, repros, "YoureTooBusy", sample);
  };

  const flushExpiredCancels = (nowTs: number | null): void => {
    while (pendingActionCancels.length > 0) {
      const head = pendingActionCancels[0];
      if (!head) break;
      if (nowTs !== null && nowTs - head.ts <= REFLEX_CANCEL_CORRELATION_MS) break;
      pendingActionCancels.shift();
      recordAnomaly(counts, repros, "action-cancelled", head);
    }
  };

  const flushExpiredNavStruggles = (nowTs: number | null): void => {
    while (pendingNavStruggles.length > 0) {
      const head = pendingNavStruggles[0];
      if (!head) break;
      if (nowTs !== null && nowTs - head.ts <= CLI_STEER_CORRELATION_MS) break;
      pendingNavStruggles.shift();
      recordAnomaly(counts, repros, head.reason, {
        ts: head.ts,
        summary: head.summary,
        landblockId: head.landblockId,
      });
    }
    if (nowTs !== null) {
      while (
        unmatchedCliSteerFailures.length > 0 &&
        nowTs - (unmatchedCliSteerFailures[0]?.ts ?? 0) > CLI_STEER_CORRELATION_MS
      ) {
        unmatchedCliSteerFailures.shift();
      }
    }
  };

  const flushExpiredInventoryFailures = (nowTs: number | null): void => {
    while (pendingInventoryFailures.length > 0) {
      const head = pendingInventoryFailures[0];
      if (!head) break;
      if (nowTs !== null && nowTs - head.ts <= INVENTORY_REJECTION_CORRELATION_MS) break;
      pendingInventoryFailures.shift();
      recordAnomaly(counts, repros, "inventory-save-failed", head);
    }
  };

  for (const ev of events) {
    const ts = typeof ev.ts === "number" ? ev.ts : 0;
    if (ts < sinceTs) continue;
    flushExpiredInventoryFailures(ts);
    flushExpiredCancels(ts);
    flushExpiredNavStruggles(ts);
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

    if (kind === "task-finish" && ev.task === "travel") {
      const timing =
        data?.timing && typeof data.timing === "object"
          ? (data.timing as Record<string, unknown>)
          : null;
      const ms =
        typeof timing?.totalMs === "number" && Number.isFinite(timing.totalMs) && timing.totalMs > 0
          ? timing.totalMs
          : typeof timing?.steerMs === "number" &&
              Number.isFinite(timing.steerMs) &&
              timing.steerMs > 0
            ? timing.steerMs
            : 0;
      travelMs += ms;
      continue;
    }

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
        // Normal unlocked doors terminate steer bursts with `closed-door` before `nav.ts` opens
        // them cleanly; real door failures escalate as `locked-door`/`lever-locked-door`.
        if (navReason !== "closed-door") {
          let matchedCliIdx = -1;
          for (let i = unmatchedCliSteerFailures.length - 1; i >= 0; i--) {
            const cand = unmatchedCliSteerFailures[i];
            if (cand && cand.reason === navReason && ts - cand.ts <= CLI_STEER_CORRELATION_MS) {
              matchedCliIdx = i;
              break;
            }
          }
          if (matchedCliIdx >= 0) {
            unmatchedCliSteerFailures.splice(matchedCliIdx, 1);
            recordAnomaly(counts, repros, "cli-steer-stuck", {
              ts,
              summary: `CLI steer (${navReason}): ${summary}`,
              landblockId,
            });
          } else {
            pendingNavStruggles.push({ ts, reason: navReason, summary, landblockId });
          }
        }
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
          recordBusyAnomaly({ ts, summary, landblockId });
        }
      } else if (category === "error-notice") {
        const msg = typeof details?.message === "string" ? details.message : summary;
        if (/too busy to accept gifts/i.test(msg)) {
          // Suppress paired bare `Inventory save failed for 0x...` notices emitted for busy NPCs.
          for (let i = pendingInventoryFailures.length - 1; i >= 0; i--) {
            const p = pendingInventoryFailures[i];
            if (p && ts - p.ts <= INVENTORY_REJECTION_CORRELATION_MS) {
              pendingInventoryFailures.splice(i, 1);
            }
          }
        } else if (/too busy/i.test(msg)) {
          recordBusyAnomaly({ ts, summary: msg, landblockId });
        } else if (/action cancelled/i.test(msg)) {
          recordAnomaly(counts, repros, "action-cancelled", { ts, summary: msg, landblockId });
        } else if (/inventory save failed/i.test(msg)) {
          if (!isExpectedInventoryRejection(msg)) {
            pendingInventoryFailures.push({ ts, summary: msg, landblockId });
          }
        } else if (isExpectedInventoryRejection(msg)) {
          for (let i = pendingInventoryFailures.length - 1; i >= 0; i--) {
            const p = pendingInventoryFailures[i];
            if (p && ts - p.ts <= INVENTORY_REJECTION_CORRELATION_MS) {
              pendingInventoryFailures.splice(i, 1);
            }
          }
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
      } else if (category === "brain-stall") {
        recordAnomaly(counts, repros, "brain-stall", { ts, summary, landblockId });
      }
      continue;
    }

    if (kind === "command-result") {
      if (ev.caller === "cli" && ev.commandKind === "steer") {
        const outcome =
          ev.outcome && typeof ev.outcome === "object"
            ? (ev.outcome as {
                kind?: unknown;
                outcome?: unknown;
                stuckDetail?: { reason?: unknown } | null;
              })
            : null;
        if (
          outcome?.kind === "navigation" &&
          (outcome.outcome === "stuck" || outcome.outcome === "timed-out")
        ) {
          const cliReason =
            typeof outcome.stuckDetail?.reason === "string"
              ? outcome.stuckDetail.reason
              : outcome.outcome;
          let matched = false;
          for (let i = pendingNavStruggles.length - 1; i >= 0; i--) {
            const cand = pendingNavStruggles[i];
            if (cand && cand.reason === cliReason && ts - cand.ts <= CLI_STEER_CORRELATION_MS) {
              pendingNavStruggles.splice(i, 1);
              recordAnomaly(counts, repros, "cli-steer-stuck", {
                ts: cand.ts,
                summary: `CLI steer (${cliReason}): ${cand.summary}`,
                landblockId: cand.landblockId,
              });
              matched = true;
              break;
            }
          }
          if (!matched) {
            unmatchedCliSteerFailures.push({ ts, reason: cliReason });
          }
        }
      }
      continue;
    }

    if (kind === "dialog") {
      const channel = typeof ev.channel === "string" ? ev.channel : "";
      const message = typeof ev.message === "string" ? ev.message : "";
      if (channel === "system" && /^Couldn't spawn\b/i.test(message)) {
        recordAnomaly(counts, repros, "summon-spawn-failed", {
          ts,
          summary: message,
          landblockId,
        });
      } else if (channel === "system" && isSummonRejectNotice(message)) {
        recordAnomaly(counts, repros, "summon-rejected", {
          ts,
          summary: message,
          landblockId,
        });
      }
      continue;
    }

    if (kind === "task-beat") {
      const cat = typeof ev.category === "string" ? ev.category : "";
      if (cat === "reflex") {
        lastReflexBeatTs = ts;
        // Absorb at most the most recent interrupted cancel per reflex beat so a single heal
        // cannot mask a genuine multi-cancel combat loop.
        if (pendingActionCancels.length > 0) {
          pendingActionCancels.pop();
        } else {
          lastUnmatchedReflexTs = ts;
        }
        continue;
      }
      if (cat === "nav") {
        pruneRecentFleeCells(ts);
        if (summary.startsWith("Disengaging and fleeing")) {
          currentFleeCells.clear();
          activeTargetGuid = null;
        } else if (summary.startsWith("Flee hop ")) {
          const fromCell = typeof data?.fromCell === "string" ? data.fromCell : null;
          const toCell = typeof data?.toCell === "string" ? data.toCell : null;
          if (fromCell) {
            recentFleeCells.set(fromCell, ts);
            currentFleeCells.add(fromCell);
          }
          if (toCell) {
            const prevSeenTs = recentFleeCells.get(toCell);
            if (prevSeenTs !== undefined) {
              const isCrossFlee = !currentFleeCells.has(toCell);
              const detailSummary = isCrossFlee
                ? `cross-flee (${Math.round((ts - prevSeenTs) / 1000)}s ago): ${summary}`
                : summary;
              recordAnomaly(counts, repros, "flee-ping-pong", {
                ts,
                summary: detailSummary,
                landblockId: toCell,
              });
            }
            recentFleeCells.set(toCell, ts);
            currentFleeCells.add(toCell);
          }
        } else if (summary.startsWith("Flee incomplete")) {
          currentFleeCells.clear();
          recordAnomaly(counts, repros, "flee-incomplete", { ts, summary, landblockId });
        } else if (summary.startsWith("Fled to safety")) {
          currentFleeCells.clear();
          activeTargetGuid = null;
        } else if (summary.startsWith("Flee interrupted")) {
          recentFleeCells.clear();
          currentFleeCells.clear();
          activeTargetGuid = null;
        }
        continue;
      }
      if (cat === "loot") {
        const corpseGuid =
          typeof data?.corpseGuid === "string" ? data.corpseGuid.toLowerCase() : null;
        const corpseNorm =
          typeof data?.corpse === "string" ? normalizeCorpseName(data.corpse) : null;
        if (corpseGuid || corpseNorm) {
          const matchIdx = unmatchedKills.findIndex(
            (k) =>
              (corpseGuid !== null && k.guid === corpseGuid) ||
              (corpseNorm !== null && corpseNorm.length > 0 && k.normalizedName === corpseNorm),
          );
          if (matchIdx >= 0) {
            unmatchedKills.splice(matchIdx, 1);
          }
        }
        continue;
      }
      if (cat !== "combat") continue;
      if (/^(?:Overwhelmed\b|Disengaging \(overwhelmed\b)/.test(summary)) {
        overwhelmedAborts++;
        activeTargetGuid = null;
      } else if (summary.startsWith("Disengaging (")) {
        activeTargetGuid = null;
      } else if (summary.startsWith("Re-engaging stalled melee target")) {
        recordAnomaly(counts, repros, "combat-stall-reengage", { ts, summary, landblockId });
      } else if (summary.startsWith("Engaged ") && typeof data?.targetGuid === "string") {
        const targetGuid = data.targetGuid;
        if (activeTargetGuid !== null && activeTargetGuid !== targetGuid) {
          targetSwitches++;
        }
        activeTargetGuid = targetGuid;
        const targetName = readBeatTargetName(data) ?? "unknown";
        engagedAtByGuid.set(targetGuid, { name: targetName, ts });
      } else if (summary.startsWith("Cleared ") && typeof data?.targetGuid === "string") {
        const targetGuid = data.targetGuid;
        kills++;
        if (activeTargetGuid === targetGuid) {
          activeTargetGuid = null;
        }
        if (
          typeof data.arrowsUsed === "number" &&
          Number.isFinite(data.arrowsUsed) &&
          data.arrowsUsed >= 0
        ) {
          totalArrowsUsed += data.arrowsUsed;
          killsWithArrows++;
        }
        const engaged = engagedAtByGuid.get(targetGuid);
        const killedName = readBeatTargetName(data) ?? engaged?.name ?? "";
        unmatchedKills.push({
          guid: targetGuid.toLowerCase(),
          normalizedName: normalizeCorpseName(killedName),
        });
        if (engaged && ts >= engaged.ts) {
          const sec = Number(((ts - engaged.ts) / 1000).toFixed(1));
          ttkSamples.push(sec);
          const list = ttkByCreatureRaw.get(engaged.name) ?? [];
          list.push(sec);
          ttkByCreatureRaw.set(engaged.name, list);
          engagedAtByGuid.delete(targetGuid);
        }
      }
    }
  }
  flushExpiredCancels(null);
  flushExpiredNavStruggles(null);
  flushExpiredInventoryFailures(null);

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

  const targetSwitchesPerKill = kills > 0 ? Number((targetSwitches / kills).toFixed(2)) : null;
  const unlootedKills = unmatchedKills.length;
  const arrowsPerKill =
    killsWithArrows > 0 ? Number((totalArrowsUsed / killsWithArrows).toFixed(1)) : null;
  const elapsedMs = latestTs > effectiveStartTs ? latestTs - effectiveStartTs : 0;
  const travelTimeShare =
    elapsedMs >= 60_000 ? Number(Math.min(1, travelMs / elapsedMs).toFixed(2)) : null;

  const sreReasons: string[] = [];
  if (
    kills >= SRE_TARGET_THRASH_MIN_KILLS &&
    targetSwitchesPerKill !== null &&
    targetSwitchesPerKill >= SRE_TARGET_THRASH_RATIO
  ) {
    recordAnomaly(counts, repros, "target-thrashing", {
      ts: latestTs,
      summary: `Target thrashing: ${targetSwitches} switches across ${kills} kills (${targetSwitchesPerKill.toFixed(2)}/kill)`,
      landblockId: null,
    });
    sreReasons.push(
      `target-thrashing (${targetSwitches} switches / ${kills} kills = ${targetSwitchesPerKill.toFixed(2)}/kill)`,
    );
  }
  if ((counts["task-failed"] ?? 0) > 0) {
    sreReasons.push(`${counts["task-failed"]} task-failed event(s)`);
  }
  if ((counts["brain-stall"] ?? 0) > 0) {
    sreReasons.push(`${counts["brain-stall"]} brain-stall event(s)`);
  }
  if ((counts["combat-stall-reengage"] ?? 0) >= SRE_COMBAT_STALL_THRESHOLD) {
    sreReasons.push(`${counts["combat-stall-reengage"]} combat-stall re-engage(s)`);
  }
  for (const [key, count] of Object.entries(counts)) {
    if (
      key === "task-failed" ||
      key === "brain-stall" ||
      key === "combat-stall-reengage" ||
      key === "target-thrashing" ||
      key === "task-escalated" ||
      key === "cli-steer-stuck"
    ) {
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
      targetSwitches,
      targetSwitchesPerKill,
      unlootedKills,
      arrowsPerKill,
      travelMs: Math.round(travelMs),
      travelTimeShare,
    },
    anomalies: { counts, repros },
    shouldTriggerSre: sreReasons.length > 0,
    sreReasons,
  };
}

interface TimelineEntry {
  ts: number;
  priority: "high" | "normal";
  text: string;
}

const CLI_BURST_GROUP_GAP_MS = 15_000;
const TIMELINE_SUMMARY_MAX_CHARS = 140;

function truncateTimelineText(raw: string, maxChars = TIMELINE_SUMMARY_MAX_CHARS): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function formatTimelineOffset(ts: number, baseTs: number): string {
  const deltaSec = Math.max(0, Math.round((ts - baseTs) / 1000));
  const mins = Math.floor(deltaSec / 60);
  const secs = deltaSec % 60;
  return `+${String(mins).padStart(2, "0")}m${String(secs).padStart(2, "0")}s`;
}

function extractCliErrorMessage(ev: Record<string, unknown>): string | null {
  if (typeof ev.error === "string" && ev.error.trim()) return ev.error.trim();
  const outcome =
    ev.outcome && typeof ev.outcome === "object" ? (ev.outcome as Record<string, unknown>) : null;
  if (!outcome) return null;
  const completion =
    outcome.completion && typeof outcome.completion === "object"
      ? (outcome.completion as Record<string, unknown>)
      : null;
  if (typeof completion?.errorMessage === "string" && completion.errorMessage.trim()) {
    return completion.errorMessage.trim();
  }
  const nestedOutcome =
    outcome.outcome && typeof outcome.outcome === "object"
      ? (outcome.outcome as Record<string, unknown>)
      : null;
  if (nestedOutcome?.kind === "failed" && typeof nestedOutcome.message === "string") {
    return nestedOutcome.message.trim();
  }
  if (typeof outcome.error === "string" && outcome.error.trim()) return outcome.error.trim();
  if (ev.timedOut === true) return "timed-out";
  return null;
}

function formatTaskArgsCompact(args: unknown): string {
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const parts: string[] = [];
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    if (v === true) parts.push(`--${k}`);
    else if (typeof v === "string" || typeof v === "number") parts.push(`--${k} ${v}`);
    if (parts.length >= 5) break;
  }
  return parts.length > 0 ? ` (${parts.join(" ")})` : "";
}

/**
 * Compress raw session JSONL events since `sinceTs` into a concise, unfiltered chronological
 * playback (<= `maxLines`) so Critic and SRE can spot novel operational/gameplay friction directly.
 */
export function buildSessionTimeline(
  events: readonly Record<string, unknown>[],
  sinceTs = 0,
  maxLines = MAX_TIMELINE_LINES,
): string[] {
  const entries: TimelineEntry[] = [];
  let baseTs: number | null = null;
  let prevRelevantTs: number | null = null;
  let pendingCli: {
    startTs: number;
    lastTs: number;
    counts: Map<string, number>;
    errorCount: number;
    sampleError: string | null;
  } | null = null;

  const flushCliBurst = (): void => {
    if (!pendingCli) return;
    const total = [...pendingCli.counts.values()].reduce((a, b) => a + b, 0);
    const kindParts = [...pendingCli.counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([k, n]) => (n > 1 ? `${n}x ${k}` : k));
    const errSuffix =
      pendingCli.errorCount > 0
        ? ` [${pendingCli.errorCount} err${pendingCli.sampleError ? `: ${truncateTimelineText(pendingCli.sampleError, 60)}` : ""}]`
        : "";
    entries.push({
      ts: pendingCli.startTs,
      priority: pendingCli.errorCount > 0 || total >= 4 ? "high" : "normal",
      text: `cli: ${kindParts.join(", ")}${errSuffix}`,
    });
    pendingCli = null;
  };

  for (const ev of events) {
    const ts = typeof ev.ts === "number" ? ev.ts : 0;
    if (ts < sinceTs || ts <= 0) continue;
    if (baseTs === null) baseTs = ts;

    const kind = typeof ev.kind === "string" ? ev.kind : "";
    // Measure idle gaps only between real task/command/prompt/struggle events (ignoring passive chat & housekeeping).
    const isActivityEvent =
      kind === "task-start" ||
      kind === "task-finish" ||
      kind === "task-beat" ||
      kind === "command-result" ||
      kind === "user-prompt" ||
      kind === "struggle";
    if (isActivityEvent) {
      if (prevRelevantTs !== null && ts - prevRelevantTs >= TIMELINE_IDLE_GAP_MS) {
        flushCliBurst();
        entries.push({
          ts: prevRelevantTs + 1,
          priority: "high",
          text: `idle-gap: ${Math.round((ts - prevRelevantTs) / 1000)}s with no logged activity`,
        });
      }
      prevRelevantTs = ts;
    }

    if (pendingCli && ts - pendingCli.lastTs > CLI_BURST_GROUP_GAP_MS) {
      flushCliBurst();
    }

    if (kind === "command-result") {
      if (ev.caller !== "cli") continue;
      const cmdKind = typeof ev.commandKind === "string" ? ev.commandKind : "cmd";
      if (cmdKind === "ui-print" || cmdKind === "chat") continue;
      const err = extractCliErrorMessage(ev);
      if (!pendingCli) {
        pendingCli = {
          startTs: ts,
          lastTs: ts,
          counts: new Map([[cmdKind, 1]]),
          errorCount: err ? 1 : 0,
          sampleError: err,
        };
      } else {
        pendingCli.lastTs = ts;
        pendingCli.counts.set(cmdKind, (pendingCli.counts.get(cmdKind) ?? 0) + 1);
        if (err) {
          pendingCli.errorCount++;
          if (!pendingCli.sampleError) pendingCli.sampleError = err;
        }
      }
      continue;
    }

    const summary = typeof ev.summary === "string" ? ev.summary : "";
    const data =
      ev.data && typeof ev.data === "object" ? (ev.data as Record<string, unknown>) : null;

    if (kind === "user-prompt") {
      flushCliBurst();
      const text = typeof ev.text === "string" ? ev.text : "";
      if (text.trim()) {
        entries.push({
          ts,
          priority: "high",
          text: `owner: "${truncateTimelineText(text, 100)}"`,
        });
      }
      continue;
    }

    if (kind === "task-start") {
      flushCliBurst();
      const task = typeof ev.task === "string" ? ev.task : "task";
      const origin = ev.origin === "standby-defense" ? "[standby-defense] " : "";
      entries.push({
        ts,
        priority: "normal",
        text: `start ${origin}${task}${formatTaskArgsCompact(ev.args)}`,
      });
      continue;
    }

    if (kind === "task-finish") {
      flushCliBurst();
      const task = typeof ev.task === "string" ? ev.task : "task";
      const kills = typeof data?.kills === "number" ? ` [kills=${data.kills}]` : "";
      entries.push({
        ts,
        priority: "normal",
        text: `finish ${task}${kills}: ${truncateTimelineText(summary)}`,
      });
      continue;
    }

    if (kind === "struggle") {
      const cat = typeof ev.category === "string" ? ev.category : "";
      if (
        cat === "death" ||
        cat === "task-failed" ||
        cat === "task-escalated" ||
        cat === "brain-stall" ||
        cat === "user-takeover"
      ) {
        // Manual `./bot escalate-sre` records a synthetic `sre escalated:` marker — skip noise on playback.
        if (cat === "task-escalated" && summary.startsWith("sre escalated:")) {
          continue;
        }
        flushCliBurst();
        entries.push({
          ts,
          priority: "high",
          text: `${cat}: ${truncateTimelineText(summary)}`,
        });
      }
      continue;
    }

    if (kind === "task-beat") {
      const cat = typeof ev.category === "string" ? ev.category : "";
      if (cat === "nav") {
        if (
          summary.startsWith("Fled to safety") ||
          summary.startsWith("Flee incomplete") ||
          summary.startsWith("Flee interrupted")
        ) {
          flushCliBurst();
          const baseAtk =
            typeof data?.baselineAttackers === "number" ? data.baselineAttackers : null;
          const curAtk = typeof data?.activeAttackers === "number" ? data.activeAttackers : null;
          const alreadyShowsDelta = /\d+\s*->\s*\d+\s*attackers/i.test(summary);
          const delta =
            baseAtk !== null && curAtk !== null && !alreadyShowsDelta
              ? ` [attackers ${baseAtk}->${curAtk}]`
              : "";
          const worsened = baseAtk !== null && curAtk !== null && curAtk >= baseAtk && baseAtk > 0;
          entries.push({
            ts,
            priority: worsened || summary.startsWith("Flee incomplete") ? "high" : "normal",
            text: `flee: ${truncateTimelineText(summary)}${delta}`,
          });
        }
      } else if (cat === "loot") {
        flushCliBurst();
        const rejected = typeof data?.rejectedCount === "number" ? data.rejectedCount : 0;
        const importantRejected = Array.isArray(data?.importantRejected)
          ? data.importantRejected.length
          : 0;
        entries.push({
          ts,
          priority: rejected > 0 || importantRejected > 0 ? "high" : "normal",
          text: `loot: ${truncateTimelineText(summary)}`,
        });
      } else if (cat === "combat") {
        if (
          summary.startsWith("Cleared ") ||
          summary.startsWith("Overwhelmed") ||
          summary.startsWith("Disengaging") ||
          summary.startsWith("Out of ammunition") ||
          summary.startsWith("Re-engaging stalled")
        ) {
          flushCliBurst();
          const arrows = typeof data?.arrowsUsed === "number" ? ` [${data.arrowsUsed} arrows]` : "";
          entries.push({
            ts,
            priority:
              summary.startsWith("Overwhelmed") ||
              summary.startsWith("Out of ammunition") ||
              summary.startsWith("Re-engaging stalled")
                ? "high"
                : "normal",
            text: `combat: ${truncateTimelineText(summary)}${arrows}`,
          });
        }
      } else if (/burden|OVERBURDENED|free slot|side pack/i.test(summary)) {
        flushCliBurst();
        entries.push({
          ts,
          priority: "high",
          text: `warn: ${truncateTimelineText(summary)}`,
        });
      }
      continue;
    }

    if (kind === "dialog") {
      const channel = typeof ev.channel === "string" ? ev.channel : "";
      const message = typeof ev.message === "string" ? ev.message : "";
      if (
        channel === "system" &&
        (/^Couldn't spawn\b/i.test(message) ||
          isSummonRejectNotice(message) ||
          /no open inventory slots/i.test(message))
      ) {
        flushCliBurst();
        entries.push({
          ts,
          priority: "high",
          text: `system: ${truncateTimelineText(message)}`,
        });
      }
    }
  }
  flushCliBurst();

  if (entries.length === 0 || baseTs === null) return [];
  const anchor = baseTs;
  const limit = Math.max(1, Math.round(maxLines));

  let selected = entries;
  let omitted = 0;
  if (entries.length > limit) {
    // Keep high-priority lines first (up to budget - 1), then fill remaining slots with most recent normal lines.
    const highIndices = new Set<number>();
    for (let i = 0; i < entries.length; i++) {
      if (entries[i]?.priority === "high") highIndices.add(i);
    }
    const keptIndices = new Set<number>();
    const highList = [...highIndices];
    const maxBudget = Math.max(1, limit - 1); // reserve 1 line for omission marker
    for (const idx of highList.slice(-maxBudget)) {
      keptIndices.add(idx);
    }
    const remaining = maxBudget - keptIndices.size;
    if (remaining > 0) {
      const normalIndices: number[] = [];
      for (let i = 0; i < entries.length; i++) {
        if (!keptIndices.has(i)) normalIndices.push(i);
      }
      // Take evenly spaced normal indices so both beginning and end of window stay represented.
      const step = normalIndices.length / remaining;
      for (let k = 0; k < remaining; k++) {
        const picked = normalIndices[Math.min(normalIndices.length - 1, Math.floor(k * step))];
        if (picked !== undefined) keptIndices.add(picked);
      }
    }
    omitted = entries.length - keptIndices.size;
    selected = [...keptIndices]
      .sort((a, b) => a - b)
      .map((i) => entries[i])
      .filter((e): e is TimelineEntry => e !== undefined);
  }

  const lines = selected.map((e) => `[${formatTimelineOffset(e.ts, anchor)} @${e.ts}] ${e.text}`);
  if (omitted > 0) {
    lines.unshift(
      `[... omitted ${omitted} routine timeline line(s) to stay within ${limit}-line budget]`,
    );
  }
  return lines;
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
