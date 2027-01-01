import fs from "node:fs";
import { type CombatOutcomesSummary, summarizeCombatOutcomes } from "./combat-outcomes.js";
import { isSummonRejectNotice } from "./loadout.js";
import { classifyNavigationFailureReason } from "./nav-primitives.js";

/** Anomaly repeat count in a window that recommends waking SRE. */
export const SRE_ANOMALY_SPIKE_THRESHOLD = 3;
/** Combat-stall re-engage count in a window that recommends waking SRE. */
export const SRE_COMBAT_STALL_THRESHOLD = 2;
/** Transient summon spawn-fail count before waking SRE (crowded rooms miss occasionally). */
export const SRE_SUMMON_SPAWN_FAIL_THRESHOLD = 8;
/** Target switches per kill ratio at or above which `target-thrashing` wakes SRE (with >= min kills). */
export const SRE_TARGET_THRASH_RATIO = 2.0;
/** Minimum confirmed kills required before `target-thrashing` fires. */
export const SRE_TARGET_THRASH_MIN_KILLS = 3;

/** Default dedupe window (ms) collapsing AC's paired `victim-notification` + `player-killed` death events. */
export const DEATH_DEDUPE_MS = 3_000;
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
/** Window (ms) after combat disengage/overwhelmed beats where a slow client `recall` counts as `recall-under-fire`. */
export const RECALL_UNDER_FIRE_WINDOW_MS = 10_000;
/** Unwatched standby duration (ms) before the daemon flags a dropped-waiter `brain-stall`. */
export const BRAIN_STALL_WATCHDOG_MS = 60_000;
/** Default standby duration (ms) with no task or Brain action before nudging `idle-check-due` (5 min). */
export const DEFAULT_IDLE_CHECK_MS = 5 * 60_000;
/** Follow-up backoff interval (ms) before sending a second `idle-check-due` nudge if still unanswered (15 min). */
export const DEFAULT_IDLE_CHECK_REPEAT_MS = 15 * 60_000;
/** Maximum `idle-check-due` nudges emitted per continuous idle stretch (prevents infinite wakeup loops). */
export const DEFAULT_IDLE_CHECK_MAX_ATTEMPTS = 2;

/** Event kinds that occur passively while idling in town/hubs (ambient chatter, buff expiries, session markers). */
export const PASSIVE_SESSION_EVENT_KINDS: ReadonlySet<string> = new Set([
  "dialog",
  "session-start",
  "session-end",
]);

/**
 * Shared activity gate preventing idle town stretches (ambient bot/trade chatter and spell-expiry
 * notices) from wasting periodic Brain cadence check-ins when no real gameplay or harness events occurred.
 */
export function hasNonPassiveSessionActivity(
  digest: Pick<SessionDigest, "gameplay" | "anomalies">,
  events: readonly Record<string, unknown>[],
): boolean {
  if (
    digest.gameplay.deaths > 0 ||
    digest.gameplay.kills > 0 ||
    digest.gameplay.overwhelmedAborts > 0 ||
    digest.gameplay.travelMs > 0 ||
    Object.keys(digest.anomalies.counts).length > 0
  ) {
    return true;
  }
  return events.some(
    (event) => typeof event.kind === "string" && !PASSIVE_SESSION_EVENT_KINDS.has(event.kind),
  );
}

/** Input to `stepIdleCheckWatchdog` evaluating whether to emit an `idle-check-due` nudge. */
export interface IdleCheckWatchdogInput {
  /** True when in-world, unpaused, no active task, and not already explicitly parked in idle mode. */
  active: boolean;
  nowMs: number;
  idleSinceMs: number | null;
  lastActivityMs: number;
  attempts: number;
  lastNotifiedAtMs: number;
  initialDelayMs?: number;
  repeatDelayMs?: number;
  maxAttempts?: number;
}

/** Pure output transition from `stepIdleCheckWatchdog`. */
export interface IdleCheckWatchdogState {
  idleSinceMs: number | null;
  attempts: number;
  lastNotifiedAtMs: number;
  shouldNotify: boolean;
  elapsedMs: number;
}

/**
 * Pure state transition for the daemon's periodic idle check-in (`idle-check-due`).
 * Distinguishes accidental silent stalls (when `./bot wait` is armed but no task is running)
 * from intentional post-goal / blocked-on-owner parking without ever looping infinitely.
 */
export function stepIdleCheckWatchdog(input: IdleCheckWatchdogInput): IdleCheckWatchdogState {
  if (!input.active) {
    return {
      idleSinceMs: null,
      attempts: 0,
      lastNotifiedAtMs: 0,
      shouldNotify: false,
      elapsedMs: 0,
    };
  }
  const initialDelayMs = input.initialDelayMs ?? DEFAULT_IDLE_CHECK_MS;
  const repeatDelayMs = input.repeatDelayMs ?? DEFAULT_IDLE_CHECK_REPEAT_MS;
  const maxAttempts = input.maxAttempts ?? DEFAULT_IDLE_CHECK_MAX_ATTEMPTS;

  const activityAdvanced = input.idleSinceMs !== null && input.lastActivityMs > input.idleSinceMs;
  // Anchor fresh entry to `max(nowMs, lastActivityMs)` (matching `stepBrainStallWatchdog`) so
  // login, unpause, or `./bot idle --clear` never false-fires on stale pre-entry activity.
  const baseMs =
    input.idleSinceMs === null
      ? Math.max(input.nowMs, input.lastActivityMs)
      : Math.max(input.idleSinceMs, input.lastActivityMs);
  const elapsedMs = Math.max(0, input.nowMs - baseMs);
  const prevAttempts = activityAdvanced ? 0 : input.attempts;
  const prevNotifiedAtMs = activityAdvanced ? 0 : input.lastNotifiedAtMs;

  if (prevAttempts >= maxAttempts) {
    return {
      idleSinceMs: baseMs,
      attempts: prevAttempts,
      lastNotifiedAtMs: prevNotifiedAtMs,
      shouldNotify: false,
      elapsedMs,
    };
  }

  const shouldNotify =
    prevAttempts === 0
      ? elapsedMs >= initialDelayMs
      : input.nowMs - prevNotifiedAtMs >= repeatDelayMs;
  return {
    idleSinceMs: baseMs,
    attempts: shouldNotify ? prevAttempts + 1 : prevAttempts,
    lastNotifiedAtMs: shouldNotify ? input.nowMs : prevNotifiedAtMs,
    shouldNotify,
    elapsedMs,
  };
}

export interface BrainStallWatchdogInput {
  active: boolean;
  nowMs: number;
  unwatchedIdleSinceMs: number | null;
  lastBrainActivityMs: number;
  alerted: boolean;
  thresholdMs?: number;
}

export interface BrainStallWatchdogState {
  unwatchedIdleSinceMs: number | null;
  alerted: boolean;
  shouldAlert: boolean;
  elapsedMs: number;
}

/**
 * Pure state transition for the daemon's unwatched-standby watchdog.
 * Uses the later of `unwatchedIdleSinceMs` and `lastBrainActivityMs` so active CLI calls
 * or tasks completing between poll intervals never trigger false-positive `brain-stall` alerts.
 */
export function stepBrainStallWatchdog(input: BrainStallWatchdogInput): BrainStallWatchdogState {
  if (!input.active) {
    return { unwatchedIdleSinceMs: null, alerted: false, shouldAlert: false, elapsedMs: 0 };
  }
  const activityAdvanced =
    input.unwatchedIdleSinceMs !== null && input.lastBrainActivityMs > input.unwatchedIdleSinceMs;
  const baseMs =
    input.unwatchedIdleSinceMs === null
      ? Math.max(input.nowMs, input.lastBrainActivityMs)
      : Math.max(input.unwatchedIdleSinceMs, input.lastBrainActivityMs);
  const elapsedMs = Math.max(0, input.nowMs - baseMs);
  const thresholdMs = input.thresholdMs ?? BRAIN_STALL_WATCHDOG_MS;
  const prevAlerted = activityAdvanced ? false : input.alerted;
  const shouldAlert = !prevAlerted && elapsedMs >= thresholdMs;
  return {
    unwatchedIdleSinceMs: baseMs,
    alerted: prevAlerted || shouldAlert,
    shouldAlert,
    elapsedMs,
  };
}

export interface AnomalySample {
  ts: number;
  summary: string;
  landblockId?: string | null;
}

/** Empirical vital dips and survival-reflex usage across a session digest window. */
export interface ResourcePressureSummary {
  /** Lowest observed HP percentage (`0..100`) in the window, or `null` when unavailable. */
  minHpPct: number | null;
  /** Lowest observed Mana percentage (`0..100`) in the window, or `null` when unavailable. */
  minManaPct: number | null;
  /** Count of survival reflex `heal` beats in the window. */
  reflexHeals: number;
  /** Count of survival reflex `mana` beats in the window. */
  reflexMana: number;
  /** Count of survival reflex `stamina` beats in the window. */
  reflexStamina: number;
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
    /** Aggregated combat outcome counters and rates (evades, resists, fizzles, env hits, zero-outcome casts). */
    combatOutcomes: CombatOutcomesSummary;
    /** Empirical HP/MP dips and survival-reflex consumption counts for skill-credit grounding. */
    resourcePressure: ResourcePressureSummary;
  };
  anomalies: {
    counts: Record<string, number>;
    repros: Record<string, AnomalySample[]>;
  };
  shouldTriggerSre: boolean;
  sreReasons: string[];
}

/**
 * Return true for expected AC game-rule inventory save rejections that do not indicate a
 * harness or API bug (attuned drop blocks, quest-item pickup cooldowns/limits, wrong-item NPC
 * turn-ins).
 */
function isExpectedInventoryRejection(message: string): boolean {
  return /attuned item|solved this quest too (?:recently|many times)|too busy to accept gifts|doesn't know what to do with that/i.test(
    message,
  );
}

/**
 * Return true for ACE system dialogs indicating a container/backpack pickup failed due to full
 * bags (emitted immediately before a bare `Inventory save failed for 0x...` wire notice).
 */
function isExpectedContainerRejectionDialog(message: string): boolean {
  return /^unable to put .+ into container\.?$/i.test(message.trim());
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
  let minHpPct: number | null = null;
  let minManaPct: number | null = null;
  let reflexHeals = 0;
  let reflexMana = 0;
  let reflexStamina = 0;
  const noteMinPct = (cur: number | null, raw: unknown): number | null => {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 100) return cur;
    return cur === null || raw < cur ? Number(raw.toFixed(1)) : cur;
  };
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
  let lastExpectedInvDialogTs: number | null = null;
  let combatTaskActive = false;
  let lastCombatPressureTs: number | null = null;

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

    if (kind === "combat-outcomes") {
      minHpPct = noteMinPct(minHpPct, ev.minHpPct);
      minManaPct = noteMinPct(minManaPct, ev.minManaPct);
      continue;
    }

    if (kind === "task-start") {
      // Any new task auto-replaces the prior worker (no `task-finish` is emitted for the replaced task).
      combatTaskActive = ev.task === "combat";
      continue;
    }

    if (kind === "task-finish" && ev.task === "combat") {
      combatTaskActive = false;
      continue;
    }

    if (kind === "task-finish" && ev.task === "travel") {
      const timing =
        data?.timing && typeof data.timing === "object"
          ? (data.timing as Record<string, unknown>)
          : null;
      const combatMs =
        typeof timing?.combatMs === "number" &&
        Number.isFinite(timing.combatMs) &&
        timing.combatMs > 0
          ? timing.combatMs
          : 0;
      const ms =
        typeof timing?.totalMs === "number" && Number.isFinite(timing.totalMs) && timing.totalMs > 0
          ? Math.max(0, timing.totalMs - combatMs)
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
        const navigationDetail = details?.navigationDetail as
          | { inVoid?: unknown; unavailableOwner?: unknown }
          | undefined;
        const navFallback = details?.outcome === "timed-out" ? "timed-out" : "nav-stuck";
        const navReason = classifyNavigationFailureReason(
          stuckDetail,
          navigationDetail,
          navFallback,
        );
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
          if (
            !isExpectedInventoryRejection(msg) &&
            !(
              lastExpectedInvDialogTs !== null &&
              ts - lastExpectedInvDialogTs <= INVENTORY_REJECTION_CORRELATION_MS
            )
          ) {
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
        combatTaskActive = false;
        recordAnomaly(counts, repros, "task-failed", { ts, summary, landblockId });
      } else if (category === "brain-stall") {
        recordAnomaly(counts, repros, "brain-stall", { ts, summary, landblockId });
      } else if (category === "low-hp") {
        const hp = details?.health;
        const hpMax = details?.healthMax;
        if (
          typeof hp === "number" &&
          typeof hpMax === "number" &&
          Number.isFinite(hp) &&
          Number.isFinite(hpMax) &&
          hpMax > 0
        ) {
          minHpPct = noteMinPct(minHpPct, (hp / hpMax) * 100);
        }
      }
      continue;
    }

    if (kind === "command-result") {
      if (ev.caller === "cli" && ev.commandKind === "recall") {
        const recentPressure =
          lastCombatPressureTs !== null && ts - lastCombatPressureTs <= RECALL_UNDER_FIRE_WINDOW_MS;
        if (combatTaskActive || recentPressure) {
          const cmdObj =
            ev.command && typeof ev.command === "object"
              ? (ev.command as { destination?: unknown })
              : null;
          const dest = typeof cmdObj?.destination === "string" ? cmdObj.destination : "client";
          recordAnomaly(counts, repros, "recall-under-fire", {
            ts,
            summary: `Client ${dest} recall (~15s root) used during active combat/flee — prefer Item Enchantment recall spells or a Portal Gem`,
            landblockId,
          });
        }
        continue;
      }
      if (ev.caller === "cli" && ev.commandKind === "steer") {
        const outcome =
          ev.outcome && typeof ev.outcome === "object"
            ? (ev.outcome as {
                kind?: unknown;
                outcome?: unknown;
                stuckDetail?: { reason?: unknown } | null;
                navigationDetail?: { inVoid?: unknown; unavailableOwner?: unknown } | null;
              })
            : null;
        if (
          outcome?.kind === "navigation" &&
          (outcome.outcome === "stuck" || outcome.outcome === "timed-out")
        ) {
          const cliFallback = outcome.outcome === "timed-out" ? "timed-out" : "nav-stuck";
          const cliReason = classifyNavigationFailureReason(
            outcome.stuckDetail,
            outcome.navigationDetail,
            cliFallback,
          );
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
      } else if (channel === "system" && isExpectedContainerRejectionDialog(message)) {
        lastExpectedInvDialogTs = ts;
        for (let i = pendingInventoryFailures.length - 1; i >= 0; i--) {
          const p = pendingInventoryFailures[i];
          if (p && ts - p.ts <= INVENTORY_REJECTION_CORRELATION_MS) {
            pendingInventoryFailures.splice(i, 1);
          }
        }
      }
      continue;
    }

    if (kind === "task-beat") {
      const cat = typeof ev.category === "string" ? ev.category : "";
      if (cat === "reflex") {
        lastReflexBeatTs = ts;
        minHpPct = noteMinPct(minHpPct, data?.hpPct);
        minManaPct = noteMinPct(minManaPct, data?.manaPct);
        if (data?.reason === "heal") reflexHeals++;
        else if (data?.reason === "mana") reflexMana++;
        else if (data?.reason === "stamina") reflexStamina++;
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
        lastCombatPressureTs = ts;
      } else if (summary.startsWith("Disengaging (")) {
        activeTargetGuid = null;
        lastCombatPressureTs = ts;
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
  const combatOutcomes = summarizeCombatOutcomes(
    events.filter((ev) => (typeof ev.ts === "number" ? ev.ts : 0) >= sinceTs),
  );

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
  if ((counts["summon-spawn-failed"] ?? 0) >= SRE_SUMMON_SPAWN_FAIL_THRESHOLD) {
    sreReasons.push(`${counts["summon-spawn-failed"]}x summon-spawn-failed`);
  }
  for (const [key, count] of Object.entries(counts)) {
    if (
      key === "task-failed" ||
      key === "brain-stall" ||
      key === "combat-stall-reengage" ||
      key === "target-thrashing" ||
      key === "task-escalated" ||
      key === "cli-steer-stuck" ||
      key === "summon-spawn-failed"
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
      combatOutcomes,
      resourcePressure: {
        minHpPct,
        minManaPct,
        reflexHeals,
        reflexMana,
        reflexStamina,
      },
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
