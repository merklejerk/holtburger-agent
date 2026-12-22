import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DaemonRecord, LiveApiSchemas } from "../protocol/types.js";
import { LiveApiClient } from "../sdk/client.js";
import { hasSameFloorHostile } from "../sdk/combat.js";
import { createStateStore } from "../sdk/state.js";
import { HudController } from "./hud.js";
import { InboxQueue, parseFellowshipTrigger, parseLocalControlCommand } from "./inbox.js";
import { LiveApiBridge } from "./live-api-bridge.js";
import { createDaemonServer } from "./server.js";
import { SessionRecorder } from "./session-log.js";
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

const STREAM_EMOTE_COOLDOWN_MS = 45_000;
const STREAM_EMOTE_TOKENS = ["cheer", "ymca"] as const;

function isStreamModeEnabled(bridge: LiveApiBridge | null): boolean {
  const store = createStateStore({
    identity: {
      worldName: bridge?.info?.worldName ?? null,
      characterName: bridge?.self?.name ?? null,
      characterGuid: bridge?.self?.guid ?? null,
    },
  });
  const charPrefs = store.hasScope("character")
    ? store.get<{ streamMode?: boolean }>("character", "prefs")
    : null;
  if (typeof charPrefs?.streamMode === "boolean") {
    return charPrefs.streamMode;
  }
  return store.get<{ streamMode?: boolean }>("global", "prefs")?.streamMode === true;
}

/**
 * Create a rate-limited post-task celebration hook for stream mode.
 * Fires a verified one-shot soul-emote only when idle in peace mode after notable milestones.
 */
function createStreamMilestoneCelebrator(deps: {
  client: LiveApiClient;
  getBridge: () => LiveApiBridge | null;
  isIdle: () => boolean;
}): (taskName: string, data?: Record<string, unknown>) => Promise<void> {
  let lastEmoteAt = 0;
  let emoteIndex = 0;
  return async (taskName, data) => {
    const bridge = deps.getBridge();
    if (!isStreamModeEnabled(bridge)) return;
    const now = Date.now();
    if (now - lastEmoteAt < STREAM_EMOTE_COOLDOWN_MS) return;
    if (!deps.isIdle()) return;
    if (bridge?.info?.lifecycle !== "in-world" || bridge.self?.combatMode !== "peace") {
      return;
    }
    const bigCombatWin = taskName === "combat" && Number(data?.kills ?? 0) >= 3;
    const rareLootWin =
      taskName === "loot" && Array.isArray(data?.raresLooted) && data.raresLooted.length > 0;
    if (!bigCombatWin && !rareLootWin) return;
    lastEmoteAt = now;
    const token = STREAM_EMOTE_TOKENS[emoteIndex++ % STREAM_EMOTE_TOKENS.length] ?? "cheer";
    await deps.client
      .command({ kind: "chat", action: { kind: "soul-emote", token } }, { until: "accepted" })
      .catch(() => {});
  };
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

  let bridge: LiveApiBridge | null = null;
  const sessionLog = new SessionRecorder({
    rootDir,
    apiUrl,
    characterName: () => bridge?.self?.name ?? bridge?.info?.characterName ?? null,
  });

  const onLongThinking = async (): Promise<void> => {
    if (!isStreamModeEnabled(bridge)) return;
    if (bridge?.info?.lifecycle !== "in-world" || bridge.self?.combatMode !== "peace") {
      return;
    }
    const combat = await client.getCombat().catch(() => null);
    if ((combat?.recentAttackers?.length ?? 0) > 0) return;
    await client
      .command(
        { kind: "chat", action: { kind: "soul-emote", token: "scratch head" } },
        { until: "accepted" },
      )
      .catch(() => {});
  };

  const supervisor: TaskSupervisor = new TaskSupervisor({
    rootDir,
    inbox,
    hud,
    stopInGame,
    sessionLog,
    onLongThinking,
    onTaskCompleted: createStreamMilestoneCelebrator({
      client,
      getBridge: () => bridge,
      isIdle: () => supervisor.mode === "standby" && !supervisor.isPaused(),
    }),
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

  const liveBridge = new LiveApiBridge(apiUrl, client, {
    onConnected: (info) => {
      hud.setCapabilities(info.capabilities);
      void (async () => {
        if (info.automationPaused) {
          await supervisor.addPauseReason("client-paused", false);
        } else {
          await supervisor.clearPauseReason("client-paused");
        }
        await supervisor.syncHud();
        if (info.lifecycle === "in-world" && hud.hasStickyMarkers()) {
          await liveBridge.refreshSelf();
          await hud.syncStickyMarkersForLocation(liveBridge.self?.position?.landblockId ?? null);
        }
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
      void handleLiveApiEvent(
        envelope,
        client,
        liveBridge,
        inbox,
        supervisor,
        hud,
        standbyDefense,
        sessionLog,
      );
    },
  });
  bridge = liveBridge;

  const { server, listen } = createDaemonServer({
    apiUrl,
    startedAt,
    client,
    bridge: liveBridge,
    inbox,
    supervisor,
    hud,
    sessionLog,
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
    sessionLog.finalizeCurrentSession();
    await hud.clearMarkers(null);
    await hud.clearStatus();
    await hud.printLocal("holtburger-agent detached.");
    liveBridge.stop();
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

  await liveBridge.start();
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
  sessionLog: SessionRecorder,
): Promise<void> {
  const event = envelope.event;
  sessionLog.recordLiveApiEvent(envelope, bridge.getSelfSummary(), bridge.self?.position ?? null);

  switch (event.kind) {
    case "user-message": {
      const control = parseLocalControlCommand(event.text);
      if (control !== null) {
        await executeControlCommand(control, inbox, supervisor, hud);
        return;
      }
      sessionLog.recordUserPrompt("local", event.text);
      sessionLog.recordBrainWake("user-message", event.text);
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
      sessionLog.recordUserPrompt("fellowship", commandText, event.speaker.name);
      sessionLog.recordBrainWake("fellowship-message", `${event.speaker.name}: ${commandText}`);
      await supervisor.setThinking(`Fellowship (${event.speaker.name}): ${commandText}`);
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
      // taking damage (or low HP) with a reachable same-floor hostile, launch single-target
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
        if (!hasSameFloorAttacker) {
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
      if (event.lifecycle.kind === "in-world" && hud.hasStickyMarkers()) {
        await bridge.refreshSelf();
        await hud.syncStickyMarkersForLocation(bridge.self?.position?.landblockId ?? null);
      }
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
