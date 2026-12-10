import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LiveApiSchemas } from "../protocol/types.js";
import type { LiveApiClient } from "./client.js";
import { normalizeSchoolKey } from "./spell-helpers.js";
import type { StateStore } from "./state.js";

/** Canonical ACE physical/elemental damage types used across weakness profiles and weapon profiles. */
export type DamageElement = "acid" | "bludgeon" | "cold" | "electric" | "fire" | "pierce" | "slash";

/** Void/Nether affinity present on WCID entries when non-neutral. */
export type NetherAffinity = "weak" | "resist" | "immune";

/** Fully resolved Nether affinity (explicit `"neutral"` when omitted in raw JSON). */
export type ResolvedNetherAffinity = NetherAffinity | "neutral";

/** Special combat modifier flags from `creature-weaknesses.json`. */
export type CombatFlag = "ignoreMagicArmor" | "ignoreMagicResist" | "nonProjectileMagicImmune";

/** Raw profile record inside `assets/creature-weaknesses.json`. */
export interface RawWeaknessProfile {
  tiers: DamageElement[][];
  immune?: DamageElement[];
}

/** Raw schema (`schemaVersion: 1`) of `assets/creature-weaknesses.json`. */
export interface CreatureWeaknessesData {
  schemaVersion: 1;
  profiles: RawWeaknessProfile[];
  types: Record<string, { name: string; magic: number; phys?: number }>;
  wcids: Record<
    string,
    {
      ct?: number;
      magic: number;
      phys?: number;
      nether?: NetherAffinity;
      flags?: CombatFlag[];
    }
  >;
}

/** Pre-resolved ordered weakness tiers and intrinsic immunity set for one attack domain. */
export interface ResolvedDamageProfile {
  /** Up to 3 tiers ordered from most effective to least effective; elements in a tier are within ~10%. */
  readonly tiers: readonly (readonly DamageElement[])[];
  /** Elements with intrinsic resist <= 0.05; never use these. */
  readonly immune: ReadonlySet<DamageElement>;
}

/** Composite creature intelligence resolved once so callers never re-derive fallbacks or flag checks. */
export interface ResolvedCreatureIntel {
  readonly source: "wcid" | "creature-type";
  readonly wcid: number | null;
  readonly creatureType: number | null;
  readonly creatureTypeName: string | null;
  readonly magic: ResolvedDamageProfile;
  readonly phys: ResolvedDamageProfile;
  readonly nether: ResolvedNetherAffinity;
  readonly nonProjectileMagicImmune: boolean;
  readonly bypassesMagicDefense: boolean;
  readonly flags: readonly CombatFlag[];
}

/** Token-efficient weakness summary for daemon snapshots and CLI output. */
export interface CompactWeaknessSummary {
  source: "wcid" | "creature-type";
  creatureType: number | null;
  creatureTypeName: string | null;
  magicBest: DamageElement[];
  physBest?: DamageElement[];
  immune?: DamageElement[];
  nether?: NetherAffinity;
  flags?: CombatFlag[];
}

/** World-scoped persistent cache mapping custom-server decimal WCID strings to ACE CreatureType IDs. */
const CREATURE_TYPE_CACHE_NAMESPACE = "creature-types";

let cachedData: CreatureWeaknessesData | null = null;

function getDefaultWeaknessesPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..", "assets", "creature-weaknesses.json");
}

/** Lazily load and validate `assets/creature-weaknesses.json` once per process. */
export function loadCreatureWeaknesses(filePath?: string): CreatureWeaknessesData {
  if (!filePath && cachedData) {
    return cachedData;
  }
  const targetPath = filePath ?? getDefaultWeaknessesPath();
  const raw = fs.readFileSync(targetPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<CreatureWeaknessesData>;
  if (
    parsed.schemaVersion !== 1 ||
    !Array.isArray(parsed.profiles) ||
    typeof parsed.types !== "object" ||
    parsed.types === null ||
    typeof parsed.wcids !== "object" ||
    parsed.wcids === null
  ) {
    throw new Error(`Invalid creature-weaknesses schema at "${targetPath}"`);
  }
  const validated = parsed as CreatureWeaknessesData;
  if (!filePath) {
    cachedData = validated;
  }
  return validated;
}

function resolveProfile(
  profiles: readonly RawWeaknessProfile[],
  index: number,
): ResolvedDamageProfile {
  const raw = profiles[index];
  if (!raw) {
    return { tiers: [], immune: new Set() };
  }
  const immune = new Set<DamageElement>(raw.immune ?? []);
  const tiers = raw.tiers
    .map((tier) => tier.filter((el) => !immune.has(el)))
    .filter((tier) => tier.length > 0);
  return { tiers, immune };
}

/** O(1) exact WCID lookup against `creature-weaknesses.json`. */
export function lookupWeaknessByWcid(
  wcid: number,
  data: CreatureWeaknessesData = loadCreatureWeaknesses(),
): ResolvedCreatureIntel | null {
  const entry = data.wcids[String(wcid >>> 0)];
  if (!entry) {
    return null;
  }
  const magic = resolveProfile(data.profiles, entry.magic);
  const phys = entry.phys !== undefined ? resolveProfile(data.profiles, entry.phys) : magic;
  const flags: readonly CombatFlag[] = entry.flags ?? [];
  const creatureType = entry.ct ?? null;
  const creatureTypeName =
    creatureType !== null ? (data.types[String(creatureType)]?.name ?? null) : null;

  return {
    source: "wcid",
    wcid: wcid >>> 0,
    creatureType,
    creatureTypeName,
    magic,
    phys,
    nether: entry.nether ?? "neutral",
    nonProjectileMagicImmune: flags.includes("nonProjectileMagicImmune"),
    bypassesMagicDefense: flags.includes("ignoreMagicArmor") || flags.includes("ignoreMagicResist"),
    flags,
  };
}

/** O(1) fallback lookup by numeric ACE `CreatureType` ID. */
export function lookupWeaknessByCreatureType(
  creatureType: number,
  wcid: number | null = null,
  data: CreatureWeaknessesData = loadCreatureWeaknesses(),
): ResolvedCreatureIntel | null {
  const entry = data.types[String(creatureType)];
  if (!entry) {
    return null;
  }
  const magic = resolveProfile(data.profiles, entry.magic);
  const phys = entry.phys !== undefined ? resolveProfile(data.profiles, entry.phys) : magic;

  return {
    source: "creature-type",
    wcid,
    creatureType,
    creatureTypeName: entry.name,
    magic,
    phys,
    nether: "neutral",
    nonProjectileMagicImmune: false,
    bypassesMagicDefense: false,
    flags: [],
  };
}

/** Format resolved creature intelligence into a compact summary for snapshots/CLI output. */
export function summarizeCreatureIntel(intel: ResolvedCreatureIntel): CompactWeaknessSummary {
  const magicBest = [...(intel.magic.tiers[0] ?? [])];
  const physBest = [...(intel.phys.tiers[0] ?? [])];
  const sameTop =
    magicBest.length === physBest.length && magicBest.every((el, i) => physBest[i] === el);
  const immune = Array.from(intel.magic.immune);

  return {
    source: intel.source,
    creatureType: intel.creatureType,
    creatureTypeName: intel.creatureTypeName,
    magicBest,
    ...(!sameTop ? { physBest } : {}),
    ...(immune.length > 0 ? { immune } : {}),
    ...(intel.nether !== "neutral" ? { nether: intel.nether } : {}),
    ...(intel.flags.length > 0 ? { flags: [...intel.flags] } : {}),
  };
}

/** Normalize spell/weapon damage strings (e.g. `"frost"`, `"lightning"`, `"blade"`) into canonical `DamageElement`. */
export function normalizeDamageElement(raw: string): DamageElement | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "acid") return "acid";
  if (lower === "bludgeon" || lower === "bludgeoning" || lower === "shock" || lower === "blunt") {
    return "bludgeon";
  }
  if (lower === "cold" || lower === "frost") return "cold";
  if (lower === "electric" || lower === "electrical" || lower === "lightning") return "electric";
  if (lower === "fire" || lower === "flame") return "fire";
  if (lower === "pierce" || lower === "piercing" || lower === "force") return "pierce";
  if (lower === "slash" || lower === "slashing" || lower === "blade") return "slash";
  return null;
}

const NON_DAMAGE_DEBUFF_RE =
  /\b(vulnerability|imperil|festering|weakening|frailty|brittlemail|bane|lure|protection|dispel)\b/i;

/**
 * Identify the canonical damage element (or `"nether"` for Void Magic) dealt by an offensive
 * damage spell. Excludes non-damage debuffs (e.g. Life Magic Vulnerabilities, Void utility curses).
 */
export function spellDamageKind(
  spell: Pick<LiveApiSchemas["SpellDefinitionView"], "name" | "school">,
): DamageElement | "nether" | null {
  const schoolKey = normalizeSchoolKey(spell.school);
  const lower = spell.name.toLowerCase();
  if (NON_DAMAGE_DEBUFF_RE.test(lower)) {
    return null;
  }
  if (schoolKey === "voidmagic") {
    return "nether";
  }
  if (schoolKey !== "" && schoolKey !== "warmagic") {
    return null;
  }
  if (/\b(nether|corrupting|destructive|blight)\b/.test(lower)) {
    return "nether";
  }
  if (/\b(frost|cold)\b/.test(lower)) return "cold";
  if (/\b(flame|fire)\b/.test(lower)) return "fire";
  if (/\b(lightning|electric)\b/.test(lower)) return "electric";
  if (/\b(shock|bludgeon)\b/.test(lower)) return "bludgeon";
  if (/\bacid\b/.test(lower)) return "acid";
  if (/\b(force|pierc)\b/.test(lower)) return "pierce";
  if (/\b(blade|slash|whirling)\b/.test(lower)) return "slash";
  return null;
}

const VULN_NAME_BY_ELEMENT: Record<DamageElement, string> = {
  acid: "acid",
  bludgeon: "bludgeoning",
  cold: "cold",
  electric: "lightning",
  fire: "fire",
  pierce: "piercing",
  slash: "blade",
};

/** Regex matching the Life Magic Elemental Vulnerability spell for a canonical `DamageElement`. */
export function vulnPatternForElement(element: DamageElement): RegExp {
  return new RegExp(`${VULN_NAME_BY_ELEMENT[element]}\\s+vulnerability\\s+other`, "i");
}

/**
 * Intersect ordered profile tiers with `available` elements while stripping immune and excluded elements.
 * Elements within the same returned tier deal within ~10% of each other and can be tie-broken freely.
 */
export function rankElementsByProfile(
  profile: ResolvedDamageProfile,
  available: ReadonlySet<DamageElement>,
  excluded?: ReadonlySet<DamageElement>,
): DamageElement[][] {
  const ranked: DamageElement[][] = [];
  const seen = new Set<DamageElement>();
  for (const tier of profile.tiers) {
    const matched = tier.filter(
      (el) => available.has(el) && !profile.immune.has(el) && !excluded?.has(el) && !seen.has(el),
    );
    if (matched.length > 0) {
      for (const el of matched) seen.add(el);
      ranked.push(matched);
    }
  }
  return ranked;
}

export interface CreatureIntelResolverOptions {
  /** Optional in-memory `wcid -> creatureType` cache shared across a session. */
  sessionCache?: Map<number, number | null>;
  /** Optional durable `StateStore`; unknown WCIDs are cached under world scope `"creature-types"`. */
  state?: StateStore;
  /** Optional injected dataset (defaults to `assets/creature-weaknesses.json`). */
  data?: CreatureWeaknessesData;
  signal?: AbortSignal;
}

function readWorldCreatureTypeCache(state: StateStore | undefined): Record<string, number> {
  if (!state?.hasScope("world")) return {};
  const raw = state.get<unknown>("world", CREATURE_TYPE_CACHE_NAMESPACE);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "number" && Number.isInteger(v)) {
      out[k] = v;
    }
  }
  return out;
}

function persistWorldCreatureType(
  state: StateStore | undefined,
  wcid: number,
  creatureType: number,
): void {
  if (!state?.hasScope("world")) return;
  state.update<Record<string, number>>("world", CREATURE_TYPE_CACHE_NAMESPACE, (cur) => ({
    ...(cur ?? {}),
    [String(wcid >>> 0)]: creatureType,
  }));
}

/**
 * Resolve enemy weakness intelligence for a live entity:
 * 1. O(1) exact lookup by `target.wcid` (zero network calls).
 * 2. Cached `wcid -> CreatureType` lookup (session memory + durable world state).
 * 3. Silent `request-appraisal` (`factsOnly: true`) -> `GET /v1/entities/{guid}?properties=true` ->
 *    raw `properties.ints.CreatureType` fallback lookup, cached for future fights.
 */
export async function resolveCreatureIntel(
  client: Pick<LiveApiClient, "appraiseEntityProperties">,
  target: Pick<LiveApiSchemas["EntitySummary"], "guid" | "wcid">,
  options: CreatureIntelResolverOptions = {},
): Promise<ResolvedCreatureIntel | null> {
  const data = options.data ?? loadCreatureWeaknesses();
  const wcid = target.wcid !== undefined && target.wcid !== null ? target.wcid >>> 0 : null;

  if (wcid !== null) {
    const exact = lookupWeaknessByWcid(wcid, data);
    if (exact) {
      return exact;
    }

    if (options.sessionCache?.has(wcid)) {
      const cachedCt = options.sessionCache.get(wcid) ?? null;
      return cachedCt !== null ? lookupWeaknessByCreatureType(cachedCt, wcid, data) : null;
    }

    const persisted = readWorldCreatureTypeCache(options.state);
    const persistedCt = persisted[String(wcid)];
    if (persistedCt !== undefined) {
      options.sessionCache?.set(wcid, persistedCt);
      return lookupWeaknessByCreatureType(persistedCt, wcid, data);
    }
  }

  // Fallback for custom-server / unknown WCIDs: appraise silently once and read raw ints.CreatureType.
  const detail = await client.appraiseEntityProperties(target.guid, options.signal);
  const rawCt = detail?.properties?.ints?.CreatureType;
  const creatureType =
    typeof rawCt === "number" && Number.isInteger(rawCt) && rawCt > 0 ? rawCt : null;

  if (wcid !== null) {
    options.sessionCache?.set(wcid, creatureType);
    if (creatureType !== null) {
      persistWorldCreatureType(options.state, wcid, creatureType);
    }
  }

  return creatureType !== null ? lookupWeaknessByCreatureType(creatureType, wcid, data) : null;
}
