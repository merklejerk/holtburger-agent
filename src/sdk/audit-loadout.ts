import type { LiveApiSchemas } from "../protocol/types.js";
import type { SessionDigest } from "./audit-session.js";
import { inferOwnedAmmoFromItem } from "./loadout.js";
import { formatHexId, toUint32 } from "./spatial.js";
import { extractSkillLevels, filterSpellsBySkill } from "./spell-helpers.js";
import type { StateStore } from "./state.js";

/** AC carry capacity multiplier: 100% burden equals `buffed Strength * 150` burden units. */
export const BURDEN_UNITS_PER_STRENGTH = 150;
/** Vanilla EoR specialization credit budget across all specialized skills. */
export const SPECIALIZATION_CREDITS_CAP = 70;
/** Minimum covered body armor slots before warning on missing/under-tiered Impenetrability or Banes. */
export const MIN_ARMOR_SLOTS_FOR_IMPEN_WARNING = 4;
/** Fallback burden units per arrow/quarrel/dart when unappraised (ACE standard/Deadly ammo = 5 BU). */
export const DEFAULT_AMMO_BURDEN_UNITS = 5;
/** Remaining usable summoning-essence charges at or below which audits warn to recharge/replace. */
export const LOW_ESSENCE_CHARGES_THRESHOLD = 10;
/** Matches summoning essence item names such as `Mud Golem Essence` or `Acid Wisp Essence (50)`. */
export const ESSENCE_ITEM_NAME_RE = /\bessence(?:\s*\(\d+\))?$/i;
/** Matches `Encapsulated Spirit` recharge catalysts in inventory. */
export const ENCAPSULATED_SPIRIT_NAME_RE = /\bencapsulated spirit\b/i;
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
/** Spell Foci occupy a side-pack slot (RequiresBackpackSlot) in Vanilla EoR / ACE, while still counting toward Pack0's 102 non-container item cap empirically. */
const SPELL_FOCUS_NAME_RE = /^Foci of (Shadow|Artifice|Enchantment|Strife|Verdancy)$/i;
/** Free inventory slot count at or below which snapshot and loot warn about imminent bag full. */
export const LOW_FREE_SLOTS_WARNING_THRESHOLD = 10;
/** Loose `Pyreal` stack count at or above which snapshot and audits warn to compact into Trade Notes. */
export const HIGH_PYREAL_STACKS_WARNING_THRESHOLD = 8;
/** Character-scoped state namespace persisting confirmed `Pack0` bare save-failure bypass across tasks. */
export const PACK0_BYPASS_STATE_NAMESPACE = "pack0-bypass";
/** Minimum carried stack count for active spell components (scarabs / prismatic tapers) before warning. */
export const LOW_SPELL_COMPONENT_THRESHOLD = 5;
const TRACKED_SPELL_COMPONENT_RE = /\b(scarab|prismatic taper)$/i;
/** Live API reports scarabs and prismatic tapers as `"consumable"`; exclude jewelry/apparel/misc items (e.g. `Mechanical Scarab`). */
const SPELL_COMPONENT_CATEGORIES = new Set(["consumable", "spell_component"]);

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

type InventoryLike = Pick<LiveApiSchemas["InventoryView"], "containers" | "openWorldContainer">;

interface ContainerSlotUsage {
  used: number;
  capacity: number;
  free: number;
  spellFocusCount: number;
}

/**
 * Compute slot usage for a single carried container.
 * In `Pack0`, side containers (`category === "container"`) occupy pack slots rather than item
 * slots, whereas Spell Foci are counted both in `sidePackCount` (`RequiresBackpackSlot: true`)
 * and in `Pack0.used` to match live ACE / `holtburger-cli` enforcement (`100` regular + `2` Foci
 * = `102/102` full).
 */
function containerSlotUsage(
  container: InventoryLike["containers"][number],
  isMainPack: boolean,
): ContainerSlotUsage | null {
  const capacity =
    typeof container.itemCapacity === "number" &&
    Number.isFinite(container.itemCapacity) &&
    container.itemCapacity > 0
      ? container.itemCapacity
      : isMainPack
        ? MAX_MAIN_PACK_SLOTS
        : null;
  if (capacity === null) return null;
  const spellFocusCount = isMainPack
    ? container.items.filter((i) => SPELL_FOCUS_NAME_RE.test(i.name)).length
    : 0;
  const usedItems = container.items.filter((i) => !isMainPack || i.category !== "container").length;
  const pending =
    typeof container.pendingItemCount === "number" && container.pendingItemCount > 0
      ? container.pendingItemCount
      : 0;
  const used = usedItems + pending;
  return { used, capacity, free: Math.max(0, capacity - used), spellFocusCount };
}

/**
 * Summarize carried inventory slot usage across Pack0 and side containers, excluding
 * `openWorldContainer` so an open corpse/chest is never counted as player bag space.
 * Clamps per-bag free space at `0` so an overflowing Pack0 cannot cancel free slots in side packs.
 */
export function summarizeInventorySlots(
  inventory: InventoryLike | null | undefined,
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
  let spellFocusCount = 0;

  for (const container of inventory.containers) {
    const cGuid = toUint32(container.guid);
    if (openWorld !== null && cGuid === openWorld) continue;
    const isMainPack = selfU32 !== null && cGuid === selfU32;
    const usage = containerSlotUsage(container, isMainPack);
    if (!usage) continue;
    spellFocusCount += usage.spellFocusCount;
    bags.push({
      guid: formatHexId(cGuid),
      name: isMainPack ? "Pack0" : container.name || formatHexId(cGuid),
      used: usage.used,
      capacity: usage.capacity,
      free: usage.free,
    });
    totalUsed += usage.used;
    totalCapacity += usage.capacity;
    totalFree += usage.free;
  }

  if (bags.length === 0) return null;
  const sidePackCount = Math.max(0, bags.length - 1) + spellFocusCount;
  return { used: totalUsed, capacity: totalCapacity, free: totalFree, sidePackCount, bags };
}

/**
 * Select the preferred carried container GUID for an `inventory` `pickup` command.
 * Returns `null` (default `Pack0` allocation) when inventory is unavailable, `Pack0` still has
 * free space (and is not in `excludeGuids`), or no side pack has free space. When `Pack0` is full
 * or excluded, returns the carried side pack (excluding `openWorldContainer`) with the most free
 * slots so pickups route cleanly around `Pack0` instead of failing with `Inventory save failed`.
 */
export function selectPickupContainerGuid(
  inventory: InventoryLike | null | undefined,
  selfGuid?: number | null,
  excludeGuids?: ReadonlySet<number>,
): number | null {
  if (!inventory || selfGuid === null || selfGuid === undefined) return null;
  const selfU32 = toUint32(selfGuid);
  const openWorld =
    inventory.openWorldContainer !== null && inventory.openWorldContainer !== undefined
      ? toUint32(inventory.openWorldContainer)
      : null;

  let pack0Free: number | null = null;
  let bestSideGuid: number | null = null;
  let bestSideFree = 0;

  for (const container of inventory.containers) {
    const cGuid = toUint32(container.guid);
    if (openWorld !== null && cGuid === openWorld) continue;
    const isMainPack = cGuid === selfU32;
    const usage = containerSlotUsage(container, isMainPack);
    if (!usage) continue;
    if (isMainPack) {
      pack0Free = usage.free;
      continue;
    }
    if (excludeGuids?.has(cGuid)) continue;
    if (usage.free > bestSideFree) {
      bestSideFree = usage.free;
      bestSideGuid = cGuid;
    }
  }

  if (pack0Free === null) return null;
  if (pack0Free > 0 && !excludeGuids?.has(selfU32)) return null;
  return bestSideGuid;
}

/**
 * Shallow-clone an inventory view with `pendingItemCount + 1` on the target container (or `Pack0`
 * when `targetContainer === null`) so multi-item loot loops spill across side packs accurately
 * without adding extra `getInventory()` round-trips on the golden path.
 */
export function applyOptimisticPickup<T extends InventoryLike>(
  inventory: T,
  targetContainer: number | null,
  selfGuid?: number | null,
): T {
  const destGuid =
    targetContainer !== null
      ? toUint32(targetContainer)
      : selfGuid !== null && selfGuid !== undefined
        ? toUint32(selfGuid)
        : null;
  if (destGuid === null) return inventory;
  let changed = false;
  const containers = inventory.containers.map((container) => {
    if (toUint32(container.guid) !== destGuid) return container;
    changed = true;
    const pending =
      typeof container.pendingItemCount === "number" && container.pendingItemCount > 0
        ? container.pendingItemCount
        : 0;
    return { ...container, pendingItemCount: pending + 1 };
  });
  return changed ? { ...inventory, containers } : inventory;
}

/** Character-scoped record marking that `Pack0` rejected `container: null` with a bare save failure while a side-pack retry succeeded. */
export interface Pack0BypassRecord {
  failedAtUsed: number;
  failedAtRaw: number;
  recordedAt: number;
}

/** Read `Pack0`'s counted non-container usage and raw `items.length` from an inventory view. */
function readPack0Counts(
  inventory: InventoryLike | null | undefined,
  selfGuid?: number | null,
): { used: number; raw: number } | null {
  if (!inventory || selfGuid === null || selfGuid === undefined) return null;
  const selfU32 = toUint32(selfGuid);
  const pack0 = inventory.containers.find((c) => toUint32(c.guid) === selfU32);
  if (!pack0) return null;
  const usage = containerSlotUsage(pack0, true);
  if (!usage) return null;
  return { used: usage.used, raw: pack0.items.length };
}

/**
 * Persist a character-scoped `Pack0` save-failure bypass so subsequent tasks route pickups
 * straight to side packs until `Pack0` frees space below the failing counts.
 */
export function recordPack0Bypass(
  state: StateStore | null | undefined,
  inventory: InventoryLike | null | undefined,
  selfGuid?: number | null,
  nowMs = Date.now(),
): Pack0BypassRecord | null {
  if (!state?.hasScope("character")) return null;
  const counts = readPack0Counts(inventory, selfGuid);
  if (!counts) return null;
  const record: Pack0BypassRecord = {
    failedAtUsed: counts.used,
    failedAtRaw: counts.raw,
    recordedAt: nowMs,
  };
  state.set<Pack0BypassRecord>("character", PACK0_BYPASS_STATE_NAMESPACE, record);
  return record;
}

/**
 * Seed `excludedContainers` with `selfGuid` when a persisted `Pack0` save-failure bypass is
 * still valid at the current `Pack0` occupancy. Auto-clears the stored record once `Pack0`
 * drops below either `failedAtUsed` or `failedAtRaw`.
 */
export function seedPack0Bypass(
  state: StateStore | null | undefined,
  inventory: InventoryLike | null | undefined,
  selfGuid: number | null | undefined,
  excludedContainers: Set<number>,
): Pack0BypassRecord | null {
  if (!state?.hasScope("character") || selfGuid === null || selfGuid === undefined) return null;
  const selfU32 = toUint32(selfGuid);
  if (excludedContainers.has(selfU32)) return null;
  let record: Pack0BypassRecord | null = null;
  try {
    record = state.get<Pack0BypassRecord>("character", PACK0_BYPASS_STATE_NAMESPACE);
  } catch {
    return null;
  }
  if (
    !record ||
    typeof record.failedAtUsed !== "number" ||
    typeof record.failedAtRaw !== "number"
  ) {
    return null;
  }
  const counts = readPack0Counts(inventory, selfGuid);
  if (!counts) return null;
  if (counts.used < record.failedAtUsed || counts.raw < record.failedAtRaw) {
    state.delete("character", PACK0_BYPASS_STATE_NAMESPACE);
    return null;
  }
  excludedContainers.add(selfU32);
  return record;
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
  } else if (summary.bags.some((b) => b.name === "Pack0" && b.free === 0)) {
    warnings.push(
      `Pack0 full (${breakdown}) — ${summary.free} free slot(s) remain in side packs; pickups will spill into side packs.`,
    );
  } else if (
    summary.bags.some((b) => b.name === "Pack0" && b.free <= LOW_FREE_SLOTS_WARNING_THRESHOLD)
  ) {
    warnings.push(
      `Pack0 nearly full (${breakdown}) — ${summary.free} free slot(s) remain in side packs; compact Pyreals or move clutter before Pack0 rejects pickups.`,
    );
  }
  if (summary.sidePackCount < MAX_SIDE_PACKS) {
    warnings.push(
      `Only ${summary.sidePackCount}/${MAX_SIDE_PACKS} side packs — buy 65p vendor Packs`,
    );
  }
  return warnings.length > 0 ? warnings.join(" | ") : null;
}

/**
 * Warn when loose `Pyreal` coin stacks accumulate at or above `threshold` (excludes
 * `openWorldContainer`, `Trade Note`s, and consumable `Pyreal Scarab`s).
 */
export function formatLoosePyrealsWarning(
  inventory: InventoryLike | null | undefined,
  threshold = HIGH_PYREAL_STACKS_WARNING_THRESHOLD,
): string | null {
  if (!inventory) return null;
  const openWorld =
    inventory.openWorldContainer !== null && inventory.openWorldContainer !== undefined
      ? toUint32(inventory.openWorldContainer)
      : null;
  let stackCount = 0;
  let totalPyreals = 0;
  for (const container of inventory.containers) {
    if (openWorld !== null && toUint32(container.guid) === openWorld) continue;
    for (const item of container.items) {
      if (
        typeof item.category !== "string" ||
        item.category.toLowerCase() !== "money" ||
        !/^pyreals?$/i.test(item.name)
      ) {
        continue;
      }
      stackCount++;
      totalPyreals +=
        typeof item.stackCount === "number" &&
        Number.isFinite(item.stackCount) &&
        item.stackCount > 0
          ? item.stackCount
          : 1;
    }
  }
  if (stackCount < threshold) return null;
  return `Uncompacted Pyreals: ${stackCount} stack(s) (${totalPyreals.toLocaleString("en-US")}p) — compact into Trade Notes at a vendor to free slots and burden.`;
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

/**
 * Warn when carried spell components (scarabs or prismatic tapers) drop to or below
 * `LOW_SPELL_COMPONENT_THRESHOLD`. Ignores components not carried at all so non-casters and
 * unpurchased higher tiers do not produce false positives.
 */
export function formatLowSpellComponentsWarning(
  inventory:
    | Pick<LiveApiSchemas["InventoryView"], "containers" | "openWorldContainer">
    | null
    | undefined,
  threshold = LOW_SPELL_COMPONENT_THRESHOLD,
): string | null {
  if (!inventory) return null;
  const openWorld =
    inventory.openWorldContainer !== null && inventory.openWorldContainer !== undefined
      ? toUint32(inventory.openWorldContainer)
      : null;
  const counts = new Map<string, number>();
  for (const container of inventory.containers) {
    if (openWorld !== null && toUint32(container.guid) === openWorld) continue;
    for (const item of container.items) {
      if (!TRACKED_SPELL_COMPONENT_RE.test(item.name)) continue;
      if (!SPELL_COMPONENT_CATEGORIES.has(item.category.toLowerCase())) continue;
      const qty =
        typeof item.stackCount === "number" &&
        Number.isFinite(item.stackCount) &&
        item.stackCount > 0
          ? item.stackCount
          : 1;
      counts.set(item.name, (counts.get(item.name) ?? 0) + qty);
    }
  }
  const low = [...counts.entries()]
    .filter(([, qty]) => qty <= threshold)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  if (low.length === 0) return null;
  return `Low spell components: ${low.map(([name, qty]) => `${name} (${qty})`).join(", ")} — restock before combat`;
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
  sheet?: Pick<LiveApiSchemas["CharacterSheetView"], "skills"> | null;
  armorBuffTimestamps?: ArmorBuffTimestamps | null;
  nowMs?: number;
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
  const pyrealsWarning = formatLoosePyrealsWarning(input.inventory);
  if (pyrealsWarning) {
    warnings.push(pyrealsWarning);
  }
  const expiringBuffs = getActiveCastBuffsByCategory(input.enchantments, input.knownSpells).filter(
    (entry) => entry.remainingSeconds < EXPIRING_BUFF_THRESHOLD_SEC,
  );
  const buffsWarning = formatExpiringBuffsWarning(expiringBuffs);
  if (buffsWarning) {
    warnings.push(buffsWarning);
  }
  warnings.push(
    ...collectArmorBuffTimerWarnings(input.armorBuffTimestamps, {
      sheet: input.sheet,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    }),
  );
  const componentsWarning = formatLowSpellComponentsWarning(input.inventory);
  if (componentsWarning) {
    warnings.push(componentsWarning);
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

/** Recognized self-castable armor enchantment families (`Impenetrability` + 7 elemental/physical Banes). */
export type ArmorBaneFamily =
  | "acid_bane"
  | "blade_bane"
  | "bludgeon_bane"
  | "flame_bane"
  | "frost_bane"
  | "lightning_bane"
  | "piercing_bane";

export type ArmorBuffFamily = "impenetrability" | ArmorBaneFamily;

export interface ArmorBuffSpellMeta {
  family: ArmorBuffFamily;
  /** Spell tier: `1`–`7` for I–VII, `8` for Incantation. */
  tier: number;
  name: string;
}

const BANE_FAMILIES: readonly ArmorBaneFamily[] = [
  "acid_bane",
  "blade_bane",
  "bludgeon_bane",
  "flame_bane",
  "frost_bane",
  "lightning_bane",
  "piercing_bane",
];

const ARMOR_BUFF_FAMILY_LABEL: Readonly<Record<ArmorBuffFamily, string>> = {
  impenetrability: "Impenetrability",
  acid_bane: "Acid Bane",
  blade_bane: "Blade Bane",
  bludgeon_bane: "Bludgeon Bane",
  flame_bane: "Flame Bane",
  frost_bane: "Frost Bane",
  lightning_bane: "Lightning Bane",
  piercing_bane: "Piercing Bane",
};

const TIER_ROMAN = ["", "I", "II", "III", "IV", "V", "VI", "VII"] as const;

function buildArmorBuffEntries(
  family: ArmorBuffFamily,
  ids: readonly number[],
  incantationIds: readonly number[],
): Array<[number, ArmorBuffSpellMeta]> {
  const baseName = ARMOR_BUFF_FAMILY_LABEL[family];
  const entries: Array<[number, ArmorBuffSpellMeta]> = [];
  ids.forEach((id, idx) => {
    const tier = idx + 1;
    entries.push([id, { family, tier, name: `${baseName} ${TIER_ROMAN[tier] ?? tier}` }]);
  });
  for (const id of incantationIds) {
    entries.push([id, { family, tier: 8, name: `Incantation of ${baseName}` }]);
  }
  return entries;
}

/** Verified ACE/Holtburger spell-ID catalog mapping Impenetrability & Bane IDs to family + tier. */
export const ARMOR_BUFF_SPELLS: Readonly<Record<number, ArmorBuffSpellMeta>> = Object.fromEntries([
  ...buildArmorBuffEntries(
    "impenetrability",
    [51, 1482, 1483, 1484, 1485, 1486, 2106],
    [3980, 4407],
  ),
  ...buildArmorBuffEntries("acid_bane", [1493, 1494, 1495, 1496, 1497, 1498], [4391]),
  ...buildArmorBuffEntries("blade_bane", [37, 1558, 1559, 1560, 1561, 1562], [4393]),
  ...buildArmorBuffEntries("bludgeon_bane", [1511, 1512, 1513, 1514, 1515, 1516], [4397]),
  ...buildArmorBuffEntries("flame_bane", [1547, 1548, 1549, 1550, 1551, 1552], [4401]),
  ...buildArmorBuffEntries("frost_bane", [1523, 1524, 1525, 1526, 1527, 1528], [4403]),
  ...buildArmorBuffEntries("lightning_bane", [1535, 1536, 1537, 1538, 1539, 1540], [4409]),
  ...buildArmorBuffEntries("piercing_bane", [1569, 1570, 1571, 1572, 1573, 1574], [4412]),
]);

/** Look up verified family/tier metadata for an Impenetrability or Bane spell ID. */
export function lookupArmorBuffSpell(id: number | null | undefined): ArmorBuffSpellMeta | null {
  if (typeof id !== "number" || !Number.isFinite(id)) return null;
  return ARMOR_BUFF_SPELLS[id] ?? null;
}

const ARMOR_BUFF_NAME_RE =
  /^(?:(incantation of)\s+)?(impenetrability|(?:acid|blade|bludgeon|flame|frost|lightning|piercing) bane)(?:\s+(vii|vi|iv|v|iii|ii|i|incantation))?$/i;
const ROMAN_TO_TIER: Readonly<Record<string, number>> = {
  i: 1,
  ii: 2,
  iii: 3,
  iv: 4,
  v: 5,
  vi: 6,
  vii: 7,
  incantation: 8,
};

/** Parse an armor buff spell name (e.g. `"Impenetrability V"`, `"Incantation of Blade Bane"`) into family + tier. */
export function parseArmorBuffSpellName(
  name: string | null | undefined,
): { family: ArmorBuffFamily; tier: number } | null {
  if (!name) return null;
  const match = ARMOR_BUFF_NAME_RE.exec(name.trim());
  if (!match?.[2]) return null;
  const familyKey = match[2].toLowerCase().replace(/\s+/g, "_") as ArmorBuffFamily;
  const tier = match[1] ? 8 : (ROMAN_TO_TIER[(match[3] ?? "").toLowerCase()] ?? 1);
  return { family: familyKey, tier };
}

/** Format an armor buff family + tier as a readable spell label (e.g. `"Impenetrability V"`). */
export function formatArmorBuffTierLabel(family: ArmorBuffFamily, tier: number): string {
  const base = ARMOR_BUFF_FAMILY_LABEL[family];
  return tier >= 8 ? `Incantation of ${base}` : `${base} ${TIER_ROMAN[tier] ?? tier}`;
}

/** Character-scope state namespace storing local cast timestamps for self-only armor buffs. */
export const ARMOR_BUFF_TIMESTAMPS_NAMESPACE = "armor-buff-timestamps";

const ARMOR_BUFF_FAMILIES: readonly ArmorBuffFamily[] = ["impenetrability", ...BANE_FAMILIES];

/** Locally recorded cast/expiry metadata for a self-only armor buff (API appraisal omits timers). */
export interface ArmorBuffCastRecord {
  /** Spell tier cast (`1`–`8`). */
  tier: number;
  /** Epoch milliseconds when the cast succeeded (`0` if populated only from an expiry message). */
  castAtMs: number;
  /** Expected duration in seconds from the spell definition (`0` if unknown). */
  durationSeconds: number;
  /** Epoch milliseconds when an ACE item-enchantment expiry message was observed for this tier. */
  expiredAtMs?: number;
  /** Equipped item name reported by ACE's expiry chat message. */
  expiredItem?: string;
}

export type ArmorBuffTimestamps = Partial<Record<ArmorBuffFamily, ArmorBuffCastRecord>>;

export interface ArmorBuffExpiryMessage {
  family: ArmorBuffFamily;
  tier: number;
  spellName: string;
  itemName: string;
}

export interface ArmorBuffCastOutcomeMessage {
  kind: "applied" | "surpassed";
  family: ArmorBuffFamily;
  tier: number;
  spellName: string;
  itemName: string;
  surpassedByTier: number | null;
  surpassedByName: string | null;
}

// Verified in ACE `EnchantmentManager.cs:345` and live Coldeve magic-channel chat logs:
// `$"The spell {spell.Name} on {WorldObject.Name} has expired."`
const ARMOR_BUFF_EXPIRED_CHAT_RE = /^The spell (.+?) on (.+?) has expired\.$/i;
// Verified in live Coldeve magic-channel chat logs (no trailing period):
// `You cast Impenetrability I on Baggy Tunic, but it is surpassed by Impenetrability VI`
// `You cast Impenetrability VI on Baggy Tunic, refreshing Impenetrability VI`
// `You cast Acid Bane V on Baggy Tunic`
const ARMOR_BUFF_SURPASSED_CHAT_RE = /^You cast (.+?) on (.+?), but it is surpassed by (.+?)\.?$/i;
const ARMOR_BUFF_APPLIED_CHAT_RE = /^You cast (.+?) on (.+?)(?:, refreshing .+)?\.?$/i;

/** Parse an ACE item-enchantment expiry chat message for a tracked armor buff family. */
export function parseArmorBuffExpiryMessage(
  message: string | null | undefined,
): ArmorBuffExpiryMessage | null {
  if (!message) return null;
  const match = ARMOR_BUFF_EXPIRED_CHAT_RE.exec(message.trim());
  if (!match?.[1] || !match[2]) return null;
  const spellName = match[1].trim();
  const itemName = match[2].trim();
  const parsed = parseArmorBuffSpellName(spellName);
  if (!parsed || !itemName) return null;
  return { family: parsed.family, tier: parsed.tier, spellName, itemName };
}

/** Parse an ACE self armor-buff cast outcome chat message (`applied`/`refreshed` vs `surpassed`). */
export function parseArmorBuffCastOutcomeMessage(
  message: string | null | undefined,
): ArmorBuffCastOutcomeMessage | null {
  if (!message) return null;
  const trimmed = message.trim();
  const surpassed = ARMOR_BUFF_SURPASSED_CHAT_RE.exec(trimmed);
  if (surpassed?.[1] && surpassed[2] && surpassed[3]) {
    const spellName = surpassed[1].trim();
    const itemName = surpassed[2].trim();
    const surpassedByName = surpassed[3].trim();
    const parsed = parseArmorBuffSpellName(spellName);
    if (!parsed || !itemName) return null;
    const higher = parseArmorBuffSpellName(surpassedByName);
    return {
      kind: "surpassed",
      family: parsed.family,
      tier: parsed.tier,
      spellName,
      itemName,
      surpassedByTier: higher?.tier ?? null,
      surpassedByName,
    };
  }
  const applied = ARMOR_BUFF_APPLIED_CHAT_RE.exec(trimmed);
  if (applied?.[1] && applied[2]) {
    const spellName = applied[1].trim();
    const itemName = applied[2].trim();
    const parsed = parseArmorBuffSpellName(spellName);
    if (!parsed || !itemName) return null;
    return {
      kind: "applied",
      family: parsed.family,
      tier: parsed.tier,
      spellName,
      itemName,
      surpassedByTier: null,
      surpassedByName: null,
    };
  }
  return null;
}

/** Load character-scoped armor buff cast/expiry records (empty object when scope unavailable). */
export function loadArmorBuffTimestamps(state: StateStore): ArmorBuffTimestamps {
  if (!state.hasScope("character")) return {};
  return state.get<ArmorBuffTimestamps>("character", ARMOR_BUFF_TIMESTAMPS_NAMESPACE) ?? {};
}

/** Persist a fresh self armor-buff cast record, clearing any previous expiry marker. */
export function recordArmorBuffCast(
  state: StateStore,
  family: ArmorBuffFamily,
  tier: number,
  durationSeconds: number,
  nowMs = Date.now(),
): void {
  if (!state.hasScope("character")) return;
  state.update<ArmorBuffTimestamps>("character", ARMOR_BUFF_TIMESTAMPS_NAMESPACE, (current) => ({
    ...(current ?? {}),
    [family]: { tier, castAtMs: nowMs, durationSeconds },
  }));
}

/**
 * Build a lowercased, trimmed set of currently equipped item names so magic-channel armor buff
 * expiry messages from unequipped pack items can be ignored. Returns `undefined` when equipment
 * is unavailable or any worn item lacks a name (fail-safe: do not drop real expiries).
 */
export function buildEquippedItemNameSet(
  equipment: Pick<LiveApiSchemas["EquipmentView"], "items"> | null | undefined,
): Set<string> | undefined {
  if (!equipment) return undefined;
  const names = new Set<string>();
  for (const item of equipment.items) {
    const normalized = item.name?.trim().toLowerCase();
    if (!normalized) return undefined;
    names.add(normalized);
  }
  return names;
}

/**
 * Mark an armor buff family expired after observing an ACE expiry chat message.
 * Ignores expiry messages whose item is not currently equipped (when `equippedItemNames` is
 * supplied) or whose tier is strictly lower than the currently recorded cast tier (e.g. a stale
 * swapped armor piece expiring while a newer higher-tier cast is active), and skips redundant
 * disk writes once that tier is already marked expired.
 */
export function recordArmorBuffExpiry(
  state: StateStore,
  expiry: Pick<ArmorBuffExpiryMessage, "family" | "tier" | "itemName">,
  nowMs = Date.now(),
  equippedItemNames?: ReadonlySet<string>,
): boolean {
  if (!state.hasScope("character")) return false;
  if (equippedItemNames && !equippedItemNames.has(expiry.itemName.trim().toLowerCase())) {
    return false;
  }
  const current = state.get<ArmorBuffTimestamps>("character", ARMOR_BUFF_TIMESTAMPS_NAMESPACE);
  const existing = current?.[expiry.family];
  if (existing && expiry.tier < existing.tier) {
    return false;
  }
  if (existing && existing.tier === expiry.tier && typeof existing.expiredAtMs === "number") {
    return false;
  }
  const base: ArmorBuffCastRecord =
    existing && existing.tier === expiry.tier
      ? { ...existing, expiredAtMs: nowMs, expiredItem: expiry.itemName }
      : {
          tier: expiry.tier,
          castAtMs: existing?.castAtMs ?? 0,
          durationSeconds: existing?.durationSeconds ?? 0,
          expiredAtMs: nowMs,
          expiredItem: expiry.itemName,
        };
  state.set<ArmorBuffTimestamps>("character", ARMOR_BUFF_TIMESTAMPS_NAMESPACE, {
    ...(current ?? {}),
    [expiry.family]: base,
  });
  return true;
}

/**
 * Compute remaining seconds for a tracked self-only armor buff record.
 * Returns `0` when expired (via elapsed time or ACE expiry chat), or `null` if unknown.
 */
export function getArmorBuffRemainingSeconds(
  record: ArmorBuffCastRecord | null | undefined,
  nowMs = Date.now(),
): number | null {
  if (!record) return null;
  if (typeof record.expiredAtMs === "number" && Number.isFinite(record.expiredAtMs)) {
    return 0;
  }
  if (
    !Number.isFinite(record.castAtMs) ||
    record.castAtMs <= 0 ||
    !Number.isFinite(record.durationSeconds) ||
    record.durationSeconds <= 0
  ) {
    return null;
  }
  return Math.max(0, Math.round(record.durationSeconds - (nowMs - record.castAtMs) / 1000));
}

function isItemEnchantmentTrained(
  sheet: Pick<LiveApiSchemas["CharacterSheetView"], "skills"> | null | undefined,
): boolean {
  if (!sheet?.skills) return true;
  return sheet.skills.some((entry) => {
    const key = normalizeIdentifierKey(String(entry?.stat?.skillType ?? ""));
    const training = normalizeIdentifierKey(String(entry?.stat?.training ?? ""));
    return key === "itemenchantment" && (training === "trained" || training === "specialized");
  });
}

function formatTimerEntriesCompact(
  entries: ReadonlyArray<{
    family: ArmorBuffFamily;
    tier: number;
    remainingSeconds: number;
    expiredItem?: string;
  }>,
  mode: "expired" | "expiring",
): string {
  const formatOne = (e: (typeof entries)[number]): string => {
    const label = formatArmorBuffTierLabel(e.family, e.tier);
    if (mode === "expired") {
      return e.expiredItem ? `${label} (on ${e.expiredItem})` : label;
    }
    const remLabel =
      e.remainingSeconds < 60 ? `${e.remainingSeconds}s` : `${Math.ceil(e.remainingSeconds / 60)}m`;
    return `${label} (${remLabel})`;
  };
  if (entries.length <= 4) {
    return entries.map(formatOne).join(", ");
  }
  const impen = entries.find((e) => e.family === "impenetrability");
  const banes = entries.filter((e) => e.family !== "impenetrability");
  const parts: string[] = [];
  if (impen) parts.push(formatOne(impen));
  if (banes.length > 0) {
    const tiers = [...new Set(banes.map((b) => b.tier))];
    const tierSuffix = tiers.length === 1 ? ` T${tiers[0]}` : "";
    if (mode === "expired") {
      const shortNames = banes
        .map((b) => ARMOR_BUFF_FAMILY_LABEL[b.family].replace(/\s+Bane$/i, ""))
        .join("/");
      parts.push(`${banes.length} Bane(s)${tierSuffix} [${shortNames}]`);
    } else {
      const minRem = Math.min(...banes.map((b) => b.remainingSeconds));
      const remLabel = minRem < 60 ? `${minRem}s` : `${Math.ceil(minRem / 60)}m`;
      parts.push(`${banes.length} Bane(s)${tierSuffix} (${remLabel})`);
    }
  }
  return parts.join(", ");
}

/**
 * Emit crisp expired / `<10m` expiring warnings from locally tracked self-only armor buff
 * timestamps (`Impenetrability` and the 7 `Bane` families). Skips warnings when Item Enchantment
 * is known to be untrained or when `equipmentDetails` shows no armor worn.
 */
export function collectArmorBuffTimerWarnings(
  timestamps: ArmorBuffTimestamps | null | undefined,
  options?: {
    sheet?: Pick<LiveApiSchemas["CharacterSheetView"], "skills"> | null | undefined;
    equipmentDetails?: readonly InspectableItem[] | null | undefined;
    nowMs?: number;
  },
): string[] {
  if (!timestamps) return [];
  if (!isItemEnchantmentTrained(options?.sheet)) return [];
  if (options?.equipmentDetails && options.equipmentDetails.length > 0) {
    const hasWornArmor = options.equipmentDetails.some((item) => {
      if (readCoverageSlots(item).length === 0) return false;
      const { unbuffed, effective } = readArmorLevels(item);
      return (unbuffed ?? effective ?? 0) > 0;
    });
    if (!hasWornArmor) return [];
  }
  const nowMs = options?.nowMs ?? Date.now();
  const expired: Array<{
    family: ArmorBuffFamily;
    tier: number;
    remainingSeconds: number;
    expiredItem?: string;
  }> = [];
  const expiring: Array<{
    family: ArmorBuffFamily;
    tier: number;
    remainingSeconds: number;
    expiredItem?: string;
  }> = [];
  for (const family of ARMOR_BUFF_FAMILIES) {
    const record = timestamps[family];
    const remainingSeconds = getArmorBuffRemainingSeconds(record, nowMs);
    if (!record || remainingSeconds === null) continue;
    const item = {
      family,
      tier: record.tier,
      remainingSeconds,
      ...(record.expiredItem ? { expiredItem: record.expiredItem } : {}),
    };
    if (remainingSeconds <= 0) {
      expired.push(item);
    } else if (remainingSeconds < EXPIRING_BUFF_THRESHOLD_SEC) {
      expiring.push(item);
    }
  }
  const warnings: string[] = [];
  if (expired.length > 0) {
    warnings.push(
      `Expired self armor buff(s): ${formatTimerEntriesCompact(expired, "expired")} — re-cast buff --profile full`,
    );
  }
  if (expiring.length > 0) {
    warnings.push(
      `Self armor buff(s) expiring <${Math.round(EXPIRING_BUFF_THRESHOLD_SEC / 60)}m: ${formatTimerEntriesCompact(expiring, "expiring")} — refresh via buff --profile full`,
    );
  }
  return warnings;
}

export interface AuditArmorSlotSummary {
  guid: string;
  name: string;
  coverage: string[];
  /** Base unbuffed AL, or `null` when h3d omitted `unbuffed` on an actively Impen-buffed item. */
  unbuffedAl: number | null;
  effectiveAl: number | null;
  /** True when `effectiveAl` is currently inflated by an active Impenetrability enchantment. */
  hasImpenetrability: boolean;
  /** Highest active `Impenetrability` tier (`1`–`8`), or `null` if inactive/undecoded. */
  activeImpenTier: number | null;
  /** Highest latent (`role: "item"`) `Impenetrability` tier on the item, or `null` if none. */
  latentImpenTier: number | null;
  /** Highest active tier per Bane family decoded from `role: "active-enchantment"` spells. */
  activeBanes: Partial<Record<ArmorBaneFamily, number>>;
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

/** Single carried summoning essence with live remaining charges and usability status. */
export interface SummonSupplyEssenceEntry {
  guid: string;
  name: string;
  usesRemaining: number | null;
  maxUses: number | null;
  requiredLevel: number | null;
  requiredSummoning: number | null;
  usableNow: boolean;
}

/** Deterministic inventory summary of summoning essences and `Encapsulated Spirit` recharge catalysts. */
export interface SummonSupplySummary {
  essences: SummonSupplyEssenceEntry[];
  /** Sum of known remaining charges across essences usable right now, or `null` if none appraised. */
  totalUsableCharges: number | null;
  /** Stack-summed count of `Encapsulated Spirit` items in inventory. */
  encapsulatedSpiritCount: number;
  /** True when Summoning is trained/specialized, `totalUsableCharges !== null`, and `<= LOW_ESSENCE_CHARGES_THRESHOLD`. */
  lowChargeWarning: boolean;
  /** Hex GUIDs (`0xXXXXXXXX`) of unappraised essences needing read-only appraisal. */
  unappraisedEssenceGuids: string[];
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
    /** Distinct core/reported body slots covered by equipped armor (catches 2-piece Robe+Gloves loadouts). */
    coveredSlotsCount: number;
    armorWithImpenCount: number;
    /** Lowest active decoded Impenetrability tier across worn armor pieces (`null` if none active/decoded). */
    activeImpenMinTier: number | null;
    /** Highest Impenetrability tier present in `knownSpells` (unfiltered by Vitae/unbuffed skill). */
    bestKnownImpenTier: number | null;
    /** Highest Impenetrability tier reliably castable right now under current buffed skills (`null` if none). */
    bestCastableImpenTier: number | null;
    /** Lowest active Bane tier guaranteed across ALL worn armor pieces per family. */
    activeBanes: Partial<Record<ArmorBaneFamily, number>>;
    /** Highest Bane tier per family present in `knownSpells` (unfiltered by Vitae/unbuffed skill). */
    knownBaneFamilies: Partial<Record<ArmorBaneFamily, number>>;
    /** Highest Bane tier per family reliably castable right now under current buffed skills. */
    castableBaneFamilies: Partial<Record<ArmorBaneFamily, number>>;
    /** Fraction of the recent session window spent in `travel` tasks (0..1), or `null` if < 1m. */
    travelTimeShare: number | null;
  };
  ammoBurden: {
    stacks: ProgressionAmmoStackSummary[];
    totalCount: number;
    totalBurdenUnits: number;
    pctOfMaxBurden: number | null;
  };
  summonSupply: SummonSupplySummary;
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
 * Read base unbuffed vs effective armor level plus decoded active/latent Impenetrability and Bane
 * tiers. Separates latent `role: "item"` spells from `role: "active-enchantment"` spells so latent
 * Impen II never masks missing active Impen, and active Banes never masquerade as Impenetrability.
 */
export function readArmorLevels(item: InspectableItem | null | undefined): {
  unbuffed: number | null;
  effective: number | null;
  hasActiveImpen: boolean;
  activeImpenTier: number | null;
  latentImpenTier: number | null;
  activeBanes: Partial<Record<ArmorBaneFamily, number>>;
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

  let activeImpenTier: number | null = null;
  let latentImpenTier: number | null = null;
  const activeBanes: Partial<Record<ArmorBaneFamily, number>> = {};
  let hasAnyActiveArmorBuff = false;

  for (const sp of readItemSpells(item)) {
    const meta = lookupArmorBuffSpell(sp.id) ?? parseArmorBuffSpellName(sp.name);
    if (!meta) continue;
    if (sp.role === "active-enchantment") {
      hasAnyActiveArmorBuff = true;
      if (meta.family === "impenetrability") {
        activeImpenTier =
          activeImpenTier === null ? meta.tier : Math.max(activeImpenTier, meta.tier);
      } else {
        const prev = activeBanes[meta.family];
        if (prev === undefined || meta.tier > prev) {
          activeBanes[meta.family] = meta.tier;
        }
      }
    } else if (meta.family === "impenetrability") {
      latentImpenTier = latentImpenTier === null ? meta.tier : Math.max(latentImpenTier, meta.tier);
    }
  }

  // Treat opaque `armor.enchantment === "beneficial"` as active Impen ONLY when no decoded
  // active armor buff spells exist (otherwise an active Bane alone falsely reads as Impen).
  const hasActiveImpen =
    activeImpenTier !== null || (armorObj?.enchantment === "beneficial" && !hasAnyActiveArmorBuff);
  const resolvedUnbuffed =
    unbuffed !== null ? unbuffed : effective !== null && !hasActiveImpen ? effective : null;
  return {
    unbuffed: resolvedUnbuffed,
    effective,
    hasActiveImpen,
    activeImpenTier,
    latentImpenTier,
    activeBanes,
  };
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
function readItemLevelRequirement(item: InspectableItem | null | undefined): number | null {
  const details = readInspectionDetails(item);
  const useReqs = details?.useRequirements;
  if (!Array.isArray(useReqs)) return null;
  for (const raw of useReqs) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as { type?: unknown; data?: { level?: unknown } };
    if (
      entry.type === "level" &&
      typeof entry.data?.level === "number" &&
      Number.isFinite(entry.data.level)
    ) {
      return entry.data.level;
    }
  }
  return null;
}

function readItemUses(item: InspectableItem | null | undefined): {
  current: number | null;
  max: number | null;
} {
  const details = readInspectionDetails(item);
  const uses =
    details?.uses && typeof details.uses === "object"
      ? (details.uses as { current?: unknown; max?: unknown })
      : null;
  const current =
    typeof uses?.current === "number" && Number.isFinite(uses.current) ? uses.current : null;
  const max = typeof uses?.max === "number" && Number.isFinite(uses.max) ? uses.max : null;
  return { current, max };
}

/**
 * Summarize carried summoning essences, usable remaining charges, and `Encapsulated Spirit`
 * recharge catalysts against the character's current level and `Summoning` skill.
 */
export function summarizeSummonSupply(input: {
  sheet?: LiveApiSchemas["CharacterSheetView"] | null;
  inventory?: Pick<LiveApiSchemas["InventoryView"], "containers" | "openWorldContainer"> | null;
  essenceDetails?: readonly (InspectableItem & { guid: number; name: string })[];
}): SummonSupplySummary {
  const summoningEntry = input.sheet?.skills?.find(
    (s) => normalizeIdentifierKey(String(s.stat?.skillType ?? "")) === "summoning",
  );
  const summoningTraining = normalizeIdentifierKey(String(summoningEntry?.stat?.training ?? ""));
  const summoningTrained = summoningTraining === "trained" || summoningTraining === "specialized";
  const summoningCurrent =
    typeof summoningEntry?.stat?.current === "number" &&
    Number.isFinite(summoningEntry.stat.current)
      ? summoningEntry.stat.current
      : null;
  const playerLevel =
    typeof input.sheet?.level?.level === "number" && Number.isFinite(input.sheet.level.level)
      ? input.sheet.level.level
      : null;

  const detailByGuid = new Map<number, InspectableItem>();
  for (const d of input.essenceDetails ?? []) {
    detailByGuid.set(toUint32(d.guid), d);
  }

  const essences: SummonSupplyEssenceEntry[] = [];
  const unappraisedEssenceGuids: string[] = [];
  const seenEssenceGuids = new Set<number>();
  let encapsulatedSpiritCount = 0;

  const openWorld =
    input.inventory?.openWorldContainer !== null &&
    input.inventory?.openWorldContainer !== undefined
      ? toUint32(input.inventory.openWorldContainer)
      : null;
  for (const container of input.inventory?.containers ?? []) {
    if (openWorld !== null && toUint32(container.guid) === openWorld) continue;
    for (const item of container.items ?? []) {
      const name = item.name ?? "";
      if (ENCAPSULATED_SPIRIT_NAME_RE.test(name)) {
        const count =
          typeof item.stackCount === "number" &&
          Number.isFinite(item.stackCount) &&
          item.stackCount > 0
            ? Math.round(item.stackCount)
            : 1;
        encapsulatedSpiritCount += count;
        continue;
      }
      if (!ESSENCE_ITEM_NAME_RE.test(name)) continue;
      const u32 = toUint32(item.guid);
      if (seenEssenceGuids.has(u32)) continue;
      seenEssenceGuids.add(u32);
      const detail = detailByGuid.get(u32);
      const { current: usesRemaining, max: maxUses } = readItemUses(detail);
      const requiredLevel = readItemLevelRequirement(detail);
      const requiredSummoning =
        readItemSkillRequirements(detail).find(
          (req) => normalizeIdentifierKey(req.skill) === "summoning",
        )?.minimum ?? null;
      const hexGuid = formatHexId(u32);
      if (usesRemaining === null) {
        unappraisedEssenceGuids.push(hexGuid);
      }
      const levelOk =
        requiredLevel === null || playerLevel === null || playerLevel >= requiredLevel;
      const skillOk =
        requiredSummoning === null ||
        summoningCurrent === null ||
        summoningCurrent >= requiredSummoning;
      const usableNow = summoningTrained && levelOk && skillOk;
      essences.push({
        guid: hexGuid,
        name,
        usesRemaining,
        maxUses,
        requiredLevel,
        requiredSummoning,
        usableNow,
      });
    }
  }

  let totalUsableCharges: number | null = null;
  for (const ess of essences) {
    if (!ess.usableNow || ess.usesRemaining === null) continue;
    totalUsableCharges = (totalUsableCharges ?? 0) + ess.usesRemaining;
  }

  const lowChargeWarning =
    summoningTrained &&
    totalUsableCharges !== null &&
    totalUsableCharges <= LOW_ESSENCE_CHARGES_THRESHOLD;

  return {
    essences,
    totalUsableCharges,
    encapsulatedSpiritCount,
    lowChargeWarning,
    unappraisedEssenceGuids,
  };
}

/** Format a concise warning when usable summoning essence charges are low, or `null` otherwise. */
export function formatLowSummonChargesWarning(supply: SummonSupplySummary): string | null {
  if (!supply.lowChargeWarning || supply.totalUsableCharges === null) return null;
  return `Low summon essence charges (${supply.totalUsableCharges} usable left; ${supply.encapsulatedSpiritCount} Encapsulated Spirit in bag) — hunt Encapsulated Spirit or replacement essences.`;
}

/** Known spell shape accepted by loadout/progression digests (optional `school`/`power` enables castability filtering). */
export type ArmorBuffKnownSpell = Pick<LiveApiSchemas["SpellDefinitionView"], "id" | "name"> &
  Partial<Pick<LiveApiSchemas["SpellDefinitionView"], "school" | "power">>;

function extractArmorBuffTiers(spells: readonly ArmorBuffKnownSpell[]): {
  impenTier: number | null;
  baneFamilies: Partial<Record<ArmorBaneFamily, number>>;
} {
  let impenTier: number | null = null;
  const baneFamilies: Partial<Record<ArmorBaneFamily, number>> = {};
  for (const sp of spells) {
    const meta = lookupArmorBuffSpell(sp.id) ?? parseArmorBuffSpellName(sp.name);
    if (!meta) continue;
    if (meta.family === "impenetrability") {
      impenTier = impenTier === null ? meta.tier : Math.max(impenTier, meta.tier);
    } else {
      const prev = baneFamilies[meta.family];
      if (prev === undefined || meta.tier > prev) {
        baneFamilies[meta.family] = meta.tier;
      }
    }
  }
  return { impenTier, baneFamilies };
}

function summarizeKnownArmorBuffs(
  knownSpells: readonly ArmorBuffKnownSpell[] | null | undefined,
  sheet: LiveApiSchemas["CharacterSheetView"] | null | undefined,
): {
  bestKnownImpenTier: number | null;
  bestCastableImpenTier: number | null;
  knownBaneFamilies: Partial<Record<ArmorBaneFamily, number>>;
  castableBaneFamilies: Partial<Record<ArmorBaneFamily, number>>;
  hasSkillFilter: boolean;
} {
  const spells = knownSpells ?? [];
  const known = extractArmorBuffTiers(spells);
  const skillLevels = sheet ? extractSkillLevels(sheet) : null;
  const hasSpellMeta = spells.some(
    (sp) => typeof sp.school === "string" && typeof sp.power === "number",
  );
  const hasSkillFilter = skillLevels !== null && hasSpellMeta;
  const castable =
    skillLevels !== null && hasSpellMeta
      ? extractArmorBuffTiers(
          filterSpellsBySkill(
            spells as readonly LiveApiSchemas["SpellDefinitionView"][],
            skillLevels,
          ),
        )
      : known;
  return {
    bestKnownImpenTier: known.impenTier,
    bestCastableImpenTier: castable.impenTier,
    knownBaneFamilies: known.baneFamilies,
    castableBaneFamilies: castable.baneFamilies,
    hasSkillFilter,
  };
}

function summarizeEquippedArmorBuffs(armorCoverage: readonly AuditArmorSlotSummary[]): {
  coveredSlotsCount: number;
  armorWithImpenCount: number;
  activeImpenMinTier: number | null;
  latentOnlyImpenPieces: number;
  activeBanes: Partial<Record<ArmorBaneFamily, number>>;
} {
  const coveredSlots = new Set<string>();
  let armorWithImpenCount = 0;
  let activeImpenMinTier: number | null = null;
  let latentOnlyImpenPieces = 0;
  for (const piece of armorCoverage) {
    for (const slot of piece.coverage) coveredSlots.add(slot);
    if (piece.hasImpenetrability) {
      armorWithImpenCount++;
      if (piece.activeImpenTier !== null) {
        activeImpenMinTier =
          activeImpenMinTier === null
            ? piece.activeImpenTier
            : Math.min(activeImpenMinTier, piece.activeImpenTier);
      }
    } else if (piece.latentImpenTier !== null) {
      latentOnlyImpenPieces++;
    }
  }
  const activeBanes: Partial<Record<ArmorBaneFamily, number>> = {};
  if (armorCoverage.length > 0) {
    for (const fam of BANE_FAMILIES) {
      let minTier: number | null = null;
      let allCovered = true;
      for (const piece of armorCoverage) {
        const tier = piece.activeBanes[fam];
        if (tier === undefined) {
          allCovered = false;
          break;
        }
        minTier = minTier === null ? tier : Math.min(minTier, tier);
      }
      if (allCovered && minTier !== null) {
        activeBanes[fam] = minTier;
      }
    }
  }
  return {
    coveredSlotsCount: coveredSlots.size,
    armorWithImpenCount,
    activeImpenMinTier,
    latentOnlyImpenPieces,
    activeBanes,
  };
}

export function buildLoadoutDigest(input: {
  self?: Pick<LiveApiSchemas["SelfView"], "burden"> | null;
  sheet?: LiveApiSchemas["CharacterSheetView"] | null;
  inventory?:
    | Pick<LiveApiSchemas["InventoryView"], "containers" | "openWorldContainer">
    | null
    | undefined;
  inventorySlots?: InventorySlotSummary | null;
  equipmentDetails?: readonly (InspectableItem & { guid: number; name: string })[];
  backpackGearDetails?: readonly (InspectableItem & { guid: number; name: string })[];
  essenceDetails?: readonly (InspectableItem & { guid: number; name: string })[];
  enchantments?: LiveApiSchemas["ResolvedEnchantments"] | null;
  knownSpells?: readonly ArmorBuffKnownSpell[] | null;
  armorBuffTimestamps?: ArmorBuffTimestamps | null;
  nowMs?: number;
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
  const pyrealsWarning = formatLoosePyrealsWarning(input.inventory);
  if (pyrealsWarning) {
    warnings.push(pyrealsWarning);
  }
  const componentsWarning = formatLowSpellComponentsWarning(input.inventory);
  if (componentsWarning) {
    warnings.push(componentsWarning);
  }
  const summonSupply = summarizeSummonSupply({
    sheet: input.sheet ?? null,
    inventory: input.inventory ?? null,
    essenceDetails: input.essenceDetails ?? [],
  });
  const summonWarning = formatLowSummonChargesWarning(summonSupply);
  if (summonWarning) {
    warnings.push(summonWarning);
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
    const { unbuffed, effective, hasActiveImpen, activeImpenTier, latentImpenTier, activeBanes } =
      readArmorLevels(item);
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
        activeImpenTier,
        latentImpenTier,
        activeBanes,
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
  const armorBuffState = summarizeEquippedArmorBuffs(armorCoverage);
  const knownArmorBuffs = summarizeKnownArmorBuffs(input.knownSpells, input.sheet);
  if (armorBuffState.coveredSlotsCount >= MIN_ARMOR_SLOTS_FOR_IMPEN_WARNING) {
    const {
      bestKnownImpenTier,
      bestCastableImpenTier,
      knownBaneFamilies,
      castableBaneFamilies,
      hasSkillFilter,
    } = knownArmorBuffs;
    const bestImpenLabel =
      bestKnownImpenTier !== null
        ? formatArmorBuffTierLabel("impenetrability", bestKnownImpenTier)
        : null;
    const bestCastableLabel =
      bestCastableImpenTier !== null
        ? formatArmorBuffTierLabel("impenetrability", bestCastableImpenTier)
        : null;
    const impenUnbuffed =
      bestKnownImpenTier !== null &&
      hasSkillFilter &&
      (bestCastableImpenTier === null || bestCastableImpenTier < bestKnownImpenTier);
    const latentNote =
      armorBuffState.latentOnlyImpenPieces > 0 ? " (latent item spell only, not active)" : "";
    if (armorBuffState.armorWithImpenCount === 0) {
      if (bestImpenLabel && impenUnbuffed) {
        const castableNote = bestCastableLabel
          ? `castable now: ${bestCastableLabel}`
          : "not reliably castable unbuffed";
        warnings.push(
          `0/${armorCoverage.length} worn armor pieces (${armorBuffState.coveredSlotsCount} slots) have active Impenetrability${latentNote} — ${bestImpenLabel} known, ${castableNote} (get buffbot VIIs/clear Vitae before re-casting)`,
        );
      } else {
        warnings.push(
          bestImpenLabel
            ? `0/${armorCoverage.length} worn armor pieces (${armorBuffState.coveredSlotsCount} slots) have active Impenetrability${latentNote} — castable ${bestImpenLabel} known (run buff --spells "${bestImpenLabel}")`
            : `0/${armorCoverage.length} worn armor pieces (${armorBuffState.coveredSlotsCount} slots) have active Impenetrability${latentNote} (buff bots cast Creature/Life/Weapon buffs only — armor Impen/Banes & Portal Ties require Item Enchantment)`,
        );
      }
    } else if (
      bestKnownImpenTier !== null &&
      bestImpenLabel !== null &&
      (armorBuffState.armorWithImpenCount < armorCoverage.length ||
        (armorBuffState.activeImpenMinTier !== null &&
          armorBuffState.activeImpenMinTier < bestKnownImpenTier))
    ) {
      const tierDetail =
        armorBuffState.activeImpenMinTier !== null
          ? `min active ${formatArmorBuffTierLabel("impenetrability", armorBuffState.activeImpenMinTier)}`
          : "missing on some pieces";
      const actionHint = impenUnbuffed
        ? `castable now: ${bestCastableLabel ?? "none"} — get buffbot VIIs/clear Vitae first`
        : `run buff --spells "${bestImpenLabel}"`;
      warnings.push(
        `Impenetrability below known ${bestImpenLabel}: ${armorBuffState.armorWithImpenCount}/${armorCoverage.length} worn pieces (${armorBuffState.coveredSlotsCount} slots) active, ${tierDetail} (${actionHint})`,
      );
    }

    const baneGaps: string[] = [];
    let anyBaneUnbuffed = false;
    for (const fam of BANE_FAMILIES) {
      const knownTier = knownBaneFamilies[fam];
      if (knownTier === undefined) continue;
      const castableTier = castableBaneFamilies[fam];
      const activeTier = armorBuffState.activeBanes[fam];
      if (activeTier === undefined || activeTier < knownTier) {
        const label = formatArmorBuffTierLabel(fam, knownTier);
        const stateParts: string[] = [
          activeTier === undefined ? "missing" : `active T${activeTier}`,
        ];
        if (hasSkillFilter && (castableTier === undefined || castableTier < knownTier)) {
          anyBaneUnbuffed = true;
          stateParts.push(
            castableTier === undefined ? "uncastable now" : `castable T${castableTier}`,
          );
        }
        baneGaps.push(`${label} (${stateParts.join(", ")})`);
      }
    }
    if (baneGaps.length > 0) {
      const baneHint = anyBaneUnbuffed
        ? "get buffbot VIIs/clear Vitae before buff --profile full for full tier"
        : "self-cast hits all worn armor via buff --profile full";
      warnings.push(
        `Known armor Bane(s) inactive or below known tier on ${armorCoverage.length} worn piece(s) (${armorBuffState.coveredSlotsCount} slots): ${baneGaps.join(", ")} (${baneHint})`,
      );
    } else if (
      input.knownSpells &&
      Object.keys(knownBaneFamilies).length === 0 &&
      isItemEnchantmentTrained(input.sheet)
    ) {
      warnings.push(
        `0/${BANE_FAMILIES.length} armor Bane spells learned (${armorBuffState.coveredSlotsCount} covered slots; Item Enchantment can self-cast Banes across all worn armor at once)`,
      );
    }
  }
  warnings.push(
    ...collectArmorBuffTimerWarnings(input.armorBuffTimestamps, {
      sheet: input.sheet,
      equipmentDetails: input.equipmentDetails,
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    }),
  );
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
  essenceDetails?: readonly (InspectableItem & { guid: number; name: string })[];
  knownSpells?: readonly ArmorBuffKnownSpell[] | null;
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
  const armorBuffState = summarizeEquippedArmorBuffs(armorCoverage);
  const knownArmorBuffs = summarizeKnownArmorBuffs(input.knownSpells, sheet);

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
      coveredSlotsCount: armorBuffState.coveredSlotsCount,
      armorWithImpenCount: armorBuffState.armorWithImpenCount,
      activeImpenMinTier: armorBuffState.activeImpenMinTier,
      bestKnownImpenTier: knownArmorBuffs.bestKnownImpenTier,
      bestCastableImpenTier: knownArmorBuffs.bestCastableImpenTier,
      activeBanes: armorBuffState.activeBanes,
      knownBaneFamilies: knownArmorBuffs.knownBaneFamilies,
      castableBaneFamilies: knownArmorBuffs.castableBaneFamilies,
      travelTimeShare: input.sessionDigest?.gameplay.travelTimeShare ?? null,
    },
    ammoBurden: {
      stacks,
      totalCount,
      totalBurdenUnits,
      pctOfMaxBurden,
    },
    summonSupply: summarizeSummonSupply({
      sheet,
      inventory: input.inventory ?? null,
      essenceDetails: input.essenceDetails ?? [],
    }),
  };
}
