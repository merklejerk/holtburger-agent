import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { HudController } from "../src/daemon/hud.js";
import { InboxQueue } from "../src/daemon/inbox.js";
import { createDaemonServer } from "../src/daemon/server.js";
import { TaskSupervisor } from "../src/daemon/supervisor.js";
import {
  EXPIRING_BUFF_THRESHOLD_SEC,
  MAX_MAIN_PACK_SLOTS,
  MAX_SIDE_PACKS,
  OVERBURDENED_THRESHOLD,
} from "../src/sdk/audit-loadout.js";
import { BotPausedError, LiveApiClient, type LiveApiError } from "../src/sdk/client.js";
import type { CriticFinding } from "../src/sdk/critic.js";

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

  it("echoes burden, inventorySlots, sidePackCount, and expiringBuffs warnings on POST /daemon/run", async () => {
    const mockH3d = http.createServer((req, res) => {
      const path = req.url?.split("?")[0];
      res.writeHead(200, { "content-type": "application/json" });
      if (path === "/v1/self") {
        res.end(JSON.stringify({ guid: 100, burden: OVERBURDENED_THRESHOLD + 0.12 }));
        return;
      }
      if (path === "/v1/inventory") {
        res.end(
          JSON.stringify({
            containers: [
              {
                guid: 100,
                name: "Main",
                itemCapacity: MAX_MAIN_PACK_SLOTS,
                packCapacity: 7,
                usedItemSlots: 0,
                usedPackSlots: 0,
                pendingItemCount: 0,
                items: [],
              },
            ],
            openWorldContainer: null,
          }),
        );
        return;
      }
      if (path === "/v1/self/enchantments") {
        res.end(
          JSON.stringify({
            groups: [],
            instances: [
              {
                kind: "beneficial",
                key: { spellId: 99 },
                spellCategory: 99,
                remainingSeconds: Math.max(1, EXPIRING_BUFF_THRESHOLD_SEC - 120),
              },
            ],
          }),
        );
        return;
      }
      if (path === "/v1/content/spells") {
        res.end(JSON.stringify([{ id: 99, name: "Quickness Self VI" }]));
        return;
      }
      res.end(JSON.stringify({}));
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
    const fakeSupervisor = {
      mode: "running",
      activeTask: null,
      multiplayer: false,
      getPauseReasons: () => [],
      runTask: vi.fn(async (task: string) => ({
        id: "t1",
        name: task,
        filePath: "src/tasks/travel.ts",
        startedAt: Date.now(),
        progressLines: [],
        lastCommand: null,
      })),
    } as unknown as TaskSupervisor;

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
      supervisor: fakeSupervisor,
      onShutdown: async () => {},
    });
    servers.push(server);
    const daemonPort = await listen(0);

    const runRes = await fetch(`http://127.0.0.1:${daemonPort}/daemon/run`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "travel", args: { coords: "18.4N, 22.8W" } }),
    });
    expect(runRes.status).toBe(200);
    const body = (await runRes.json()) as {
      ok: boolean;
      burden?: number;
      sidePackCount?: number;
      inventorySlots?: { used: number; capacity: number; free: number; sidePackCount: number };
      expiringBuffs?: Array<{ spellName: string }>;
      warnings?: string[];
    };
    expect(body.ok).toBe(true);
    expect(body.burden).toBe(1.12);
    expect(body.sidePackCount).toBe(0);
    expect(body.inventorySlots).toEqual({
      used: 0,
      capacity: MAX_MAIN_PACK_SLOTS,
      free: MAX_MAIN_PACK_SLOTS,
      sidePackCount: 0,
    });
    expect(body.expiringBuffs?.[0]?.spellName).toBe("Quickness Self VI");
    expect(body.warnings?.some((w) => w.includes("OVERBURDENED:"))).toBe(true);
    expect(body.warnings?.some((w) => w.includes(`0/${MAX_SIDE_PACKS} side packs`))).toBe(true);
    expect(body.warnings?.some((w) => w.includes("Quickness Self VI"))).toBe(true);
  });

  it("routes Critic findings via pull injection into strategist-context/sre-context and push callback on high severity", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "hb-proxy-critic-"));
    try {
      const mockH3d = http.createServer((req, res) => {
        const reqPath = req.url?.split("?")[0];
        res.writeHead(200, { "content-type": "application/json" });
        if (reqPath === "/v1/info") {
          res.end(
            JSON.stringify({
              worldName: "Coldeve",
              characterName: "Clank Hill",
              characterGuid: 0x5006d548,
              lifecycle: "in-world",
            }),
          );
          return;
        }
        if (reqPath === "/v1/self") {
          res.end(JSON.stringify({ guid: 0x5006d548, name: "Clank Hill", burden: 0.5 }));
          return;
        }
        if (reqPath === "/v1/self/sheet") {
          res.end(
            JSON.stringify({
              vitae: 1,
              level: { unspentXp: "0", unspentSkillPoints: 0 },
              attributes: [],
              vitals: [],
              skills: [],
            }),
          );
          return;
        }
        if (reqPath === "/v1/inventory") {
          res.end(JSON.stringify({ containers: [], openWorldContainer: null }));
          return;
        }
        if (reqPath === "/v1/equipment") {
          res.end(JSON.stringify({ items: [] }));
          return;
        }
        if (reqPath === "/v1/self/enchantments") {
          res.end(JSON.stringify({ groups: [], instances: [] }));
          return;
        }
        if (reqPath === "/v1/content/spells") {
          res.end(JSON.stringify([]));
          return;
        }
        res.end(JSON.stringify({}));
      });
      servers.push(mockH3d);
      const mockPort = await new Promise<number>((resolve) => {
        mockH3d.listen(0, "127.0.0.1", () => {
          const addr = mockH3d.address();
          resolve(typeof addr === "object" && addr ? addr.port : 0);
        });
      });

      const recordedBatches: CriticFinding[][] = [];
      const apiUrl = `http://127.0.0.1:${mockPort}`;
      const inbox = new InboxQueue();
      const fakeSupervisor = {
        mode: "standby",
        activeTask: null,
        multiplayer: false,
        getPauseReasons: () => [],
      } as unknown as TaskSupervisor;

      const { server, listen } = createDaemonServer({
        rootDir: tmpRoot,
        apiUrl,
        startedAt: Date.now(),
        client: new LiveApiClient({ baseUrl: apiUrl }),
        bridge: {
          connected: true,
          info: {
            worldName: "Coldeve",
            characterName: "Clank Hill",
            characterGuid: 0x5006d548,
          } as unknown as NonNullable<Parameters<typeof createDaemonServer>[0]["bridge"]["info"]>,
          latestEventSeq: 1,
          getSelfSummary: () => null,
          refreshSelf: async () => {},
        },
        inbox,
        supervisor: fakeSupervisor,
        onCriticFindingsRecorded: (recorded) => recordedBatches.push(recorded),
        onShutdown: async () => {},
      });
      servers.push(server);
      const daemonPort = await listen(0);
      const base = `http://127.0.0.1:${daemonPort}`;

      const recRes = await fetch(`${base}/daemon/critic-record`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify([
          {
            owner: "strategist",
            severity: "medium",
            dedupeKey: "missing-impen-armor",
            evidenceTs: 1_798_700_000_000,
            symptom: "0/8 armor pieces have Impenetrability",
            hypothesis: "Item Enchantment untrained",
          },
          {
            owner: "sre",
            severity: "high",
            dedupeKey: "silent-stall",
            evidenceTs: 1_798_700_001_000,
            symptom: "60s idle with no waiter",
            hypothesis: "Dropped wait loop",
          },
        ]),
      });
      expect(recRes.status).toBe(200);
      const recBody = (await recRes.json()) as { recorded: CriticFinding[] };
      expect(recBody.recorded).toHaveLength(2);
      expect(recordedBatches).toHaveLength(1);

      // Pull-side delivery into strategist-context (strategist finding + progressionDigest).
      const stratRes = await fetch(`${base}/daemon/strategist-context`);
      expect(stratRes.status).toBe(200);
      const stratBody = (await stratRes.json()) as {
        openCriticFindings: CriticFinding[];
        progressionDigest: { selfOnlyCoverage: { hasItemEnchantment: boolean } };
      };
      expect(stratBody.openCriticFindings).toHaveLength(1);
      expect(stratBody.openCriticFindings[0]?.dedupeKey).toBe("missing-impen-armor");
      expect(stratBody.progressionDigest.selfOnlyCoverage.hasItemEnchantment).toBe(false);

      // Pull-side delivery into sre-context (sre finding + timeline).
      const sreRes = await fetch(`${base}/daemon/sre-context`);
      expect(sreRes.status).toBe(200);
      const sreBody = (await sreRes.json()) as {
        openCriticFindings: CriticFinding[];
        timeline: string[];
      };
      expect(sreBody.openCriticFindings).toHaveLength(1);
      expect(sreBody.openCriticFindings[0]?.dedupeKey).toBe("silent-stall");
      expect(Array.isArray(sreBody.timeline)).toBe(true);

      // Resolve SRE finding -> disappears from openCriticFindings.
      const sreId = sreBody.openCriticFindings[0]?.id ?? "";
      const resResolve = await fetch(`${base}/daemon/critic-resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: sreId,
          status: "addressed",
          by: "sre",
          note: "Fixed stall",
        }),
      });
      expect(resResolve.status).toBe(200);

      const sreAfter = (await (await fetch(`${base}/daemon/sre-context`)).json()) as {
        openCriticFindings: CriticFinding[];
      };
      expect(sreAfter.openCriticFindings).toHaveLength(0);

      // Critic context surfaces open findings, timeline, and progressionDigest.
      const criticCtxRes = await fetch(`${base}/daemon/critic-context`);
      expect(criticCtxRes.status).toBe(200);
      const criticCtx = (await criticCtxRes.json()) as {
        openFindings: CriticFinding[];
        timeline: string[];
        progressionDigest: { unspentCredits: number };
      };
      expect(criticCtx.openFindings).toHaveLength(1);
      expect(criticCtx.openFindings[0]?.dedupeKey).toBe("missing-impen-armor");
      expect(Array.isArray(criticCtx.timeline)).toBe(true);
      expect(criticCtx.progressionDigest.unspentCredits).toBe(0);

      // Invalid finding payloads return HTTP 400; unknown resolve IDs return HTTP 404.
      const invalidRecRes = await fetch(`${base}/daemon/critic-record`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ owner: "invalid" }),
      });
      expect(invalidRecRes.status).toBe(400);

      const missingResolveRes = await fetch(`${base}/daemon/critic-resolve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: "cf-nonexistent", status: "dismissed", by: "sre" }),
      });
      expect(missingResolveRes.status).toBe(404);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("guards /daemon/idle against live hostiles, warns in dungeons, and auto-clears on gameplay commands", async () => {
    let selfLandblock = 0xa9b4_0019; // Outdoor Holtburg
    let recentAttackers: number[] = [];
    let nearbyMonsters: Array<Record<string, unknown>> = [];

    const mockH3d = http.createServer(async (req, res) => {
      if (req.url === "/v1/self") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            guid: 0x5006d71c,
            name: "Netherclank",
            health: 219,
            healthMax: 219,
            stamina: 298,
            staminaMax: 298,
            mana: 367,
            manaMax: 367,
            combatMode: "peace",
            position: { landblockId: selfLandblock, coords: { x: 10, y: 10, z: 0 } },
          }),
        );
        return;
      }
      if (req.url === "/v1/combat") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ recentAttackers }));
        return;
      }
      if (req.url?.startsWith("/v1/entities")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(nearbyMonsters));
        return;
      }
      if (req.url === "/v1/command" && req.method === "POST") {
        for await (const _chunk of req) {
          // drain body
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ accepted: true, settled: true, timedOut: false }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(mockH3d);
    await new Promise<void>((resolve) => mockH3d.listen(0, "127.0.0.1", resolve));
    const h3dPort = (mockH3d.address() as { port: number }).port;
    const apiUrl = `http://127.0.0.1:${h3dPort}`;

    let idleState: { reason: string; quiet: boolean; enteredAt: number } | null = null;
    const inbox = new InboxQueue();
    const hud = makeFakeHud();
    const supervisor = new TaskSupervisor({
      rootDir: process.cwd(),
      inbox,
      hud,
      stopInGame: async () => {},
    });
    const daemon = createDaemonServer({
      apiUrl,
      startedAt: Date.now(),
      client: new LiveApiClient({ baseUrl: apiUrl }),
      bridge: {
        connected: true,
        info: {
          accountName: "test",
          apiVersion: "1.0",
          client: "holtburger-cli",
          capabilities: [],
          lifecycle: "in-world",
          lifecycleDetail: { kind: "in-world" },
          movementPolicy: "navigation",
          worldGeneration: 1,
          automationPaused: false,
          entityCollisionEnabled: false,
          latestEventSeq: 1,
        },
        latestEventSeq: 1,
        getSelfSummary: () => null,
        refreshSelf: async () => {},
      },
      inbox,
      supervisor,
      hud,
      getIdleState: () => idleState,
      setIdleState: (next) => {
        idleState = next;
      },
      onActivityDetected: () => {
        idleState = null;
      },
      onShutdown: async () => {},
    });
    servers.push(daemon.server);
    const daemonPort = await daemon.listen(0);
    const base = `http://127.0.0.1:${daemonPort}`;

    // Nearby hostile within 30m -> hard-rejected with 409.
    nearbyMonsters = [
      {
        guid: 0x80000001,
        name: "Copper Legion Castle Guard",
        isHostile: true,
        isDead: false,
        distanceToSelf: 12,
        position: { landblockId: selfLandblock, coords: { x: 22, y: 10, z: 0 } },
      },
    ];
    const unsafeRes = await fetch(`${base}/daemon/idle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Goal complete" }),
    });
    expect(unsafeRes.status).toBe(409);
    expect(idleState).toBeNull();

    // Recent attacker even with no nearby entity -> hard-rejected with 409.
    nearbyMonsters = [];
    recentAttackers = [0x80000001];
    const attackerRes = await fetch(`${base}/daemon/idle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Goal complete" }),
    });
    expect(attackerRes.status).toBe(409);
    expect(idleState).toBeNull();

    // Clear outdoor town -> succeeds cleanly without warnings and shows in /daemon/status.
    recentAttackers = [];
    const okRes = await fetch(`${base}/daemon/idle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Goal complete: Lv 60" }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      ok: boolean;
      idle: { reason: string; quiet: boolean };
      warnings?: string[];
    };
    expect(okBody.idle.reason).toBe("Goal complete: Lv 60");
    expect(okBody.idle.quiet).toBe(false);
    expect(okBody.warnings).toBeUndefined();

    const statusBody = (await (await fetch(`${base}/daemon/status`)).json()) as {
      idle: { reason: string } | null;
    };
    expect(statusBody.idle?.reason).toBe("Goal complete: Lv 60");

    // Chat (`./bot say`) must NOT clear idle mode, while a real gameplay command DOES clear it.
    await fetch(`${base}/v1/command`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-holtburger-agent-caller": "cli" },
      body: JSON.stringify({
        command: { kind: "chat", action: { kind: "say", message: "Chilling at Lv 60!" } },
      }),
    });
    expect(idleState).not.toBeNull();

    await fetch(`${base}/v1/command`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-holtburger-agent-caller": "cli" },
      body: JSON.stringify({ command: { kind: "recall", destination: "lifestone" } }),
    });
    expect(idleState).toBeNull();

    // Non-hub indoor dungeon cell succeeds with a respawn soft-warning and supports quiet + clear.
    selfLandblock = 0x5d47_016b;
    const dungeonRes = await fetch(`${base}/daemon/idle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Waiting on owner", quiet: true }),
    });
    expect(dungeonRes.status).toBe(200);
    const dungeonBody = (await dungeonRes.json()) as {
      idle: { quiet: boolean };
      warnings?: string[];
    };
    expect(dungeonBody.idle.quiet).toBe(true);
    expect(dungeonBody.warnings?.[0]).toMatch(/indoor dungeon cell/i);

    const clearRes = await fetch(`${base}/daemon/idle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clear: true }),
    });
    expect(clearRes.status).toBe(200);
    expect(idleState).toBeNull();
  });
});
