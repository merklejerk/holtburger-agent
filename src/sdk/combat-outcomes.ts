/**
 * Shared pure parsers, exact ACE wire/chat regexes, and aggregation helpers for
 * combat-outcome telemetry (evades, resists, fizzles, environment hits, and zero-outcome casts).
 *
 * Verified against `ACEmulator/ACE` master:
 * - `ProjectileCollisionHelper.cs:147`: `"Your missile attack hit the environment."` (Broadcast)
 * - `SpellProjectile.cs:250-258`: spell env hits are silent without `DebugSpell` (tracked via `zeroOutcomeCasts`).
 * - `WorldObject_Magic.cs:195`: `$"{targetCreature.Name} resists your spell"` (Magic)
 * - `WorldObject_Magic.cs:202`: `$"You resist the spell cast by {Name}"` (Magic)
 * - `WeenieError.cs:266` / `Player_Magic.cs:920`: `WeenieError.YourSpellFizzled` (`0x0402`)
 * - `Player_Magic.cs:879`: `"Your movement disrupted spell casting!"` (Magic)
 * - `Player_Magic.cs:870`: `"The spell consumed the following components: ..."` (Magic)
 */

/** Interval (ms) between periodic `combat-outcomes` flushes during long fights. */
export const COMBAT_OUTCOMES_FLUSH_INTERVAL_MS = 60_000;
/** Time (ms) an offensive component burn waits for a hit/resist/fizzle/kill before counting as `zeroOutcomeCasts`. */
export const ZERO_OUTCOME_CAST_WINDOW_MS = 4_000;
/** Window (ms) matching `spell-cast-target-updated` (non-self) to a subsequent component burn. */
export const TARGETED_CAST_MATCH_WINDOW_MS = 4_000;
/** Dedupe window (ms) collapsing paired `chat` and `combat-feedback` events for the same resist or spell hit. */
export const COMBAT_OUTCOME_DEDUPE_MS = 500;
/** Maximum distinct creature names retained in `resistedTargets` / `evadedTargets` summaries. */
export const MAX_OUTCOME_TARGET_ENTRIES = 8;

/** ACE `ProjectileCollisionHelper.cs:147` broadcast notice for missile environment collisions. */
export const MISSILE_ENV_HIT_RE = /your missile attack hit the environment/i;
/** ACE `WorldObject_Magic.cs:195` outgoing spell resist message. */
export const SPELL_RESIST_OUT_RE = /^(.+?)\s+resists your spell\.?$/i;
/** ACE `WorldObject_Magic.cs:202` incoming spell resist message. */
export const SPELL_RESIST_IN_RE = /^You resist the spell cast by\s+(.+?)\.?$/i;
/** Shared caster-name extractor for incoming spell resist messages (`chat` or `combat-feedback`). */
export const SPELL_RESIST_CASTER_RE = /\bcast by\s+(.+?)\.?$/i;
/** ACE `WeenieError.YourSpellFizzled` and `Player_Magic.cs:879` movement-disruption messages. */
export const SPELL_FIZZLE_RE = /\byour spell fizzled\b|\byour movement disrupted spell casting\b/i;
/** Outgoing spell damage chat message (handles ACE `Critical hit!`/`Overpower!`/`Sneak Attack!` prefixes and trailing crit-avoidance sentences). */
export const SPELL_HIT_OUT_RE =
  /^(?:(?:Critical hit|Overpower|Sneak Attack)!\s+)*You .+ for \d+ points? with ([^.]+?)(?:\.|$)/i;
/** Incoming spell damage chat message (e.g. `"Shadow sears you for 24 points with Frost Bolt."`). */
export const SPELL_HIT_IN_RE = /\byou for \d+ points? with (.+?)\.?$/i;
/** ACE `Player_Magic.cs:870` component-burn notice emitted when a cast commits. */
export const SPELL_COMPONENTS_CONSUMED_RE = /^The spell consumed the following components:/i;

/** Trigger reason attached to each flushed `combat-outcomes` session log event. */
export type CombatOutcomeFlushReason = "task-finish" | "task-fail" | "periodic" | "shutdown";

/** Aggregated per-window combat outcome counters persisted in `session.jsonl`. */
export interface CombatOutcomeCounters {
  evadedOut: number;
  evadedIn: number;
  resistedOut: number;
  resistedIn: number;
  fizzled: number;
  envHit: number;
  landedOut: number;
  landedIn: number;
  zeroOutcomeCasts: number;
}

/** Optional real wire-state context attached to a `combat-outcomes` flush. */
export interface CombatOutcomeContext {
  airborneZeroOutcome?: number;
  resistedTargets?: Record<string, number>;
  evadedTargets?: Record<string, number>;
  lastCombatMode?: string;
  lastBurden?: number;
  /** Lowest HP percentage (`0..100`) observed via `vitals-updated` since the previous flush. */
  minHpPct?: number;
  /** Lowest Mana percentage (`0..100`) observed via `vitals-updated` since the previous flush. */
  minManaPct?: number;
}

/** Complete payload for a `kind: "combat-outcomes"` session log event. */
export interface CombatOutcomeEventPayload extends CombatOutcomeCounters, CombatOutcomeContext {
  reason: CombatOutcomeFlushReason;
}

/** Rolled-up combat-outcome telemetry and rates exposed on `SessionDigest.gameplay`. */
export interface CombatOutcomesSummary extends CombatOutcomeCounters {
  /** `evadedOut / (evadedOut + landedOut)`, or `null` when no outgoing outcomes occurred. */
  evadeOutRate: number | null;
  /** `evadedIn / (evadedIn + landedIn)`, or `null` when no incoming outcomes occurred. */
  evadeInRate: number | null;
  /** `resistedOut / (resistedOut + landedOut)`, or `null` when no outgoing outcomes occurred. */
  resistOutRate: number | null;
  /** `resistedIn / (resistedIn + landedIn)`, or `null` when no incoming outcomes occurred. */
  resistInRate: number | null;
  /** `fizzled / (fizzled + landedOut + resistedOut + zeroOutcomeCasts)`, or `null` if zero. */
  fizzleRate: number | null;
  /** `zeroOutcomeCasts / (zeroOutcomeCasts + landedOut + resistedOut)`, or `null` if zero. */
  zeroOutcomeRate: number | null;
  /** Subset of `zeroOutcomeCasts` where the client reported `self.airborne === true`. */
  airborneZeroOutcome: number;
  resistedTargets: Record<string, number>;
  evadedTargets: Record<string, number>;
  /** True when at least one non-defensive anomaly counter (`evadedOut`, `resistedOut`, `resistedIn`, `fizzled`, `envHit`, `zeroOutcomeCasts`) > 0. */
  hasAnomalies: boolean;
}

/** Structured classification of a chat message relevant to combat outcomes. */
export type CombatChatClassification =
  | { kind: "env-hit" }
  | { kind: "resist-out"; targetName: string }
  | { kind: "resist-in"; casterName: string }
  | { kind: "fizzle" }
  | { kind: "spell-hit-out"; spellName: string }
  | { kind: "spell-hit-in"; spellName: string }
  | { kind: "components-consumed" };

export function createEmptyCombatOutcomeCounters(): CombatOutcomeCounters {
  return {
    evadedOut: 0,
    evadedIn: 0,
    resistedOut: 0,
    resistedIn: 0,
    fizzled: 0,
    envHit: 0,
    landedOut: 0,
    landedIn: 0,
    zeroOutcomeCasts: 0,
  };
}

export function hasAnyCombatOutcome(c: CombatOutcomeCounters): boolean {
  return (
    c.evadedOut > 0 ||
    c.evadedIn > 0 ||
    c.resistedOut > 0 ||
    c.resistedIn > 0 ||
    c.fizzled > 0 ||
    c.envHit > 0 ||
    c.landedOut > 0 ||
    c.landedIn > 0 ||
    c.zeroOutcomeCasts > 0
  );
}

/**
 * True when an outcome window contains an actionable or notable anomaly.
 * Excludes `evadedIn` because dodging incoming attacks is positive defense, not an anomaly.
 */
export function hasAnyCombatOutcomeAnomaly(c: CombatOutcomeCounters): boolean {
  return (
    c.evadedOut > 0 ||
    c.resistedOut > 0 ||
    c.resistedIn > 0 ||
    c.fizzled > 0 ||
    c.envHit > 0 ||
    c.zeroOutcomeCasts > 0
  );
}

/** Classify a raw server chat message into a combat-outcome signal, or `null` if unrelated. */
export function classifyCombatChatMessage(
  channel: string,
  message: string,
): CombatChatClassification | null {
  const text = message.trim();
  if (!text) return null;

  if (channel === "system" || channel === "broadcast") {
    if (MISSILE_ENV_HIT_RE.test(text)) {
      return { kind: "env-hit" };
    }
    if (SPELL_FIZZLE_RE.test(text)) {
      return { kind: "fizzle" };
    }
    return null;
  }

  if (channel !== "magic") {
    return null;
  }

  const resistOut = SPELL_RESIST_OUT_RE.exec(text);
  if (resistOut?.[1]) {
    return { kind: "resist-out", targetName: resistOut[1].trim() };
  }
  const resistIn = SPELL_RESIST_IN_RE.exec(text);
  if (resistIn?.[1]) {
    return { kind: "resist-in", casterName: resistIn[1].trim() };
  }
  if (SPELL_FIZZLE_RE.test(text)) {
    return { kind: "fizzle" };
  }
  if (SPELL_COMPONENTS_CONSUMED_RE.test(text)) {
    return { kind: "components-consumed" };
  }
  const hitOut = SPELL_HIT_OUT_RE.exec(text);
  if (hitOut?.[1]) {
    return { kind: "spell-hit-out", spellName: hitOut[1].trim() };
  }
  const hitIn = SPELL_HIT_IN_RE.exec(text);
  if (hitIn?.[1]) {
    return { kind: "spell-hit-in", spellName: hitIn[1].trim() };
  }
  return null;
}

/** True when an `error-notice` envelope represents a spell fizzle or movement-disrupted cast. */
export function isSpellFizzleErrorNotice(
  weenieError: string | null | undefined,
  message: string,
): boolean {
  return weenieError === "YourSpellFizzled" || SPELL_FIZZLE_RE.test(message);
}

function readNonNegativeCount(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
}

function mergeTargetCounts(dest: Record<string, number>, raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  for (const [name, count] of Object.entries(raw as Record<string, unknown>)) {
    const cleanName = name.trim();
    const n = readNonNegativeCount(count);
    if (!cleanName || n <= 0) continue;
    dest[cleanName] = (dest[cleanName] ?? 0) + n;
  }
}

/** Sort target name -> count records descending and keep the top `limit` entries. */
export function topTargetCounts(
  raw: Record<string, number>,
  limit = MAX_OUTCOME_TARGET_ENTRIES,
): Record<string, number> {
  const out: Record<string, number> = {};
  const entries = Object.entries(raw)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit);
  for (const [name, count] of entries) {
    out[name] = count;
  }
  return out;
}

function computeRate(count: number, total: number): number | null {
  return total > 0 ? Number((count / total).toFixed(3)) : null;
}

/** Pure aggregator rolling all `kind: "combat-outcomes"` events into summary counts and rates. */
export function summarizeCombatOutcomes(
  events: readonly Record<string, unknown>[],
): CombatOutcomesSummary {
  const totals = createEmptyCombatOutcomeCounters();
  let airborneZeroOutcome = 0;
  const resistedRaw: Record<string, number> = {};
  const evadedRaw: Record<string, number> = {};

  for (const ev of events) {
    if (ev.kind !== "combat-outcomes") continue;
    totals.evadedOut += readNonNegativeCount(ev.evadedOut);
    totals.evadedIn += readNonNegativeCount(ev.evadedIn);
    totals.resistedOut += readNonNegativeCount(ev.resistedOut);
    totals.resistedIn += readNonNegativeCount(ev.resistedIn);
    totals.fizzled += readNonNegativeCount(ev.fizzled);
    totals.envHit += readNonNegativeCount(ev.envHit);
    totals.landedOut += readNonNegativeCount(ev.landedOut);
    totals.landedIn += readNonNegativeCount(ev.landedIn);
    totals.zeroOutcomeCasts += readNonNegativeCount(ev.zeroOutcomeCasts);
    airborneZeroOutcome += readNonNegativeCount(ev.airborneZeroOutcome);
    mergeTargetCounts(resistedRaw, ev.resistedTargets);
    mergeTargetCounts(evadedRaw, ev.evadedTargets);
  }

  return {
    ...totals,
    evadeOutRate: computeRate(totals.evadedOut, totals.evadedOut + totals.landedOut),
    evadeInRate: computeRate(totals.evadedIn, totals.evadedIn + totals.landedIn),
    resistOutRate: computeRate(totals.resistedOut, totals.resistedOut + totals.landedOut),
    resistInRate: computeRate(totals.resistedIn, totals.resistedIn + totals.landedIn),
    fizzleRate: computeRate(
      totals.fizzled,
      totals.fizzled + totals.landedOut + totals.resistedOut + totals.zeroOutcomeCasts,
    ),
    zeroOutcomeRate: computeRate(
      totals.zeroOutcomeCasts,
      totals.zeroOutcomeCasts + totals.landedOut + totals.resistedOut,
    ),
    airborneZeroOutcome,
    resistedTargets: topTargetCounts(resistedRaw),
    evadedTargets: topTargetCounts(evadedRaw),
    hasAnomalies: hasAnyCombatOutcomeAnomaly(totals),
  };
}

/**
 * Format a single compact timeline line for a `combat-outcomes` event when at least one
 * anomaly counter is non-zero; returns `null` for clean hit-only or dodge-only windows.
 */
export function formatCombatOutcomesCompact(
  ev: CombatOutcomeCounters & CombatOutcomeContext,
): string | null {
  if (!hasAnyCombatOutcomeAnomaly(ev)) return null;
  const parts: string[] = [];
  if (ev.evadedOut > 0) {
    const rate = computeRate(ev.evadedOut, ev.evadedOut + ev.landedOut);
    parts.push(
      rate !== null
        ? `evOut=${ev.evadedOut} (${Math.round(rate * 100)}%)`
        : `evOut=${ev.evadedOut}`,
    );
  }
  if (ev.evadedIn > 0) {
    const rate = computeRate(ev.evadedIn, ev.evadedIn + ev.landedIn);
    parts.push(
      rate !== null ? `evIn=${ev.evadedIn} (${Math.round(rate * 100)}%)` : `evIn=${ev.evadedIn}`,
    );
  }
  if (ev.resistedOut > 0) {
    parts.push(`resOut=${ev.resistedOut}`);
  }
  if (ev.resistedIn > 0) {
    parts.push(`resIn=${ev.resistedIn}`);
  }
  if (ev.fizzled > 0) {
    parts.push(`fizzle=${ev.fizzled}`);
  }
  if (ev.envHit > 0) {
    parts.push(`envHit=${ev.envHit}`);
  }
  if (ev.zeroOutcomeCasts > 0) {
    parts.push(`zeroCast=${ev.zeroOutcomeCasts}`);
  }

  const hints: string[] = [];
  if (ev.airborneZeroOutcome && ev.airborneZeroOutcome > 0) {
    hints.push(`airborne=${ev.airborneZeroOutcome}`);
  }
  if (ev.lastCombatMode) {
    hints.push(`mode=${ev.lastCombatMode}`);
  }
  if (typeof ev.lastBurden === "number" && Number.isFinite(ev.lastBurden)) {
    hints.push(`burden=${ev.lastBurden.toFixed(2)}`);
  }

  const suffix = hints.length > 0 ? ` [${hints.join(" ")}]` : "";
  return `outcomes: ${parts.join(" ")}${suffix}`;
}
