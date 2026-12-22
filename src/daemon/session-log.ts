import fs from "node:fs";
import path from "node:path";
import type { CompactSelfSummary, LiveApiSchemas, PauseReason } from "../protocol/types.js";
import { formatHexId, landblockBlock } from "../sdk/spatial.js";

/** Allowed categories for behind-the-scenes Brain notes logged to the session timeline. */
export const BRAIN_NOTE_KINDS = ["hypothesis", "diagnosis", "pivot", "commentary"] as const;

/** Category of behind-the-scenes Brain note logged to the session timeline. */
export type BrainNoteKind = (typeof BRAIN_NOTE_KINDS)[number];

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
  | "user-takeover";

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
      label: string;
      explicit: boolean;
      characterName: string | null;
      keyframes: boolean;
    })
  | (SessionEventBase & {
      kind: "session-end";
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
 * Compute a compact line-level diff excerpt between two versions of a task file.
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

  const removedLines = oldLines.slice(prefix, oldEnd + 1);
  const addedLines = newLines.slice(prefix, newEnd + 1);
  const excerptLines: string[] = [
    `@@ -${prefix + 1},${removedLines.length} +${prefix + 1},${addedLines.length} @@`,
  ];

  const halfBudget = Math.max(4, Math.floor((maxExcerptLines - 2) / 2));
  for (const line of removedLines.slice(0, halfBudget)) {
    excerptLines.push(`-${line}`);
  }
  if (removedLines.length > halfBudget) {
    excerptLines.push(`... (${removedLines.length - halfBudget} more removed lines)`);
  }
  for (const line of addedLines.slice(0, halfBudget)) {
    excerptLines.push(`+${line}`);
  }
  if (addedLines.length > halfBudget) {
    excerptLines.push(`... (${addedLines.length - halfBudget} more added lines)`);
  }

  return {
    added: addedLines.length,
    removed: removedLines.length,
    excerpt: excerptLines.join("\n"),
  };
}

/** Window after a kill during which AC's queued-swing `ActionCancelled` notice is suppressed as benign. */
export const POST_KILL_CANCEL_SUPPRESS_MS = 1_500;

/**
 * Append-only narrative & struggle recorder owned by the bridge daemon.
 * Captures timecoded story beats, combat/nav/jump friction, Brain wakeups, and automatic
 * task-file diffs between retries into `.bot/sessions/<timestamp>-<label>.jsonl`.
 */
export class SessionRecorder {
  private readonly sessionsDir: string;
  private readonly apiUrl: string | undefined;
  private readonly getCharacterName: () => string | null;
  private readonly now: () => number;
  private readonly keyframeCooldownMs: number;

  private explicit = false;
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
  private lastKillAt = 0;

  constructor(options: SessionRecorderOptions) {
    this.sessionsDir = path.join(options.rootDir, ".bot", "sessions");
    this.apiUrl = options.apiUrl;
    this.getCharacterName = options.characterName ?? (() => null);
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
    this.keyframes = keyframes;
    this.startedAt = ts;
    this.eventCount = 0;
    this.struggleCount = 0;
    this.lastKillAt = 0;
    this.filePath = path.join(this.sessionsDir, `${baseName}.jsonl`);
    this.framesDir = path.join(this.sessionsDir, `${baseName}-frames`);

    this.append({
      ts,
      tMs: 0,
      kind: "session-start",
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
    if (!this.keyframes || !this.apiUrl) return undefined;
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
    this.append({
      ...this.stamp(),
      kind: "session-end",
      label: this.label,
      eventCount: this.eventCount,
      struggleCount: this.struggleCount,
    });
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

  /**
   * Record task launch and automatically emit a `brain-code-edit` diff if the task source file
   * changed since the previous run (captures live hot-patching without extra LLM tokens).
   */
  recordTaskStart(
    task: string,
    filePath: string,
    args: Record<string, string | boolean>,
  ): SessionEvent {
    try {
      const currentContent = fs.readFileSync(filePath, "utf8");
      const previousContent = this.fileSnapshots.get(filePath);
      this.fileSnapshots.set(filePath, currentContent);
      if (previousContent !== undefined) {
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

    return this.append({
      ...this.stamp(),
      kind: "task-start",
      task,
      filePath,
      args,
    });
  }

  recordTaskFinish(task: string, summary: string, data?: Record<string, unknown>): SessionEvent {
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
  ): void {
    const event = envelope.event;

    switch (event.kind) {
      case "chat": {
        const text = event.message.trim();
        if (!text) return;
        this.append({
          ...this.stamp(),
          kind: "dialog",
          channel: event.channel,
          speaker: event.speaker?.name ?? null,
          message: text,
        });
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
          const reason = fin.stuckDetail?.reason ?? fin.outcome;
          this.append({
            ...this.stamp(),
            kind: "struggle",
            category: "nav",
            summary: `Navigation ${fin.outcome} (${reason})`,
            details: {
              outcome: fin.outcome,
              stuckDetail: fin.stuckDetail ?? null,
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
        const ts = this.now();
        if (key === this.lastErrorKey && ts - this.lastErrorAt < 2_500) {
          return;
        }
        this.lastErrorKey = key;
        this.lastErrorAt = ts;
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
          this.lastKillAt = this.now();
          this.append({
            ...this.stamp(),
            kind: "combat-beat",
            beat: "kill",
            message: d.deathMessage,
          });
        } else if (d.kind === "victim-notification" || d.kind === "player-killed") {
          this.append({
            ...this.stamp(),
            kind: "struggle",
            category: "death",
            summary: d.deathMessage,
          });
        } else if (d.kind === "attacker-notification" && d.criticalHit) {
          this.append({
            ...this.stamp(),
            kind: "combat-beat",
            beat: "crit",
            message: `Critical hit on ${d.defenderName} for ${d.damage} ${d.damageType}`,
          });
        } else if (d.kind === "defender-notification" && (d.criticalHit || d.healthPercent < 0.4)) {
          this.append({
            ...this.stamp(),
            kind: "combat-beat",
            beat: "heavy-hit",
            message: `${d.attackerName} hit for ${d.damage} ${d.damageType}${d.criticalHit ? " (CRIT)" : ""} (${Math.round(d.healthPercent * 100)}% HP)`,
          });
        } else if (d.kind === "attack-done" && !d.ok && d.error) {
          // AC cancels a queued follow-up melee swing ~0.5-1s after a kill; ignore that benign noise.
          if (
            d.error === "ActionCancelled" &&
            this.lastKillAt > 0 &&
            this.now() - this.lastKillAt <= POST_KILL_CANCEL_SUPPRESS_MS
          ) {
            return;
          }
          this.append({
            ...this.stamp(),
            kind: "struggle",
            category: "combat",
            summary: `Attack failed: ${d.error}`,
          });
        }
        return;
      }

      case "vitals-updated": {
        if (self && self.healthMax > 0) {
          const hpFrac = self.health / self.healthMax;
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
