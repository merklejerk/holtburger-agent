import { formatCombatOutcomesCompact } from "./combat-outcomes.js";
import { isSummonRejectNotice } from "./loadout.js";

/** Default maximum chronological playback lines produced by `buildSessionTimeline`. */
export const MAX_TIMELINE_LINES = 60;
/** Gap (ms) between consecutive session events rendered explicitly as an `idle-gap` timeline line. */
export const TIMELINE_IDLE_GAP_MS = 45_000;

interface TimelineEntry {
  ts: number;
  priority: "high" | "normal";
  text: string;
  isCombatOutcome?: boolean;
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
  let activeTask = false;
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
      if (!activeTask && prevRelevantTs !== null && ts - prevRelevantTs >= TIMELINE_IDLE_GAP_MS) {
        flushCliBurst();
        entries.push({
          ts: prevRelevantTs + 1,
          priority: "high",
          text: `idle-gap: ${Math.round((ts - prevRelevantTs) / 1000)}s with no logged activity`,
        });
      }
      prevRelevantTs = ts;
    }
    if (kind === "task-start") {
      activeTask = true;
    } else if (kind === "task-finish" || (kind === "struggle" && ev.category === "task-failed")) {
      activeTask = false;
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

    if (kind === "combat-outcomes") {
      const evadedOut = typeof ev.evadedOut === "number" ? ev.evadedOut : 0;
      const evadedIn = typeof ev.evadedIn === "number" ? ev.evadedIn : 0;
      const resistedOut = typeof ev.resistedOut === "number" ? ev.resistedOut : 0;
      const resistedIn = typeof ev.resistedIn === "number" ? ev.resistedIn : 0;
      const fizzled = typeof ev.fizzled === "number" ? ev.fizzled : 0;
      const envHit = typeof ev.envHit === "number" ? ev.envHit : 0;
      const landedOut = typeof ev.landedOut === "number" ? ev.landedOut : 0;
      const landedIn = typeof ev.landedIn === "number" ? ev.landedIn : 0;
      const zeroOutcomeCasts = typeof ev.zeroOutcomeCasts === "number" ? ev.zeroOutcomeCasts : 0;
      const formatted = formatCombatOutcomesCompact({
        evadedOut,
        evadedIn,
        resistedOut,
        resistedIn,
        fizzled,
        envHit,
        landedOut,
        landedIn,
        zeroOutcomeCasts,
        ...(typeof ev.airborneZeroOutcome === "number"
          ? { airborneZeroOutcome: ev.airborneZeroOutcome }
          : {}),
        ...(typeof ev.lastCombatMode === "string" ? { lastCombatMode: ev.lastCombatMode } : {}),
        ...(typeof ev.lastBurden === "number" ? { lastBurden: ev.lastBurden } : {}),
      });
      if (formatted) {
        flushCliBurst();
        entries.push({
          ts,
          priority: envHit > 0 || zeroOutcomeCasts > 0 || fizzled >= 3 ? "high" : "normal",
          text: formatted,
          isCombatOutcome: true,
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
    // Always preserve the latest combat-outcomes line, then high-priority lines (newest first),
    // then fill remaining slots with normal lines anchored at both start and end of the window.
    const highIndices = new Set<number>();
    let latestOutcomeIdx: number | null = null;
    for (let i = 0; i < entries.length; i++) {
      if (entries[i]?.priority === "high") highIndices.add(i);
      if (entries[i]?.isCombatOutcome) latestOutcomeIdx = i;
    }
    const keptIndices = new Set<number>();
    const maxBudget = Math.max(1, limit - 1); // reserve 1 line for omission marker
    if (latestOutcomeIdx !== null) {
      keptIndices.add(latestOutcomeIdx);
    }
    const highList = [...highIndices].filter((idx) => !keptIndices.has(idx));
    const highRemaining = maxBudget - keptIndices.size;
    if (highRemaining > 0) {
      for (const idx of highList.slice(-highRemaining)) {
        keptIndices.add(idx);
      }
    }
    const remaining = maxBudget - keptIndices.size;
    if (remaining > 0) {
      const normalIndices: number[] = [];
      for (let i = 0; i < entries.length; i++) {
        if (!keptIndices.has(i)) normalIndices.push(i);
      }
      if (normalIndices.length <= remaining) {
        for (const idx of normalIndices) keptIndices.add(idx);
      } else if (remaining === 1) {
        const last = normalIndices[normalIndices.length - 1];
        if (last !== undefined) keptIndices.add(last);
      } else {
        for (let k = 0; k < remaining; k++) {
          const picked =
            normalIndices[Math.round((k * (normalIndices.length - 1)) / (remaining - 1))];
          if (picked !== undefined) keptIndices.add(picked);
        }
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
