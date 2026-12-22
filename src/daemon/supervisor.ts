import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type {
  ActiveTaskSummary,
  BotMode,
  PauseReason,
  SupervisorToWorkerMsg,
  WorkerToSupervisorMsg,
} from "../protocol/types.js";
import { TASK_ROOTS } from "../sdk/task-runtime.js";
import type { HudController } from "./hud.js";
import type { InboxQueue } from "./inbox.js";
import type { SessionRecorder, TaskStartOrigin } from "./session-log.js";
import { createTaskTypechecker, type TaskValidator } from "./task-typecheck.js";

/** Minimal handle abstracting a task worker child process so supervisor logic is unit-testable. */
export interface TaskWorkerHandle {
  send(msg: SupervisorToWorkerMsg): void;
  kill(signal?: NodeJS.Signals): void;
  onMessage(listener: (msg: WorkerToSupervisorMsg) => void): void;
  onStderr(listener: (chunk: string) => void): void;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

export type WorkerSpawner = (options: {
  taskId: string;
  taskName: string;
  taskFilePath: string;
  args: Record<string, string | boolean>;
  proxyUrl: string;
}) => TaskWorkerHandle;

interface SupervisorDeps {
  rootDir: string;
  inbox: InboxQueue;
  hud: HudController;
  stopInGame: () => Promise<void>;
  spawner?: WorkerSpawner;
  /** Optional pre-launch validator (defaults to cached TypeScript check against `tsconfig.json`). */
  validateTaskFile?: TaskValidator;
  onTaskCompleted?: (taskName: string, data?: Record<string, unknown>) => Promise<void>;
  /** Fired when a task escalates (non-holding) or fails unexpectedly so stream mode can react safely. */
  onTaskStruggle?: (taskName: string, kind: "escalated" | "failed") => Promise<void>;
  /** Fired once per thinking stretch when the Brain stays awake without launching a task for >= 10s. */
  onLongThinking?: () => Promise<void>;
  /** Optional append-only narrative & struggle session recorder. */
  sessionLog?: SessionRecorder;
}

/** Resolve a task name (`src/tasks/<name>.ts`, then `local-tasks/<name>.ts`) or direct `.ts` file path. */
function resolveTaskFilePath(
  rootDir: string,
  task: string,
): {
  taskName: string;
  filePath: string;
} {
  const candidates: string[] = [];
  if (task.endsWith(".ts") || task.includes("/") || task.includes("\\")) {
    candidates.push(path.isAbsolute(task) ? task : path.resolve(rootDir, task));
  } else {
    for (const root of TASK_ROOTS) {
      candidates.push(path.resolve(rootDir, ...root.segments, `${task}.ts`));
    }
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const taskName = path.basename(candidate, path.extname(candidate));
      return { taskName, filePath: candidate };
    }
  }

  throw new Error(`Task not found: "${task}" (checked ${candidates.join(", ")})`);
}

function createNodeTsxSpawner(rootDir: string): WorkerSpawner {
  const workerEntry = path.resolve(rootDir, "src", "sdk", "worker-entry.ts");
  return ({ taskId, taskName, taskFilePath, args, proxyUrl }) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", workerEntry, taskFilePath, JSON.stringify(args)],
      {
        cwd: rootDir,
        stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: {
          ...process.env,
          HOLTBURGER_AGENT_PROXY_URL: proxyUrl,
          HOLTBURGER_AGENT_TASK_ID: taskId,
          HOLTBURGER_AGENT_TASK_NAME: taskName,
        },
      },
    );

    return {
      send(msg) {
        if (child.connected) {
          child.send(msg);
        }
      },
      kill(signal) {
        child.kill(signal);
      },
      onMessage(listener) {
        child.on("message", (raw: unknown) => {
          if (typeof raw === "object" && raw !== null && "type" in raw) {
            listener(raw as WorkerToSupervisorMsg);
          }
        });
      },
      onStderr(listener) {
        child.stderr?.on("data", (buf: Buffer) => listener(buf.toString("utf8")));
      },
      onExit(listener) {
        child.on("exit", (code, signal) => listener(code, signal));
      },
    };
  };
}

interface ActiveWorkerState {
  summary: ActiveTaskSummary;
  handle: TaskWorkerHandle;
  stderrTail: string[];
  stoppingIntentional: boolean;
  completedGracefully: boolean;
  escalated: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
}

/**
 * Single-slot task supervisor and pause-and-wait state machine.
 * Enforces auto-replace on `runTask`, immediate pause on human takeover, and clean crash recovery.
 */
export class TaskSupervisor {
  private readonly rootDir: string;
  private readonly inbox: InboxQueue;
  private readonly hud: HudController;
  private readonly stopInGame: () => Promise<void>;
  private readonly spawner: WorkerSpawner;
  private readonly validateTaskFile: TaskValidator;
  private readonly onTaskCompleted?: (
    taskName: string,
    data?: Record<string, unknown>,
  ) => Promise<void>;
  private readonly onTaskStruggle?: (
    taskName: string,
    kind: "escalated" | "failed",
  ) => Promise<void>;
  private readonly onLongThinking?: () => Promise<void>;
  private readonly sessionLog?: SessionRecorder;

  private readonly pauseReasons = new Set<PauseReason>();
  private _multiplayer = false;
  /** Composite Brain-thinking lifetime owner (cleared as one unit on task launch/stop/idle). */
  private thinking: {
    message: string;
    startedAt: number;
    timer: NodeJS.Timeout;
    longNotified: boolean;
  } | null = null;
  private active: ActiveWorkerState | null = null;
  private _lastTaskFinishedAt = 0;
  private taskCounter = 1;
  private proxyUrl = "";
  private transitionQueue: Promise<unknown> = Promise.resolve();

  constructor(deps: SupervisorDeps) {
    this.rootDir = deps.rootDir;
    this.inbox = deps.inbox;
    this.hud = deps.hud;
    this.stopInGame = deps.stopInGame;
    this.spawner = deps.spawner ?? createNodeTsxSpawner(deps.rootDir);
    this.validateTaskFile = deps.validateTaskFile ?? createTaskTypechecker(deps.rootDir);
    if (deps.onTaskCompleted) {
      this.onTaskCompleted = deps.onTaskCompleted;
    }
    if (deps.onTaskStruggle) {
      this.onTaskStruggle = deps.onTaskStruggle;
    }
    if (deps.onLongThinking) {
      this.onLongThinking = deps.onLongThinking;
    }
    if (deps.sessionLog) {
      this.sessionLog = deps.sessionLog;
    }
  }

  /** Serialize `runTask` / `stopTask` transitions so concurrent callers can never spawn overlapping workers. */
  private enqueueTransition<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.transitionQueue.then(fn, fn);
    this.transitionQueue = next.catch(() => {});
    return next;
  }

  setProxyUrl(proxyUrl: string): void {
    this.proxyUrl = proxyUrl;
  }

  get multiplayer(): boolean {
    return this._multiplayer;
  }

  get activeTask(): ActiveTaskSummary | null {
    return this.active
      ? { ...this.active.summary, progressLines: [...this.active.summary.progressLines] }
      : null;
  }

  /** Timestamp (ms) when the most recent task finished or stopped. */
  get lastTaskFinishedAt(): number {
    return this._lastTaskFinishedAt;
  }

  getPauseReasons(): PauseReason[] {
    return Array.from(this.pauseReasons);
  }

  isPaused(): boolean {
    return this.pauseReasons.size > 0;
  }

  get mode(): BotMode {
    if (this.pauseReasons.size > 0) {
      return "paused";
    }
    if (this.active) {
      return "running";
    }
    return "standby";
  }

  recordLastCommand(commandKind: string): void {
    if (this.active) {
      this.active.summary.lastCommand = commandKind;
    }
  }

  private clearThinkingState(): void {
    if (!this.thinking) return;
    clearInterval(this.thinking.timer);
    this.thinking = null;
  }

  private startThinkingTimer(): NodeJS.Timeout {
    const timer = setInterval(() => {
      if (!this.thinking || this.isPaused()) {
        return;
      }
      void this.syncHud();
      if (
        !this.thinking.longNotified &&
        this.active === null &&
        Date.now() - this.thinking.startedAt >= 10_000
      ) {
        this.thinking.longNotified = true;
        void this.onLongThinking?.().catch(() => {});
      }
    }, 10_000);
    timer.unref();
    return timer;
  }

  async setThinking(message: string | null): Promise<void> {
    if (message === null) {
      this.clearThinkingState();
    } else if (this.thinking) {
      this.thinking.message = message;
    } else {
      this.thinking = {
        message,
        startedAt: Date.now(),
        timer: this.startThinkingTimer(),
        longNotified: false,
      };
    }
    await this.syncHud();
  }

  /**
   * Mirror a live `./bot say` narration into the HUD `Thinking...` panel whenever the Brain
   * is actively thinking (idle or resolving an escalated holding task).
   */
  async noteBotNarration(message: string): Promise<void> {
    if (this.isPaused()) return;
    if (this.active !== null && this.thinking === null) return;
    const trimmed = message.trim();
    if (!trimmed) return;
    await this.setThinking(trimmed);
  }

  async setMultiplayer(enabled: boolean): Promise<void> {
    this._multiplayer = enabled;
    await this.syncHud();
    await this.hud.printLocal(
      enabled
        ? 'Multiplayer fellowship mode ENABLED (listening to "bot, ..." in fellowship chat).'
        : "Multiplayer fellowship mode DISABLED.",
    );
  }

  async syncHud(): Promise<void> {
    await this.hud.syncStatus({
      mode: this.mode,
      pauseReasons: this.getPauseReasons(),
      multiplayer: this._multiplayer,
      activeTask: this.activeTask,
      thinking: this.thinking
        ? { message: this.thinking.message, startedAt: this.thinking.startedAt }
        : null,
    });
  }

  async addPauseReason(reason: PauseReason, notifyUser = true): Promise<void> {
    const alreadyPaused = this.isPaused();
    const hadReason = this.pauseReasons.has(reason);
    this.pauseReasons.add(reason);

    if (hadReason) {
      return;
    }

    // Halt active movement/combat immediately on first pause transition.
    if (!alreadyPaused) {
      await this.stopInGame();
    }

    if (this.active) {
      this.active.handle.send({ type: "pause", reasons: this.getPauseReasons() });
    }

    await this.syncHud();

    if (notifyUser) {
      if (reason === "user-takeover") {
        await this.hud.toast(
          "Paused (you have the wheel). /bot resume or /bot stop",
          "warn",
          "warn",
        );
      } else if (reason === "user-command") {
        await this.hud.toast("Bot paused. /bot resume or /bot stop", "info");
      }
    }

    const pauseReasons = this.getPauseReasons();
    const activeName = this.active?.summary.name ?? null;
    this.sessionLog?.recordPauseChange("paused", pauseReasons, activeName);
    this.inbox.push({
      kind: "paused",
      source: { kind: "system" },
      reasons: pauseReasons,
      task: activeName,
    });
  }

  async clearPauseReason(reason: PauseReason): Promise<void> {
    if (!this.pauseReasons.delete(reason)) {
      return;
    }
    await this.afterPauseReasonRemoved();
  }

  /** Clear explicit user pause reasons (`user-takeover`, `user-command`) triggered by `/bot resume`. */
  async resumeByUser(): Promise<{ resumed: boolean; remainingReasons: PauseReason[] }> {
    this.pauseReasons.delete("user-takeover");
    this.pauseReasons.delete("user-command");

    if (this.pauseReasons.size > 0) {
      await this.syncHud();
      await this.hud.printLocal(
        `Cannot resume yet — still paused due to: ${this.getPauseReasons().join(", ")}.`,
        "warn",
      );
      return { resumed: false, remainingReasons: this.getPauseReasons() };
    }

    await this.afterPauseReasonRemoved();
    return { resumed: true, remainingReasons: [] };
  }

  private async afterPauseReasonRemoved(): Promise<void> {
    if (this.pauseReasons.size > 0) {
      await this.syncHud();
      return;
    }

    if (this.active) {
      this.active.handle.send({ type: "resume" });
    }

    await this.syncHud();
    await this.hud.toast(
      this.active ? `Resumed ${this.active.summary.name}` : "Bot ready (standby)",
      "info",
    );

    const activeName = this.active?.summary.name ?? null;
    this.sessionLog?.recordPauseChange("resumed", [], activeName);
    this.inbox.push({
      kind: "resumed",
      source: { kind: "system" },
      task: activeName,
    });
  }

  /**
   * Launch a task worker. Automatically stops and replaces any currently running task.
   */
  runTask(
    task: string,
    args: Record<string, string | boolean> = {},
    origin: TaskStartOrigin = "cli",
  ): Promise<ActiveTaskSummary> {
    return this.enqueueTransition(() => this.runTaskInternal(task, args, origin));
  }

  private async runTaskInternal(
    task: string,
    args: Record<string, string | boolean> = {},
    origin: TaskStartOrigin = "cli",
  ): Promise<ActiveTaskSummary> {
    if (!this.proxyUrl) {
      throw new Error("Supervisor proxyUrl is not configured");
    }

    const { taskName, filePath } = resolveTaskFilePath(this.rootDir, task);
    this.validateTaskFile(filePath);

    // Clear user pause flags if explicitly starting a fresh task while only user-paused.
    this.pauseReasons.delete("user-takeover");
    this.pauseReasons.delete("user-command");
    this.clearThinkingState();

    if (this.active) {
      await this.stopTaskInternal("replaced-by-new-task", false);
    }

    this.sessionLog?.recordTaskStart(taskName, filePath, args, origin);

    const summary: ActiveTaskSummary = {
      id: `task-${this.taskCounter++}`,
      name: taskName,
      filePath,
      startedAt: Date.now(),
      progressLines: [],
      lastCommand: null,
    };

    const handle = this.spawner({
      taskId: summary.id,
      taskName,
      taskFilePath: filePath,
      args,
      proxyUrl: this.proxyUrl,
    });

    let resolveExit = () => {};
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const state: ActiveWorkerState = {
      summary,
      handle,
      stderrTail: [],
      stoppingIntentional: false,
      completedGracefully: false,
      escalated: false,
      exitPromise,
      resolveExit,
    };
    this.active = state;

    handle.onStderr((chunk) => {
      const lines = chunk.split(/\r?\n/).filter((line) => line.length > 0);
      state.stderrTail.push(...lines);
      if (state.stderrTail.length > 40) {
        state.stderrTail.splice(0, state.stderrTail.length - 40);
      }
    });

    handle.onMessage((msg) => {
      if (this.active !== state) {
        return;
      }
      void this.handleWorkerMessage(state, msg);
    });

    handle.onExit((code, signal) => {
      state.resolveExit();
      void this.handleWorkerExit(state, code, signal);
    });

    // If h3d itself is already paused when launched, immediately notify worker.
    if (this.isPaused()) {
      handle.send({ type: "pause", reasons: this.getPauseReasons() });
    }

    await this.syncHud();
    return { ...summary, progressLines: [] };
  }

  stopTask(reason = "user-stop", clearUserPause = true): Promise<boolean> {
    return this.enqueueTransition(() => this.stopTaskInternal(reason, clearUserPause));
  }

  private async stopTaskInternal(reason = "user-stop", clearUserPause = true): Promise<boolean> {
    if (clearUserPause) {
      this.pauseReasons.delete("user-takeover");
      this.pauseReasons.delete("user-command");
    }
    this.clearThinkingState();

    const current = this.active;
    if (!current) {
      await this.stopInGame();
      await this.syncHud();
      return false;
    }

    current.stoppingIntentional = true;
    current.handle.send({ type: "abort", reason });

    const killTimer = setTimeout(() => {
      current.handle.kill("SIGKILL");
    }, 1_500);

    await current.exitPromise;
    clearTimeout(killTimer);

    if (this.active === current) {
      this.active = null;
      this._lastTaskFinishedAt = Date.now();
    }

    await this.stopInGame();
    await this.hud.clearMarkers(current.summary.name);
    await this.syncHud();
    return true;
  }

  private async handleWorkerMessage(
    state: ActiveWorkerState,
    msg: WorkerToSupervisorMsg,
  ): Promise<void> {
    switch (msg.type) {
      case "ready":
        await this.syncHud();
        break;
      case "progress":
        state.summary.progressLines = msg.lines.slice(0, 8);
        await this.syncHud();
        break;
      case "beat":
        this.sessionLog?.recordTaskBeat(state.summary.name, msg.category, msg.summary, msg.data);
        break;
      case "escalate":
        state.escalated = true;
        this.sessionLog?.recordTaskEscalate(state.summary.name, msg.reason, msg.details);
        this.sessionLog?.recordBrainWake("task-escalated", `${state.summary.name}: ${msg.reason}`);
        this.inbox.push({
          kind: "task-escalated",
          source: { kind: "system" },
          task: state.summary.name,
          reason: msg.reason,
          ...(msg.details !== undefined ? { details: msg.details } : {}),
        });
        await this.hud.toast(
          `Bot needs help (${state.summary.name}): ${msg.reason}`,
          "warn",
          "alert",
        );
        await this.hud.printLocal(
          `[${state.summary.name}] Escalated: ${msg.reason} — waking Brain...`,
          "warn",
        );
        await this.setThinking(`Solving ${state.summary.name}: ${msg.reason}`);
        if (msg.details?.state !== "holding") {
          await this.onTaskStruggle?.(state.summary.name, "escalated").catch(() => {});
        }
        break;
      case "complete":
        state.completedGracefully = true;
        if (this.active === state) {
          this.active = null;
          this._lastTaskFinishedAt = Date.now();
        }
        this.sessionLog?.recordTaskFinish(state.summary.name, msg.summary, msg.data);
        if (!state.escalated) {
          this.sessionLog?.recordBrainWake(
            "task-finished",
            `${state.summary.name}: ${msg.summary}`,
          );
        }
        this.inbox.push({
          kind: "task-finished",
          source: { kind: "system" },
          task: state.summary.name,
          summary: msg.summary,
          ...(msg.data !== undefined ? { data: msg.data } : {}),
        });
        await this.hud.toast(`${state.summary.name}: ${msg.summary}`, "success", "success");
        await this.setThinking(`Planning next step after ${state.summary.name}...`);
        await this.onTaskCompleted?.(state.summary.name, msg.data).catch(() => {});
        break;
    }
  }

  private async handleWorkerExit(
    state: ActiveWorkerState,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    const wasCurrent = this.active === state;
    if (wasCurrent) {
      this.active = null;
      this._lastTaskFinishedAt = Date.now();
    }

    if (state.stoppingIntentional) {
      return;
    }

    await this.hud.clearMarkers(state.summary.name);

    if (state.completedGracefully && code === 0) {
      await this.syncHud();
      return;
    }

    // Unexpected crash or non-zero exit without graceful completion.
    await this.stopInGame();
    const stderrText = state.stderrTail.join("\n").trim();
    const errorMsg =
      stderrText.split("\n")[0] ||
      `Task "${state.summary.name}" exited unexpectedly (code=${String(code)}, signal=${String(signal)})`;

    this.sessionLog?.recordTaskFail(state.summary.name, errorMsg, state.summary.lastCommand);
    this.sessionLog?.recordBrainWake("task-failed", `${state.summary.name}: ${errorMsg}`);
    this.inbox.push({
      kind: "task-failed",
      source: { kind: "system" },
      task: state.summary.name,
      error: errorMsg,
      ...(stderrText.length > 0 ? { stack: stderrText } : {}),
      ...(state.summary.lastCommand !== null ? { lastCommand: state.summary.lastCommand } : {}),
    });

    await this.hud.toast(`Task failed (${state.summary.name}) — woke agent`, "error", "error");
    await this.hud.printLocal(
      `[${state.summary.name}] Error: ${errorMsg.slice(0, 120)} — waking Brain to diagnose...`,
      "error",
    );
    await this.setThinking(`Diagnosing ${state.summary.name} error...`);
    await this.onTaskStruggle?.(state.summary.name, "failed").catch(() => {});
  }
}
