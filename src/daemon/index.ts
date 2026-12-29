import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DaemonRecord, LiveApiSchemas } from "../protocol/types.js";
import { LiveApiClient } from "../sdk/client.js";
import { hasSameFloorHostile, resolveRampHostileLos } from "../sdk/combat.js";
import { createStateStore } from "../sdk/state.js";
import {
  buildStrategistBrief,
  resolveStrategistCadenceMs,
  type StrategistTriggerReason,
  tryLoadBuildDocument,
  tryLoadStrategyDocument,
} from "../sdk/strategy.js";
import { HudController } from "./hud.js";
import { InboxQueue, parseFellowshipTrigger, parseLocalControlCommand } from "./inbox.js";
import { LiveApiBridge } from "./live-api-bridge.js";
import { createDaemonServer } from "./server.js";
import { SessionRecorder } from "./session-log.js";
import { createStreamEmoteController } from "./stream-emotes.js";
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

  const streamEmotes = createStreamEmoteController({
    client,
    getBridge: () => bridge,
    isStreamModeEnabled: () => isStreamModeEnabled(bridge),
    isIdle: () => supervisor.mode === "standby" && !supervisor.isPaused(),
  });

  const supervisor: TaskSupervisor = new TaskSupervisor({
    rootDir,
    inbox,
    hud,
    stopInGame,
    sessionLog,
    onLongThinking: async () => {
      await streamEmotes.trigger("thinking");
    },
    onTaskCompleted: async (taskName, data) => {
      if (taskName === "combat") {
        if (data?.reason === "stalled") {
          standbyDefense.consecutiveStalls++;
          const backoffMs = standbyDefense.consecutiveStalls >= 2 ? 60_000 : 20_000;
          standbyDefense.suppressUntil = Math.max(
            standbyDefense.suppressUntil,
            Date.now() + backoffMs,
          );
        } else {
          standbyDefense.consecutiveStalls = 0;
        }
      }
      await streamEmotes.onTaskCompleted(taskName, data);
    },
    onTaskStruggle: async (taskName, kind) => {
      await streamEmotes.onTaskStruggle(taskName, kind);
    },
  });

  if (initialMultiplayer) {
    await supervisor.setMultiplayer(true);
  }

  let shuttingDown = false;
  const standbyDefense: StandbyDefenseState = {
    lastHealth: null,
    lastCheckAt: 0,
    lastTriggeredAt: 0,
    suppressUntil: 0,
    consecutiveStalls: 0,
    inFlight: false,
  };
  const deathTracker: DeathEscalationState = {
    recentCount: 0,
    lastDeathAt: 0,
    lastNudgeAt: 0,
  };
  let activeCharacterGuid: number | null = null;

  const resetCharacterSessionTrackers = (nextGuid: number | null): void => {
    if (nextGuid === activeCharacterGuid) return;
    activeCharacterGuid = nextGuid;
    deathTracker.recentCount = 0;
    deathTracker.lastDeathAt = 0;
    deathTracker.lastNudgeAt = 0;
    standbyDefense.lastHealth = null;
    standbyDefense.lastTriggeredAt = 0;
    standbyDefense.suppressUntil = 0;
    standbyDefense.consecutiveStalls = 0;
    coldStartNudged = false;
  };

  const pushStrategistCheckin = (
    reason: StrategistTriggerReason,
    detail: string,
    now: number,
  ): void => {
    const store = createStateStore({
      identity: {
        worldName: liveBridge.info?.worldName ?? null,
        characterName: liveBridge.self?.name ?? liveBridge.info?.characterName ?? null,
        characterGuid: liveBridge.self?.guid ?? liveBridge.info?.characterGuid ?? null,
      },
    });
    const strategy = tryLoadStrategyDocument(store);
    const build = tryLoadBuildDocument(store);
    const lastReviewedTs = strategy?.lastReviewedTs ?? 0;
    const sessionFile = sessionLog.getStatus().filePath;
    lastStrategistCheckinAt = Math.max(lastStrategistCheckinAt, now);
    coldStartNudged = true;
    inbox.push({
      kind: "strategist-checkin-due",
      source: { kind: "system" },
      reason,
      detail,
      lastReviewedTs,
      sessionFile,
      prompt: buildStrategistBrief({
        reason,
        detail,
        sessionFile,
        lastReviewedTs,
        hasStrategy: strategy !== null,
        hasBuild: build !== null,
      }),
    });
  };

  const liveBridge = new LiveApiBridge(apiUrl, client, {
    onConnected: (info) => {
      resetCharacterSessionTrackers(info.characterGuid ?? null);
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
        deathTracker,
        sessionLog,
        pushStrategistCheckin,
        resetCharacterSessionTrackers,
      );
    },
  });
  bridge = liveBridge;

  let lastStrategistCheckinAt = startedAt;
  let coldStartNudged = false;

  const { server, listen } = createDaemonServer({
    rootDir,
    apiUrl,
    startedAt,
    client,
    bridge: liveBridge,
    inbox,
    supervisor,
    hud,
    sessionLog,
    onRecallDispatched: () => {
      standbyDefense.suppressUntil = Date.now() + 18_000;
    },
    onStrategistTriggered: (atMs: number) => {
      lastStrategistCheckinAt = Math.max(lastStrategistCheckinAt, atMs);
      deathTracker.lastNudgeAt = Math.max(deathTracker.lastNudgeAt, atMs);
      coldStartNudged = true;
    },
    onShutdown: async () => {
      await shutdown();
    },
  });

  // Passive Strategist cadence timer (default 10 min; death/Vitae escalations are handled
  // separately on `combat-feedback` death events). Emits a single cold-start nudge after 60s
  // if no strategy/build exists yet and Tactical hasn't already initiated a Strategist review.
  const strategistCadenceMs = resolveStrategistCadenceMs(
    process.env.HOLTBURGER_STRATEGIST_CADENCE_MS,
  );
  const strategistTimer =
    strategistCadenceMs > 0
      ? setInterval(() => {
          if (
            shuttingDown ||
            !liveBridge.connected ||
            liveBridge.info?.lifecycle !== "in-world" ||
            supervisor.isPaused()
          ) {
            return;
          }
          const store = createStateStore({
            identity: {
              worldName: liveBridge.info?.worldName ?? null,
              characterName: liveBridge.self?.name ?? liveBridge.info?.characterName ?? null,
              characterGuid: liveBridge.self?.guid ?? liveBridge.info?.characterGuid ?? null,
            },
          });
          const strategy = tryLoadStrategyDocument(store);
          const build = tryLoadBuildDocument(store);
          const lastReviewedTs = strategy?.lastReviewedTs ?? 0;
          const now = Date.now();

          if (!coldStartNudged && strategy === null && build === null) {
            pushStrategistCheckin(
              "cold-start",
              "No strategy or build roadmap saved yet for this character; run initial meta review",
              now,
            );
            return;
          }

          const baseline = Math.max(lastStrategistCheckinAt, lastReviewedTs);
          if (now - baseline < strategistCadenceMs) {
            return;
          }
          pushStrategistCheckin(
            "cadence",
            `Periodic ${Math.round(strategistCadenceMs / 60_000)}m strategic check-in due`,
            now,
          );
        }, 60_000)
      : null;
  strategistTimer?.unref();

  async function shutdown(): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (strategistTimer) {
      clearInterval(strategistTimer);
    }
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
  suppressUntil: number;
  consecutiveStalls: number;
  inFlight: boolean;
}

interface DeathEscalationState {
  recentCount: number;
  lastDeathAt: number;
  lastNudgeAt: number;
}

const DEATH_DEDUPE_MS = 3_000;
const DEATH_WINDOW_MS = 15 * 60_000;
const DEATH_NUDGE_COOLDOWN_MS = 3 * 60_000;

async function handleLiveApiEvent(
  envelope: LiveApiSchemas["ApiEventEnvelope"],
  client: LiveApiClient,
  bridge: LiveApiBridge,
  inbox: InboxQueue,
  supervisor: TaskSupervisor,
  hud: HudController,
  standbyDefense: StandbyDefenseState,
  deathTracker: DeathEscalationState,
  sessionLog: SessionRecorder,
  pushStrategistCheckin: (reason: StrategistTriggerReason, detail: string, now: number) => void,
  resetCharacterSessionTrackers: (nextGuid: number | null) => void,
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
        // Never hijack an active recall channel or in-progress healing kit / consumable use.
        if (self.busy || now < standbyDefense.suppressUntil) {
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
        const losMap = await resolveRampHostileLos(client, monsters, self.position, {
          targetingOnly: true,
          recentAttackers,
          limit: 16,
        });
        const hasSameFloorAttacker = hasSameFloorHostile(monsters, selfZ, {
          targetingOnly: true,
          recentAttackers,
          ...(losMap ? { losMap } : {}),
        });
        if (!hasSameFloorAttacker) {
          return;
        }
        standbyDefense.lastTriggeredAt = now;
        await supervisor
          .runTask("combat", { defensive: true, single: true, range: "20" }, "standby-defense")
          .catch(() => {});
      } finally {
        standbyDefense.inFlight = false;
      }
      return;
    }

    case "combat-feedback": {
      const detail = event.detail;
      if (detail.kind !== "victim-notification" && detail.kind !== "player-killed") {
        return;
      }
      // `player-killed` is a world broadcast for any nearby player death; only count self deaths.
      const selfGuid = bridge.self?.guid ?? bridge.info?.characterGuid ?? null;
      if (
        detail.kind === "player-killed" &&
        (selfGuid === null || detail.victimId >>> 0 !== selfGuid >>> 0)
      ) {
        return;
      }
      const now = Date.now();
      // AC emits both victim-notification and player-killed for a single death; dedupe within 3s.
      if (now - deathTracker.lastDeathAt < DEATH_DEDUPE_MS) {
        return;
      }
      deathTracker.recentCount =
        now - deathTracker.lastDeathAt <= DEATH_WINDOW_MS ? deathTracker.recentCount + 1 : 1;
      deathTracker.lastDeathAt = now;

      if (now - deathTracker.lastNudgeAt < DEATH_NUDGE_COOLDOWN_MS) {
        return;
      }
      const sheet = await client.getSelfSheet().catch(() => null);
      const vitaePct =
        sheet && Number.isFinite(sheet.vitae) ? Math.round((1 - sheet.vitae) * 100) : 0;
      // Trigger Strategist on repeat deaths (2+ within 15m) or significant Vitae (>= 10%) so
      // Tactical cannot rationalize away a death spiral without meta re-evaluation.
      if (deathTracker.recentCount < 2 && vitaePct < 10) {
        return;
      }
      deathTracker.lastNudgeAt = now;
      pushStrategistCheckin(
        "death",
        `Character died (${deathTracker.recentCount} recent death(s), Vitae -${vitaePct}%): ${detail.deathMessage}. Re-evaluate effective buffed survivability, Vitae burn-off, and whether to step down content or postpone corpse recovery.`,
        now,
      );
      return;
    }

    case "lifecycle-changed": {
      if (
        event.lifecycle.kind === "character-selection" ||
        event.lifecycle.kind === "logging-out" ||
        event.lifecycle.kind === "exiting"
      ) {
        resetCharacterSessionTrackers(null);
      } else if (event.lifecycle.kind === "in-world") {
        resetCharacterSessionTrackers(bridge.self?.guid ?? bridge.info?.characterGuid ?? null);
      }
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
