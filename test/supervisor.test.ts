import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HudController } from "../src/daemon/hud.js";
import { InboxQueue } from "../src/daemon/inbox.js";
import {
  TaskSupervisor,
  type TaskWorkerHandle,
  type WorkerSpawner,
} from "../src/daemon/supervisor.js";
import { createTaskTypechecker, TaskTypecheckError } from "../src/daemon/task-typecheck.js";
import type { SupervisorToWorkerMsg, WorkerToSupervisorMsg } from "../src/protocol/types.js";

class FakeWorker implements TaskWorkerHandle {
  readonly sent: SupervisorToWorkerMsg[] = [];
  killed = false;
  private msgListeners: Array<(msg: WorkerToSupervisorMsg) => void> = [];
  private stderrListeners: Array<(chunk: string) => void> = [];
  private exitListeners: Array<(code: number | null, signal: NodeJS.Signals | null) => void> = [];

  send(msg: SupervisorToWorkerMsg): void {
    this.sent.push(msg);
    if (msg.type === "abort") {
      queueMicrotask(() => this.emitExit(0, null));
    }
  }

  kill(): void {
    this.killed = true;
    this.emitExit(null, "SIGKILL");
  }

  onMessage(listener: (msg: WorkerToSupervisorMsg) => void): void {
    this.msgListeners.push(listener);
  }

  onStderr(listener: (chunk: string) => void): void {
    this.stderrListeners.push(listener);
  }

  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void {
    this.exitListeners.push(listener);
  }

  emitMessage(msg: WorkerToSupervisorMsg): void {
    for (const l of this.msgListeners) l(msg);
  }

  emitStderr(chunk: string): void {
    for (const l of this.stderrListeners) l(chunk);
  }

  emitExit(code: number | null, signal: NodeJS.Signals | null): void {
    for (const l of this.exitListeners) l(code, signal);
  }
}

function makeFakeHud(): HudController {
  return {
    setCapabilities: vi.fn(),
    syncStatus: vi.fn().mockResolvedValue(undefined),
    clearStatus: vi.fn().mockResolvedValue(undefined),
    toast: vi.fn().mockResolvedValue(undefined),
    playCue: vi.fn().mockResolvedValue(undefined),
    clearMarkers: vi.fn().mockResolvedValue(undefined),
    printLocal: vi.fn().mockResolvedValue(undefined),
  } as unknown as HudController;
}

describe("TaskSupervisor", () => {
  const tempDirs: string[] = [];

  function createWorkspace(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holtburger-agent-sup-"));
    tempDirs.push(dir);
    const tasksDir = path.join(dir, "src", "tasks");
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(path.join(tasksDir, "combat.ts"), "export default {};\n");
    fs.writeFileSync(path.join(tasksDir, "buff.ts"), "export default {};\n");
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-replaces an active task when running a new task", async () => {
    const rootDir = createWorkspace();
    const inbox = new InboxQueue();
    const hud = makeFakeHud();
    const stopInGame = vi.fn().mockResolvedValue(undefined);
    const workers: FakeWorker[] = [];
    const spawner: WorkerSpawner = () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    };

    const sup = new TaskSupervisor({ rootDir, inbox, hud, stopInGame, spawner });
    sup.setProxyUrl("http://127.0.0.1:9999");

    await sup.runTask("combat");
    expect(sup.mode).toBe("running");
    expect(sup.activeTask?.name).toBe("combat");
    expect(workers.length).toBe(1);

    await sup.runTask("buff");
    expect(workers.length).toBe(2);
    expect(workers[0]?.sent).toContainEqual({ type: "abort", reason: "replaced-by-new-task" });
    expect(sup.activeTask?.name).toBe("buff");
  });

  it("tracks pause reasons independently and requires both h3d unpause and /bot resume", async () => {
    const rootDir = createWorkspace();
    const inbox = new InboxQueue();
    const hud = makeFakeHud();
    const stopInGame = vi.fn().mockResolvedValue(undefined);
    const worker = new FakeWorker();

    const sup = new TaskSupervisor({
      rootDir,
      inbox,
      hud,
      stopInGame,
      spawner: () => worker,
    });
    sup.setProxyUrl("http://127.0.0.1:9999");

    await sup.runTask("combat");
    await sup.addPauseReason("user-takeover");
    expect(sup.mode).toBe("paused");
    expect(stopInGame).toHaveBeenCalledTimes(1);
    expect(worker.sent).toContainEqual({ type: "pause", reasons: ["user-takeover"] });

    await sup.addPauseReason("client-paused", false);
    expect(sup.getPauseReasons()).toEqual(["user-takeover", "client-paused"]);

    // User resumes while h3d is still paused -> remains paused.
    const firstResume = await sup.resumeByUser();
    expect(firstResume.resumed).toBe(false);
    expect(sup.mode).toBe("paused");

    // h3d unpauses -> all reasons cleared -> resumes worker.
    await sup.clearPauseReason("client-paused");
    expect(sup.mode).toBe("running");
    expect(worker.sent[worker.sent.length - 1]).toEqual({ type: "resume" });
  });

  it("isolates worker crashes and pushes stack + lastCommand to inbox", async () => {
    const rootDir = createWorkspace();
    const inbox = new InboxQueue();
    const hud = makeFakeHud();
    const stopInGame = vi.fn().mockResolvedValue(undefined);
    const worker = new FakeWorker();

    const sup = new TaskSupervisor({
      rootDir,
      inbox,
      hud,
      stopInGame,
      spawner: () => worker,
    });
    sup.setProxyUrl("http://127.0.0.1:9999");

    await sup.runTask("combat");
    sup.recordLastCommand("cast-spell");
    worker.emitStderr("ReferenceError: badSpell is not defined\n  at combat.ts:42");
    worker.emitExit(1, null);

    const waited = await inbox.wait({ timeoutMs: 500 });
    expect(waited.events.length).toBe(1);
    const failed = waited.events[0];
    expect(failed?.kind).toBe("task-failed");
    if (failed?.kind === "task-failed") {
      expect(failed.task).toBe("combat");
      expect(failed.lastCommand).toBe("cast-spell");
      expect(failed.stack).toContain("ReferenceError");
    }
    expect(sup.mode).toBe("standby");
    expect(sup.activeTask).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hud.printLocal).toHaveBeenCalledWith(
      expect.stringContaining("[combat] Error:"),
      "error",
    );
    expect(hud.syncStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        thinking: expect.objectContaining({ message: "Diagnosing combat error..." }),
      }),
    );
  });

  it("transitions to standby before waking inbox on graceful task completion", async () => {
    const rootDir = createWorkspace();
    const inbox = new InboxQueue();
    const hud = makeFakeHud();
    const stopInGame = vi.fn().mockResolvedValue(undefined);
    const worker = new FakeWorker();

    const sup = new TaskSupervisor({
      rootDir,
      inbox,
      hud,
      stopInGame,
      spawner: () => worker,
    });
    sup.setProxyUrl("http://127.0.0.1:9999");

    await sup.runTask("buff");
    const pendingWait = inbox.wait({ timeoutMs: 500 });
    worker.emitMessage({ type: "complete", summary: "All fresh." });

    const waited = await pendingWait;
    expect(waited.events[0]?.kind).toBe("task-finished");
    expect(sup.mode).toBe("standby");
    expect(sup.activeTask).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hud.syncStatus).toHaveBeenLastCalledWith(
      expect.objectContaining({
        thinking: expect.objectContaining({ message: "Planning next step after buff..." }),
      }),
    );
  });

  it("serializes concurrent runTask calls so replaced workers are aborted before the next spawns", async () => {
    const rootDir = createWorkspace();
    const inbox = new InboxQueue();
    const hud = makeFakeHud();
    const stopInGame = vi.fn().mockResolvedValue(undefined);
    const spawned: Array<{ id: string; worker: FakeWorker }> = [];
    const spawner: WorkerSpawner = ({ taskId }) => {
      const worker = new FakeWorker();
      spawned.push({ id: taskId, worker });
      return worker;
    };

    const sup = new TaskSupervisor({ rootDir, inbox, hud, stopInGame, spawner });
    sup.setProxyUrl("http://127.0.0.1:9999");

    await Promise.all([sup.runTask("combat"), sup.runTask("buff")]);

    expect(spawned).toHaveLength(2);
    expect(spawned[0]?.worker.sent).toContainEqual({
      type: "abort",
      reason: "replaced-by-new-task",
    });
    expect(sup.activeTask?.id).toBe(spawned[1]?.id);
    expect(sup.activeTask?.name).toBe("buff");
  });

  it("resolves local-tasks/<name>.ts as fallback while preserving src/tasks/ precedence", async () => {
    const rootDir = createWorkspace();
    const localDir = path.join(rootDir, "local-tasks");
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(path.join(localDir, "my-quest.ts"), "export default {};\n");
    // Same name as core task must never shadow src/tasks/combat.ts.
    fs.writeFileSync(path.join(localDir, "combat.ts"), "export default {};\n");

    const inbox = new InboxQueue();
    const hud = makeFakeHud();
    const stopInGame = vi.fn().mockResolvedValue(undefined);
    const spawnedPaths: string[] = [];
    const spawner: WorkerSpawner = ({ taskFilePath }) => {
      spawnedPaths.push(taskFilePath);
      return new FakeWorker();
    };

    const sup = new TaskSupervisor({ rootDir, inbox, hud, stopInGame, spawner });
    sup.setProxyUrl("http://127.0.0.1:9999");

    await sup.runTask("my-quest");
    expect(spawnedPaths[0]).toBe(path.join(localDir, "my-quest.ts"));

    await sup.runTask("combat");
    expect(spawnedPaths[1]).toBe(path.join(rootDir, "src", "tasks", "combat.ts"));
  });

  it("rejects type-broken local-tasks before aborting active task or spawning a worker", async () => {
    const rootDir = createWorkspace();
    fs.writeFileSync(
      path.join(rootDir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ["src/**/*.ts", "local-tasks/**/*.ts"],
      }),
    );

    const localDir = path.join(rootDir, "local-tasks");
    fs.mkdirSync(localDir, { recursive: true });
    const brokenPath = path.join(localDir, "broken-quest.ts");
    fs.writeFileSync(brokenPath, 'const count: number = "not-a-number";\nexport default count;\n');

    const inbox = new InboxQueue();
    const hud = makeFakeHud();
    const stopInGame = vi.fn().mockResolvedValue(undefined);
    const workers: FakeWorker[] = [];
    const spawner: WorkerSpawner = () => {
      const w = new FakeWorker();
      workers.push(w);
      return w;
    };

    const sup = new TaskSupervisor({
      rootDir,
      inbox,
      hud,
      stopInGame,
      spawner,
      validateTaskFile: createTaskTypechecker(rootDir),
    });
    sup.setProxyUrl("http://127.0.0.1:9999");

    // Start a valid core task first.
    await sup.runTask("combat");
    expect(sup.activeTask?.name).toBe("combat");
    expect(workers).toHaveLength(1);

    // Type-broken local task must fail loudly without aborting the running task or spawning.
    await expect(sup.runTask("broken-quest")).rejects.toThrow(TaskTypecheckError);
    expect(workers).toHaveLength(1);
    expect(workers[0]?.sent).toEqual([]);
    expect(sup.activeTask?.name).toBe("combat");

    // Fixing the file invalidates the fingerprint cache and lets it launch cleanly.
    fs.writeFileSync(brokenPath, "const count: number = 42;\nexport default count;\n");
    await sup.runTask("broken-quest");
    expect(workers).toHaveLength(2);
    expect(sup.activeTask?.name).toBe("broken-quest");
  });
});
