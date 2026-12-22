import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HudController } from "../src/daemon/hud.js";
import { InboxQueue } from "../src/daemon/inbox.js";
import { createDaemonServer } from "../src/daemon/server.js";
import { TaskSupervisor } from "../src/daemon/supervisor.js";
import { BotPausedError, LiveApiClient, type LiveApiError } from "../src/sdk/client.js";

function makeFakeHud(): HudController {
  return {
    setCapabilities: vi.fn(),
    syncStatus: vi.fn().mockResolvedValue(undefined),
    clearStatus: vi.fn().mockResolvedValue(undefined),
    toast: vi.fn().mockResolvedValue(undefined),
    playCue: vi.fn().mockResolvedValue(undefined),
    clearMarkers: vi.fn().mockResolvedValue(undefined),
    clearStickyMarkers: vi.fn(),
    getStickyMarkerSummary: vi.fn().mockReturnValue([]),
    setStickyMarkers: vi.fn(),
    printLocal: vi.fn().mockResolvedValue(undefined),
  } as unknown as HudController;
}

describe("daemon gated /v1/* proxy", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it("blocks gameplay commands with 423 bot_paused while allowing HUD and read calls", async () => {
    const receivedCommands: string[] = [];

    const mockH3d = http.createServer(async (req, res) => {
      if (req.url === "/v1/info") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            apiVersion: "1.0",
            client: "h3d",
            capabilities: ["h3d.hud"],
            lifecycle: "in-world",
            lifecycleDetail: { kind: "in-world" },
            worldGeneration: 1,
            automationPaused: false,
            entityCollisionEnabled: true,
            latestEventSeq: 1,
          }),
        );
        return;
      }

      if (req.url?.startsWith("/v1/screenshot") && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            contentType: "image/jpeg",
            dataBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
            camera: {
              width: 640,
              height: 360,
              position: { landblockId: 0x880202c0, coords: { x: 239, y: -16, z: 2.5 } },
              forward: { x: -1, y: 0, z: 0 },
              right: { x: 0, y: 1, z: 0 },
              up: { x: 0, y: 0, z: 1 },
              fovYDeg: 75,
              aspect: 1.777778,
              near: 0.1,
              far: 2000,
            },
          }),
        );
        return;
      }

      if (req.url === "/v1/command" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          command: { kind: string };
        };
        receivedCommands.push(body.command.kind);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accepted: true,
            latestEventSeq: 2,
            settled: true,
            timedOut: false,
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
    servers.push(mockH3d);

    const mockPort = await new Promise<number>((resolve) => {
      mockH3d.listen(0, "127.0.0.1", () => {
        const addr = mockH3d.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    const apiUrl = `http://127.0.0.1:${mockPort}`;
    const inbox = new InboxQueue();
    const hud = makeFakeHud();
    const sup = new TaskSupervisor({
      rootDir: process.cwd(),
      inbox,
      hud,
      stopInGame: async () => {},
    });

    const { server, listen } = createDaemonServer({
      apiUrl,
      startedAt: Date.now(),
      client: new LiveApiClient({ baseUrl: apiUrl }),
      bridge: {
        connected: true,
        info: null,
        latestEventSeq: 1,
        getSelfSummary: () => null,
        refreshSelf: async () => {},
      },
      inbox,
      supervisor: sup,
      onShutdown: async () => {},
    });
    servers.push(server);
    const daemonPort = await listen(0);
    const proxyClient = new LiveApiClient({
      baseUrl: `http://127.0.0.1:${daemonPort}`,
      caller: "cli",
    });

    // Pause the bot -> gameplay commands must be rejected with BotPausedError.
    await sup.addPauseReason("user-takeover", false);

    await expect(proxyClient.command({ kind: "stop-movement" })).rejects.toBeInstanceOf(
      BotPausedError,
    );
    expect(receivedCommands).toEqual([]);

    // Reads, screenshots (+ frame-atomic camera projection), and HUD/ui-print must still pass through while paused.
    const info = await proxyClient.getInfo();
    expect(info.client).toBe("h3d");

    const shot = await proxyClient.getScreenshot({ maxWidth: 640, quality: 0.7 });
    expect(shot.contentType).toBe("image/jpeg");
    expect(Array.from(shot.bytes)).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    expect(shot.camera).toMatchObject({ width: 640, height: 360, fovYDeg: 75 });

    await proxyClient.uiPrint("still visible while paused");
    await proxyClient.hudSetStatus("paused panel", "holtburger-agent");
    expect(receivedCommands).toEqual(["ui-print", "hud-set-status"]);

    // Resume -> gameplay commands pass through again.
    await sup.resumeByUser();
    await proxyClient.command({ kind: "stop-movement" });
    expect(receivedCommands).toEqual(["ui-print", "hud-set-status", "stop-movement"]);

    // Malformed JSON on /daemon/run returns HTTP 400 (not 500).
    const badRes = await fetch(`http://127.0.0.1:${daemonPort}/daemon/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad-json",
    });
    expect(badRes.status).toBe(400);

    // Worker with no active task (or stale taskId) is rejected with 409 stale_worker_task.
    const staleWorkerClient = new LiveApiClient({
      baseUrl: `http://127.0.0.1:${daemonPort}`,
      caller: "worker",
      taskId: "task-stale",
    });
    await expect(staleWorkerClient.command({ kind: "stop-movement" })).rejects.toMatchObject({
      status: 409,
      code: "stale_worker_task",
    } satisfies Partial<LiveApiError>);
  });
});
