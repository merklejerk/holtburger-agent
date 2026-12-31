import type { LiveApiSchemas } from "../protocol/types.js";
import type { LiveApiClient } from "./client.js";
import type { ClientProfile } from "./client-profile.js";
import { formatHexId, worldDistance } from "./spatial.js";
import { getOwnedInventoryItems } from "./spell-helpers.js";
import type { StateStore } from "./state.js";
import { ensureCombatMode, type TaskContext } from "./task-runtime.js";
import {
  type DamageElement,
  normalizeDamageElement,
  type ResolvedCreatureIntel,
  type ResolvedDamageProfile,
} from "./weaknesses.js";

/** Persistent character-scoped state namespace storing the user's whitelisted combat loadout. */
export const LOADOUT_NAMESPACE = "loadout";

/** Persistent character-scoped cache of inspected HUD action-bar items keyed by item GUID. */
const HUD_BAR_CACHE_NAMESPACE = "hud-bar-cache";

/** ACE `PropertyInt::UseRequiresSkill` value for Summoning. */
const SUMMONING_SKILL_ID = 54;

/** Default ACE `PropertyInt::SharedCooldown` group shared across summoning essences. */
export const DEFAULT_SUMMON_COOLDOWN_GROUP = 213;

/** Default summoning essence cooldown duration (seconds). */
const DEFAULT_SUMMON_COOLDOWN_SECONDS = 45;

/** Recharge essences with an Encapsulated Spirit when remaining uses drop to or below this threshold. */
export const SUMMON_RECHARGE_THRESHOLD = 2;

/** Never consume an essence at or below this charge count (using the final charge destroys the item). */
export const SUMMON_DESTROY_GUARD_CHARGES = 1;

/** Maximum target distance (m) for dropping a stationary summon so it spawns inside aggro range. */
export const SUMMON_MAX_TARGET_DISTANCE_M = 24;

/** Canonical combat stance / weapon style shared across loadout and combat modules. */
export type CombatStyle = "melee" | "missile" | "magic";

/** Explicit user-whitelisted weapon tracked by permanent AC item GUID. */
export interface WhitelistedWeapon {
  guid: number;
  name: string;
  style: CombatStyle;
  /** Canonical damage elements dealt by this weapon (may be empty for pure launchers/casters). */
  damageTypes: DamageElement[];
  /** ACE CreatureType ID if this weapon is a Slayer (`PropertyInt::SlayerCreatureType`). */
  slayerCreatureType?: number;
  /** ACE `AmmoType` value for missile launchers (`PropertyInt::AmmoType`). */
  ammoType?: number;
  /** True when equipping this weapon occupies both hands (unequips shields). */
  twoHanded?: boolean;
  /** Optional tie-breaker preference among equal-tier weapons. */
  preferred?: boolean;
}

/** Explicit user-whitelisted ammunition tracked by WCID (stacks split/merge/deplete across restocks). */
export interface WhitelistedAmmo {
  wcid: number;
  name: string;
  damageTypes: DamageElement[];
  /** True for Prismatic ammo, which dynamically inherits the launcher's innate damage type (or pierce). */
  prismatic?: boolean;
  /** ACE `AmmoType` value matching compatible missile launchers (`PropertyInt::AmmoType`). */
  ammoType?: number;
  preferred?: boolean;
}

/** Explicit user-whitelisted shield restored automatically when switching back from 2H to 1H. */
export interface WhitelistedShield {
  guid: number;
  name: string;
}

/** Explicit or action-bar-whitelisted summoning essence tracked by permanent AC item GUID. */
export interface WhitelistedSummon {
  guid: number;
  name: string;
  /** Canonical damage elements inferred from the essence name (empty if neutral/physical). */
  damageTypes: DamageElement[];
  /** Shared cooldown group ID (`PropertyInt::SharedCooldown`, typically `213`). */
  cooldownGroupId: number;
  /** Cooldown duration in seconds (`PropertyFloat::CooldownDuration`, typically `45`). */
  cooldownSeconds: number;
  /** Required Summoning skill (`PropertyInt::UseRequiresSkillLevel`, e.g. 570 for lv200 vs 530 for lv180). */
  requiredSkill: number;
  /** Optional tie-breaker preference among equal-tier essences. */
  preferred?: boolean;
}

/** Durable per-character equipment & summon whitelist stored in `character/loadout.json`. */
export interface CharacterLoadout {
  schemaVersion: 1;
  weapons: WhitelistedWeapon[];
  ammo: WhitelistedAmmo[];
  shield: WhitelistedShield | null;
  summons: WhitelistedSummon[];
}

// Standard ACE EquipMask bits (`PropertyInt::ValidLocations`).
const EQUIP_MASK_SHIELD = 0x0020_0000;
const EQUIP_MASK_MISSILE_WEAPON = 0x0040_0000;
const EQUIP_MASK_MISSILE_AMMO = 0x0080_0000;
const EQUIP_MASK_HELD_CASTER = 0x0100_0000;
const EQUIP_MASK_TWO_HANDED = 0x0200_0000;

// Standard ACE DamageType bitmask flags (`PropertyInt::DamageType`).
const DAMAGE_TYPE_BITS: ReadonlyArray<readonly [number, DamageElement]> = [
  [0x01, "slash"],
  [0x02, "pierce"],
  [0x04, "bludgeon"],
  [0x08, "cold"],
  [0x10, "fire"],
  [0x20, "acid"],
  [0x40, "electric"],
];

const MISSILE_SKILLS = new Set(["MissileWeapons", "Bow", "Crossbow", "ThrownWeapon", "Sling"]);

/** Decode an ACE `DamageType` bitmask into canonical `DamageElement` values. */
export function decodeDamageTypeBitmask(mask: number): DamageElement[] {
  const out: DamageElement[] = [];
  for (const [bit, element] of DAMAGE_TYPE_BITS) {
    if ((mask & bit) !== 0) {
      out.push(element);
    }
  }
  return out;
}

/** Return an empty valid `CharacterLoadout`. */
export function createEmptyLoadout(): CharacterLoadout {
  return { schemaVersion: 1, weapons: [], ammo: [], shield: null, summons: [] };
}

/**
 * Load the character's whitelisted loadout from durable state.
 * Returns an empty loadout when unset or when character identity is unavailable;
 * throws on corrupt JSON so callers never silently overwrite a damaged whitelist.
 */
export function loadCharacterLoadout(state: StateStore): CharacterLoadout {
  if (!state.hasScope("character")) {
    return createEmptyLoadout();
  }
  const raw = state.get<unknown>("character", LOADOUT_NAMESPACE);
  if (typeof raw !== "object" || raw === null) {
    return createEmptyLoadout();
  }
  const obj = raw as Partial<CharacterLoadout>;
  return {
    schemaVersion: 1,
    weapons: Array.isArray(obj.weapons) ? obj.weapons : [],
    ammo: Array.isArray(obj.ammo) ? obj.ammo : [],
    shield: obj.shield && typeof obj.shield.guid === "number" ? obj.shield : null,
    summons: Array.isArray(obj.summons) ? obj.summons : [],
  };
}

/** Save the character's whitelisted loadout to durable state. */
export function saveCharacterLoadout(state: StateStore, loadout: CharacterLoadout): void {
  state.set("character", LOADOUT_NAMESPACE, loadout);
}

/** Discriminated classification result from inspecting a live game item for whitelisting. */
export type InspectedLoadoutItem =
  | { kind: "weapon"; item: WhitelistedWeapon }
  | { kind: "ammo"; item: WhitelistedAmmo }
  | { kind: "shield"; item: WhitelistedShield }
  | { kind: "summon"; item: WhitelistedSummon };

const SUMMON_ELEMENT_PATTERNS: ReadonlyArray<readonly [RegExp, DamageElement]> = [
  [/\b(acid|caustic)\b/i, "acid"],
  [/\b(fire|flame|blazing|molten|volcanic|inferno|ember)\b/i, "fire"],
  [/\b(frost|cold|freezing|ice|glacial|chilling)\b/i, "cold"],
  [/\b(lightning|electric|electrified|galvanic|sparking|storm|voltaic)\b/i, "electric"],
  [/\b(pierce|piercing|barbed|impaling)\b/i, "pierce"],
  [/\b(bludgeon|bludgeoning|crushing|stone)\b/i, "bludgeon"],
  [/\b(slash|slashing|blade)\b/i, "slash"],
];

/** Infer canonical damage elements dealt by a summoning essence from its item name. */
export function inferSummonDamageTypes(name: string): DamageElement[] {
  const out: DamageElement[] = [];
  for (const [pattern, element] of SUMMON_ELEMENT_PATTERNS) {
    if (pattern.test(name)) {
      out.push(element);
    }
  }
  return out;
}

function inferSummonRequiredSkill(name: string, ints: Record<string, number>): number {
  if (typeof ints.UseRequiresSkillLevel === "number" && ints.UseRequiresSkillLevel > 0) {
    return ints.UseRequiresSkillLevel;
  }
  const tierMatch = name.match(/\((\d+)\)\s*$/);
  if (tierMatch) {
    const petLevel = Number(tierMatch[1]);
    if (petLevel >= 180) return 530;
    if (petLevel >= 150) return 470;
    if (petLevel >= 125) return 400;
    return petLevel * 3;
  }
  // Untiered endgame essences (e.g. "Lightning Skeleton Samurai Essence") are level 200 (req 570 spec).
  return 570;
}

function extractDamageTypes(detail: LiveApiSchemas["EntityDetail"]): DamageElement[] {
  const out = new Set<DamageElement>();
  for (const raw of detail.weaponProfile?.damageTypes ?? []) {
    const normalized = normalizeDamageElement(raw);
    if (normalized) out.add(normalized);
  }
  if (out.size === 0) {
    const rawMask = detail.properties?.ints?.DamageType ?? detail.weaponProfile?.damageType;
    if (typeof rawMask === "number" && rawMask > 0) {
      for (const el of decodeDamageTypeBitmask(rawMask)) {
        out.add(el);
      }
    }
  }
  return Array.from(out);
}

/**
 * Classify an appraised `EntityDetail` into a whitelisted weapon, ammo stack, or shield.
 * Returns `null` if the item does not appear to be combat equipment.
 */
export function classifyEntityForLoadout(
  detail: LiveApiSchemas["EntityDetail"],
  equippedSlots: readonly string[] = [],
  preferred = false,
): InspectedLoadoutItem | null {
  const guid = detail.guid >>> 0;
  const name = detail.name;
  const ints = detail.properties?.ints ?? {};
  const floats = detail.properties?.floats ?? {};
  const validLoc = typeof ints.ValidLocations === "number" ? ints.ValidLocations >>> 0 : 0;
  const slotSet = new Set(equippedSlots.map((s) => s.toLowerCase()));
  const catLower = detail.category.toLowerCase();

  // 0. Summoning Essence (identified by UseRequiresSkill=Summoning or shared cooldown group 213 + Essence name).
  const isSummonEssence =
    ints.UseRequiresSkill === SUMMONING_SKILL_ID ||
    (ints.SharedCooldown === DEFAULT_SUMMON_COOLDOWN_GROUP && /\bessence\b/i.test(name));
  if (isSummonEssence) {
    const cooldownGroupId =
      typeof ints.SharedCooldown === "number" && ints.SharedCooldown > 0
        ? ints.SharedCooldown
        : DEFAULT_SUMMON_COOLDOWN_GROUP;
    const cooldownSeconds =
      typeof floats.CooldownDuration === "number" && floats.CooldownDuration > 0
        ? floats.CooldownDuration
        : DEFAULT_SUMMON_COOLDOWN_SECONDS;
    return {
      kind: "summon",
      item: {
        guid,
        name,
        damageTypes: inferSummonDamageTypes(name),
        cooldownGroupId,
        cooldownSeconds,
        requiredSkill: inferSummonRequiredSkill(name, ints),
        ...(preferred ? { preferred: true } : {}),
      },
    };
  }

  const ammoType =
    typeof ints.AmmoType === "number" && Number.isInteger(ints.AmmoType) && ints.AmmoType > 0
      ? ints.AmmoType
      : undefined;
  const damageTypes = extractDamageTypes(detail);

  // 1. Ammunition (keyed by WCID so restocked stacks match automatically).
  const isAmmo =
    (validLoc & EQUIP_MASK_MISSILE_AMMO) !== 0 ||
    slotSet.has("ammo") ||
    slotSet.has("missile-ammo") ||
    /ammo|ammunition/.test(catLower);
  if (isAmmo) {
    const wcid = detail.wcid;
    if (wcid === undefined || wcid === null) {
      return null;
    }
    const prismatic =
      (detail.weaponProfile?.damageTypes ?? []).some((d) => /prismatic/i.test(d)) ||
      (damageTypes.length === 0 && /prismatic/i.test(name));
    return {
      kind: "ammo",
      item: {
        wcid: wcid >>> 0,
        name,
        damageTypes,
        ...(prismatic ? { prismatic: true } : {}),
        ...(ammoType !== undefined ? { ammoType } : {}),
        ...(preferred ? { preferred: true } : {}),
      },
    };
  }

  // 2. Shield.
  const isShield =
    (validLoc & EQUIP_MASK_SHIELD) !== 0 || slotSet.has("shield") || catLower === "shield";
  if (isShield) {
    return { kind: "shield", item: { guid, name } };
  }

  // 3. Weapon or casting implement.
  const isCaster =
    (validLoc & EQUIP_MASK_HELD_CASTER) !== 0 ||
    slotSet.has("caster") ||
    slotSet.has("wand") ||
    /wand|caster/.test(catLower);
  const weaponSkillName = detail.weaponProfile?.weaponSkillName ?? null;
  const isMissile =
    (validLoc & EQUIP_MASK_MISSILE_WEAPON) !== 0 ||
    slotSet.has("missile-weapon") ||
    (weaponSkillName !== null && MISSILE_SKILLS.has(weaponSkillName)) ||
    /missile/.test(catLower);
  const isTwoHanded =
    (validLoc & EQUIP_MASK_TWO_HANDED) !== 0 ||
    slotSet.has("two-handed") ||
    weaponSkillName === "TwoHandedCombat";
  const isMelee =
    !isCaster &&
    !isMissile &&
    (detail.weaponProfile != null ||
      slotSet.has("melee-weapon") ||
      slotSet.has("two-handed") ||
      /weapon|melee/.test(catLower));

  if (!isCaster && !isMissile && !isMelee) {
    return null;
  }

  const style: CombatStyle = isCaster ? "magic" : isMissile ? "missile" : "melee";
  const slayerCt =
    typeof ints.SlayerCreatureType === "number" &&
    Number.isInteger(ints.SlayerCreatureType) &&
    ints.SlayerCreatureType > 0
      ? ints.SlayerCreatureType
      : undefined;

  return {
    kind: "weapon",
    item: {
      guid,
      name,
      style,
      damageTypes,
      ...(slayerCt !== undefined ? { slayerCreatureType: slayerCt } : {}),
      ...(isMissile && ammoType !== undefined ? { ammoType } : {}),
      ...(isTwoHanded ? { twoHanded: true } : {}),
      ...(preferred ? { preferred: true } : {}),
    },
  };
}

const COMBAT_EQUIP_SLOT_RE = /melee-weapon|two-handed|missile-weapon|ammo|shield|caster|wand/i;

/** Silently appraise a live item and inspect its combat properties for whitelisting. */
export async function inspectItemForLoadout(
  client: Pick<LiveApiClient, "appraiseEntityProperties" | "getEquipment">,
  guid: number,
  options?: { preferred?: boolean; signal?: AbortSignal },
): Promise<InspectedLoadoutItem | null> {
  const [detail, equipment] = await Promise.all([
    client.appraiseEntityProperties(guid >>> 0, options?.signal),
    client.getEquipment(options?.signal).catch(() => ({ items: [] })),
  ]);
  if (!detail) {
    return null;
  }
  const equipped = equipment.items.find((i) => i.guid >>> 0 === guid >>> 0);
  return classifyEntityForLoadout(detail, equipped?.slots ?? [], options?.preferred === true);
}

/** Inspect and whitelist all currently equipped combat items (weapons, ammo, shield, caster). */
export async function whitelistEquippedLoadout(
  client: Pick<LiveApiClient, "appraiseEntityProperties" | "getEquipment">,
  state: StateStore,
  options?: { preferred?: boolean; signal?: AbortSignal },
): Promise<{ added: InspectedLoadoutItem[]; loadout: CharacterLoadout }> {
  const equipment = await client.getEquipment(options?.signal);
  let loadout = loadCharacterLoadout(state);
  const added: InspectedLoadoutItem[] = [];
  for (const item of equipment.items) {
    if (!item.slots.some((s) => COMBAT_EQUIP_SLOT_RE.test(s))) {
      continue;
    }
    const inspected = await inspectItemForLoadout(client, item.guid, options).catch(() => null);
    if (inspected) {
      loadout = upsertLoadoutItem(loadout, inspected);
      added.push(inspected);
    }
  }
  saveCharacterLoadout(state, loadout);
  return { added, loadout };
}

/** Insert or replace a classified item in a `CharacterLoadout` (returns a new object). */
export function upsertLoadoutItem(
  loadout: CharacterLoadout,
  inspected: InspectedLoadoutItem,
): CharacterLoadout {
  if (inspected.kind === "shield") {
    return { ...loadout, shield: inspected.item };
  }
  if (inspected.kind === "ammo") {
    const rest = loadout.ammo.filter((a) => a.wcid !== inspected.item.wcid);
    return { ...loadout, ammo: [...rest, inspected.item] };
  }
  if (inspected.kind === "summon") {
    const rest = loadout.summons.filter((s) => s.guid !== inspected.item.guid);
    return { ...loadout, summons: [...rest, inspected.item] };
  }
  const rest = loadout.weapons.filter((w) => w.guid !== inspected.item.guid);
  return { ...loadout, weapons: [...rest, inspected.item] };
}

/** Remove an item from a `CharacterLoadout` by weapon/shield/summon GUID or ammo WCID. */
export function removeLoadoutItem(
  loadout: CharacterLoadout,
  id: number,
): { loadout: CharacterLoadout; removed: boolean } {
  const norm = id >>> 0;
  const weapons = loadout.weapons.filter((w) => w.guid !== norm);
  const ammo = loadout.ammo.filter((a) => a.wcid !== norm);
  const summons = loadout.summons.filter((s) => s.guid !== norm);
  const shield = loadout.shield && loadout.shield.guid === norm ? null : loadout.shield;
  const removed =
    weapons.length !== loadout.weapons.length ||
    ammo.length !== loadout.ammo.length ||
    summons.length !== loadout.summons.length ||
    shield !== loadout.shield;
  return { loadout: { ...loadout, weapons, ammo, shield, summons }, removed };
}

/** Collect candidate combat equipment and summoning essence GUIDs bound to `h3d` action bars. */
function collectHudBarCandidateGuids(bars: LiveApiSchemas["HudBarsView"]): number[] {
  const candidateGuids = new Set<number>();
  for (const bar of bars.actionBars) {
    for (const cell of bar.cells) {
      if (cell.content.kind === "item") {
        // Equipment shortcuts (`mode === "equipment"`) and direct-use summoning essences (`mode === "direct"`).
        if (
          cell.content.mode === "equipment" ||
          (cell.content.mode === "direct" && /\bessence\b/i.test(cell.content.name ?? ""))
        ) {
          candidateGuids.add(cell.content.itemGuid >>> 0);
        }
      } else if (cell.content.kind === "loadout") {
        for (const binding of cell.content.bindings) {
          if (
            binding.item !== undefined &&
            binding.item !== null &&
            binding.slots.some((s) => COMBAT_EQUIP_SLOT_RE.test(s))
          ) {
            candidateGuids.add(binding.item >>> 0);
          }
        }
      }
    }
  }
  return Array.from(candidateGuids);
}

/**
 * Inspect and whitelist all combat equipment and summoning essences found on `h3d`'s configured
 * action bars (`GET /v1/hud/bars`).
 */
export async function importLoadoutFromHudBars(
  client: Pick<LiveApiClient, "getHudBars" | "appraiseEntityProperties" | "getEquipment">,
  state: StateStore,
  signal?: AbortSignal,
): Promise<{ imported: InspectedLoadoutItem[]; loadout: CharacterLoadout }> {
  const bars = await client.getHudBars(signal);
  const candidateGuids = collectHudBarCandidateGuids(bars);

  let loadout = loadCharacterLoadout(state);
  const imported: InspectedLoadoutItem[] = [];
  for (const guid of candidateGuids) {
    const inspected = await inspectItemForLoadout(
      client,
      guid,
      signal ? { signal } : undefined,
    ).catch(() => null);
    if (inspected) {
      loadout = upsertLoadoutItem(loadout, inspected);
      imported.push(inspected);
    }
  }
  saveCharacterLoadout(state, loadout);
  return { imported, loadout };
}

interface HudBarCacheDoc {
  schemaVersion: 1;
  items: Record<string, InspectedLoadoutItem | null>;
}

function loadHudBarCache(state: StateStore): Record<string, InspectedLoadoutItem | null> {
  if (!state.hasScope("character")) {
    return {};
  }
  try {
    const raw = state.get<unknown>("character", HUD_BAR_CACHE_NAMESPACE);
    if (
      typeof raw === "object" &&
      raw !== null &&
      "items" in raw &&
      typeof (raw as HudBarCacheDoc).items === "object" &&
      (raw as HudBarCacheDoc).items !== null
    ) {
      return { ...(raw as HudBarCacheDoc).items };
    }
  } catch {
    // Treat corrupt cache as empty; it is purely derived from live item inspection.
  }
  return {};
}

/**
 * Resolve the effective combat loadout by merging durable `character/loadout.json` with live
 * `h3d` action-bar items (`GET /v1/hud/bars`). Action-bar items are included by default so
 * anything bound to the player's action bars (weapons, shields, ammo, summoning essences) works
 * immediately without a manual import step, while explicit `character/loadout` entries take
 * precedence (e.g. `preferred: true` or TUI setups).
 */
export async function resolveEffectiveCombatLoadout(
  client: Pick<LiveApiClient, "getHudBars" | "appraiseEntityProperties" | "getEquipment">,
  state: StateStore,
  signal?: AbortSignal,
  profile?: Pick<ClientProfile, "hud">,
): Promise<CharacterLoadout> {
  const persisted = loadCharacterLoadout(state);
  if (profile?.hud === false || typeof client.getHudBars !== "function") {
    return persisted;
  }
  const bars = await client.getHudBars(signal).catch(() => null);
  if (!bars) {
    return persisted;
  }

  const candidateGuids = collectHudBarCandidateGuids(bars);
  if (candidateGuids.length === 0) {
    return persisted;
  }

  const cache = loadHudBarCache(state);
  let cacheDirty = false;
  let merged = createEmptyLoadout();

  for (const guid of candidateGuids) {
    const key = String(guid);
    let inspected: InspectedLoadoutItem | null;
    if (key in cache) {
      inspected = cache[key] ?? null;
    } else {
      inspected = await inspectItemForLoadout(client, guid, signal ? { signal } : undefined).catch(
        () => null,
      );
      cache[key] = inspected;
      cacheDirty = true;
    }
    if (inspected) {
      merged = upsertLoadoutItem(merged, inspected);
    }
  }

  if (cacheDirty && state.hasScope("character")) {
    state.set("character", HUD_BAR_CACHE_NAMESPACE, {
      schemaVersion: 1,
      items: cache,
    } satisfies HudBarCacheDoc);
  }

  // Persisted entries override action-bar defaults (preserving explicit `preferred` / TUI entries).
  for (const w of persisted.weapons)
    merged = upsertLoadoutItem(merged, { kind: "weapon", item: w });
  for (const a of persisted.ammo) merged = upsertLoadoutItem(merged, { kind: "ammo", item: a });
  for (const s of persisted.summons)
    merged = upsertLoadoutItem(merged, { kind: "summon", item: s });
  if (persisted.shield) {
    merged = upsertLoadoutItem(merged, { kind: "shield", item: persisted.shield });
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Pure runtime weapon & ammo ranking against ResolvedCreatureIntel
// ---------------------------------------------------------------------------

interface ScoreTuple {
  /** 0 = non-immune, 1 = all damage types immune. Lower is better. */
  immunePenalty: number;
  /** 0 = matches target CreatureType Slayer, 1 = no Slayer match. Lower is better. */
  slayerMiss: number;
  /** 0..2 = matching tier index in `phys.tiers`, 99 = unmatched. Lower is better. */
  tierRank: number;
  /** 0 = matches elemental launcher's damage type (or no elemental launcher), 1 = mismatch. */
  synergyMiss: number;
  /** 0 = already equipped (hysteresis against thrashing tied-tier swaps), 1 = requires swap. */
  swapCost: number;
  /** 0 = user-marked preferred, 1 = standard. */
  preferredMiss: number;
}

function compareScores(a: ScoreTuple, b: ScoreTuple): number {
  return (
    a.immunePenalty - b.immunePenalty ||
    a.slayerMiss - b.slayerMiss ||
    a.tierRank - b.tierRank ||
    a.synergyMiss - b.synergyMiss ||
    a.swapCost - b.swapCost ||
    a.preferredMiss - b.preferredMiss
  );
}

function scoreElementsAgainstProfile(
  elements: readonly DamageElement[],
  profile: ResolvedDamageProfile | null,
): { immunePenalty: number; tierRank: number } {
  if (!profile || elements.length === 0) {
    return { immunePenalty: 0, tierRank: 99 };
  }
  const nonImmune = elements.filter((el) => !profile.immune.has(el));
  if (nonImmune.length === 0) {
    return { immunePenalty: 1, tierRank: 99 };
  }
  for (let i = 0; i < profile.tiers.length; i++) {
    const tier = profile.tiers[i];
    if (tier && nonImmune.some((el) => tier.includes(el))) {
      return { immunePenalty: 0, tierRank: i };
    }
  }
  return { immunePenalty: 0, tierRank: 99 };
}

/**
 * Pick the optimal whitelisted weapon for `style` against `intel`.
 * Honors Slayer matches, avoids intrinsic immunities, prefers top `phys` tiers, and avoids
 * swapping between equal-tier weapons already equipped.
 */
export function selectBestWhitelistedWeapon(
  loadout: CharacterLoadout,
  style: CombatStyle,
  intel: ResolvedCreatureIntel | null,
  options: {
    availableGuids: ReadonlySet<number>;
    equippedGuids: ReadonlySet<number>;
    failedGuids?: ReadonlySet<number>;
  },
): WhitelistedWeapon | null {
  const candidates = loadout.weapons.filter(
    (w) =>
      w.style === style &&
      options.availableGuids.has(w.guid >>> 0) &&
      !options.failedGuids?.has(w.guid >>> 0),
  );
  if (candidates.length === 0) {
    return null;
  }

  let best: WhitelistedWeapon | null = null;
  let bestScore: ScoreTuple | null = null;
  const profile = intel ? intel.phys : null;

  for (const weapon of candidates) {
    const { immunePenalty, tierRank } = scoreElementsAgainstProfile(weapon.damageTypes, profile);
    const slayerHit =
      immunePenalty === 0 &&
      intel?.creatureType !== null &&
      intel?.creatureType !== undefined &&
      weapon.slayerCreatureType === intel.creatureType;
    const score: ScoreTuple = {
      immunePenalty,
      slayerMiss: slayerHit ? 0 : 1,
      tierRank,
      synergyMiss: 0,
      swapCost: options.equippedGuids.has(weapon.guid >>> 0) ? 0 : 1,
      preferredMiss: weapon.preferred ? 0 : 1,
    };
    if (!bestScore || compareScores(score, bestScore) < 0) {
      best = weapon;
      bestScore = score;
    }
  }

  return best;
}

/**
 * Pick the optimal whitelisted ammunition compatible with `launcherAmmoType` against `intel`.
 * Matches carried stacks by WCID (requiring explicit user whitelisting), resolves Prismatic ammo
 * dynamically from `launcherDamageTypes` (defaulting to `"pierce"`), and preserves hysteresis when
 * equal-tier ammo is already equipped.
 */
export function selectBestWhitelistedAmmo(
  loadout: CharacterLoadout,
  intel: ResolvedCreatureIntel | null,
  options: {
    launcherAmmoType?: number | undefined;
    launcherDamageTypes?: readonly DamageElement[] | undefined;
    availableWcids: ReadonlySet<number>;
    equippedWcids: ReadonlySet<number>;
    failedWcids?: ReadonlySet<number>;
  },
): WhitelistedAmmo | null {
  const candidates = loadout.ammo.filter(
    (a) =>
      options.availableWcids.has(a.wcid >>> 0) &&
      !options.failedWcids?.has(a.wcid >>> 0) &&
      (options.launcherAmmoType === undefined ||
        a.ammoType === undefined ||
        a.ammoType === options.launcherAmmoType),
  );
  if (candidates.length === 0) {
    return null;
  }

  let best: WhitelistedAmmo | null = null;
  let bestScore: ScoreTuple | null = null;
  const profile = intel ? intel.phys : null;
  const launcherElements = options.launcherDamageTypes ?? [];

  for (const ammo of candidates) {
    const effectiveElements: readonly DamageElement[] = ammo.prismatic
      ? launcherElements.length > 0
        ? launcherElements
        : ["pierce"]
      : ammo.damageTypes;
    const { immunePenalty, tierRank } = scoreElementsAgainstProfile(effectiveElements, profile);
    const synergyMiss =
      launcherElements.length === 0
        ? 0
        : effectiveElements.some((el) => launcherElements.includes(el))
          ? 0
          : 1;
    const score: ScoreTuple = {
      immunePenalty,
      slayerMiss: 1,
      tierRank,
      synergyMiss,
      swapCost: options.equippedWcids.has(ammo.wcid >>> 0) ? 0 : 1,
      preferredMiss: ammo.preferred ? 0 : 1,
    };
    if (!bestScore || compareScores(score, bestScore) < 0) {
      best = ammo;
      bestScore = score;
    }
  }

  return best;
}

/**
 * Select the best whitelisted summoning essence for `intel`:
 * 1. Non-immune element against the target's weakness profile
 * 2. Best weakness tier (`magic` profile, falling back to neutral if essence has no inferred element)
 * 3. Highest required Summoning skill (prefers lv200 essences over lv180 essences in tied tiers)
 * 4. Optional `preferred` tie-breaker
 */
export function selectBestWhitelistedSummon(
  loadout: CharacterLoadout,
  intel: ResolvedCreatureIntel | null,
  options: {
    availableGuids: ReadonlySet<number>;
    failedGuids?: ReadonlySet<number>;
    characterSummoningSkill?: number;
  },
): WhitelistedSummon | null {
  const profile = intel?.magic ?? null;
  let best: WhitelistedSummon | null = null;
  let bestRank: [number, number, number, number] | null = null;

  for (const summon of loadout.summons) {
    const guid = summon.guid >>> 0;
    if (!options.availableGuids.has(guid) || options.failedGuids?.has(guid)) {
      continue;
    }
    // Enforce Summoning skill requirement, including untrained characters (`current === 0`).
    if (
      options.characterSummoningSkill !== undefined &&
      summon.requiredSkill > options.characterSummoningSkill
    ) {
      continue;
    }
    const { immunePenalty, tierRank } = scoreElementsAgainstProfile(summon.damageTypes, profile);
    const rank: [number, number, number, number] = [
      immunePenalty,
      tierRank,
      -summon.requiredSkill,
      summon.preferred ? 0 : 1,
    ];
    const isBetter =
      !bestRank ||
      (rank[0] - bestRank[0] ||
        rank[1] - bestRank[1] ||
        rank[2] - bestRank[2] ||
        rank[3] - bestRank[3]) < 0;
    if (isBetter) {
      best = summon;
      bestRank = rank;
    }
  }

  return best;
}

/** Runtime session state avoiding redundant inventory polls and repeated failed equip/summon attempts. */
export interface LoadoutSwapSession {
  readonly loadout: CharacterLoadout;
  readonly failedWeaponGuids: Set<number>;
  readonly failedAmmoWcids: Set<number>;
  readonly failedSummonGuids: Set<number>;
  readonly equippedLauncherCache: Map<number, { ammoType?: number; damageTypes: DamageElement[] }>;
  lastSwapAt: number;
  lastCheckedTargetKey: string | null;
  lastCheckedAt: number;
  /** Local wall-clock timestamp (ms) before which shared summon cooldown is known to be active. */
  nextSummonReadyAt: number;
  /** Position where the last async `"Couldn't spawn"` summon failure occurred; retries wait until moved. */
  summonBlockedPos: LiveApiSchemas["WorldPosition"] | null;
  /** Most recent summon attempt accepted by `use-entity`, used to attribute async chat rejections. */
  lastSummonAttempt: { guid: number; name: string; atMs: number } | null;
}

/** Construct a fresh runtime `LoadoutSwapSession` from character state (or an explicit loadout). */
export function createLoadoutSwapSession(
  loadoutOrState: CharacterLoadout | StateStore,
): LoadoutSwapSession {
  const loadout =
    "schemaVersion" in loadoutOrState ? loadoutOrState : loadCharacterLoadout(loadoutOrState);
  return {
    loadout,
    failedWeaponGuids: new Set(),
    failedAmmoWcids: new Set(),
    failedSummonGuids: new Set(),
    equippedLauncherCache: new Map(),
    lastSwapAt: 0,
    lastCheckedTargetKey: null,
    lastCheckedAt: 0,
    nextSummonReadyAt: 0,
    summonBlockedPos: null,
    lastSummonAttempt: null,
  };
}

const EQUIP_SWAP_COOLDOWN_MS = 1_500;
const LOADOUT_RECHECK_MS = 10_000;

async function resolveEquippedLauncherMeta(
  client: Pick<LiveApiClient, "appraiseEntityProperties">,
  equipment: LiveApiSchemas["EquipmentView"],
  session: LoadoutSwapSession,
  signal?: AbortSignal,
): Promise<{ ammoType?: number; damageTypes: DamageElement[] } | null> {
  const equippedLauncher = equipment.items.find((i) =>
    i.slots.some((s) => /missile-weapon/i.test(s)),
  );
  if (!equippedLauncher) return null;
  const guid = equippedLauncher.guid >>> 0;
  const cached = session.equippedLauncherCache.get(guid);
  if (cached) return cached;

  const detail = await client.appraiseEntityProperties(guid, signal);
  if (!detail) return null;
  const classified = classifyEntityForLoadout(detail, equippedLauncher.slots);
  if (classified?.kind !== "weapon") return null;
  const meta: { ammoType?: number; damageTypes: DamageElement[] } = {
    damageTypes: classified.item.damageTypes,
    ...(classified.item.ammoType !== undefined ? { ammoType: classified.item.ammoType } : {}),
  };
  session.equippedLauncherCache.set(guid, meta);
  return meta;
}

const AMMO_ELEMENT_PATTERNS: readonly [RegExp, DamageElement][] = [
  [/\bacid\b/i, "acid"],
  [/\b(?:fire|flame|incendiary)\b/i, "fire"],
  [/\b(?:frost|cold|ice)\b/i, "cold"],
  [/\b(?:lightning|shock|electric)\b/i, "electric"],
  [/\b(?:blunt|frog crotch|impact)\b/i, "bludgeon"],
  [/\b(?:broad|barbed|slicing)\b/i, "slash"],
];

/**
 * Infer a `WhitelistedAmmo` descriptor from an owned inventory arrow/quarrel/dart stack when no
 * explicit ammo whitelist is configured, enabling automatic weakness-matched ammo swapping across
 * carried elemental/physical stacks (e.g., Fire/Acid/Blunt/Broad/Prismatic arrows).
 */
export function inferOwnedAmmoFromItem(
  item: Pick<LiveApiSchemas["InventoryItemView"], "name" | "wcid">,
): WhitelistedAmmo | null {
  if (item.wcid === undefined || item.wcid === null) return null;
  const name = item.name.trim();
  // Exclude crafting components (arrowheads, arrowshafts, bundles, quivers).
  if (/bundle|head|shaft|quiver|fletch|recipe|trough/i.test(name)) return null;

  let ammoType: number | undefined;
  if (/\barrows?\b/i.test(name)) ammoType = 1;
  else if (/\bquarrels?\b/i.test(name)) ammoType = 2;
  else if (/\b(?:atlatl\s+)?darts?\b/i.test(name)) ammoType = 4;
  else return null;

  const isPrismatic = /\bprismatic\b/i.test(name);
  const damageTypes: DamageElement[] = [];
  if (!isPrismatic) {
    for (const [pattern, element] of AMMO_ELEMENT_PATTERNS) {
      if (pattern.test(name) && !damageTypes.includes(element)) {
        damageTypes.push(element);
      }
    }
    if (damageTypes.length === 0) {
      damageTypes.push("pierce");
    }
  }

  return {
    wcid: item.wcid >>> 0,
    name,
    damageTypes,
    ammoType,
    ...(isPrismatic ? { prismatic: true } : {}),
  };
}

/**
 * Discover carried + currently equipped ammo stacks when no explicit ammo whitelist exists.
 * Returns an empty array unless at least 2 distinct ammo stacks are present (nothing to swap).
 */
function discoverCarriedAmmo(
  ownedItems: readonly LiveApiSchemas["InventoryItemView"][],
  equipment: LiveApiSchemas["EquipmentView"],
): WhitelistedAmmo[] {
  const seenWcids = new Set<number>();
  const seenNames = new Set<string>();
  const inferred: WhitelistedAmmo[] = [];

  for (const item of ownedItems) {
    const candidate = inferOwnedAmmoFromItem(item);
    if (candidate && !seenWcids.has(candidate.wcid)) {
      seenWcids.add(candidate.wcid);
      seenNames.add(candidate.name.toLowerCase());
      inferred.push(candidate);
    }
  }

  // Include the currently equipped ammo stack (absent from pack containers) so hysteresis
  // and weakness comparison evaluate equipped ammo alongside carried pack stacks.
  for (const eq of equipment.items) {
    if (!eq.name || !eq.slots.some((s) => /ammo/i.test(s))) continue;
    if (seenNames.has(eq.name.toLowerCase())) continue;
    const eqCandidate = inferOwnedAmmoFromItem({ name: eq.name, wcid: eq.guid >>> 0 });
    if (eqCandidate && !seenWcids.has(eqCandidate.wcid)) {
      seenWcids.add(eqCandidate.wcid);
      seenNames.add(eqCandidate.name.toLowerCase());
      inferred.push(eqCandidate);
    }
  }

  return inferred.length >= 2 ? inferred : [];
}

/**
 * Ensure the best whitelisted weapon (plus shield or compatible ammo) is equipped for `target`.
 * No-ops immediately when the character has no whitelisted items for `style`, or when the same
 * target profile was already checked recently. If an equip fails (e.g. a buff wore off), blacklists
 * that item for the remainder of the combat session so the loop never stalls.
 */
export async function ensureOptimalCombatLoadout(
  client: Pick<
    LiveApiClient,
    "getInventory" | "getEquipment" | "command" | "appraiseEntityProperties"
  >,
  style: CombatStyle,
  intel: ResolvedCreatureIntel | null,
  session: LoadoutSwapSession,
  signal?: AbortSignal,
  options?: { outOfAmmo?: boolean },
): Promise<{ swapped: boolean; description?: string }> {
  const hasRelevantWeapons = session.loadout.weapons.some((w) => w.style === style);
  const hasWhitelistedAmmo = style === "missile" && session.loadout.ammo.length > 0;
  // For missile style with no explicit ammo whitelist, still inspect inventory once per target
  // profile so multiple carried elemental/physical arrow stacks auto-match creature weaknesses.
  if (!hasRelevantWeapons && !hasWhitelistedAmmo && style !== "missile") {
    return { swapped: false };
  }

  const now = Date.now();
  if (now - session.lastSwapAt < EQUIP_SWAP_COOLDOWN_MS) {
    return { swapped: false };
  }
  const targetKey = `${style}:${intel?.wcid ?? "none"}:${intel?.creatureType ?? "none"}`;
  if (
    session.lastCheckedTargetKey === targetKey &&
    now - session.lastCheckedAt < LOADOUT_RECHECK_MS
  ) {
    return { swapped: false };
  }

  const [inventory, equipment] = await Promise.all([
    client.getInventory(signal),
    client.getEquipment(signal),
  ]);
  session.lastCheckedTargetKey = targetKey;
  session.lastCheckedAt = Date.now();

  const ownedItems = getOwnedInventoryItems(inventory);
  const equippedGuids = new Set<number>(equipment.items.map((i) => i.guid >>> 0));
  const availableGuids = new Set<number>(equippedGuids);
  const availableWcids = new Set<number>();
  const guidByAmmoWcid = new Map<number, number>();

  for (const item of ownedItems) {
    const guid = item.guid >>> 0;
    availableGuids.add(guid);
    if (item.wcid !== undefined && item.wcid !== null) {
      const wcid = item.wcid >>> 0;
      availableWcids.add(wcid);
      if (!guidByAmmoWcid.has(wcid)) {
        guidByAmmoWcid.set(wcid, guid);
      }
    }
  }

  const actions: string[] = [];

  // 1. Optimal weapon for current style.
  const bestWeapon = selectBestWhitelistedWeapon(session.loadout, style, intel, {
    availableGuids,
    equippedGuids,
    failedGuids: session.failedWeaponGuids,
  });

  if (bestWeapon && !equippedGuids.has(bestWeapon.guid >>> 0)) {
    const ok = await equipItemAndVerify(client, bestWeapon.guid, undefined, signal);
    if (ok) {
      equippedGuids.add(bestWeapon.guid >>> 0);
      actions.push(bestWeapon.name);
      session.lastSwapAt = Date.now();
    } else {
      session.failedWeaponGuids.add(bestWeapon.guid >>> 0);
    }
  }

  // 2. Restore whitelisted shield when wielding a 1H melee weapon.
  const shield = session.loadout.shield;
  if (
    style === "melee" &&
    bestWeapon &&
    !bestWeapon.twoHanded &&
    shield &&
    availableGuids.has(shield.guid >>> 0) &&
    !equippedGuids.has(shield.guid >>> 0) &&
    !session.failedWeaponGuids.has(shield.guid >>> 0)
  ) {
    const ok = await equipItemAndVerify(client, shield.guid, undefined, signal);
    if (ok) {
      equippedGuids.add(shield.guid >>> 0);
      actions.push(shield.name);
      session.lastSwapAt = Date.now();
    } else {
      session.failedWeaponGuids.add(shield.guid >>> 0);
    }
  }

  // 3. Optimal ammo for missile style (explicit whitelist, or auto-discovered carried stacks).
  if (style === "missile") {
    const ammoPool =
      session.loadout.ammo.length > 0
        ? session.loadout.ammo
        : discoverCarriedAmmo(ownedItems, equipment);

    if (ammoPool.length > 0) {
      const equippedWcids = new Set<number>();
      for (const eq of equipment.items) {
        const isAmmoSlot = eq.slots.some((s) => /ammo/i.test(s));
        if (!isAmmoSlot || !eq.name) continue;
        const eqNameLower = eq.name.toLowerCase();
        for (const a of ammoPool) {
          // When server reported out-of-ammo, don't let a stale equipped slot suppress swapping
          // to a backup bundle in pack or to a different ammo stack.
          if (a.name.toLowerCase() === eqNameLower && !options?.outOfAmmo) {
            equippedWcids.add(a.wcid >>> 0);
            availableWcids.add(a.wcid >>> 0);
          }
        }
      }

      // If launchers aren't whitelisted (ammo-only whitelist), inspect the active launcher once for AmmoType + Prismatic inheritance.
      const launcherMeta = bestWeapon
        ? {
            damageTypes: bestWeapon.damageTypes,
            ...(bestWeapon.ammoType !== undefined ? { ammoType: bestWeapon.ammoType } : {}),
          }
        : await resolveEquippedLauncherMeta(client, equipment, session, signal);

      const bestAmmo = selectBestWhitelistedAmmo({ ...session.loadout, ammo: ammoPool }, intel, {
        launcherAmmoType: launcherMeta?.ammoType,
        launcherDamageTypes: launcherMeta?.damageTypes,
        availableWcids,
        equippedWcids,
        failedWcids: session.failedAmmoWcids,
      });

      if (bestAmmo && !equippedWcids.has(bestAmmo.wcid >>> 0)) {
        const stackGuid = guidByAmmoWcid.get(bestAmmo.wcid >>> 0);
        if (stackGuid !== undefined) {
          // Ammo top-up via equip-preferred may merge pack stacks into the existing ammo-slot GUID,
          // so verify by ammo-slot name match in addition to GUID.
          const ok = await equipItemAndVerify(client, stackGuid, bestAmmo.name, signal);
          if (ok) {
            actions.push(bestAmmo.name);
            session.lastSwapAt = Date.now();
          } else {
            session.failedAmmoWcids.add(bestAmmo.wcid >>> 0);
          }
        }
      }
    }
  }

  return actions.length > 0
    ? { swapped: true, description: actions.join(" + ") }
    : { swapped: false };
}

async function equipItemAndVerify(
  client: Pick<LiveApiClient, "command" | "getEquipment">,
  guid: number,
  expectedAmmoName?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const res = await client
    .command(
      {
        kind: "inventory",
        item: guid >>> 0,
        target: { kind: "equip-preferred", alternate: false },
      },
      { until: "settled", timeoutMs: 3_000 },
      signal,
    )
    .catch(() => null);

  if (!res?.accepted) {
    return false;
  }
  const after = await client.getEquipment(signal).catch(() => null);
  if (!after) {
    return true;
  }
  if (after.items.some((i) => i.guid >>> 0 === guid >>> 0)) {
    return true;
  }
  if (expectedAmmoName) {
    const needle = expectedAmmoName.toLowerCase();
    return after.items.some(
      (i) => i.slots.some((s) => /ammo/i.test(s)) && i.name?.toLowerCase() === needle,
    );
  }
  return false;
}

const SUMMON_SKIP_DYING_HP_FRACTION = 0.25;

async function readEssenceRemainingCharges(
  client: Pick<LiveApiClient, "getEntityDetail" | "appraiseEntityProperties">,
  essenceGuid: number,
  signal?: AbortSignal,
): Promise<number | null> {
  const detail = await client
    .getEntityDetail(essenceGuid >>> 0, { properties: true }, signal)
    .catch(() => null);
  const structure = detail?.properties?.ints?.Structure;
  if (typeof structure === "number") {
    return structure;
  }
  // If `Structure` has not been hydrated yet, appraise once before activating so a 1-charge
  // essence can never bypass the final-charge destroy guard.
  const appraised = await client
    .appraiseEntityProperties(essenceGuid >>> 0, signal)
    .catch(() => null);
  const appraisedStructure = appraised?.properties?.ints?.Structure;
  return typeof appraisedStructure === "number" ? appraisedStructure : null;
}

function collectOutcomeMessages(
  res: LiveApiSchemas["CommandResponse"] | null | undefined,
): string[] {
  const outcome = res?.outcome;
  if (!outcome) return [];
  if (outcome.kind === "item-use") {
    return outcome.messages;
  }
  if (outcome.kind === "busy" && "messages" in outcome && Array.isArray(outcome.messages)) {
    return outcome.messages.filter((m): m is string => typeof m === "string");
  }
  return [];
}

/** Return true when a settled `use-item` / `use-entity` command succeeded without protocol refusal. */
function isItemUseCompletedOk(
  res: LiveApiSchemas["CommandResponse"] | null | undefined,
  rejectMessageRe?: RegExp,
): boolean {
  if (!res?.accepted) return false;
  const outcome = res.outcome;
  if (outcome?.kind === "busy" && !outcome.succeeded) return false;
  if (outcome?.kind === "item-use") {
    if (outcome.completion.kind !== "completed" || outcome.completion.weenieError) {
      return false;
    }
  }
  if (rejectMessageRe) {
    const messages = collectOutcomeMessages(res);
    if (messages.some((m) => rejectMessageRe.test(m))) {
      return false;
    }
  }
  return true;
}

const SUMMON_ALREADY_ACTIVE_RE = /is already active/i;
/** Matches ACE system chat notices when a summoning essence fails to spawn (e.g., no room). */
export const SUMMON_TRANSIENT_FAIL_RE = /couldn't spawn|cannot spawn|failed to spawn/i;
/** Cooldown backoff (ms) after an async `"Couldn't spawn"` failure before retrying at a new spot. */
export const SUMMON_NO_ROOM_BACKOFF_MS = 30_000;
/** Minimum distance (m) to move away from a failed spawn spot before retrying early. */
export const SUMMON_BLOCKED_MOVE_M = 5.0;
/** Max window (ms) to correlate an async system chat rejection notice with `lastSummonAttempt`. */
export const SUMMON_REJECT_WINDOW_MS = 10_000;
export const SUMMON_REJECT_MSG_RE =
  /must have .+ trained|must be (?:a |an )?.+ to use|cannot use|too low|do not meet|requires/i;
const SUMMON_REJECT_CONTEXT_RE =
  /\bessence\b|\bsummon(?:ing)?\b|\b(?:primalist|naturalist|necromancer)\b/i;

/** Return true when a system chat notice is a summoning essence rejection (safe for async logs). */
export function isSummonRejectNotice(message: string, itemName?: string): boolean {
  if (!SUMMON_REJECT_MSG_RE.test(message)) return false;
  if (itemName && message.toLowerCase().includes(itemName.toLowerCase())) return true;
  return SUMMON_REJECT_CONTEXT_RE.test(message);
}

async function rechargeEssenceWithSpirit(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  spiritGuid: number,
  essenceGuid: number,
): Promise<boolean> {
  const previousMode = self.combatMode;
  const tryRecharge = async (): Promise<boolean> => {
    const res = await ctx.client
      .command(
        { kind: "use-item", source: spiritGuid >>> 0, target: essenceGuid >>> 0 },
        { until: "settled", timeoutMs: 4_000 },
        ctx.signal,
      )
      .catch(() => null);
    return isItemUseCompletedOk(res);
  };

  if (await tryRecharge()) {
    return true;
  }
  if (previousMode === "melee" || previousMode === "missile" || previousMode === "magic") {
    await ensureCombatMode(ctx, previousMode, "peace", 2_500).catch(() => {});
    const ok = await tryRecharge();
    await ensureCombatMode(ctx, "peace", previousMode, 2_500).catch(() => {});
    return ok;
  }
  return false;
}

/**
 * Maintain an active combat pet from the character's whitelisted/action-bar summoning essences.
 * Respects the shared cooldown (`GET /v1/self/enchantments` `cooldowns`), skips when an active
 * pet (`facts.summonOwner === self.guid`) is already present or only a nearly-dead mob remains,
 * auto-recharges essences at `<= 2` charges with an `Encapsulated Spirit`, and refuses to use
 * any essence at `<= 1` charge when no spirit is available so an essence is never destroyed.
 */
export async function ensureActiveCombatSummon(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  entities: readonly LiveApiSchemas["EntitySummary"][],
  target: LiveApiSchemas["EntitySummary"],
  aliveHostileCount: number,
  intel: ResolvedCreatureIntel | null,
  session: LoadoutSwapSession,
  characterSummoningSkill?: number,
): Promise<{ summoned: boolean; name?: string; recharged?: boolean }> {
  if (session.loadout.summons.length === 0) {
    return { summoned: false };
  }
  // Summoning is an unusable skill when untrained (`current <= 0`); skip inventory/use calls completely.
  if (characterSummoningSkill !== undefined && characterSummoningSkill <= 0) {
    return { summoned: false };
  }
  const now = Date.now();
  if (session.summonBlockedPos) {
    const moved = self.position ? worldDistance(session.summonBlockedPos, self.position) : null;
    if (moved !== null && moved >= SUMMON_BLOCKED_MOVE_M) {
      session.summonBlockedPos = null;
    } else if (now < session.nextSummonReadyAt) {
      return { summoned: false };
    } else {
      session.summonBlockedPos = null;
    }
  }
  if (now < session.nextSummonReadyAt) {
    return { summoned: false };
  }
  // Never use an essence while our pet is already active (using an essence toggles/dismisses it).
  if (entities.some((e) => !e.isDead && e.facts?.summonOwner === self.guid)) {
    return { summoned: false };
  }
  // Summons are stationary/tethered to their spawn point: wait until close to the fight.
  if (
    target.distanceToSelf !== null &&
    target.distanceToSelf !== undefined &&
    target.distanceToSelf > SUMMON_MAX_TARGET_DISTANCE_M
  ) {
    return { summoned: false };
  }
  // Don't burn a 45s cooldown + essence charge on a single nearly-dead target.
  if (
    aliveHostileCount <= 1 &&
    target.healthFraction !== null &&
    target.healthFraction !== undefined &&
    target.healthFraction < SUMMON_SKIP_DYING_HP_FRACTION
  ) {
    return { summoned: false };
  }

  const [enchantments, inventory] = await Promise.all([
    ctx.client.getEnchantments(ctx.signal).catch(() => null),
    ctx.client.getInventory(ctx.signal).catch(() => null),
  ]);
  if (!inventory) {
    return { summoned: false };
  }

  const ownedItems = getOwnedInventoryItems(inventory);
  const availableGuids = new Set<number>(ownedItems.map((i) => i.guid >>> 0));
  const spirit = ownedItems.find((i) => /^encapsulated spirit$/i.test(i.name));

  // Walk candidates in priority order so if one essence is at 1 charge with no spirit, we can fall back safely.
  while (true) {
    const best = selectBestWhitelistedSummon(session.loadout, intel, {
      availableGuids,
      failedGuids: session.failedSummonGuids,
      ...(characterSummoningSkill !== undefined ? { characterSummoningSkill } : {}),
    });
    if (!best) {
      return { summoned: false };
    }

    const activeCooldown = enchantments?.cooldowns.find(
      (c) => c.groupId === best.cooldownGroupId && c.remainingSeconds > 0,
    );
    if (activeCooldown) {
      session.nextSummonReadyAt = Date.now() + Math.ceil(activeCooldown.remainingSeconds * 1_000);
      return { summoned: false };
    }

    let charges = await readEssenceRemainingCharges(ctx.client, best.guid, ctx.signal);
    let recharged = false;
    if (charges !== null && charges <= SUMMON_RECHARGE_THRESHOLD && spirit) {
      const ok = await rechargeEssenceWithSpirit(ctx, self, spirit.guid, best.guid);
      if (ok) {
        const refreshed = await readEssenceRemainingCharges(ctx.client, best.guid, ctx.signal);
        if (refreshed !== null) {
          charges = refreshed;
          recharged = refreshed > SUMMON_DESTROY_GUARD_CHARGES;
        }
      }
    }

    // Hard safety guard: never use an essence on its final charge (using it destroys the item permanently).
    if (charges !== null && charges <= SUMMON_DESTROY_GUARD_CHARGES) {
      session.failedSummonGuids.add(best.guid >>> 0);
      const warnMsg = `Skipping ${best.name} (${charges} charge left, no Encapsulated Spirit) to avoid destroying it!`;
      ctx.beat?.("combat", warnMsg, {
        essence: best.name,
        guid: formatHexId(best.guid),
        charges,
      });
      try {
        await ctx.hud.toast(warnMsg, "warn");
        await ctx.sayLocal(warnMsg);
      } catch {
        // Non-fatal notification failure.
      }
      continue;
    }

    const useRes = await ctx.client
      .command(
        { kind: "use-entity", guid: best.guid >>> 0, unrestricted: false },
        { until: "settled", timeoutMs: 5_000 },
        ctx.signal,
      )
      .catch(() => null);
    const messages = collectOutcomeMessages(useRes);
    if (messages.some((m) => SUMMON_ALREADY_ACTIVE_RE.test(m))) {
      session.nextSummonReadyAt = Date.now() + 10_000;
      return { summoned: false };
    }
    if (messages.some((m) => SUMMON_TRANSIENT_FAIL_RE.test(m))) {
      session.summonBlockedPos = self.position ?? null;
      session.nextSummonReadyAt = Date.now() + SUMMON_NO_ROOM_BACKOFF_MS;
      session.lastSummonAttempt = null;
      return { summoned: false };
    }
    if (isItemUseCompletedOk(useRes, SUMMON_REJECT_MSG_RE)) {
      const attemptAt = Date.now();
      session.nextSummonReadyAt = attemptAt + best.cooldownSeconds * 1_000;
      session.lastSummonAttempt = { guid: best.guid >>> 0, name: best.name, atMs: attemptAt };
      return { summoned: true, name: best.name, ...(recharged ? { recharged: true } : {}) };
    }

    session.lastSummonAttempt = null;
    const rejectMsg = messages.find((m) => SUMMON_REJECT_MSG_RE.test(m));
    if (rejectMsg) {
      session.failedSummonGuids.add(best.guid >>> 0);
      ctx.beat?.("combat", `Rejected ${best.name}: ${rejectMsg}`, {
        essence: best.name,
        guid: formatHexId(best.guid),
        message: rejectMsg,
      });
      continue;
    }
    session.failedSummonGuids.add(best.guid >>> 0);
  }
}
