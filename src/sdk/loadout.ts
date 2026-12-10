import type { LiveApiSchemas } from "../protocol/types.js";
import type { LiveApiClient } from "./client.js";
import { getOwnedInventoryItems } from "./spell-helpers.js";
import type { StateStore } from "./state.js";
import {
  type DamageElement,
  normalizeDamageElement,
  type ResolvedCreatureIntel,
  type ResolvedDamageProfile,
} from "./weaknesses.js";

/** Persistent character-scoped state namespace storing the user's whitelisted combat loadout. */
export const LOADOUT_NAMESPACE = "loadout";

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

/** Durable per-character equipment whitelist stored in `character/loadout.json`. */
export interface CharacterLoadout {
  schemaVersion: 1;
  weapons: WhitelistedWeapon[];
  ammo: WhitelistedAmmo[];
  shield: WhitelistedShield | null;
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
  return { schemaVersion: 1, weapons: [], ammo: [], shield: null };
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
  | { kind: "shield"; item: WhitelistedShield };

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
  const guid = detail.summary.guid >>> 0;
  const name = detail.summary.name;
  const ints = detail.properties?.ints ?? {};
  const validLoc = typeof ints.ValidLocations === "number" ? ints.ValidLocations >>> 0 : 0;
  const slotSet = new Set(equippedSlots.map((s) => s.toLowerCase()));
  const catLower = detail.summary.category.toLowerCase();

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
    const wcid = detail.summary.wcid;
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
  const rest = loadout.weapons.filter((w) => w.guid !== inspected.item.guid);
  return { ...loadout, weapons: [...rest, inspected.item] };
}

/** Remove an item from a `CharacterLoadout` by weapon/shield GUID or ammo WCID. */
export function removeLoadoutItem(
  loadout: CharacterLoadout,
  id: number,
): { loadout: CharacterLoadout; removed: boolean } {
  const norm = id >>> 0;
  const weapons = loadout.weapons.filter((w) => w.guid !== norm);
  const ammo = loadout.ammo.filter((a) => a.wcid !== norm);
  const shield = loadout.shield && loadout.shield.guid === norm ? null : loadout.shield;
  const removed =
    weapons.length !== loadout.weapons.length ||
    ammo.length !== loadout.ammo.length ||
    shield !== loadout.shield;
  return { loadout: { ...loadout, weapons, ammo, shield }, removed };
}

/**
 * Inspect and whitelist all combat equipment found on `h3d`'s configured action bars
 * (`GET /v1/hud/bars` equipment shortcuts and saved equipment loadouts).
 */
export async function importLoadoutFromHudBars(
  client: Pick<LiveApiClient, "getHudBars" | "appraiseEntityProperties" | "getEquipment">,
  state: StateStore,
  signal?: AbortSignal,
): Promise<{ imported: InspectedLoadoutItem[]; loadout: CharacterLoadout }> {
  const bars = await client.getHudBars(signal);
  const candidateGuids = new Set<number>();
  for (const bar of bars.actionBars) {
    for (const cell of bar.cells) {
      if (cell.content.kind === "item" && cell.content.mode === "equipment") {
        candidateGuids.add(cell.content.itemGuid >>> 0);
      } else if (cell.content.kind === "loadout") {
        for (const binding of cell.content.bindings) {
          if (binding.item !== undefined && binding.item !== null) {
            candidateGuids.add(binding.item >>> 0);
          }
        }
      }
    }
  }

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

/** Runtime session state avoiding redundant inventory polls and repeated failed equip attempts. */
export interface LoadoutSwapSession {
  readonly loadout: CharacterLoadout;
  readonly failedWeaponGuids: Set<number>;
  readonly failedAmmoWcids: Set<number>;
  readonly equippedLauncherCache: Map<number, { ammoType?: number; damageTypes: DamageElement[] }>;
  lastSwapAt: number;
  lastCheckedTargetKey: string | null;
  lastCheckedAt: number;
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
    equippedLauncherCache: new Map(),
    lastSwapAt: 0,
    lastCheckedTargetKey: null,
    lastCheckedAt: 0,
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
): Promise<{ swapped: boolean; description?: string }> {
  const hasRelevantWeapons = session.loadout.weapons.some((w) => w.style === style);
  const hasRelevantAmmo = style === "missile" && session.loadout.ammo.length > 0;
  if (!hasRelevantWeapons && !hasRelevantAmmo) {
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

  // 3. Optimal whitelisted ammo for missile style.
  if (style === "missile" && session.loadout.ammo.length > 0) {
    const equippedWcids = new Set<number>();
    for (const eq of equipment.items) {
      const isAmmoSlot = eq.slots.some((s) => /ammo/i.test(s));
      if (!isAmmoSlot || !eq.name) continue;
      const eqNameLower = eq.name.toLowerCase();
      for (const a of session.loadout.ammo) {
        if (a.name.toLowerCase() === eqNameLower) {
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

    const bestAmmo = selectBestWhitelistedAmmo(session.loadout, intel, {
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
