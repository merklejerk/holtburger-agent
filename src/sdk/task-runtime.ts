import type {
  LiveApiSchemas,
  PauseReason,
  TaskBeatCategory,
  WorkerToSupervisorMsg,
} from "../protocol/types.js";
import type { LiveApiClient } from "./client.js";
import type { ClientProfile } from "./client-profile.js";
import type { StateStore } from "./state.js";

/** Thrown inside a task worker when the supervisor aborts/stops the task. */
export class TaskAbortedError extends Error {
  readonly reason: string;

  constructor(reason = "Task aborted") {
    super(reason);
    this.name = "TaskAbortedError";
    this.reason = reason;
  }
}

/**
 * Thrown after a paused task resumes from a gameplay command interruption.
 * Task loops should catch this error and re-evaluate fresh world state on the next iteration
 * instead of replaying stale pre-pause actions.
 */
export class PausedInterruptedError extends Error {
  readonly reasons: PauseReason[];

  constructor(reasons: PauseReason[]) {
    super(`Task resumed after pause (${reasons.join(", ")}); re-evaluate world state`);
    this.name = "PausedInterruptedError";
    this.reasons = reasons;
  }
}

/** Return value produced by a task upon clean completion. */
export interface TaskResult {
  summary: string;
  data?: Record<string, unknown>;
}

/** Ordered task roots checked by CLI listing and daemon task resolution (core takes precedence). */
export const TASK_ROOTS = [
  { scope: "core", segments: ["src", "tasks"], prefix: "src/tasks" },
  { scope: "local", segments: ["local-tasks"], prefix: "local-tasks" },
] as const;

/** Normalized CLI arguments passed into `task.run(ctx, args)`. */
export type TaskArgs = Record<string, string | boolean>;

/** Standard contract exported as `export default defineTask(...)` from `src/tasks/*.ts` and `local-tasks/*.ts`. */
export interface TaskDefinition<TArgs extends TaskArgs = TaskArgs> {
  name: string;
  description: string;
  run(ctx: TaskContext, args: TArgs): Promise<TaskResult>;
}

/** Helper factory providing strong type inference for task modules in `src/tasks/` and `local-tasks/`. */
export function defineTask<TArgs extends TaskArgs = TaskArgs>(
  def: TaskDefinition<TArgs>,
): TaskDefinition<TArgs> {
  return def;
}

export interface TaskHudHandle {
  /** Update the persistent HUD status panel checklist/progress lines for this task. */
  setProgress(lines: string[]): void;
  /** Display a transient HUD toast (optionally with an audio chime). */
  toast(
    message: string,
    level?: LiveApiSchemas["HudToastLevel"],
    cue?: LiveApiSchemas["HudAudioCue"],
  ): Promise<void>;
  /** Upsert 3D HUD markers (automatically namespaced to this task if `namespace` is omitted). */
  markers(specs: LiveApiSchemas["HudMarkerSpec"][]): Promise<void>;
  /** Clear 3D HUD markers created under this task's namespace. */
  clearMarkers(): Promise<void>;
  /** Set or clear the h3d outdoor navigation waypoint (compass, minimap, world map). */
  setWaypoint?(waypoint: LiveApiSchemas["HudWaypointInput"] | null): Promise<void>;
}

/** Execution context injected into every task worker. */
export interface TaskContext {
  readonly name: string;
  readonly client: LiveApiClient;
  /** Canonical client capabilities and movement profile derived once from `/v1/info`. */
  readonly profile: ClientProfile;
  readonly signal: AbortSignal;
  readonly hud: TaskHudHandle;
  /** Durable scoped JSON state store partitioned by global / world / character. */
  readonly state: StateStore;
  /** True while the supervisor has paused this task. */
  isPaused(): boolean;
  /**
   * Cooperative yield point. Throws `TaskAbortedError` if aborted; if paused, suspends cleanly
   * until resumed (or aborted) and reports whether a pause occurred.
   */
  checkpoint(): Promise<{ resumedFromPause: boolean }>;
  /** Abort- and pause-aware delay. */
  sleep(ms: number): Promise<void>;
  /** Escalate an unexpected condition back to the coding agent inbox (`task-escalated`). */
  escalate(reason: string, details?: Record<string, unknown>): void;
  /** Emit a high-signal tactical milestone/decision beat to the session timeline (transition-only, never per-tick). */
  beat?(category: TaskBeatCategory, summary: string, data?: Record<string, unknown>): void;
  /** Append a lightweight timestamped diagnostic record to `.bot/trace.jsonl` for bottleneck analysis. */
  trace?(phase: string, data?: Record<string, unknown>): void;
  /** Print a local-only chat message to the player (`ui-print`). */
  sayLocal(message: string, style?: LiveApiSchemas["UiPrintStyle"]): Promise<void>;
  /** Send an in-game fellowship chat message. */
  sayFellowship(message: string): Promise<void>;
}

/** Internal controller used by `worker-entry.ts` to bridge Node child IPC into `TaskContext`. */
export class WorkerLifecycleController {
  private readonly abortController = new AbortController();
  private abortReason = "aborted";
  private paused = false;
  private pauseReasons: PauseReason[] = [];
  private resumeWaiters: Array<() => void> = [];
  private _resumeGeneration = 0;

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get resumeGeneration(): number {
    return this._resumeGeneration;
  }

  isPaused(): boolean {
    return this.paused;
  }

  getPauseReasons(): PauseReason[] {
    return [...this.pauseReasons];
  }

  markPaused(reasons: PauseReason[]): void {
    this.paused = true;
    this.pauseReasons = [...reasons];
  }

  markResumed(): void {
    this._resumeGeneration++;
    this.paused = false;
    this.pauseReasons = [];
    const waiters = this.resumeWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }

  markAborted(reason: string): void {
    this.abortReason = reason;
    this.abortController.abort(new TaskAbortedError(reason));
    const waiters = this.resumeWaiters.splice(0);
    for (const resolve of waiters) {
      resolve();
    }
  }

  throwIfAborted(): void {
    if (this.abortController.signal.aborted) {
      throw new TaskAbortedError(this.abortReason);
    }
  }

  async waitUntilResumed(): Promise<void> {
    this.throwIfAborted();
    if (!this.paused) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.resumeWaiters.push(resolve);
    });
    this.throwIfAborted();
  }

  async checkpoint(): Promise<{ resumedFromPause: boolean }> {
    this.throwIfAborted();
    if (!this.paused) {
      return { resumedFromPause: false };
    }
    await this.waitUntilResumed();
    return { resumedFromPause: true };
  }

  async sleep(ms: number): Promise<void> {
    this.throwIfAborted();
    if (ms <= 0) {
      await this.checkpoint();
      return;
    }
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.abortController.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      this.abortController.signal.addEventListener("abort", onAbort, { once: true });
    });
    await this.checkpoint();
  }
}

/** Send an IPC message from the worker to the daemon supervisor (no-op if not running under IPC). */
export function sendWorkerIpc(msg: WorkerToSupervisorMsg): void {
  if (typeof process.send === "function") {
    process.send(msg);
  }
}

/**
 * Send an IPC message and wait for Node to flush it to the parent supervisor pipe.
 * Required before `process.exit()` so terminal messages (e.g. `complete`) are never dropped.
 */
export function sendWorkerIpcAsync(msg: WorkerToSupervisorMsg): Promise<void> {
  if (typeof process.send !== "function") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    process.send?.(msg, undefined, undefined, () => resolve());
  });
}

/** Parse a numeric CLI task argument with fallback and optional lower bound. */
export function parseNumberArg(
  value: string | boolean | undefined,
  fallback: number,
  min?: number,
): number {
  if (typeof value !== "string") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return min !== undefined ? Math.max(min, parsed) : parsed;
}

/**
 * Switch combat stance only when not already in `desiredMode`.
 * Returns `true` when confirmed in `desiredMode`, or `false` (emitting a beat warning) if the
 * command timed out or settled to a different mode.
 */
export async function ensureCombatMode(
  ctx: TaskContext,
  currentMode: string | null | undefined,
  desiredMode: Extract<LiveApiSchemas["ApiCommand"], { kind: "set-combat-mode" }>["mode"],
  timeoutMs = 4_000,
): Promise<boolean> {
  if (currentMode === desiredMode) return true;
  const res = await ctx.client.command(
    { kind: "set-combat-mode", mode: desiredMode },
    { until: "settled", timeoutMs },
    ctx.signal,
  );
  const actualMode = res.outcome?.kind === "combat-mode" ? res.outcome.mode : null;
  const matched =
    res.outcome?.kind === "combat-mode" ? res.outcome.matched : !res.timedOut && res.accepted;
  if (res.timedOut || !matched) {
    ctx.beat?.(
      "combat",
      `Combat mode ${desiredMode} not confirmed (got ${actualMode ?? "unconfirmed"}, timedOut=${res.timedOut})`,
      { desiredMode, actualMode, timedOut: res.timedOut, accepted: res.accepted },
    );
    return false;
  }
  return true;
}
