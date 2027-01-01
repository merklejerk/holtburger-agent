import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { DaemonStatus, LiveApiSchemas, SupervisorToWorkerMsg } from "../protocol/types.js";
import { LiveApiClient } from "./client.js";
import { resolveClientProfile } from "./client-profile.js";
import { createStateStore, stateIdentityFromInfo } from "./state.js";
import {
  PausedInterruptedError,
  sendWorkerIpc,
  sendWorkerIpcAsync,
  TaskAbortedError,
  type TaskArgs,
  type TaskContext,
  type TaskDefinition,
  WorkerLifecycleController,
} from "./task-runtime.js";

const TRACE_MAX_BYTES = 2 * 1024 * 1024;

function createTraceWriter(
  taskName: string,
  taskId: string | undefined,
): (phase: string, data?: Record<string, unknown>) => void {
  const tracePath = path.join(process.cwd(), ".bot", "trace.jsonl");
  let initialized = false;
  return (phase, data) => {
    try {
      if (!initialized) {
        fs.mkdirSync(path.dirname(tracePath), { recursive: true });
        if (fs.existsSync(tracePath) && fs.statSync(tracePath).size > TRACE_MAX_BYTES) {
          fs.truncateSync(tracePath, 0);
        }
        initialized = true;
      }
      const line = JSON.stringify({
        ts: Date.now(),
        ...(taskId ? { taskId } : {}),
        task: taskName,
        phase,
        ...data,
      });
      fs.appendFileSync(tracePath, `${line}\n`, "utf8");
    } catch {
      // Tracing must never interrupt gameplay execution.
    }
  };
}

function isTaskDefinition(value: unknown): value is TaskDefinition {
  return (
    typeof value === "object" &&
    value !== null &&
    "name" in value &&
    typeof (value as { name: unknown }).name === "string" &&
    "run" in value &&
    typeof (value as { run: unknown }).run === "function"
  );
}

async function runWorker(): Promise<void> {
  const [, , taskFilePath, rawArgsJson] = process.argv;
  const proxyUrl = process.env.HOLTBURGER_AGENT_PROXY_URL;
  const fallbackTaskName = process.env.HOLTBURGER_AGENT_TASK_NAME ?? "task";
  const taskId = process.env.HOLTBURGER_AGENT_TASK_ID;

  if (!taskFilePath) {
    throw new Error("worker-entry requires <taskFilePath> argument");
  }
  if (!proxyUrl) {
    throw new Error("worker-entry requires HOLTBURGER_AGENT_PROXY_URL environment variable");
  }

  const args: TaskArgs = rawArgsJson ? (JSON.parse(rawArgsJson) as TaskArgs) : {};
  const lifecycle = new WorkerLifecycleController();

  process.on("message", (raw: unknown) => {
    if (typeof raw !== "object" || raw === null || !("type" in raw)) {
      return;
    }
    const msg = raw as SupervisorToWorkerMsg;
    switch (msg.type) {
      case "pause":
        lifecycle.markPaused(msg.reasons);
        break;
      case "resume":
        lifecycle.markResumed();
        break;
      case "abort":
        lifecycle.markAborted(msg.reason);
        break;
    }
  });

  process.on("SIGINT", () => lifecycle.markAborted("SIGINT"));
  process.on("SIGTERM", () => lifecycle.markAborted("SIGTERM"));

  /** Query daemon pause state so a late 423 arriving after IPC `resume` never deadlocks the worker. */
  const isDaemonStillPaused = async (): Promise<boolean> => {
    try {
      const res = await fetch(`${proxyUrl.replace(/\/+$/, "")}/daemon/status`, {
        signal: lifecycle.signal,
      });
      if (!res.ok) return true;
      const status = (await res.json()) as Partial<DaemonStatus>;
      return Array.isArray(status.pauseReasons) ? status.pauseReasons.length > 0 : true;
    } catch {
      return !lifecycle.signal.aborted;
    }
  };

  const client = new LiveApiClient({
    baseUrl: proxyUrl,
    caller: "worker",
    ...(taskId ? { taskId } : {}),
    onPaused: async (err) => {
      const genBefore = lifecycle.resumeGeneration;
      if ((await isDaemonStillPaused()) && lifecycle.resumeGeneration === genBefore) {
        lifecycle.markPaused(err.reasons);
        await lifecycle.waitUntilResumed();
      }
      throw new PausedInterruptedError(err.reasons);
    },
  });

  const mod = (await import(pathToFileURL(taskFilePath).href)) as { default?: unknown };
  if (!isTaskDefinition(mod.default)) {
    throw new Error(
      `Task module "${taskFilePath}" must export default defineTask({ name, description, run })`,
    );
  }

  const task = mod.default;
  const taskName = task.name || fallbackTaskName;
  const writeTrace = createTraceWriter(taskName, taskId);
  const info = await client.getInfo(lifecycle.signal).catch(() => null);
  const resolvedProfile = resolveClientProfile(info);
  // Keep `ctx.profile.hud` consistent with HUD no-op gating when `getInfo` fails transiently.
  const profile = info ? resolvedProfile : { ...resolvedProfile, hud: false };
  const state = createStateStore({ identity: stateIdentityFromInfo(info) });

  const ctx: TaskContext = {
    name: taskName,
    client,
    profile,
    signal: lifecycle.signal,
    state,
    isPaused: () => lifecycle.isPaused(),
    checkpoint: () => lifecycle.checkpoint(),
    sleep: (ms) => lifecycle.sleep(ms),
    trace: writeTrace,
    hud: {
      setProgress(lines: string[]) {
        sendWorkerIpc({ type: "progress", lines });
      },
      async toast(message, level = "info", cue) {
        if (!profile.hud) return;
        await client.hudToast(message, level, cue).catch(() => {});
      },
      async markers(specs: LiveApiSchemas["HudMarkerSpec"][]) {
        if (!profile.hud) return;
        const namespaced = specs.map((s) => ({
          ...s,
          namespace: s.namespace ?? taskName,
        }));
        await client.hudUpsertMarkers(namespaced).catch(() => {});
      },
      async clearMarkers() {
        if (!profile.hud) return;
        await client.hudClearMarkers(taskName).catch(() => {});
      },
      async setWaypoint(waypoint) {
        if (!profile.hud) return;
        await client.hudSetWaypoint(waypoint).catch(() => {});
      },
    },
    escalate(reason, details) {
      sendWorkerIpc({
        type: "escalate",
        reason,
        ...(details !== undefined ? { details } : {}),
      });
    },
    beat(category, summary, data) {
      sendWorkerIpc({
        type: "beat",
        category,
        summary,
        ...(data !== undefined ? { data } : {}),
      });
    },
    async sayLocal(message, style = "system") {
      await client.uiPrint(message, style).catch(() => {});
    },
    async sayFellowship(message) {
      await client
        .chat({ kind: "channel", channel: "fellowship", message }, lifecycle.signal)
        .catch(() => {});
    },
  };

  sendWorkerIpc({ type: "ready", task: taskName });
  const taskStartedAt = Date.now();
  writeTrace("task-start", { args });

  try {
    const result = await task.run(ctx, args);
    writeTrace("task-end", { durationMs: Date.now() - taskStartedAt, summary: result.summary });
    await ctx.hud.clearMarkers();
    await sendWorkerIpcAsync({
      type: "complete",
      summary: result.summary,
      ...(result.data !== undefined ? { data: result.data } : {}),
    });
    process.exit(0);
  } catch (err) {
    await ctx.hud.clearMarkers();
    if (err instanceof TaskAbortedError || lifecycle.signal.aborted) {
      writeTrace("task-aborted", { durationMs: Date.now() - taskStartedAt });
      process.exit(0);
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    writeTrace("task-error", { durationMs: Date.now() - taskStartedAt, error: errMsg });
    if (err instanceof Error) {
      process.stderr.write(`${err.stack ?? err.message}\n`);
    } else {
      process.stderr.write(`${String(err)}\n`);
    }
    process.exit(1);
  }
}

runWorker().catch((err) => {
  if (err instanceof Error) {
    process.stderr.write(`${err.stack ?? err.message}\n`);
  } else {
    process.stderr.write(`${String(err)}\n`);
  }
  process.exit(1);
});
