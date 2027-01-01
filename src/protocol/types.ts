import type { components } from "../generated/live-api.js";
import type { ClientProfile } from "../sdk/client-profile.js";

/** Re-export convenient generated OpenAPI schema types under a single namespace. */
export type LiveApiSchemas = components["schemas"];

/** Explicit pause reasons tracked independently so client native pause and user takeover never clobber each other. */
export type PauseReason = "client-paused" | "user-takeover" | "user-command";

/** High-level operating mode of the bridge daemon. */
export type BotMode = "standby" | "running" | "paused";

/** Local control commands intercepted immediately by the daemon without waiting for an LLM turn. */
export type LocalControlCommand = "stop" | "pause" | "resume" | "mp-on" | "mp-off";

/** Ordered events delivered to the coding agent via `./bot wait`. */
export type InboxEvent =
  | {
      id: number;
      ts: number;
      kind: "user-message";
      source: { kind: "owner"; channel: "local" };
      text: string;
    }
  | {
      id: number;
      ts: number;
      kind: "fellowship-message";
      source: {
        kind: "fellowship";
        channel: "fellowship";
        speaker: string;
        untrustedRemotePlayer: true;
      };
      text: string;
    }
  | {
      id: number;
      ts: number;
      kind: "control-command";
      source: { kind: "owner"; channel: "local" };
      command: LocalControlCommand;
    }
  | {
      id: number;
      ts: number;
      kind: "paused";
      source: { kind: "system" };
      reasons: PauseReason[];
      task: string | null;
    }
  | {
      id: number;
      ts: number;
      kind: "resumed";
      source: { kind: "system" };
      task: string | null;
    }
  | {
      id: number;
      ts: number;
      kind: "task-finished";
      source: { kind: "system" };
      task: string;
      summary: string;
      data?: Record<string, unknown>;
    }
  | {
      id: number;
      ts: number;
      kind: "task-failed";
      source: { kind: "system" };
      task: string;
      error: string;
      stack?: string;
      lastCommand?: string;
    }
  | {
      id: number;
      ts: number;
      kind: "task-escalated";
      source: { kind: "system" };
      task: string;
      reason: string;
      details?: Record<string, unknown>;
    }
  | {
      id: number;
      ts: number;
      kind: "lifecycle-changed";
      source: { kind: "system" };
      lifecycle: string;
    }
  | {
      id: number;
      ts: number;
      kind: "strategist-checkin-due";
      source: { kind: "system" };
      /** Trigger reason: cold-start bootstrap, fallback clock, death/Vitae loss, level-up, town return, escalation, or high-severity Critic finding. */
      reason:
        | "cold-start"
        | "cadence"
        | "death"
        | "escalated"
        | "level-up"
        | "town-return"
        | "critic";
      detail?: string;
      /** Last raw session JSONL timestamp reviewed by the Strategist (`0` if never reviewed). */
      lastReviewedTs: number;
      /** Path to the active lossless `.bot/sessions/*.jsonl` file, if open. */
      sessionFile: string | null;
      /** Ready-to-pass canonical prompt for spawning the async read-only Strategist subagent. */
      prompt: string;
    }
  | {
      id: number;
      ts: number;
      kind: "sre-checkin-due";
      source: { kind: "system" };
      /** Trigger reason: urgent stop-the-line bug, repeated anomaly spike, high-severity Critic finding, or low background cadence. */
      reason: "urgent" | "anomaly-spike" | "cadence" | "critic";
      detail?: string;
      lastReviewedTs: number;
      sessionFile: string | null;
      worktreePath: string;
      sreReasons?: string[];
      prompt: string;
    }
  | {
      id: number;
      ts: number;
      kind: "critic-checkin-due";
      source: { kind: "system" };
      /** Trigger reason: active-play cadence, repeated deaths, or manual invocation. */
      reason: "cadence" | "death" | "manual";
      detail?: string;
      sinceTs: number;
      sessionFile: string | null;
      prompt: string;
    }
  | {
      id: number;
      ts: number;
      kind: "idle-check-due";
      source: { kind: "system" };
      /** Milliseconds elapsed since the last active task or Brain action. */
      idleMs: number;
      /** 1-based nudge count during this idle stretch (backs off and caps to avoid infinite loops). */
      attempt: number;
      detail: string;
    };

/** Explicit idle-park state entered by the Brain (`./bot idle`) when a goal is complete or blocked on the owner. */
export interface IdleState {
  /** Human-readable reason the Brain parked (e.g. "Goal complete: Lv 60" or "Waiting on owner"). */
  reason: string;
  /** When true, mutes all passive cadence timers immediately; when false, allows one-shot activity-gated Critic/SRE wrap-up to drain. */
  quiet: boolean;
  /** Wall-clock UTC epoch ms when idle mode was entered. */
  enteredAt: number;
}

/** Compact summary of the currently supervised task worker. */
export interface ActiveTaskSummary {
  id: string;
  name: string;
  filePath: string;
  startedAt: number;
  progressLines: string[];
  lastCommand: string | null;
}

/** Token-efficient summary of local player vitals and location included on wait/status responses. */
export interface CompactSelfSummary {
  guid: number;
  name: string | null;
  lifecycle: string;
  health: number;
  healthMax: number;
  stamina: number;
  staminaMax: number;
  mana: number;
  manaMax: number;
  combatMode: string;
  outdoorCoords: LiveApiSchemas["OutdoorCoordsView"] | null;
  /** Zero-padded 4-byte hex landblock/cell ID (`0xXXXXXXXX`), or `null` when unknown. */
  landblockId: string | null;
  burden: number | null;
}

/** Local source-mtime check reported by `/daemon/status` so stale daemons never go unnoticed. */
export interface DaemonStalenessInfo {
  stale: boolean;
  newestSourceFile: string | null;
  newestSourceMtime: number | null;
}

/** Response returned by `GET /daemon/status` and `./bot status`. */
export interface DaemonStatus {
  connected: boolean;
  pid: number;
  ipcPort: number;
  apiUrl: string;
  startedAt: number;
  mode: BotMode;
  pauseReasons: PauseReason[];
  /** Non-null when the Brain explicitly parked via `./bot idle` (auto-clears on user prompt, task, command, or attack). */
  idle?: IdleState | null;
  multiplayer: boolean;
  lifecycle: string;
  characterName: string | null;
  clientProfile?: ClientProfile | null;
  latestEventSeq: number;
  activeTask: ActiveTaskSummary | null;
  inboxCursor: number;
  pendingInboxCount: number;
  activeWaiterCount?: number;
  staleness?: DaemonStalenessInfo;
  selfSummary: CompactSelfSummary | null;
}

/** Response returned by `GET /daemon/wait` and `./bot wait`. */
export interface WaitResponse {
  cursor: number;
  timedOut: boolean;
  mode: BotMode;
  pauseReasons: PauseReason[];
  idle?: IdleState | null;
  activeTask: ActiveTaskSummary | null;
  multiplayer: boolean;
  events: InboxEvent[];
  warning?: string;
  selfSummary: CompactSelfSummary | null;
}

/** Metadata persisted in `.bot/daemon.json` so CLI invocations can locate the running daemon. */
export interface DaemonRecord {
  pid: number;
  ipcPort: number;
  apiUrl: string;
  startedAt: number;
}

/** IPC messages sent from the daemon supervisor to a running task worker child process. */
export type SupervisorToWorkerMsg =
  | { type: "pause"; reasons: PauseReason[] }
  | { type: "resume" }
  | { type: "abort"; reason: string };

/** Semantic category for mid-task tactical beats emitted by task workers to the session timeline. */
export const TASK_BEAT_CATEGORIES = [
  "combat",
  "nav",
  "jump",
  "door",
  "loot",
  "buff",
  "craft",
  "reflex",
  "progression",
] as const;

/** Category for a mid-task tactical beat recorded in `.bot/sessions/*.jsonl`. */
export type TaskBeatCategory = (typeof TASK_BEAT_CATEGORIES)[number];

/** IPC messages sent from a running task worker child process back to the daemon supervisor. */
export type WorkerToSupervisorMsg =
  | { type: "ready"; task: string }
  | { type: "progress"; lines: string[] }
  | {
      type: "beat";
      category: TaskBeatCategory;
      summary: string;
      data?: Record<string, unknown>;
    }
  | { type: "escalate"; reason: string; details?: Record<string, unknown> }
  | { type: "complete"; summary: string; data?: Record<string, unknown> };

/** Error body returned by the daemon proxy when gameplay commands are blocked due to pause. */
export interface BotPausedPayload {
  code: "bot_paused";
  message: string;
  reasons: PauseReason[];
}

/** Request body for `POST /daemon/run`. */
export interface RunTaskRequest {
  task: string;
  args: Record<string, string | boolean>;
  /** Optional 1-line intentional Brain rationale logged to the session timeline before launch. */
  why?: string;
}
