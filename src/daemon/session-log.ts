import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  CompactSelfSummary,
  LiveApiSchemas,
  PauseReason,
  TaskBeatCategory,
} from "../protocol/types.js";
import { DEATH_DEDUPE_MS } from "../sdk/audit-session.js";
import {
  COMBAT_OUTCOME_DEDUPE_MS,
  COMBAT_OUTCOMES_FLUSH_INTERVAL_MS,
  type CombatOutcomeCounters,
  type CombatOutcomeEventPayload,
  type CombatOutcomeFlushReason,
  classifyCombatChatMessage,
  createEmptyCombatOutcomeCounters,
  hasAnyCombatOutcome,
  isSpellFizzleErrorNotice,
  MAX_OUTCOME_TARGET_ENTRIES,
  TARGETED_CAST_MATCH_WINDOW_MS,
  topTargetCounts,
  ZERO_OUTCOME_CAST_WINDOW_MS,
} from "../sdk/combat-outcomes.js";
import {
  classifyNavigationFailureReason,
  formatNavigationStallDetail,
} from "../sdk/nav-primitives.js";
import { formatHexId, landblockBlock } from "../sdk/spatial.js";

/** Allowed categories for behind-the-scenes Brain notes logged to the session timeline. */
export const BRAIN_NOTE_KINDS = ["hypothesis", "diagnosis", "pivot", "commentary"] as const;

/** Category of behind-the-scenes Brain note logged to the session timeline. */
export type BrainNoteKind = (typeof BRAIN_NOTE_KINDS)[number];

/** Origin of a launched task worker (`cli` = Brain/player command, `standby-defense` = daemon reflex). */
export type TaskStartOrigin = "cli" | "standby-defense";

/** Type guard verifying a user-supplied note kind against `BRAIN_NOTE_KINDS`. */
export function isBrainNoteKind(value: unknown): value is BrainNoteKind {
  return typeof value === "string" && (BRAIN_NOTE_KINDS as readonly string[]).includes(value);
}

/** Category of in-game or Brain struggle beat captured for post-production storytelling. */
export type StruggleCategory =
  | "nav"
  | "jump"
  | "combat"
  | "low-hp"
  | "death"
  | "error-notice"
  | "task-escalated"
  | "task-failed"
  | "user-takeover"
  | "brain-stall";

/** Compact line-level diff summary recorded when a task file changes between runs. */
export interface CompactFileDiff {
  added: number;
  removed: number;
  excerpt: string;
}

/** Shared timestamp envelope on every `session.jsonl` entry (syncs directly to OBS/SRT timecodes). */
interface SessionEventBase {
  /** Wall-clock UTC epoch milliseconds (joins cleanly with agent `transcript.jsonl`). */
  ts: number;
  /** Milliseconds elapsed since recording/session start (`0` at `session-start`). */
  tMs: number;
}

/** Structured narrative, struggle, and Brain-activity event written to `session.jsonl`. */
export type SessionEvent =
  | (SessionEventBase & {
      kind: "session-start";
      slateId: string;
      label: string;
      explicit: boolean;
      characterName: string | null;
      keyframes: boolean;
    })
  | (SessionEventBase & {
      kind: "session-end";
      slateId: string;
      label: string;
      eventCount: number;
      struggleCount: number;
    })
  | (SessionEventBase & {
      kind: "marker";
      label: string;
      note?: string;
      framePath?: string;
    })
  | (SessionEventBase & {
      kind: "user-prompt";
      channel: "local" | "fellowship";
      speaker?: string;
      text: string;
    })
  | (SessionEventBase & {
      kind: "bot-say";
      channel: string;
      message: string;
    })
  | (SessionEventBase & {
      kind: "dialog";
      channel: string;
      speaker?: string | null;
      message: string;
      isRareDrop?: boolean;
      /** True for routine equipment-mana or buff-refresh chatter so compilers can separate it from NPC/quest dialog. */
      ambient?: boolean;
    })
  | (SessionEventBase & {
      kind: "progression";
      category: "xp" | "level-up" | "luminance" | "skill";
      message: string;
    })
  | (SessionEventBase & {
      kind: "location";
      reason: "lifecycle" | "teleport" | "landblock" | "elevation";
      lifecycle?: string;
      landblockId?: string | null;
      outdoorCoords?: string | null;
      deltaZ?: number;
    })
  | (SessionEventBase & {
      kind: "combat-beat";
      beat: "kill" | "crit" | "heavy-hit";
      message: string;
    })
  | (SessionEventBase & { kind: "combat-outcomes" } & CombatOutcomeEventPayload)
  | (SessionEventBase & {
      kind: "task-beat";
      task: string;
      category: TaskBeatCategory;
      summary: string;
      data?: Record<string, unknown>;
    })
  | (SessionEventBase & {
      kind: "cli-action";
      action: string;
      summary: string;
      details?: Record<string, unknown>;
    })
  | (SessionEventBase & {
      kind: "command-result";
      caller: "cli" | "worker" | "unknown";
      commandKind: string;
      status: number;
      command?: Record<string, unknown>;
      outcome?: unknown;
      error?: string | null;
      accepted?: boolean;
      timedOut?: boolean;
    })
  | (SessionEventBase & {
      kind: "struggle";
      category: StruggleCategory;
      summary: string;
      details?: Record<string, unknown>;
    })
  | (SessionEventBase & {
      kind: "brain-wake";
      trigger: string;
      summary: string;
      details?: Record<string, unknown>;
    })
  | (SessionEventBase & {
      kind: "brain-note";
      noteKind: BrainNoteKind;
      text: string;
    })
  | (SessionEventBase & {
      kind: "brain-code-edit";
      task: string;
      filePath: string;
      added: number;
      removed: number;
      diffExcerpt: string;
    })
  | (SessionEventBase & {
      kind: "task-start";
      task: string;
      filePath: string;
      args: Record<string, string | boolean>;
      origin?: TaskStartOrigin;
    })
  | (SessionEventBase & {
      kind: "task-finish";
      task: string;
      summary: string;
      data?: Record<string, unknown>;
    })
  | (SessionEventBase & {
      kind: "pause-changed";
      action: "paused" | "resumed";
      reasons: PauseReason[];
      task: string | null;
    });

/** Current recorder metadata returned by `GET /daemon/record` and `./bot record status`. */
export interface SessionRecordStatus {
  /** `true` when explicitly started via `./bot record start`; `false` for default auto logging. */
  explicit: boolean;
  /** Short frame-sync identifier flashed in the visual recording slate (`REC-XXXX` or `AUTO-XXXX`). */
  slateId: string;
  label: string;
  filePath: string;
  startedAt: number;
  elapsedMs: number;
  eventCount: number;
  struggleCount: number;
  keyframes: boolean;
}

/** Options for constructing a `SessionRecorder`. */
export interface SessionRecorderOptions {
  rootDir: string;
  apiUrl?: string;
  characterName?: () => string | null;
  /** Returns false on clients without `h3d.hud` screenshot support (skips `/v1/screenshot` fetches). */
  canCaptureScreenshots?: () => boolean;
  now?: () => number;
  /** Minimum interval between milestone screenshot captures in milliseconds (default `3_000`). */
  keyframeCooldownMs?: number;
}

/** Sanitize a free-form session label into a safe filename slug. */
export function slugifyLabel(label: string): string {
  const cleaned = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "session";
}

/**
 * Compute a compact multi-hunk line diff between two versions of a file using unique-line
 * anchors so editing two distant regions of a large file reports only the changed hunks.
 * Returns `null` when the contents are identical.
 */
export function computeCompactFileDiff(
  before: string,
  after: string,
  maxExcerptLines = 36,
): CompactFileDiff | null {
  if (before === after) return null;
  const oldLines = before.split(/\r?\n/);
  const newLines = after.split(/\r?\n/);

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix++;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd--;
    newEnd--;
  }

  // Split large multi-region edits along unique identical anchor lines inside the changed span.
  const oldCount = new Map<string, number>();
  const newCount = new Map<string, number>();
  const newIndex = new Map<string, number>();
  for (let i = prefix; i <= oldEnd; i++) {
    const line = oldLines[i] ?? "";
    oldCount.set(line, (oldCount.get(line) ?? 0) + 1);
  }
  for (let j = prefix; j <= newEnd; j++) {
    const line = newLines[j] ?? "";
    newCount.set(line, (newCount.get(line) ?? 0) + 1);
    newIndex.set(line, j);
  }

  const anchors: Array<{ oi: number; nj: number }> = [];
  let lastNj = prefix - 1;
  for (let oi = prefix; oi <= oldEnd; oi++) {
    const line = oldLines[oi] ?? "";
    if (oldCount.get(line) === 1 && newCount.get(line) === 1) {
      const nj = newIndex.get(line);
      if (nj !== undefined && nj > lastNj) {
        anchors.push({ oi, nj });
        lastNj = nj;
      }
    }
  }
  anchors.push({ oi: oldEnd + 1, nj: newEnd + 1 });

  interface DiffHunk {
    oldStart: number;
    removed: string[];
    newStart: number;
    added: string[];
  }
  const hunks: DiffHunk[] = [];
  let curO = prefix;
  let curN = prefix;
  for (const anchor of anchors) {
    let oStart = curO;
    let nStart = curN;
    let oStop = anchor.oi - 1;
    let nStop = anchor.nj - 1;
    while (oStart <= oStop && nStart <= nStop && oldLines[oStart] === newLines[nStart]) {
      oStart++;
      nStart++;
    }
    while (oStop >= oStart && nStop >= nStart && oldLines[oStop] === newLines[nStop]) {
      oStop--;
      nStop--;
    }
    const removed = oStop >= oStart ? oldLines.slice(oStart, oStop + 1) : [];
    const added = nStop >= nStart ? newLines.slice(nStart, nStop + 1) : [];
    if (removed.length > 0 || added.length > 0) {
      hunks.push({ oldStart: oStart, removed, newStart: nStart, added });
    }
    curO = anchor.oi + 1;
    curN = anchor.nj + 1;
  }

  let totalAdded = 0;
  let totalRemoved = 0;
  for (const h of hunks) {
    totalAdded += h.added.length;
    totalRemoved += h.removed.length;
  }

  const excerptLines: string[] = [];
  const perHunkBudget = Math.max(6, Math.floor(maxExcerptLines / Math.max(1, hunks.length)));
  const halfBudget = Math.max(2, Math.floor((perHunkBudget - 1) / 2));
  for (const h of hunks) {
    if (excerptLines.length >= maxExcerptLines) {
      excerptLines.push(`... (${hunks.length} total hunks)`);
      break;
    }
    excerptLines.push(
      `@@ -${h.oldStart + 1},${h.removed.length} +${h.newStart + 1},${h.added.length} @@`,
    );
    for (const line of h.removed.slice(0, halfBudget)) {
      excerptLines.push(`-${line}`);
    }
    if (h.removed.length > halfBudget) {
      excerptLines.push(`... (${h.removed.length - halfBudget} more removed lines)`);
    }
    for (const line of h.added.slice(0, halfBudget)) {
      excerptLines.push(`+${line}`);
    }
    if (h.added.length > halfBudget) {
      excerptLines.push(`... (${h.added.length - halfBudget} more added lines)`);
    }
  }

  return {
    added: totalAdded,
    removed: totalRemoved,
    excerpt: excerptLines.join("\n"),
  };
}

/** Minimum fraction of max HP lost in a single hit/spell to emit a `combat-beat` (`heavy-hit`). */
const HEAVY_HIT_HP_FRACTION = 0.2;

/** Classify a server chat line as a progression milestone, or `null` if regular dialog. */
function classifyProgressionMessage(
  text: string,
): "xp" | "level-up" | "luminance" | "skill" | null {
  if (/^You (?:have reached|are now) level \d+/i.test(text)) return "level-up";
  if (/^You have earned .+ Luminance/i.test(text)) return "luminance";
  if (/^Your base .+ is now \d+/i.test(text)) return "skill";
  if (/^You have gained .+ experience/i.test(text) || /^You receive .+ experience/i.test(text)) {
    return "xp";
  }
  return null;
}

/** True for routine equipment-mana, spell-resist, or item-cantrip/buff-refresh chatter (never enemy debuffs/hits). */
function isAmbientChatterMessage(channel: string, text: string): boolean {
  if (channel !== "magic" && channel !== "system") return false;
  return (
    /^Your .+ is (low on|out of) Mana\.$/i.test(text) ||
    /^The spell .+ on .+ has expired\.$/i.test(text) ||
    /^You resist the spell cast by /i.test(text) ||
    / cast (?:Minor|Major|Epic|Legendary|Cantrip|.+ Self) .+ on you/i.test(text) ||
    / cast .+ on you, but it is surpassed/i.test(text)
  );
}

/**
 * Append-only narrative & struggle recorder owned by the bridge daemon.
 * Captures timecoded story beats, combat/nav/jump friction, Brain wakeups, and automatic
 * task-file diffs between retries into `.bot/sessions/<timestamp>-<label>.jsonl`.
 */
const BUFFBOT_TELL_TTL_MS = 3 * 60_000;
/** Duration (ms) after an inbound buffbot cast during which the stall watchdog treats the Brain as active. */
export const BUFFBOT_CAST_REFRESH_MS = 60_000;
const INBOUND_CAST_ON_YOU_RE = /^(.+?)\s+cast\s+.+\s+on you(?:,\s+refreshing\s+.+)?\.?$/i;

function extractOutboundPlayerTellTarget(command?: Record<string, unknown>): string | null {
  if (command?.kind !== "chat") return null;
  const action = command.action as Record<string, unknown> | undefined;
  if (action?.kind !== "tell") return null;
  const target = action.target as Record<string, unknown> | undefined;
  if (target?.kind !== "player" || typeof target.name !== "string") return null;
  const trimmed = target.name.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export class SessionRecorder {
  private readonly rootDir: string;
  private readonly sessionsDir: string;
  private readonly apiUrl: string | undefined;
  private readonly getCharacterName: () => string | null;
  private readonly canCaptureScreenshots: () => boolean;
  private readonly now: () => number;
  private readonly keyframeCooldownMs: number;

  private explicit = false;
  private slateId = "";
  private label = "auto";
  private filePath = "";
  private framesDir = "";
  private startedAt = 0;
  private eventCount = 0;
  private struggleCount = 0;
  private keyframes = false;
  private lastKeyframeAt = 0;

  private readonly fileSnapshots = new Map<string, string>();
  private lastLandblockBlock: number | null = null;
  private lastPositionZ: number | null = null;
  private inLowHpDip = false;
  private lastErrorKey = "";
  private lastErrorAt = 0;
  private lastDeathAt: number | null = null;
  private lastBrainActivityMs = 0;
  private lastInboundBuffAt = 0;
  private readonly recentTellTargets = new Map<string, number>();

  private outcomeCounters: CombatOutcomeCounters = createEmptyCombatOutcomeCounters();
  private outcomeAirborneZero = 0;
  private outcomeResistedTargets = new Map<string, number>();
  private outcomeEvadedTargets = new Map<string, number>();
  private outcomeLastCombatMode: string | null = null;
  private outcomeLastBurden: number | null = null;
  private outcomeMinHpPct: number | null = null;
  private outcomeMinManaPct: number | null = null;
  private lastOutcomeFlushAt = 0;
  private lastTargetedSpellCastAt: number | null = null;
  private pendingOffensiveCasts: Array<{ ts: number; airborne: boolean }> = [];
  private lastResistOutAt = 0;
  private lastResistInAt = 0;
  private lastSpellHitOutAt = 0;
  private lastSpellHitInAt = 0;
  private lastFizzleAt = 0;

  /** Latest timestamp (epoch ms) of a Brain-driven action (CLI command, task launch/finish/fail, note, or local say). */
  getLastBrainActivityAt(): number {
    return this.lastBrainActivityMs;
  }

  /** Latest timestamp (epoch ms) of an inbound magic cast from a player recently messaged via CLI tell (e.g. buffbot). */
  getLastInboundBuffAt(): number {
    return this.lastInboundBuffAt;
  }

  constructor(options: SessionRecorderOptions) {
    this.rootDir = options.rootDir;
    this.sessionsDir = path.join(options.rootDir, ".bot", "sessions");
    this.apiUrl = options.apiUrl;
    this.getCharacterName = options.characterName ?? (() => null);
    this.canCaptureScreenshots = options.canCaptureScreenshots ?? (() => true);
    this.now = options.now ?? (() => Date.now());
    this.keyframeCooldownMs = options.keyframeCooldownMs ?? 3_000;
    this.openSessionFile("auto", false, false);
  }

  private openSessionFile(label: string, explicit: boolean, keyframes: boolean): void {
    const ts = this.now();
    const iso = new Date(ts).toISOString().replace(/[:.]/g, "-").replace(/Z$/, "");
    const charName = this.getCharacterName();
    const charSlug = charName ? `-${slugifyLabel(charName)}` : "";
    const baseName = `${iso}-${slugifyLabel(label)}${charSlug}`;

    fs.mkdirSync(this.sessionsDir, { recursive: true });
    this.label = label;
    this.explicit = explicit;
    this.slateId = `${explicit ? "REC" : "AUTO"}-${(ts & 0xffff).toString(16).toUpperCase().padStart(4, "0")}`;
    this.keyframes = keyframes;
    this.startedAt = ts;
    this.eventCount = 0;
    this.struggleCount = 0;
    this.resetCombatOutcomeAccumulators();
    this.filePath = path.join(this.sessionsDir, `${baseName}.jsonl`);
    this.framesDir = path.join(this.sessionsDir, `${baseName}-frames`);

    // Baseline any pre-existing dirty workspace files so only edits made during this session diff.
    for (const dirtyPath of this.listModifiedWorkspaceFiles()) {
      if (!this.fileSnapshots.has(dirtyPath)) {
        try {
          this.fileSnapshots.set(dirtyPath, fs.readFileSync(dirtyPath, "utf8"));
        } catch {
          // Ignore deleted or unreadable working-tree entries.
        }
      }
    }

    this.append({
      ts,
      tMs: 0,
      kind: "session-start",
      slateId: this.slateId,
      label,
      explicit,
      characterName: this.getCharacterName(),
      keyframes,
    });
  }

  private stamp(): SessionEventBase {
    const ts = this.now();
    return { ts, tMs: Math.max(0, ts - this.startedAt) };
  }

  private append(event: SessionEvent): SessionEvent {
    if (
      event.kind === "brain-note" ||
      event.kind === "bot-say" ||
      event.kind === "cli-action" ||
      event.kind === "user-prompt" ||
      event.kind === "task-start" ||
      event.kind === "task-finish" ||
      (event.kind === "command-result" && event.caller === "cli") ||
      (event.kind === "struggle" && event.category === "task-failed")
    ) {
      this.lastBrainActivityMs = Math.max(this.lastBrainActivityMs, event.ts);
    }
    try {
      fs.appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, "utf8");
      this.eventCount += 1;
      if (event.kind === "struggle") {
        this.struggleCount += 1;
      }
    } catch {
      // Session logging is best-effort and must never interrupt gameplay control.
    }
    return event;
  }

  private async captureKeyframe(tag: string, tMs: number): Promise<string | undefined> {
    if (!this.keyframes || !this.apiUrl || !this.canCaptureScreenshots()) return undefined;
    const ts = this.now();
    if (ts - this.lastKeyframeAt < this.keyframeCooldownMs) return undefined;
    this.lastKeyframeAt = ts;

    try {
      const res = await fetch(`${this.apiUrl.replace(/\/+$/, "")}/v1/screenshot`, {
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) return undefined;
      const view = (await res.json()) as { contentType?: string; dataBase64?: string };
      if (typeof view.dataBase64 !== "string" || view.dataBase64.length === 0) {
        return undefined;
      }
      const bytes = Buffer.from(view.dataBase64, "base64");
      const ext = view.contentType === "image/png" ? "png" : "jpg";
      fs.mkdirSync(this.framesDir, { recursive: true });
      const fileName = `${String(tMs).padStart(8, "0")}-${slugifyLabel(tag)}.${ext}`;
      const fullPath = path.join(this.framesDir, fileName);
      fs.writeFileSync(fullPath, bytes);
      return path.relative(this.sessionsDir, fullPath);
    } catch {
      return undefined;
    }
  }

  getStatus(): SessionRecordStatus {
    return {
      explicit: this.explicit,
      slateId: this.slateId,
      label: this.label,
      filePath: this.filePath,
      startedAt: this.startedAt,
      elapsedMs: Math.max(0, this.now() - this.startedAt),
      eventCount: this.eventCount,
      struggleCount: this.struggleCount,
      keyframes: this.keyframes,
    };
  }

  private scheduleKeyframe(tag: string, markerLabel: string, tMs: number): void {
    if (!this.keyframes) return;
    void this.captureKeyframe(tag, tMs).then((framePath) => {
      if (framePath) {
        this.append({ ...this.stamp(), kind: "marker", label: markerLabel, framePath });
      }
    });
  }

  startRecording(opts?: { label?: string; keyframes?: boolean }): SessionRecordStatus {
    this.finalizeCurrentSession();
    const label = opts?.label?.trim() || "recording";
    this.openSessionFile(label, true, opts?.keyframes === true);
    return this.getStatus();
  }

  stopRecording(): SessionRecordStatus {
    const ended = this.getStatus();
    this.finalizeCurrentSession();
    this.openSessionFile("auto", false, false);
    return ended;
  }

  finalizeCurrentSession(): void {
    if (!this.filePath) return;
    this.flushCombatOutcomes("shutdown");
    this.flushCodeEdits("session-end");
    this.append({
      ...this.stamp(),
      kind: "session-end",
      slateId: this.slateId,
      label: this.label,
      eventCount: this.eventCount,
      struggleCount: this.struggleCount,
    });
  }

  /** Clear per-character transient trackers on logout or character switch. */
  resetCharacterTrackers(): void {
    this.resetCombatOutcomeAccumulators();
    this.lastLandblockBlock = null;
    this.lastPositionZ = null;
    this.inLowHpDip = false;
    this.lastDeathAt = null;
    this.lastInboundBuffAt = 0;
    this.recentTellTargets.clear();
  }

  private resetCombatOutcomeAccumulators(): void {
    this.outcomeCounters = createEmptyCombatOutcomeCounters();
    this.outcomeAirborneZero = 0;
    this.outcomeResistedTargets.clear();
    this.outcomeEvadedTargets.clear();
    this.outcomeLastCombatMode = null;
    this.outcomeLastBurden = null;
    this.outcomeMinHpPct = null;
    this.outcomeMinManaPct = null;
    this.lastOutcomeFlushAt = 0;
    this.lastTargetedSpellCastAt = null;
    this.pendingOffensiveCasts = [];
    this.lastResistOutAt = 0;
    this.lastResistInAt = 0;
    this.lastSpellHitOutAt = 0;
    this.lastSpellHitInAt = 0;
    this.lastFizzleAt = 0;
  }

  private noteOutcomeContext(self: CompactSelfSummary | null, ts: number): void {
    if (this.lastOutcomeFlushAt === 0) {
      this.lastOutcomeFlushAt = ts;
    }
    if (!self) return;
    this.outcomeLastCombatMode = self.combatMode;
    if (typeof self.burden === "number" && Number.isFinite(self.burden)) {
      this.outcomeLastBurden = self.burden;
    }
  }

  private recordFizzleOutcome(self: CompactSelfSummary | null, nowMs: number): boolean {
    if (nowMs - this.lastFizzleAt <= COMBAT_OUTCOME_DEDUPE_MS) return false;
    this.lastFizzleAt = nowMs;
    this.noteOutcomeContext(self, nowMs);
    this.outcomeCounters.fizzled += 1;
    this.resolvePendingOffensiveCast();
    return true;
  }

  private incrementTargetMap(map: Map<string, number>, rawName: string): void {
    const clean = rawName.trim();
    if (!clean) return;
    if (!map.has(clean) && map.size >= MAX_OUTCOME_TARGET_ENTRIES * 2) return;
    map.set(clean, (map.get(clean) ?? 0) + 1);
  }

  private resolvePendingOffensiveCast(): void {
    if (this.pendingOffensiveCasts.length > 0) {
      this.pendingOffensiveCasts.shift();
    }
  }

  private expirePendingOffensiveCasts(nowMs: number): void {
    while (this.pendingOffensiveCasts.length > 0) {
      const head = this.pendingOffensiveCasts[0];
      if (!head || nowMs - head.ts < ZERO_OUTCOME_CAST_WINDOW_MS) break;
      this.pendingOffensiveCasts.shift();
      this.outcomeCounters.zeroOutcomeCasts += 1;
      if (head.airborne) {
        this.outcomeAirborneZero += 1;
      }
      if (this.lastOutcomeFlushAt === 0) {
        this.lastOutcomeFlushAt = nowMs;
      }
    }
  }

  private topTargetRecord(map: Map<string, number>): Record<string, number> | undefined {
    if (map.size === 0) return undefined;
    return topTargetCounts(Object.fromEntries(map.entries()));
  }

  /** Flush aggregated combat-outcome counters into `session.jsonl` when non-empty. */
  flushCombatOutcomes(reason: CombatOutcomeFlushReason): SessionEvent | null {
    const nowMs = this.now();
    this.expirePendingOffensiveCasts(nowMs);
    if (!hasAnyCombatOutcome(this.outcomeCounters)) {
      // Prevent vital dips sampled during non-combat tasks (e.g. `buff` mana drain) from
      // leaking into the next combat task's `combat-outcomes` summary.
      if (reason === "task-finish" || reason === "task-fail" || reason === "shutdown") {
        this.outcomeLastCombatMode = null;
        this.outcomeLastBurden = null;
        this.outcomeMinHpPct = null;
        this.outcomeMinManaPct = null;
      }
      return null;
    }
    const resistedTargets = this.topTargetRecord(this.outcomeResistedTargets);
    const evadedTargets = this.topTargetRecord(this.outcomeEvadedTargets);
    const event = this.append({
      ...this.stamp(),
      kind: "combat-outcomes",
      reason,
      ...this.outcomeCounters,
      ...(this.outcomeAirborneZero > 0 ? { airborneZeroOutcome: this.outcomeAirborneZero } : {}),
      ...(resistedTargets ? { resistedTargets } : {}),
      ...(evadedTargets ? { evadedTargets } : {}),
      ...(this.outcomeLastCombatMode ? { lastCombatMode: this.outcomeLastCombatMode } : {}),
      ...(this.outcomeLastBurden !== null ? { lastBurden: this.outcomeLastBurden } : {}),
      ...(this.outcomeMinHpPct !== null ? { minHpPct: this.outcomeMinHpPct } : {}),
      ...(this.outcomeMinManaPct !== null ? { minManaPct: this.outcomeMinManaPct } : {}),
    });
    this.outcomeCounters = createEmptyCombatOutcomeCounters();
    this.outcomeAirborneZero = 0;
    this.outcomeResistedTargets.clear();
    this.outcomeEvadedTargets.clear();
    this.outcomeLastCombatMode = null;
    this.outcomeLastBurden = null;
    this.outcomeMinHpPct = null;
    this.outcomeMinManaPct = null;
    this.lastOutcomeFlushAt = nowMs;
    return event;
  }

  async mark(label: string, note?: string): Promise<SessionEvent> {
    const base = this.stamp();
    const framePath = await this.captureKeyframe(`mark-${label}`, base.tMs);
    return this.append({
      ...base,
      kind: "marker",
      label,
      ...(note ? { note } : {}),
      ...(framePath ? { framePath } : {}),
    });
  }

  recordNote(noteKind: BrainNoteKind, text: string): SessionEvent {
    return this.append({
      ...this.stamp(),
      kind: "brain-note",
      noteKind,
      text,
    });
  }

  recordUserPrompt(channel: "local" | "fellowship", text: string, speaker?: string): SessionEvent {
    return this.append({
      ...this.stamp(),
      kind: "user-prompt",
      channel,
      ...(speaker ? { speaker } : {}),
      text,
    });
  }

  recordBotSay(channel: string, message: string): SessionEvent {
    return this.append({
      ...this.stamp(),
      kind: "bot-say",
      channel,
      message,
    });
  }

  recordBrainWake(
    trigger: string,
    summary: string,
    details?: Record<string, unknown>,
  ): SessionEvent {
    return this.append({
      ...this.stamp(),
      kind: "brain-wake",
      trigger,
      summary,
      ...(details ? { details } : {}),
    });
  }

  recordTaskBeat(
    task: string,
    category: TaskBeatCategory,
    summary: string,
    data?: Record<string, unknown>,
  ): SessionEvent {
    return this.append({
      ...this.stamp(),
      kind: "task-beat",
      task,
      category,
      summary,
      ...(data !== undefined ? { data } : {}),
    });
  }

  recordCliAction(
    action: string,
    summary: string,
    details?: Record<string, unknown>,
  ): SessionEvent {
    return this.append({
      ...this.stamp(),
      kind: "cli-action",
      action,
      summary,
      ...(details !== undefined ? { details } : {}),
    });
  }

  recordCommandResult(entry: {
    caller: "cli" | "worker" | "unknown";
    commandKind: string;
    status: number;
    command?: Record<string, unknown>;
    outcome?: unknown;
    error?: string | null;
    accepted?: boolean;
    timedOut?: boolean;
  }): SessionEvent {
    if (entry.caller === "cli" && entry.status < 400) {
      const tellTarget = extractOutboundPlayerTellTarget(entry.command);
      if (tellTarget) {
        this.recentTellTargets.set(tellTarget, this.now() + BUFFBOT_TELL_TTL_MS);
      }
    }
    return this.append({
      ...this.stamp(),
      kind: "command-result",
      caller: entry.caller,
      commandKind: entry.commandKind,
      status: entry.status,
      ...(entry.command !== undefined ? { command: entry.command } : {}),
      ...(entry.outcome !== undefined ? { outcome: entry.outcome } : {}),
      ...(entry.error !== undefined ? { error: entry.error } : {}),
      ...(entry.accepted !== undefined ? { accepted: entry.accepted } : {}),
      ...(entry.timedOut !== undefined ? { timedOut: entry.timedOut } : {}),
    });
  }

  private readGitHeadContent(filePath: string): string | null {
    if (!fs.existsSync(path.join(this.rootDir, ".git"))) {
      return null;
    }
    const rel = path.relative(this.rootDir, filePath).split(path.sep).join("/");
    // Only tracked `src/` files exist in HEAD; `local-tasks/` is gitignored.
    if (!rel.startsWith("src/")) return null;
    try {
      return execFileSync("git", ["show", `HEAD:${rel}`], {
        cwd: this.rootDir,
        timeout: 400,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return null;
    }
  }

  private diffAndTrackFile(task: string, filePath: string): void {
    if (!fs.existsSync(filePath)) {
      this.fileSnapshots.delete(filePath);
      return;
    }
    try {
      const currentContent = fs.readFileSync(filePath, "utf8");
      const previousContent = this.fileSnapshots.get(filePath) ?? this.readGitHeadContent(filePath);
      this.fileSnapshots.set(filePath, currentContent);
      if (previousContent !== null) {
        const diff = computeCompactFileDiff(previousContent, currentContent);
        if (diff) {
          this.append({
            ...this.stamp(),
            kind: "brain-code-edit",
            task,
            filePath,
            added: diff.added,
            removed: diff.removed,
            diffExcerpt: diff.excerpt,
          });
        }
      }
    } catch {
      // Ignore unreadable/virtual task paths (e.g., unit test stubs).
    }
  }

  private listModifiedWorkspaceFiles(): string[] {
    if (!fs.existsSync(path.join(this.rootDir, ".git"))) {
      return [];
    }
    try {
      const out = execFileSync("git", ["status", "--porcelain", "--", "src", "local-tasks"], {
        cwd: this.rootDir,
        timeout: 400,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
      const files: string[] = [];
      for (const rawLine of out.split(/\r?\n/)) {
        if (rawLine.length < 4) continue;
        const rel = rawLine.slice(3).trim();
        if (!rel.endsWith(".ts")) continue;
        files.push(path.resolve(this.rootDir, rel));
      }
      return files.slice(0, 12);
    } catch {
      return [];
    }
  }

  /** Emit `brain-code-edit` diffs for tracked or modified workspace `.ts` files since last snapshot. */
  flushCodeEdits(contextLabel: string, extraPaths: readonly string[] = []): void {
    const trackedPaths = new Set<string>([
      ...this.fileSnapshots.keys(),
      ...extraPaths,
      ...this.listModifiedWorkspaceFiles(),
    ]);
    for (const candidate of trackedPaths) {
      this.diffAndTrackFile(contextLabel, candidate);
    }
  }

  /**
   * Record task launch and automatically emit `brain-code-edit` diffs for the launched task
   * file and any modified workspace `.ts` files under `src/` or `local-tasks/` since the previous run.
   */
  recordTaskStart(
    task: string,
    filePath: string,
    args: Record<string, string | boolean>,
    origin: TaskStartOrigin = "cli",
  ): SessionEvent {
    this.flushCodeEdits(task, [filePath]);

    return this.append({
      ...this.stamp(),
      kind: "task-start",
      task,
      filePath,
      args,
      origin,
    });
  }

  recordTaskFinish(task: string, summary: string, data?: Record<string, unknown>): SessionEvent {
    this.flushCombatOutcomes("task-finish");
    const base = this.stamp();
    this.scheduleKeyframe(`finish-${task}`, `frame:${task}`, base.tMs);
    return this.append({
      ...base,
      kind: "task-finish",
      task,
      summary,
      ...(data ? { data } : {}),
    });
  }

  recordTaskFail(task: string, error: string, lastCommand?: string | null): SessionEvent {
    this.flushCombatOutcomes("task-fail");
    return this.append({
      ...this.stamp(),
      kind: "struggle",
      category: "task-failed",
      summary: `${task} failed: ${error}`,
      details: {
        task,
        error,
        ...(lastCommand ? { lastCommand } : {}),
      },
    });
  }

  recordTaskEscalate(
    task: string,
    reason: string,
    details?: Record<string, unknown>,
  ): SessionEvent {
    const base = this.stamp();
    this.scheduleKeyframe(`escalate-${task}`, `frame:escalate:${task}`, base.tMs);
    return this.append({
      ...base,
      kind: "struggle",
      category: "task-escalated",
      summary: `${task} escalated: ${reason}`,
      details: { task, reason, ...(details ?? {}) },
    });
  }

  recordBrainStall(idleMs: number): SessionEvent {
    const secs = Math.round(idleMs / 1000);
    return this.append({
      ...this.stamp(),
      kind: "struggle",
      category: "brain-stall",
      summary: `Brain stall: no active task and no ./bot wait listener for ${secs}s`,
      details: { idleMs, idleSeconds: secs },
    });
  }

  recordPauseChange(
    action: "paused" | "resumed",
    reasons: PauseReason[],
    task: string | null,
  ): SessionEvent {
    if (action === "paused" && reasons.includes("user-takeover")) {
      this.append({
        ...this.stamp(),
        kind: "struggle",
        category: "user-takeover",
        summary: task ? `Player took over during ${task}` : "Player took manual control",
        details: { reasons, task },
      });
    }
    return this.append({
      ...this.stamp(),
      kind: "pause-changed",
      action,
      reasons,
      task,
    });
  }

  /** Inspect raw Live API WebSocket events and extract high-signal narrative & struggle beats. */
  recordLiveApiEvent(
    envelope: LiveApiSchemas["ApiEventEnvelope"],
    self: CompactSelfSummary | null,
    position?: LiveApiSchemas["WorldPosition"] | null,
    airborne?: boolean,
  ): void {
    const event = envelope.event;
    const nowMs = this.now();
    this.expirePendingOffensiveCasts(nowMs);
    const maybeFlushPeriodic = (): void => {
      if (
        this.lastOutcomeFlushAt > 0 &&
        hasAnyCombatOutcome(this.outcomeCounters) &&
        nowMs - this.lastOutcomeFlushAt >= COMBAT_OUTCOMES_FLUSH_INTERVAL_MS
      ) {
        this.flushCombatOutcomes("periodic");
      }
    };

    switch (event.kind) {
      case "chat": {
        const text = event.message.trim();
        if (!text) return;
        if (event.channel === "magic" && this.recentTellTargets.size > 0) {
          const castMatch = INBOUND_CAST_ON_YOU_RE.exec(text);
          if (castMatch?.[1]) {
            const casterKey = castMatch[1].trim().toLowerCase();
            const expiry = this.recentTellTargets.get(casterKey);
            if (expiry !== undefined) {
              if (nowMs <= expiry) {
                this.recentTellTargets.set(casterKey, nowMs + BUFFBOT_CAST_REFRESH_MS);
                this.lastInboundBuffAt = Math.max(this.lastInboundBuffAt, nowMs);
              } else {
                this.recentTellTargets.delete(casterKey);
              }
            }
          }
        }
        // Count combat outcomes BEFORE `isAmbientChatterMessage` so `resistedIn` is never dropped.
        const outcome = classifyCombatChatMessage(event.channel, text);
        if (outcome) {
          this.noteOutcomeContext(self, nowMs);
          if (outcome.kind === "env-hit") {
            this.outcomeCounters.envHit += 1;
            this.resolvePendingOffensiveCast();
          } else if (outcome.kind === "resist-out") {
            if (nowMs - this.lastResistOutAt > COMBAT_OUTCOME_DEDUPE_MS) {
              this.lastResistOutAt = nowMs;
              this.outcomeCounters.resistedOut += 1;
              this.incrementTargetMap(this.outcomeResistedTargets, outcome.targetName);
              this.resolvePendingOffensiveCast();
            }
          } else if (outcome.kind === "resist-in") {
            if (nowMs - this.lastResistInAt > COMBAT_OUTCOME_DEDUPE_MS) {
              this.lastResistInAt = nowMs;
              this.outcomeCounters.resistedIn += 1;
            }
          } else if (outcome.kind === "fizzle") {
            this.recordFizzleOutcome(self, nowMs);
          } else if (outcome.kind === "spell-hit-out") {
            if (nowMs - this.lastSpellHitOutAt > COMBAT_OUTCOME_DEDUPE_MS) {
              this.lastSpellHitOutAt = nowMs;
              this.outcomeCounters.landedOut += 1;
              this.resolvePendingOffensiveCast();
            }
          } else if (outcome.kind === "spell-hit-in") {
            if (nowMs - this.lastSpellHitInAt > COMBAT_OUTCOME_DEDUPE_MS) {
              this.lastSpellHitInAt = nowMs;
              this.outcomeCounters.landedIn += 1;
            }
          } else if (outcome.kind === "components-consumed") {
            if (
              this.lastTargetedSpellCastAt !== null &&
              nowMs - this.lastTargetedSpellCastAt <= TARGETED_CAST_MATCH_WINDOW_MS
            ) {
              this.pendingOffensiveCasts.push({ ts: nowMs, airborne: airborne === true });
              this.lastTargetedSpellCastAt = null;
            }
          }
          maybeFlushPeriodic();
        }
        const progCategory = classifyProgressionMessage(text);
        if (progCategory) {
          this.append({
            ...this.stamp(),
            kind: "progression",
            category: progCategory,
            message: text,
          });
          return;
        }
        const ambient = isAmbientChatterMessage(event.channel, text);
        this.append({
          ...this.stamp(),
          kind: "dialog",
          channel: event.channel,
          speaker: event.speaker?.name ?? null,
          message: text,
          ...(ambient ? { ambient: true } : {}),
        });
        if (!ambient && event.channel === "magic" && self && self.healthMax > 0) {
          const spellHit = /\byou for (\d+) points? with /i.exec(text);
          if (spellHit?.[1]) {
            const damage = Number.parseInt(spellHit[1], 10);
            const pct = damage / self.healthMax;
            if (pct >= HEAVY_HIT_HP_FRACTION) {
              this.append({
                ...this.stamp(),
                kind: "combat-beat",
                beat: "heavy-hit",
                message: `${text} (${Math.round(pct * 100)}% of max HP)`,
              });
            }
          }
        }
        return;
      }

      case "spell-cast-target-updated": {
        if (event.target != null && (!self || event.target >>> 0 !== self.guid >>> 0)) {
          this.lastTargetedSpellCastAt = nowMs;
        }
        maybeFlushPeriodic();
        return;
      }

      case "tell": {
        const text = event.message.trim();
        if (!text) return;
        this.append({
          ...this.stamp(),
          kind: "dialog",
          channel: "tell",
          speaker: event.speaker.name,
          message: text,
        });
        return;
      }

      case "channel-message": {
        const text = event.message.trim();
        if (!text) return;
        const selfName = self?.name ?? null;
        const isRareDrop = Boolean(
          selfName && text.toLowerCase().includes(`${selfName.toLowerCase()} has discovered`),
        );
        this.append({
          ...this.stamp(),
          kind: "dialog",
          channel: event.channel,
          speaker: event.speaker.name,
          message: text,
          ...(isRareDrop ? { isRareDrop: true } : {}),
        });
        return;
      }

      case "lifecycle-changed": {
        const base = this.stamp();
        this.append({
          ...base,
          kind: "location",
          reason: "lifecycle",
          lifecycle: event.lifecycle.kind,
          landblockId: self?.landblockId ?? null,
          outdoorCoords: self?.outdoorCoords?.label ?? null,
        });
        return;
      }

      case "teleport-started": {
        this.append({
          ...this.stamp(),
          kind: "location",
          reason: "teleport",
          landblockId: self?.landblockId ?? null,
          outdoorCoords: self?.outdoorCoords?.label ?? null,
        });
        return;
      }

      case "navigation-finished": {
        const fin = event.finished;
        if (fin.outcome === "stuck" || fin.outcome === "timed-out") {
          const reason = classifyNavigationFailureReason(
            fin.stuckDetail,
            fin.navigationDetail,
            fin.outcome,
          );
          const summaryDetail =
            fin.stuckDetail?.reason ??
            formatNavigationStallDetail(fin.navigationDetail) ??
            fin.outcome;
          this.append({
            ...this.stamp(),
            kind: "struggle",
            category: "nav",
            summary: `Navigation ${fin.outcome} (${summaryDetail})`,
            details: {
              outcome: fin.outcome,
              reason,
              stuckDetail: fin.stuckDetail ?? null,
              navigationDetail: fin.navigationDetail ?? null,
              landblockId: self?.landblockId ?? null,
            },
          });
        }
        return;
      }

      case "jump-finished": {
        const fin = event.finished;
        if (fin.outcome !== "landed" || !fin.matchedTarget) {
          this.append({
            ...this.stamp(),
            kind: "struggle",
            category: "jump",
            summary: `Jump ${fin.outcome}${fin.unreachableReason ? ` (${fin.unreachableReason})` : ""}`,
            details: {
              outcome: fin.outcome,
              matchedTarget: fin.matchedTarget,
              power: fin.power ?? null,
              unreachableReason: fin.unreachableReason ?? null,
              position: fin.position
                ? {
                    landblockId: formatHexId(fin.position.landblockId),
                    z: Math.round(fin.position.coords.z * 10) / 10,
                  }
                : null,
            },
          });
        } else if (fin.position) {
          this.checkLocationChange(fin.position.landblockId, fin.position.coords.z, self);
        }
        return;
      }

      case "error-notice": {
        const key = `${event.source}:${event.message}`;
        const ts = nowMs;
        if (key === this.lastErrorKey && ts - this.lastErrorAt < 2_500) {
          return;
        }
        this.lastErrorKey = key;
        this.lastErrorAt = ts;
        if (isSpellFizzleErrorNotice(event.weenieError, event.message)) {
          if (this.recordFizzleOutcome(self, nowMs)) {
            maybeFlushPeriodic();
          }
        }
        this.append({
          ...this.stamp(),
          kind: "struggle",
          category: "error-notice",
          summary: `${event.source}: ${event.message}`,
          details: { source: event.source, message: event.message },
        });
        return;
      }

      case "combat-feedback": {
        const d = event.detail;
        if (d.kind === "killer-notification") {
          // ACE (`SpellProjectile.cs:798`, `Player_Combat.cs:159`) skips damage chat /
          // `attacker-notification` on lethal blows and emits only `killer-notification`.
          this.noteOutcomeContext(self, nowMs);
          this.outcomeCounters.landedOut += 1;
          this.resolvePendingOffensiveCast();
          this.append({
            ...this.stamp(),
            kind: "combat-beat",
            beat: "kill",
            message: d.deathMessage,
          });
        } else if (d.kind === "victim-notification" || d.kind === "player-killed") {
          // `player-killed` is a world broadcast for any nearby player death; only log self deaths.
          if (d.kind === "player-killed" && (!self || d.victimId >>> 0 !== self.guid >>> 0)) {
            return;
          }
          const ts = this.now();
          if (this.lastDeathAt !== null && ts - this.lastDeathAt < DEATH_DEDUPE_MS) {
            return;
          }
          this.lastDeathAt = ts;
          this.append({
            ...this.stamp(),
            kind: "struggle",
            category: "death",
            summary: d.deathMessage,
          });
        } else if (d.kind === "evasion-attacker") {
          this.noteOutcomeContext(self, nowMs);
          this.outcomeCounters.evadedOut += 1;
          this.incrementTargetMap(this.outcomeEvadedTargets, d.defenderName);
        } else if (d.kind === "evasion-defender") {
          this.noteOutcomeContext(self, nowMs);
          this.outcomeCounters.evadedIn += 1;
        } else if (d.kind === "spell-resisted") {
          this.noteOutcomeContext(self, nowMs);
          if (d.selfResisted) {
            if (nowMs - this.lastResistInAt > COMBAT_OUTCOME_DEDUPE_MS) {
              this.lastResistInAt = nowMs;
              this.outcomeCounters.resistedIn += 1;
            }
          } else if (nowMs - this.lastResistOutAt > COMBAT_OUTCOME_DEDUPE_MS) {
            this.lastResistOutAt = nowMs;
            this.outcomeCounters.resistedOut += 1;
            const parsed = classifyCombatChatMessage("magic", d.message);
            if (parsed?.kind === "resist-out") {
              this.incrementTargetMap(this.outcomeResistedTargets, parsed.targetName);
            }
            this.resolvePendingOffensiveCast();
          }
        } else if (d.kind === "spell-damage") {
          this.noteOutcomeContext(self, nowMs);
          const classified = classifyCombatChatMessage("magic", d.message);
          const isIncoming =
            classified?.kind === "spell-hit-in"
              ? true
              : classified?.kind === "spell-hit-out"
                ? false
                : !/^\s*(?:(?:Critical hit|Overpower|Sneak Attack)!\s+)*you(?:r)?\b/i.test(
                    d.message,
                  ) && /\byou\b/i.test(d.message);
          if (isIncoming) {
            if (nowMs - this.lastSpellHitInAt > COMBAT_OUTCOME_DEDUPE_MS) {
              this.lastSpellHitInAt = nowMs;
              this.outcomeCounters.landedIn += 1;
            }
          } else if (nowMs - this.lastSpellHitOutAt > COMBAT_OUTCOME_DEDUPE_MS) {
            this.lastSpellHitOutAt = nowMs;
            this.outcomeCounters.landedOut += 1;
            this.resolvePendingOffensiveCast();
          }
        } else if (d.kind === "attacker-notification") {
          this.noteOutcomeContext(self, nowMs);
          this.outcomeCounters.landedOut += 1;
          if (d.criticalHit) {
            this.append({
              ...this.stamp(),
              kind: "combat-beat",
              beat: "crit",
              message: `Critical hit on ${d.defenderName} for ${d.damage} ${d.damageType}`,
            });
          }
        } else if (d.kind === "defender-notification") {
          this.noteOutcomeContext(self, nowMs);
          this.outcomeCounters.landedIn += 1;
          if (d.healthPercent >= HEAVY_HIT_HP_FRACTION || (d.criticalHit && d.damage >= 15)) {
            this.append({
              ...this.stamp(),
              kind: "combat-beat",
              beat: "heavy-hit",
              message: `${d.attackerName} hit for ${d.damage} ${d.damageType}${d.criticalHit ? " (CRIT)" : ""} (${Math.round(d.healthPercent * 100)}% of max HP)`,
            });
          }
        } else if (d.kind === "attack-done" && !d.ok) {
          // Holtburger normalizes normal sequence ends (kills, stops) to `ok: true`
          // (`repeat-ready` / `sequence-ended`); log only genuine interruptions/failures.
          const errLabel = d.error ?? "unknown";
          this.append({
            ...this.stamp(),
            kind: "struggle",
            category: "combat",
            summary: `Attack ${d.outcome}: ${errLabel}`,
            details: { outcome: d.outcome, error: d.error ?? null },
          });
        }
        maybeFlushPeriodic();
        return;
      }

      case "vitals-updated": {
        if (self && self.healthMax > 0) {
          const hpFrac = self.health / self.healthMax;
          const hpPct = Number((hpFrac * 100).toFixed(1));
          if (hpPct >= 0 && (this.outcomeMinHpPct === null || hpPct < this.outcomeMinHpPct)) {
            this.outcomeMinHpPct = hpPct;
          }
          if (self.manaMax > 0) {
            const manaPct = Number(((self.mana / self.manaMax) * 100).toFixed(1));
            if (
              manaPct >= 0 &&
              (this.outcomeMinManaPct === null || manaPct < this.outcomeMinManaPct)
            ) {
              this.outcomeMinManaPct = manaPct;
            }
          }
          if (!this.inLowHpDip && hpFrac > 0 && hpFrac < 0.35) {
            this.inLowHpDip = true;
            this.append({
              ...this.stamp(),
              kind: "struggle",
              category: "low-hp",
              summary: `Clutch low HP: ${self.health}/${self.healthMax} (${Math.round(hpFrac * 100)}%)`,
              details: {
                health: self.health,
                healthMax: self.healthMax,
                mana: self.mana,
                stamina: self.stamina,
                landblockId: self.landblockId,
              },
            });
          } else if (this.inLowHpDip && hpFrac >= 0.55) {
            this.inLowHpDip = false;
          }
          if (position) {
            this.checkLocationChange(position.landblockId, position.coords.z, self);
          }
        }
        maybeFlushPeriodic();
        return;
      }

      default:
        return;
    }
  }

  private checkLocationChange(
    landblockId: number,
    z: number | null,
    self: CompactSelfSummary | null,
  ): void {
    const block = landblockBlock(landblockId);
    if (this.lastLandblockBlock !== null && block !== this.lastLandblockBlock) {
      this.lastLandblockBlock = block;
      this.lastPositionZ = z;
      this.append({
        ...this.stamp(),
        kind: "location",
        reason: "landblock",
        landblockId: formatHexId(landblockId),
        outdoorCoords: self?.outdoorCoords?.label ?? null,
      });
      return;
    }
    this.lastLandblockBlock = block;

    if (z !== null && this.lastPositionZ !== null) {
      const deltaZ = z - this.lastPositionZ;
      if (Math.abs(deltaZ) >= 10) {
        this.lastPositionZ = z;
        this.append({
          ...this.stamp(),
          kind: "location",
          reason: "elevation",
          landblockId: formatHexId(landblockId),
          deltaZ: Math.round(deltaZ * 10) / 10,
        });
      }
    } else if (z !== null) {
      this.lastPositionZ = z;
    }
  }
}
