import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DaemonRecord, LiveApiSchemas } from "../protocol/types.js";
import { LiveApiClient } from "../sdk/client.js";
import { hasSameFloorHostile } from "../sdk/combat.js";
import { HudController } from "./hud.js";
import { InboxQueue, parseFellowshipTrigger, parseLocalControlCommand } from "./inbox.js";
import { LiveApiBridge } from "./live-api-bridge.js";
import { createDaemonServer } from "./server.js";
import { TaskSupervisor } from "./supervisor.js";

function getRootDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "..", "..");
}

function getRecordPath(rootDir: string): string {
  return path.join(rootDir, ".bot", "daemon.json");
}

function writeDaemonRecord(rootDir: string, record: DaemonRecord): void {
  const dir = path.join(rootDir, ".bot");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(getRecordPath(rootDir), `${JSON.stringify(record, null, 2)}\n`, "utf8");
}

function removeDaemonRecordIfOwned(rootDir: string): void {
  const recordPath = getRecordPath(rootDir);
  try {
    const raw = fs.readFileSync(recordPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonRecord>;
    if (parsed.pid === process.pid) {
      fs.unlinkSync(recordPath);
    }
  } catch {
    // Already removed or unreadable.
  }
}

async function main(): Promise<void> {
  const rootDir = getRootDir();
  const rawUrl = process.env.HOLTBURGER_URL?.trim();
  if (!rawUrl) {
    throw new Error(
      "HOLTBURGER_URL environment variable is required to start the holtburger-agent daemon.",
    );
  }
  const apiUrl = rawUrl.replace(/\/+$/, "");
  const initialMultiplayer = process.env.HOLTBURGER_AGENT_MULTIPLAYER === "true";
  const requestedPort = Number(process.env.HOLTBURGER_AGENT_IPC_PORT ?? "0");
  const startedAt = Date.now();

  const client = new LiveApiClient({ baseUrl: apiUrl, caller: "daemon" });
  const inbox = new InboxQueue();
  const hud = new HudController(client);

  const stopInGame = async (): Promise<void> => {
    await Promise.allSettled([
      client.command({ kind: "stop-movement" }, { until: "accepted" }),
      client.command({ kind: "stop-combat" }, { until: "accepted" }),
    ]);
  };

  const supervisor = new TaskSupervisor({
    rootDir,
    inbox,
    hud,
    stopInGame,
  });

  if (initialMultiplayer) {
    await supervisor.setMultiplayer(true);
  }

  let shuttingDown = false;
  const standbyDefense: StandbyDefenseState = {
    lastHealth: null,
    lastCheckAt: 0,
    lastTriggeredAt: 0,
    inFlight: false,
  };

  const bridge = new LiveApiBridge(apiUrl, client, {
    onConnected: (info) => {
      hud.setCapabilities(info.capabilities);
      void (async () => {
        if (info.automationPaused) {
          await supervisor.addPauseReason("client-paused", false);
        } else {
          await supervisor.clearPauseReason("client-paused");
        }
        await supervisor.syncHud();
        await hud.printLocal(
          `holtburger-agent attached (${info.characterName ?? info.lifecycle}). Use /bot <request>.`,
        );
        await hud.playCue("info");
      })();
    },
    onDisconnected: () => {
      // Auto-reconnect runs inside LiveApiBridge.
    },
    onEvent: (envelope) => {
      void handleLiveApiEvent(envelope, client, bridge, inbox, supervisor, hud, standbyDefense);
    },
  });

  const { server, listen } = createDaemonServer({
    apiUrl,
    startedAt,
    client,
    bridge,
    inbox,
    supervisor,
    onShutdown: async () => {
      await shutdown();
    },
  });

  async function shutdown(): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    inbox.closeAllWaiters();
    await supervisor.stopTask("daemon-shutdown", false);
    await hud.clearMarkers(null);
    await hud.clearStatus();
    await hud.printLocal("holtburger-agent detached.");
    bridge.stop();
    removeDaemonRecordIfOwned(rootDir);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.exit(0);
  }

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  const ipcPort = await listen(Number.isFinite(requestedPort) ? requestedPort : 0);
  supervisor.setProxyUrl(`http://127.0.0.1:${ipcPort}`);

  writeDaemonRecord(rootDir, {
    pid: process.pid,
    ipcPort,
    apiUrl,
    startedAt,
  });

  await bridge.start();
}

interface StandbyDefenseState {
  lastHealth: number | null;
  lastCheckAt: number;
  lastTriggeredAt: number;
  inFlight: boolean;
}

async function handleLiveApiEvent(
  envelope: LiveApiSchemas["ApiEventEnvelope"],
  client: LiveApiClient,
  bridge: LiveApiBridge,
  inbox: InboxQueue,
  supervisor: TaskSupervisor,
  hud: HudController,
  standbyDefense: StandbyDefenseState,
): Promise<void> {
  const event = envelope.event;

  switch (event.kind) {
    case "user-message": {
      const control = parseLocalControlCommand(event.text);
      if (control !== null) {
        await executeControlCommand(control, inbox, supervisor, hud);
        return;
      }
      await supervisor.setThinking(event.text);
      inbox.push({
        kind: "user-message",
        source: { kind: "owner", channel: "local" },
        text: event.text,
      });
      return;
    }

    case "channel-message": {
      const selfName = bridge.self?.name ?? bridge.info?.characterName ?? null;
      if (
        selfName &&
        event.message.toLowerCase().includes(`${selfName.toLowerCase()} has discovered`)
      ) {
        await hud.toast(`RARE DROP: ${event.message}`, "success", "alert");
      }
      if (!supervisor.multiplayer || event.channel !== "fellowship") {
        return;
      }
      if (selfName && event.speaker.name.toLowerCase() === selfName.toLowerCase()) {
        return;
      }
      const commandText = parseFellowshipTrigger(event.message);
      if (commandText === null) {
        return;
      }
      inbox.push({
        kind: "fellowship-message",
        source: {
          kind: "fellowship",
          channel: "fellowship",
          speaker: event.speaker.name,
          untrustedRemotePlayer: true,
        },
        text: commandText,
      });
      return;
    }

    case "automation-paused-changed": {
      if (event.paused) {
        await supervisor.addPauseReason("client-paused", false);
      } else {
        await supervisor.clearPauseReason("client-paused");
      }
      return;
    }

    case "navigation-finished": {
      if (
        event.finished.outcome === "interrupted-by-user" &&
        supervisor.activeTask !== null &&
        !supervisor.isPaused()
      ) {
        await supervisor.addPauseReason("user-takeover", true);
      }
      return;
    }

    case "jump-finished": {
      if (
        event.finished.origin === "user" &&
        supervisor.activeTask !== null &&
        !supervisor.isPaused()
      ) {
        await supervisor.addPauseReason("user-takeover", true);
      }
      return;
    }

    case "vitals-updated": {
      // Automatic standby self-defense: when idle (not paused, no active task) and actively
      // taking damage from a same-floor hostile (or critically low HP), launch single-target
      // defensive combat. Avoid hijacking chained commands right after a task finishes.
      const now = Date.now();
      if (
        supervisor.mode !== "standby" ||
        supervisor.isPaused() ||
        bridge.info?.lifecycle !== "in-world"
      ) {
        standbyDefense.lastHealth = null;
        return;
      }
      if (standbyDefense.inFlight || now - standbyDefense.lastCheckAt < 1_000) {
        return;
      }
      standbyDefense.inFlight = true;
      standbyDefense.lastCheckAt = now;
      try {
        const self = await client.getSelf().catch(() => null);
        if (!self) {
          return;
        }
        const prevHealth = standbyDefense.lastHealth;
        standbyDefense.lastHealth = self.health;
        const hpFrac = self.healthMax > 0 ? self.health / self.healthMax : 1;
        const tookDamage = prevHealth !== null && self.health < prevHealth - 2;
        const criticalHealth = hpFrac < 0.45;
        const lowHealth = hpFrac < 0.75;
        if (!tookDamage && !lowHealth) {
          return;
        }
        // Give the Brain a 6s grace window after any task ends unless HP is critical.
        if (!criticalHealth && now - supervisor.lastTaskFinishedAt < 6_000) {
          return;
        }
        if (now - standbyDefense.lastTriggeredAt < 8_000) {
          return;
        }
        // Verify a reachable same-floor attacker actually exists before spawning combat so we
        // never spam combat at safe lifestones or loop on mobs through dungeon floors/ceilings.
        const [combatState, monsters] = await Promise.all([
          client.getCombat().catch(() => null),
          client
            .getEntities({
              category: "monster",
              maxDistance: 20,
              limit: 30,
              includeFacts: true,
              worldOnly: true,
            })
            .catch(() => []),
        ]);
        const recentAttackers = new Set(combatState?.recentAttackers ?? []);
        const selfZ = self.position?.coords.z ?? 0;
        const hasSameFloorAttacker = hasSameFloorHostile(monsters, selfZ, {
          targetingOnly: true,
          recentAttackers,
        });
        if (!hasSameFloorAttacker && !criticalHealth) {
          return;
        }
        standbyDefense.lastTriggeredAt = now;
        await supervisor
          .runTask("combat", { defensive: true, single: true, range: "20" })
          .catch(() => {});
      } finally {
        standbyDefense.inFlight = false;
      }
      return;
    }

    case "lifecycle-changed": {
      inbox.push({
        kind: "lifecycle-changed",
        source: { kind: "system" },
        lifecycle: event.lifecycle.kind,
      });
      return;
    }

    default:
      return;
  }
}

async function executeControlCommand(
  command: ReturnType<typeof parseLocalControlCommand> & string,
  inbox: InboxQueue,
  supervisor: TaskSupervisor,
  hud: HudController,
): Promise<void> {
  switch (command) {
    case "stop": {
      const stopped = await supervisor.stopTask("user-stop");
      await hud.toast(stopped ? "Stopped active task." : "Standing by.", "info");
      break;
    }
    case "pause": {
      await supervisor.addPauseReason("user-command", true);
      break;
    }
    case "resume": {
      await supervisor.resumeByUser();
      break;
    }
    case "mp-on": {
      await supervisor.setMultiplayer(true);
      break;
    }
    case "mp-off": {
      await supervisor.setMultiplayer(false);
      break;
    }
  }

  inbox.push({
    kind: "control-command",
    source: { kind: "owner", channel: "local" },
    command,
  });
}

void main();
