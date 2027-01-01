import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DaemonRecord, IdleState, LiveApiSchemas } from "../protocol/types.js";
import {
  buildEquippedItemNameSet,
  loadArmorBuffTimestamps,
  parseArmorBuffExpiryMessage,
  recordArmorBuffExpiry,
} from "../sdk/audit-loadout.js";
import {
  BRAIN_STALL_WATCHDOG_MS,
  buildSessionDigest,
  DEATH_DEDUPE_MS,
  readSessionJsonlEvents,
  stepBrainStallWatchdog,
  stepIdleCheckWatchdog,
} from "../sdk/audit-session.js";
import { LiveApiClient } from "../sdk/client.js";
import { resolveClientProfile } from "../sdk/client-profile.js";
import { hasSameFloorHostile, resolveRampHostileLos } from "../sdk/combat-threats.js";
import {
  buildCriticBrief,
  type CriticFinding,
  type CriticTriggerReason,
  filterOpenFindingsForOwner,
  loadCriticFindings,
  resolveCriticCadenceMs,
  shouldRunCriticCheckin,
} from "../sdk/critic.js";
import {
  FACILITY_HUB_BLOCK,
  isIndoorLandblock,
  landblockBlock,
  TOWN_NETWORK_BLOCK,
} from "../sdk/spatial.js";
import {
  buildSreBrief,
  getSreWorktreePath,
  resolveSreCadenceMs,
  type SreTriggerReason,
  shouldRunSreCadenceCheckin,
} from "../sdk/sre.js";
import { createStateStore } from "../sdk/state.js";
import {
  buildStrategistBrief,
  resolveIdleCheckMs,
  resolveStrategistCadenceMs,
  type StrategistTriggerReason,
  shouldRunStrategistCadenceCheckin,
  tryLoadBuildDocument,
  tryLoadStrategyDocument,
} from "../sdk/strategy.js";
import { extractHudGoals, HudController } from "./hud.js";
import { InboxQueue, parseFellowshipTrigger, parseLocalControlCommand } from "./inbox.js";
import { LiveApiBridge } from "./live-api-bridge.js";
import { createDaemonServer, formatIdentityCharacterKey } from "./server.js";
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
    canCaptureScreenshots: () => (bridge?.info ? resolveClientProfile(bridge.info).hud : false),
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
      if (pendingHighCriticStrategist !== null) {
        const pending = pendingHighCriticStrategist;
        pendingHighCriticStrategist = null;
        pushStrategistCheckin("critic", pending, Date.now());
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
  let lastStrategistCheckinAt = startedAt;
  let coldStartNudged = false;
  let lastSreCheckinAt = startedAt;
  let lastSreReviewedTs = startedAt;
  let lastSreLogSig: string | null = null;
  let lastCriticCheckinAt = startedAt;
  let lastCriticReviewedTs = startedAt;
  let pendingHighCriticStrategist: string | null = null;
  let idleState: IdleState | null = null;
  let idleCheckSinceMs: number | null = null;
  let idleCheckAttempts = 0;
  let idleCheckLastNotifiedAtMs = 0;
  const strategistBeats: StrategistBeatState = {
    sawNonHubDungeon: false,
    lastTownReturnAt: 0,
  };

  const resetIdleCheckTracker = (): void => {
    idleCheckSinceMs = null;
    idleCheckAttempts = 0;
    idleCheckLastNotifiedAtMs = 0;
  };

  const setIdleState = (next: IdleState | null): void => {
    idleState = next;
    resetIdleCheckTracker();
  };

  const clearIdleOnActivity = (): void => {
    resetIdleCheckTracker();
    if (idleState !== null) {
      setIdleState(null);
    }
  };

  const resetCharacterSessionTrackers = (
    nextGuid: number | null,
    infoOverride?: LiveApiSchemas["ApiInfo"] | null,
  ): void => {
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
    pendingHighCriticStrategist = null;
    idleState = null;
    resetIdleCheckTracker();
    sessionLog.resetCharacterTrackers();
    strategistBeats.sawNonHubDungeon = false;
    strategistBeats.lastTownReturnAt = 0;
    if (nextGuid === null) {
      hud.setGoals(null);
      return;
    }
    const info = infoOverride ?? bridge?.info ?? null;
    const store = createStateStore({
      identity: {
        worldName: info?.worldName ?? null,
        characterName: bridge?.self?.name ?? info?.characterName ?? null,
        characterGuid: nextGuid,
      },
    });
    hud.setGoals(extractHudGoals(tryLoadStrategyDocument(store)));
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
    pendingHighCriticStrategist = null;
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

  const pushSreCheckin = (
    reason: SreTriggerReason,
    detail: string,
    now: number,
    reviewSinceTs: number,
    sreReasons: string[] = [],
  ): void => {
    const sessionFile = sessionLog.getStatus().filePath;
    const worktreePath = getSreWorktreePath(rootDir);
    lastSreCheckinAt = now;
    inbox.push({
      kind: "sre-checkin-due",
      source: { kind: "system" },
      reason,
      detail,
      lastReviewedTs: reviewSinceTs,
      sessionFile,
      worktreePath,
      ...(sreReasons.length > 0 ? { sreReasons } : {}),
      prompt: buildSreBrief({
        reason,
        detail,
        sessionFile,
        worktreePath,
        lastReviewedTs: reviewSinceTs,
        sreReasons,
      }),
    });
  };

  const pushCriticCheckin = (
    reason: CriticTriggerReason,
    detail: string,
    now: number,
    sinceTs: number,
  ): void => {
    const sessionFile = sessionLog.getStatus().filePath;
    const openFindingCount = loadCriticFindings(rootDir).filter((f) => f.status === "open").length;
    lastCriticCheckinAt = now;
    inbox.push({
      kind: "critic-checkin-due",
      source: { kind: "system" },
      reason,
      detail,
      sinceTs,
      sessionFile,
      prompt: buildCriticBrief({
        reason,
        detail,
        sessionFile,
        sinceTs,
        openFindingCount,
      }),
    });
  };

  const liveBridge = new LiveApiBridge(apiUrl, client, {
    onConnected: (info) => {
      resetCharacterSessionTrackers(info.characterGuid ?? null, info);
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
        strategistBeats,
        sessionLog,
        pushStrategistCheckin,
        pushCriticCheckin,
        resetCharacterSessionTrackers,
        clearIdleOnActivity,
      );
    },
  });
  bridge = liveBridge;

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
    getIdleState: () => idleState,
    setIdleState,
    onActivityDetected: clearIdleOnActivity,
    onRecallDispatched: () => {
      standbyDefense.suppressUntil = Date.now() + 18_000;
    },
    onStrategistTriggered: (atMs: number) => {
      lastStrategistCheckinAt = Math.max(lastStrategistCheckinAt, atMs);
      deathTracker.lastNudgeAt = Math.max(deathTracker.lastNudgeAt, atMs);
      coldStartNudged = true;
      pendingHighCriticStrategist = null;
    },
    onSreTriggered: (atMs: number) => {
      lastSreCheckinAt = Math.max(lastSreCheckinAt, atMs);
      lastSreReviewedTs = Math.max(lastSreReviewedTs, atMs);
    },
    onCriticTriggered: (atMs: number) => {
      lastCriticCheckinAt = Math.max(lastCriticCheckinAt, atMs);
      lastCriticReviewedTs = Math.max(lastCriticReviewedTs, atMs);
    },
    onCriticFindingsRecorded: (recorded: CriticFinding[]) => {
      const now = Date.now();
      const highSre = recorded.filter((f) => f.owner === "sre" && f.severity === "high");
      if (highSre.length > 0) {
        const detail = `High-severity Critic finding(s): ${highSre.map((f) => `${f.id} (${f.dedupeKey}): ${f.symptom}`).join("; ")}`;
        const earliestEvidence = Math.min(...highSre.map((f) => f.evidenceTs));
        pushSreCheckin(
          "critic",
          detail,
          now,
          Math.max(0, earliestEvidence - 60_000),
          highSre.map((f) => `critic:${f.dedupeKey}`),
        );
      }
      const highStrat = recorded.filter((f) => f.owner === "strategist" && f.severity === "high");
      if (highStrat.length > 0) {
        const detail = `High-severity Critic finding(s): ${highStrat.map((f) => `${f.id} (${f.dedupeKey}): ${f.symptom}`).join("; ")}`;
        if (supervisor.activeTask === null) {
          pushStrategistCheckin("critic", detail, now);
        } else {
          pendingHighCriticStrategist = detail;
        }
      }
    },
    onShutdown: async () => {
      await shutdown();
    },
  });

  // Passive Strategist fallback cadence timer (default 25 min; primary triggers are game beats:
  // level-up, debounced town-return, death/Vitae, cold-start, and escalation).
  // Also hosts the low-cadence / anomaly-spike SRE check-in (default 35 min).
  const strategistCadenceMs = resolveStrategistCadenceMs(
    process.env.HOLTBURGER_STRATEGIST_CADENCE_MS,
  );
  const sreCadenceMs = resolveSreCadenceMs(process.env.HOLTBURGER_SRE_CADENCE_MS);
  const criticCadenceMs = resolveCriticCadenceMs(process.env.HOLTBURGER_CRITIC_CADENCE_MS);
  const idleCheckMs = resolveIdleCheckMs(process.env.HOLTBURGER_IDLE_CHECK_MS);
  let lastCadenceEvalSig: string | null = null;
  const strategistTimer =
    strategistCadenceMs > 0 || sreCadenceMs > 0 || criticCadenceMs > 0 || idleCheckMs > 0
      ? setInterval(() => {
          const now = Date.now();
          const inWorldActive =
            !shuttingDown &&
            liveBridge.connected &&
            liveBridge.info?.lifecycle === "in-world" &&
            !supervisor.isPaused();

          // Always step `idle-check-due` before the paused/non-in-world early return so pause,
          // logout, or disconnect cleanly resets the idle baseline without false-firing on resume.
          if (idleCheckMs > 0) {
            const nextIdleCheck = stepIdleCheckWatchdog({
              active: inWorldActive && supervisor.activeTask === null && idleState === null,
              nowMs: now,
              idleSinceMs: idleCheckSinceMs,
              lastActivityMs: Math.max(
                startedAt,
                sessionLog.getLastBrainActivityAt(),
                sessionLog.getLastInboundBuffAt(),
                supervisor.lastTaskFinishedAt,
              ),
              attempts: idleCheckAttempts,
              lastNotifiedAtMs: idleCheckLastNotifiedAtMs,
              initialDelayMs: idleCheckMs,
            });
            idleCheckSinceMs = nextIdleCheck.idleSinceMs;
            idleCheckAttempts = nextIdleCheck.attempts;
            idleCheckLastNotifiedAtMs = nextIdleCheck.lastNotifiedAtMs;
            if (nextIdleCheck.shouldNotify) {
              const mins = Math.max(1, Math.round(nextIdleCheck.elapsedMs / 60_000));
              inbox.push({
                kind: "idle-check-due",
                source: { kind: "system" },
                idleMs: nextIdleCheck.elapsedMs,
                attempt: nextIdleCheck.attempts,
                detail: `No active task or action for ${mins}m — resume work if accidentally stalled, or run \`./bot idle "<reason>"\` [--quiet] if intentionally parked (goal complete / waiting on owner).`,
              });
            }
          }

          if (!inWorldActive) {
            return;
          }

          // Quiet idle mode mutes all passive background cadences until woken by activity/owner.
          if (idleState?.quiet) {
            return;
          }

          const identity = {
            worldName: liveBridge.info?.worldName ?? null,
            characterName: liveBridge.self?.name ?? liveBridge.info?.characterName ?? null,
            characterGuid: liveBridge.self?.guid ?? liveBridge.info?.characterGuid ?? null,
          };
          const store = createStateStore({ identity });
          const strategy = tryLoadStrategyDocument(store);
          const build = tryLoadBuildDocument(store);
          const lastReviewedTs = strategy?.lastReviewedTs ?? 0;

          // Stat the active session JSONL once per tick so idle checks never re-parse unchanged logs 3x/min.
          const sessionFile = sessionLog.getStatus().filePath;
          let fileSig: string | null = null;
          if (sessionFile) {
            try {
              const st = fs.statSync(sessionFile);
              fileSig = `${sessionFile}:${st.size}:${st.mtimeMs}`;
            } catch {
              fileSig = null;
            }
          }
          const findingsPath = path.join(rootDir, ".bot", "critic-findings.json");
          let findingsSig = "none";
          try {
            const fst = fs.statSync(findingsPath);
            findingsSig = `${fst.size}:${fst.mtimeMs}`;
          } catch {
            findingsSig = "none";
          }
          const combinedSig = `${fileSig ?? "none"}|${findingsSig}`;
          let cachedAllFindings: CriticFinding[] | null = null;
          const getFindings = (): CriticFinding[] => {
            if (cachedAllFindings === null) {
              cachedAllFindings = loadCriticFindings(rootDir);
            }
            return cachedAllFindings;
          };

          if (strategistCadenceMs > 0 && idleState === null) {
            if (!coldStartNudged && strategy === null && build === null) {
              pushStrategistCheckin(
                "cold-start",
                "No strategy or build roadmap saved yet for this character; run initial meta review",
                now,
              );
            } else {
              const baseline = Math.max(lastStrategistCheckinAt, lastReviewedTs);
              if (now - baseline >= strategistCadenceMs && combinedSig !== lastCadenceEvalSig) {
                const characterKey = formatIdentityCharacterKey(identity) ?? undefined;
                const openStrategistFindingCount = filterOpenFindingsForOwner(
                  getFindings(),
                  "strategist",
                  characterKey,
                ).length;
                const events = sessionFile ? readSessionJsonlEvents([sessionFile], baseline) : [];
                const digest = buildSessionDigest(events, baseline);
                if (shouldRunStrategistCadenceCheckin(digest, openStrategistFindingCount, events)) {
                  pushStrategistCheckin(
                    "cadence",
                    `Periodic ${Math.round(strategistCadenceMs / 60_000)}m strategic fallback check-in due`,
                    now,
                  );
                }
              }
            }
          }

          if (sreCadenceMs > 0 && sessionFile) {
            const sinceLastSre = now - lastSreCheckinAt;
            const cadenceDue = sinceLastSre >= sreCadenceMs;
            const logChanged = fileSig !== null && fileSig !== lastSreLogSig;
            const shouldCheckCadence = cadenceDue && combinedSig !== lastCadenceEvalSig;
            if (logChanged || shouldCheckCadence) {
              lastSreLogSig = fileSig;
              const reviewSinceTs = lastSreReviewedTs;
              const events = readSessionJsonlEvents([sessionFile], reviewSinceTs);
              const digest = buildSessionDigest(events, reviewSinceTs);
              // Advance strictly past `latestTs` (`+ 1`) because `readSessionJsonlEvents` uses
              // inclusive `parsed.ts >= sinceTs`; otherwise a single spike event re-triggers forever.
              const nextReviewedTs =
                digest.window.latestTs > 0
                  ? Math.max(reviewSinceTs, digest.window.latestTs + 1)
                  : Math.max(reviewSinceTs, now);
              if (digest.shouldTriggerSre && sinceLastSre >= SRE_SPIKE_COOLDOWN_MS) {
                lastSreReviewedTs = nextReviewedTs;
                pushSreCheckin(
                  "anomaly-spike",
                  `Detected repeated harness/API anomalies: ${digest.sreReasons.join("; ")}`,
                  now,
                  reviewSinceTs,
                  digest.sreReasons,
                );
              } else if (shouldCheckCadence) {
                const openSreFindingCount = filterOpenFindingsForOwner(getFindings(), "sre").length;
                if (shouldRunSreCadenceCheckin(digest, openSreFindingCount, events)) {
                  lastSreReviewedTs = nextReviewedTs;
                  pushSreCheckin(
                    "cadence",
                    `Periodic ${Math.round(sreCadenceMs / 60_000)}m SRE health & repro ledger check-in due`,
                    now,
                    reviewSinceTs,
                    digest.sreReasons,
                  );
                }
              }
            }
          }

          if (
            criticCadenceMs > 0 &&
            sessionFile &&
            now - lastCriticCheckinAt >= criticCadenceMs &&
            combinedSig !== lastCadenceEvalSig
          ) {
            const reviewSinceTs = lastCriticReviewedTs;
            const digest = buildSessionDigest(
              readSessionJsonlEvents([sessionFile], reviewSinceTs),
              reviewSinceTs,
            );
            if (shouldRunCriticCheckin(digest)) {
              lastCriticReviewedTs =
                digest.window.latestTs > 0
                  ? Math.max(reviewSinceTs, digest.window.latestTs + 1)
                  : Math.max(reviewSinceTs, now);
              pushCriticCheckin(
                "cadence",
                `Periodic ${Math.round(criticCadenceMs / 60_000)}m active-play Critic timeline audit due`,
                now,
                reviewSinceTs,
              );
            }
          }

          lastCadenceEvalSig = combinedSig;
        }, 60_000)
      : null;
  strategistTimer?.unref();

  // Liveness watchdog: detect dropped `./bot wait` listeners while in-world & unpaused with no task.
  let unwatchedIdleSinceMs: number | null = null;
  let brainStallAlerted = false;
  const stallWatchdogTimer = setInterval(() => {
    const active = !(
      shuttingDown ||
      !liveBridge.connected ||
      liveBridge.info?.lifecycle !== "in-world" ||
      supervisor.isPaused() ||
      supervisor.activeTask !== null ||
      inbox.activeWaiterCount > 0
    );
    const next = stepBrainStallWatchdog({
      active,
      nowMs: Date.now(),
      unwatchedIdleSinceMs,
      lastBrainActivityMs: Math.max(
        sessionLog.getLastBrainActivityAt(),
        sessionLog.getLastInboundBuffAt(),
      ),
      alerted: brainStallAlerted,
      thresholdMs: BRAIN_STALL_WATCHDOG_MS,
    });
    unwatchedIdleSinceMs = next.unwatchedIdleSinceMs;
    brainStallAlerted = next.alerted;
    if (next.shouldAlert) {
      const secs = Math.round(next.elapsedMs / 1000);
      sessionLog.recordBrainStall(next.elapsedMs);
      void Promise.allSettled([
        hud.toast(`Brain stall: no ./bot wait listener armed for ${secs}s`, "warn"),
        hud.printLocal(
          `[watchdog] No active task and no ./bot wait listener for ${secs}s — Brain may be stalled.`,
        ),
      ]);
    }
  }, 15_000);
  stallWatchdogTimer.unref();

  async function shutdown(): Promise<void> {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    if (strategistTimer) {
      clearInterval(strategistTimer);
    }
    clearInterval(stallWatchdogTimer);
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

const DEATH_WINDOW_MS = 15 * 60_000;
const DEATH_NUDGE_COOLDOWN_MS = 3 * 60_000;
const TOWN_RETURN_DEBOUNCE_MS = 8 * 60_000;
const SRE_SPIKE_COOLDOWN_MS = 10 * 60_000;

interface StrategistBeatState {
  sawNonHubDungeon: boolean;
  lastTownReturnAt: number;
}

async function handleLiveApiEvent(
  envelope: LiveApiSchemas["ApiEventEnvelope"],
  client: LiveApiClient,
  bridge: LiveApiBridge,
  inbox: InboxQueue,
  supervisor: TaskSupervisor,
  hud: HudController,
  standbyDefense: StandbyDefenseState,
  deathTracker: DeathEscalationState,
  strategistBeats: StrategistBeatState,
  sessionLog: SessionRecorder,
  pushStrategistCheckin: (reason: StrategistTriggerReason, detail: string, now: number) => void,
  pushCriticCheckin: (
    reason: CriticTriggerReason,
    detail: string,
    now: number,
    sinceTs: number,
  ) => void,
  resetCharacterSessionTrackers: (nextGuid: number | null) => void,
  clearIdleOnActivity: () => void,
): Promise<void> {
  const event = envelope.event;
  sessionLog.recordLiveApiEvent(
    envelope,
    bridge.getSelfSummary(),
    bridge.self?.position ?? null,
    bridge.self?.airborne === true,
  );

  switch (event.kind) {
    case "user-message": {
      const control = parseLocalControlCommand(event.text);
      if (control !== null) {
        await executeControlCommand(control, inbox, supervisor, hud);
        return;
      }
      sessionLog.recordUserPrompt("local", event.text);
      sessionLog.recordBrainWake("user-message", event.text);
      clearIdleOnActivity();
      // Do not echo raw user prompts onto the viewer HUD panel.
      await supervisor.setThinking("");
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
      clearIdleOnActivity();
      // Do not echo raw remote fellowship commands onto the viewer HUD panel.
      await supervisor.setThinking("");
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
        clearIdleOnActivity();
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
      clearIdleOnActivity();

      if (now - deathTracker.lastNudgeAt < DEATH_NUDGE_COOLDOWN_MS) {
        return;
      }
      const sheet = await client.getSelfSheet().catch(() => null);
      const vitaePct =
        sheet && Number.isFinite(sheet.vitae) ? Math.round((1 - sheet.vitae) * 100) : 0;
      // Trigger Strategist on every self death (deduped via DEATH_DEDUPE_MS and throttled by
      // DEATH_NUDGE_COOLDOWN_MS) so Tactical cannot rationalize away a death without meta review.
      deathTracker.lastNudgeAt = now;
      pushStrategistCheckin(
        "death",
        `Character died (${deathTracker.recentCount} recent death(s), Vitae -${vitaePct}%): ${detail.deathMessage}. Re-evaluate effective buffed survivability, Vitae burn-off, and whether to step down content or postpone corpse recovery.`,
        now,
      );
      if (deathTracker.recentCount >= 2) {
        pushCriticCheckin(
          "death",
          `Repeated deaths (${deathTracker.recentCount} in 15m): audit timeline for tactical/harness/strategic root causes`,
          now,
          Math.max(0, now - DEATH_WINDOW_MS),
        );
      }
      return;
    }

    case "chat": {
      const text = event.message.trim();
      if (/^You (?:have reached|are now) level \d+/i.test(text)) {
        pushStrategistCheckin(
          "level-up",
          `Character leveled up: ${text} — review unspent XP/credits, gear band, and next hunting zone.`,
          Date.now(),
        );
      }
      if (event.channel === "magic") {
        const expired = parseArmorBuffExpiryMessage(text);
        if (expired) {
          const store = createStateStore({
            identity: {
              worldName: bridge.info?.worldName ?? null,
              characterName: bridge.self?.name ?? bridge.info?.characterName ?? null,
              characterGuid: bridge.self?.guid ?? bridge.info?.characterGuid ?? null,
            },
          });
          // Short-circuit before fetching equipment during 50-70 line armor expiry sweeps when
          // this family/tier is already marked expired (or superseded by a newer cast).
          const existing = loadArmorBuffTimestamps(store)?.[expired.family];
          const alreadyHandled =
            existing !== undefined &&
            (expired.tier < existing.tier ||
              (expired.tier === existing.tier && typeof existing.expiredAtMs === "number"));
          if (!alreadyHandled) {
            const equipment = await bridge.client.getEquipment().catch(() => null);
            const equippedNames = buildEquippedItemNameSet(equipment);
            recordArmorBuffExpiry(store, expired, Date.now(), equippedNames);
          }
        }
      }
      return;
    }

    case "lifecycle-changed": {
      if (
        event.lifecycle.kind === "character-selection" ||
        event.lifecycle.kind === "logging-out" ||
        event.lifecycle.kind === "exiting"
      ) {
        resetCharacterSessionTrackers(null);
        await supervisor.syncHud();
      } else if (event.lifecycle.kind === "in-world") {
        await bridge.refreshSelf();
        resetCharacterSessionTrackers(bridge.self?.guid ?? bridge.info?.characterGuid ?? null);
        await supervisor.syncHud();
        const lb = bridge.self?.position?.landblockId ?? null;
        if (lb !== null && lb !== undefined) {
          const block = landblockBlock(lb);
          if (block === TOWN_NETWORK_BLOCK) {
            // Pass-through hub — never emit noisy town-return wakeups mid-hop.
          } else if (isIndoorLandblock(lb) && block !== FACILITY_HUB_BLOCK) {
            strategistBeats.sawNonHubDungeon = true;
          } else if (
            strategistBeats.sawNonHubDungeon &&
            (block === FACILITY_HUB_BLOCK || !isIndoorLandblock(lb))
          ) {
            const now = Date.now();
            strategistBeats.sawNonHubDungeon = false;
            if (now - strategistBeats.lastTownReturnAt >= TOWN_RETURN_DEBOUNCE_MS) {
              strategistBeats.lastTownReturnAt = now;
              const where = block === FACILITY_HUB_BLOCK ? "Facility Hub" : "town/overworld";
              pushStrategistCheckin(
                "town-return",
                `Returned to ${where} after a dungeon run — review fresh loot, XP, buffs, and choose the next optimal outing.`,
                now,
              );
            }
          }
        }
        if (hud.hasStickyMarkers()) {
          await hud.syncStickyMarkersForLocation(lb);
        }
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
