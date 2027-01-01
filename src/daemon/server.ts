import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type {
  BotPausedPayload,
  DaemonStatus,
  IdleState,
  LiveApiSchemas,
  RunTaskRequest,
  WaitResponse,
} from "../protocol/types.js";
import {
  buildLoadoutDigest,
  buildProgressionDigest,
  collectArmorBuffTimerWarnings,
  collectLaunchWarnings,
  ESSENCE_ITEM_NAME_RE,
  findMissingArmorCoverage,
  formatHighBurdenWarning,
  formatInventorySlotsWarning,
  formatLoosePyrealsWarning,
  formatLowSpellComponentsWarning,
  type LaunchWarningsSummary,
  loadArmorBuffTimestamps,
  summarizeInventorySlots,
} from "../sdk/audit-loadout.js";
import { buildSessionDigest, readSessionJsonlEvents } from "../sdk/audit-session.js";
import { buildSessionTimeline } from "../sdk/audit-timeline.js";
import type { LiveApiClient } from "../sdk/client.js";
import { resolveClientProfile } from "../sdk/client-profile.js";
import { classifyThreatHostiles, resolveRampHostileLos } from "../sdk/combat-threats.js";
import {
  buildCriticBrief,
  type CriticFinding,
  type CriticResolverRole,
  type CriticTriggerReason,
  filterOpenFindingsForOwner,
  getRecentDismissedKeys,
  isCriticTriggerReason,
  loadCriticFindings,
  recordCriticFindings,
  resolveCriticFinding,
} from "../sdk/critic.js";
import { HUD_MARKER_CAPACITY, upsertWorldMarkers } from "../sdk/hud-overlay.js";
import { tryLoadLootRules } from "../sdk/loot-rules.js";
import {
  hasAnyPortalTie,
  hasNoRecallOrTieRestriction,
  loadPortalTies,
  PORTAL_TIE_SPELL_SLOTS,
  recordPortalTie,
} from "../sdk/portal-ties.js";
import { inspectServerKnowledge } from "../sdk/server-knowledge.js";
import {
  formatHexId,
  isIndoorLandblock,
  landblockBlock,
  parseUint32Id,
  SAFE_INDOOR_HUB_BLOCKS,
} from "../sdk/spatial.js";
import {
  buildSreBrief,
  checkDaemonStaleness,
  getSreWorktreeStatus,
  isSreTriggerReason,
  loadClientRepros,
  type SreTriggerReason,
  syncSreWorktree,
} from "../sdk/sre.js";
import { createStateStore, type StateIdentity } from "../sdk/state.js";
import {
  buildStrategistBrief,
  detectEquipmentSkillWarnings,
  isStrategistTriggerReason,
  projectStrategistGearDetail,
  type StrategistGearDetail,
  type StrategistTriggerReason,
  tryLoadBuildDocument,
  tryLoadStrategyDocument,
} from "../sdk/strategy.js";
import { lookupWeaknessByWcid, summarizeCreatureIntel } from "../sdk/weaknesses.js";
import { extractHudGoals, type HudController } from "./hud.js";
import type { InboxQueue } from "./inbox.js";
import type { LiveApiBridge } from "./live-api-bridge.js";
import {
  BRAIN_NOTE_KINDS,
  type BrainNoteKind,
  isBrainNoteKind,
  type SessionRecorder,
} from "./session-log.js";
import type { TaskSupervisor } from "./supervisor.js";
import { TaskTypecheckError } from "./task-typecheck.js";

/** Non-gameplay commands allowed even while the bot or h3d is paused. */
const ALWAYS_ALLOWED_COMMAND_KINDS = new Set<string>([
  "ui-print",
  "hud-toast",
  "hud-set-status",
  "hud-upsert-markers",
  "hud-clear-markers",
  "hud-set-waypoint",
  "hud-play-cue",
]);

/** Maximum horizontal radius (m) scanned for nearby hostiles before allowing `./bot idle`. */
const IDLE_HOSTILE_GUARD_RANGE_M = 30;

interface DaemonServerDeps {
  rootDir?: string;
  apiUrl: string;
  startedAt: number;
  client: LiveApiClient;
  bridge: Pick<
    LiveApiBridge,
    "connected" | "info" | "latestEventSeq" | "getSelfSummary" | "refreshSelf"
  >;
  inbox: InboxQueue;
  supervisor: TaskSupervisor;
  hud?: HudController;
  sessionLog?: SessionRecorder;
  getIdleState?: () => IdleState | null;
  setIdleState?: (next: IdleState | null) => void;
  onActivityDetected?: (source: string) => void;
  onRecallDispatched?: () => void;
  onStrategistTriggered?: (atMs: number) => void;
  onSreTriggered?: (atMs: number) => void;
  onCriticTriggered?: (atMs: number) => void;
  onCriticFindingsRecorded?: (recorded: CriticFinding[]) => void;
  onShutdown: () => Promise<void>;
}

const STRATEGIST_GEAR_CATEGORIES = new Set(["weapon", "apparel", "jewelry", "caster", "shield"]);
const STRATEGIST_GEAR_NAME_RE = /\b(cloak|aetheria)\b/i;
const MAX_BACKPACK_GEAR_DETAILS = 40;
const MAX_STRATEGIST_APPRAISE_BATCH = 12;

function isStrategistBackpackGear(item: LiveApiSchemas["InventoryItemView"]): boolean {
  return STRATEGIST_GEAR_CATEGORIES.has(item.category) || STRATEGIST_GEAR_NAME_RE.test(item.name);
}

/** Fetch cached `EntityDetail` records for inventory summoning essences (zero extra wire packets). */
async function fetchCachedEssenceDetails(
  deps: DaemonServerDeps,
  inventory: LiveApiSchemas["InventoryView"] | null,
): Promise<StrategistGearDetail[]> {
  const candidates: LiveApiSchemas["InventoryItemView"][] = [];
  for (const container of inventory?.containers ?? []) {
    if (inventory?.openWorldContainer === container.guid) continue;
    for (const item of container.items ?? []) {
      if (ESSENCE_ITEM_NAME_RE.test(item.name)) {
        candidates.push(item);
      }
    }
  }
  const raw = await Promise.all(
    candidates.map((item) =>
      deps.client.getEntityDetail(item.guid, { properties: true }).catch(() => null),
    ),
  );
  const details: StrategistGearDetail[] = [];
  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    const detail = raw[i];
    if (!item || !detail) continue;
    details.push(
      projectStrategistGearDetail(detail, {
        location: "backpack",
        container: item.container,
        category: item.category,
        isRare: item.isRare,
      }),
    );
  }
  return details;
}

function listRecentSessionFiles(
  rootDir: string | undefined,
  currentSessionFile: string | null,
  limit = 3,
): string[] {
  const candidates: { filePath: string; mtimeMs: number }[] = [];
  const sessionsDir = rootDir ? path.join(rootDir, ".bot", "sessions") : null;
  if (sessionsDir && fs.existsSync(sessionsDir)) {
    try {
      for (const entry of fs.readdirSync(sessionsDir)) {
        if (!entry.endsWith(".jsonl")) continue;
        const full = path.join(sessionsDir, entry);
        try {
          const stat = fs.statSync(full);
          if (stat.isFile()) {
            candidates.push({ filePath: full, mtimeMs: stat.mtimeMs });
          }
        } catch {
          // Ignore transient vanished file.
        }
      }
    } catch {
      // Ignore unreadable sessions dir.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || b.filePath.localeCompare(a.filePath));
  const ordered = candidates.slice(0, limit).map((c) => c.filePath);
  if (currentSessionFile && !ordered.includes(currentSessionFile)) {
    ordered.unshift(currentSessionFile);
    if (ordered.length > limit) ordered.pop();
  }
  return ordered;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
  });
  res.end(json);
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJsonBody<T>(
  req: http.IncomingMessage,
  res: http.ServerResponse,
): Promise<T | null> {
  const raw = await readBody(req);
  try {
    return JSON.parse(raw) as T;
  } catch {
    sendJson(res, 400, { error: "Invalid JSON body" });
    return null;
  }
}

function buildStatus(deps: DaemonServerDeps, ipcPort: number): DaemonStatus {
  return {
    connected: deps.bridge.connected,
    pid: process.pid,
    ipcPort,
    apiUrl: deps.apiUrl,
    startedAt: deps.startedAt,
    mode: deps.supervisor.mode,
    pauseReasons: deps.supervisor.getPauseReasons(),
    idle: deps.getIdleState?.() ?? null,
    multiplayer: deps.supervisor.multiplayer,
    lifecycle: deps.bridge.info?.lifecycle ?? "unknown",
    characterName: deps.bridge.info?.characterName ?? null,
    clientProfile: deps.bridge.info ? resolveClientProfile(deps.bridge.info) : null,
    latestEventSeq: deps.bridge.latestEventSeq,
    activeTask: deps.supervisor.activeTask,
    inboxCursor: deps.inbox.cursor,
    pendingInboxCount: deps.inbox.pendingCount,
    activeWaiterCount: deps.inbox.activeWaiterCount,
    ...(deps.rootDir ? { staleness: checkDaemonStaleness(deps.rootDir, deps.startedAt) } : {}),
    selfSummary: deps.bridge.getSelfSummary(),
  };
}

interface DaemonIdentityInfo {
  worldName?: string | null;
  characterName?: string | null;
  characterGuid?: number | null;
}

export function formatIdentityCharacterKey(identity: StateIdentity): string | null {
  const world = identity.worldName?.trim().toLowerCase() || "";
  const name = identity.characterName?.trim().toLowerCase() || "";
  const guid =
    typeof identity.characterGuid === "number" && Number.isFinite(identity.characterGuid)
      ? formatHexId(identity.characterGuid).toLowerCase()
      : "";
  if (!name && !guid) return null;
  return `${world || "world"}:${name || "char"}-${guid || "0"}`;
}

function resolveDaemonIdentity(
  info: DaemonIdentityInfo | null | undefined,
  fallbackInfo: DaemonIdentityInfo | null | undefined,
  self: { name?: string | null; guid?: number | null } | null | undefined,
): StateIdentity {
  return {
    worldName: info?.worldName ?? fallbackInfo?.worldName ?? null,
    characterName: self?.name ?? info?.characterName ?? fallbackInfo?.characterName ?? null,
    characterGuid: self?.guid ?? info?.characterGuid ?? fallbackInfo?.characterGuid ?? null,
  };
}

async function fetchCachedAuditState(deps: DaemonServerDeps) {
  const [info, self, sheet, equipment, enchantments, inventory, knownSpells] = await Promise.all([
    deps.client.getInfo().catch(() => null),
    deps.client.getSelf().catch(() => null),
    deps.client.getSelfSheet().catch(() => null),
    deps.client.getEquipment().catch(() => null),
    deps.client.getEnchantments().catch(() => null),
    deps.client.getInventory().catch(() => null),
    deps.client.getSpells({ known: true }).catch(() => null),
  ]);
  const identity = resolveDaemonIdentity(info, deps.bridge.info, self);
  const equippedItems = equipment?.items ?? [];
  const rawEqDetails = await Promise.all(
    equippedItems.map((item) =>
      deps.client.getEntityDetail(item.guid, { properties: true }).catch(() => null),
    ),
  );
  const equipmentDetails: StrategistGearDetail[] = [];
  const unappraisedEquipmentGuids: number[] = [];
  const eqDetailMap = new Map<number, LiveApiSchemas["EntityDetail"]>();
  for (let i = 0; i < equippedItems.length; i++) {
    const item = equippedItems[i];
    const detail = rawEqDetails[i];
    if (!item || !detail) continue;
    eqDetailMap.set(item.guid >>> 0, detail);
    const projected = projectStrategistGearDetail(detail, {
      location: "equipped",
      slots: item.slots,
    });
    equipmentDetails.push(projected);
    if (!projected.appraised) unappraisedEquipmentGuids.push(item.guid);
  }
  return {
    info,
    self,
    sheet,
    equipment,
    enchantments,
    inventory,
    knownSpells,
    identity,
    equippedItems,
    equipmentDetails,
    unappraisedEquipmentGuids,
    eqDetailMap,
  };
}

/**
 * Fetch lightweight cached state (no live appraisals) and collect launch-time warnings
 * echoed directly on `POST /daemon/run` so Tactical never misses burden, bag, or buff alerts.
 */
async function collectTaskLaunchWarnings(deps: DaemonServerDeps): Promise<LaunchWarningsSummary> {
  const [self, inventory, enchantments, knownSpells, sheet] = await Promise.all([
    deps.client.getSelf().catch(() => null),
    deps.client.getInventory().catch(() => null),
    deps.client.getEnchantments().catch(() => null),
    deps.client.getSpells({ known: true }).catch(() => null),
    deps.client.getSelfSheet().catch(() => null),
  ]);
  const identity = resolveDaemonIdentity(deps.bridge.info, null, self);
  const armorBuffTimestamps = loadArmorBuffTimestamps(createStateStore({ identity }));
  return collectLaunchWarnings({
    self,
    inventory,
    enchantments,
    knownSpells,
    sheet,
    armorBuffTimestamps,
  });
}

async function buildSnapshot(deps: DaemonServerDeps, full: boolean): Promise<unknown> {
  const [
    info,
    self,
    combat,
    selection,
    social,
    entities,
    enchantments,
    equipment,
    sheet,
    knownSpells,
    inventory,
  ] = await Promise.all([
    deps.client.getInfo(),
    deps.client.getSelf().catch(() => null),
    deps.client.getCombat().catch(() => null),
    deps.client.getSelection().catch(() => null),
    deps.client.getSocial().catch(() => null),
    deps.client
      .getEntities({
        maxDistance: full ? 100 : 40,
        limit: full ? 60 : 25,
        includeFacts: true,
        worldOnly: true,
      })
      .catch(() => [] as LiveApiSchemas["EntitySummary"][]),
    deps.client.getEnchantments().catch(() => null),
    deps.client.getEquipment().catch(() => null),
    deps.client.getSelfSheet().catch(() => null),
    deps.client.getSpells({ known: true }).catch(() => null),
    deps.client.getInventory().catch(() => null),
  ]);

  // Fetch cached details for equipped items (only ~12-15 items) so snapshot warnings catch both
  // untrained weapon/shield mismatches and uncovered core armor slots without live appraisals.
  const weaponDetails = new Map<number, LiveApiSchemas["EntityDetail"]>();
  const equipmentDetails: StrategistGearDetail[] = [];
  await Promise.all(
    (equipment?.items ?? []).map(async (item) => {
      const detail = await deps.client
        .getEntityDetail(item.guid, { properties: true })
        .catch(() => null);
      if (!detail) return;
      if (item.slots.some((s) => /weapon|two-handed/i.test(s))) {
        weaponDetails.set(item.guid >>> 0, detail);
      }
      equipmentDetails.push(
        projectStrategistGearDetail(detail, {
          location: "equipped",
          slots: item.slots,
        }),
      );
    }),
  );
  const identity = resolveDaemonIdentity(info, null, self);
  const stateStore = createStateStore({ identity });
  const armorBuffTimestamps = loadArmorBuffTimestamps(stateStore);
  const warnings = detectEquipmentSkillWarnings(
    sheet,
    equipment,
    weaponDetails,
    knownSpells,
    enchantments,
  );
  warnings.push(
    ...collectArmorBuffTimerWarnings(armorBuffTimestamps, {
      sheet,
      equipmentDetails,
    }),
  );
  const missingCoverage = findMissingArmorCoverage(equipmentDetails);
  if (missingCoverage.length > 0) {
    warnings.push(
      `Uncovered armor slot(s): ${missingCoverage.join(", ")} — equip armor before fighting lethal mobs.`,
    );
  }
  const burdenWarning = formatHighBurdenWarning(self?.burden);
  if (burdenWarning) {
    warnings.push(burdenWarning);
  }

  const selfGuid = self?.guid ?? null;
  const inventorySlots = summarizeInventorySlots(inventory, selfGuid);
  const slotsWarning = formatInventorySlotsWarning(inventorySlots);
  if (slotsWarning) {
    warnings.push(slotsWarning);
  }
  const pyrealsWarning = formatLoosePyrealsWarning(inventory);
  if (pyrealsWarning) {
    warnings.push(pyrealsWarning);
  }
  const lowComponentsWarning = formatLowSpellComponentsWarning(inventory);
  if (lowComponentsWarning) {
    warnings.push(lowComponentsWarning);
  }
  const worldEntities = entities.filter((e) => selfGuid === null || e.guid !== selfGuid);
  const compactEntities = worldEntities.map((e) => {
    const weaknessIntel =
      e.isHostile && !e.isDead && e.wcid !== undefined && e.wcid !== null
        ? lookupWeaknessByWcid(e.wcid)
        : null;
    return {
      guid: e.guid,
      ...(e.wcid !== undefined && e.wcid !== null ? { wcid: e.wcid } : {}),
      name: e.name,
      category: e.category,
      distance:
        e.distanceToSelf !== null && e.distanceToSelf !== undefined
          ? Number(e.distanceToSelf.toFixed(1))
          : null,
      isHostile: e.isHostile,
      isDead: e.isDead,
      isVendor: e.isVendor,
      healthFraction: e.healthFraction ?? null,
      ...(weaknessIntel ? { weakness: summarizeCreatureIntel(weaknessIntel) } : {}),
      ...(full
        ? { facts: e.facts ?? null }
        : {
            isCorpse: e.category === "corpse" || (e.facts?.isCorpse ?? false),
            isOpen: e.facts?.isOpen ?? null,
            isLocked: e.facts?.isLocked ?? null,
          }),
    };
  });

  const serverKnowledge = inspectServerKnowledge(
    identity.worldName,
    deps.rootDir ? { repoRoot: deps.rootDir } : undefined,
  );
  const activeStrategy = tryLoadStrategyDocument(stateStore);
  const activeBuild = tryLoadBuildDocument(stateStore);
  const portalTies = loadPortalTies(stateStore);
  const savedCharNamespaces = stateStore.hasScope("character") ? stateStore.list("character") : [];
  const savedWorldNamespaces = stateStore.hasScope("world") ? stateStore.list("world") : [];

  const snapshot: Record<string, unknown> = {
    lifecycle: info.lifecycle,
    clientProfile: resolveClientProfile(info),
    worldName: identity.worldName ?? null,
    ...(serverKnowledge ? { serverKnowledge } : {}),
    automationPaused: info.automationPaused,
    mode: deps.supervisor.mode,
    pauseReasons: deps.supervisor.getPauseReasons(),
    idle: deps.getIdleState?.() ?? null,
    multiplayer: deps.supervisor.multiplayer,
    activeTask: deps.supervisor.activeTask,
    ...(activeStrategy
      ? {
          strategy: {
            ...(activeStrategy.longTermGoal ? { longTermGoal: activeStrategy.longTermGoal } : {}),
            activeGoal: activeStrategy.activeGoal,
            ...(activeStrategy.huntingZone ? { huntingZone: activeStrategy.huntingZone } : {}),
            ...(activeStrategy.milestones ? { milestones: activeStrategy.milestones } : {}),
            ...(activeStrategy.landmarks ? { landmarks: activeStrategy.landmarks } : {}),
            upgradeTargets: activeStrategy.upgradeTargets,
            directives: activeStrategy.directives,
            lastReviewedTs: activeStrategy.lastReviewedTs,
          },
        }
      : {}),
    ...(hasAnyPortalTie(portalTies) ? { portalTies } : {}),
    ...(savedCharNamespaces.length > 0 || savedWorldNamespaces.length > 0
      ? {
          savedState: {
            character: savedCharNamespaces,
            world: savedWorldNamespaces,
          },
        }
      : {}),
    ...(activeStrategy === null && activeBuild === null
      ? {
          strategistHint:
            'No strategy or build saved yet. Run `./bot strategist brief --goal "<user goal>"` and spawn an async shell/network-capable Strategist subagent.',
        }
      : {}),
    self: self
      ? {
          guid: self.guid,
          name: self.name ?? info.characterName ?? null,
          health: `${self.health}/${self.healthMax}`,
          stamina: `${self.stamina}/${self.staminaMax}`,
          mana: `${self.mana}/${self.manaMax}`,
          combatMode: self.combatMode,
          busy: self.busy ?? null,
          burden:
            self.burden !== null && self.burden !== undefined
              ? Number(self.burden.toFixed(2))
              : null,
          pyreals: self.pyreals ?? null,
          outdoorCoords: self.outdoorCoords ?? null,
          landblockId: self.position ? formatHexId(self.position.landblockId) : null,
          confirmation: self.confirmation ?? null,
        }
      : null,
    combat,
    selection,
    fellowship: social?.fellowship ?? null,
    activeEnchantmentCount: enchantments?.instances.length ?? 0,
    ...(inventorySlots ? { inventorySlots } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    nearbyEntities: compactEntities,
  };

  if (full) {
    snapshot.inventory = inventory;
    snapshot.equipment = equipment;
    snapshot.enchantments = enchantments;
  }

  return snapshot;
}

/**
 * Creates the local HTTP IPC server for the bridge daemon:
 * - `/daemon/*` routes control the daemon, inbox wait loop, and task supervisor.
 * - `/v1/*` routes proxy to `h3d` while enforcing pause/takeover command gating.
 */
export function createDaemonServer(deps: DaemonServerDeps): {
  server: http.Server;
  listen: (port?: number) => Promise<number>;
} {
  let boundPort = 0;

  const server = http.createServer(async (req, res) => {
    try {
      const method = req.method ?? "GET";
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = parsedUrl.pathname;

      // --- Daemon control API ---
      if (pathname === "/daemon/health" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          connected: deps.bridge.connected,
          pid: process.pid,
          apiUrl: deps.apiUrl,
        });
        return;
      }

      if (pathname === "/daemon/status" && method === "GET") {
        if (deps.bridge.connected) {
          await deps.bridge.refreshSelf();
        }
        sendJson(res, 200, buildStatus(deps, boundPort));
        return;
      }

      if (pathname === "/daemon/wait" && method === "GET") {
        const afterParam = parsedUrl.searchParams.get("after");
        const timeoutParam = parsedUrl.searchParams.get("timeoutMs");
        const after = afterParam !== null ? Number(afterParam) : undefined;
        const timeoutMs = timeoutParam !== null ? Number(timeoutParam) : undefined;

        const ac = new AbortController();
        res.once("close", () => {
          if (!res.writableEnded) ac.abort();
        });

        const waitOpts: { after?: number; timeoutMs?: number; signal: AbortSignal } = {
          signal: ac.signal,
        };
        if (after !== undefined && Number.isFinite(after)) {
          waitOpts.after = after;
        }
        if (timeoutMs !== undefined && Number.isFinite(timeoutMs)) {
          waitOpts.timeoutMs = timeoutMs;
        }

        // Clear "Thinking..." HUD indicator only once the Brain has drained unread events
        // and is entering idle wait (so intermediate `./bot say` narrations keep "Thinking..." live).
        const enteringIdle =
          waitOpts.after === undefined
            ? deps.inbox.pendingCount === 0
            : deps.inbox.latestId <= waitOpts.after;
        if (enteringIdle && !deps.supervisor.activeTask) {
          void deps.supervisor.setThinking(null);
        }

        const concurrentWaiters = deps.inbox.activeWaiterCount;
        const result = await deps.inbox.wait(waitOpts);
        if (deps.bridge.connected && !ac.signal.aborted) {
          await deps.bridge.refreshSelf();
        }
        const payload: WaitResponse = {
          cursor: result.cursor,
          timedOut: result.timedOut,
          mode: deps.supervisor.mode,
          pauseReasons: deps.supervisor.getPauseReasons(),
          idle: deps.getIdleState?.() ?? null,
          activeTask: deps.supervisor.activeTask,
          multiplayer: deps.supervisor.multiplayer,
          events: result.events,
          ...(concurrentWaiters > 0
            ? {
                warning: `Another ./bot wait listener (${concurrentWaiters} active) was already attached to this daemon — check for a competing agent session.`,
              }
            : {}),
          selfSummary: deps.bridge.getSelfSummary(),
        };
        sendJson(res, 200, payload);
        return;
      }

      if (pathname === "/daemon/snapshot" && method === "GET") {
        const full = parsedUrl.searchParams.get("full") === "true";
        const snapshot = await buildSnapshot(deps, full);
        sendJson(res, 200, snapshot);
        return;
      }

      if (pathname === "/daemon/run" && method === "POST") {
        const body = await readJsonBody<RunTaskRequest>(req, res);
        if (!body) return;
        if (!body.task || typeof body.task !== "string") {
          sendJson(res, 400, { error: "Missing required 'task' field" });
          return;
        }
        if (typeof body.why === "string" && body.why.trim().length > 0) {
          deps.sessionLog?.recordNote("commentary", body.why.trim());
        }
        deps.onActivityDetected?.(`run:${body.task}`);
        try {
          const [activeTask, launchHealth] = await Promise.all([
            deps.supervisor.runTask(body.task, body.args ?? {}),
            collectTaskLaunchWarnings(deps),
          ]);
          sendJson(res, 200, {
            ok: true,
            mode: deps.supervisor.mode,
            activeTask,
            ...(launchHealth.warnings.length > 0 ? { warnings: launchHealth.warnings } : {}),
            ...(launchHealth.burden !== null ? { burden: launchHealth.burden } : {}),
            ...(launchHealth.inventorySlots
              ? {
                  inventorySlots: {
                    used: launchHealth.inventorySlots.used,
                    capacity: launchHealth.inventorySlots.capacity,
                    free: launchHealth.inventorySlots.free,
                    sidePackCount: launchHealth.inventorySlots.sidePackCount,
                  },
                }
              : {}),
            ...(launchHealth.sidePackCount !== null
              ? { sidePackCount: launchHealth.sidePackCount }
              : {}),
            ...(launchHealth.expiringBuffs.length > 0
              ? { expiringBuffs: launchHealth.expiringBuffs }
              : {}),
          });
        } catch (err) {
          if (err instanceof TaskTypecheckError) {
            deps.sessionLog?.recordTaskFail(body.task, err.message, "typecheck");
            sendJson(res, 400, { error: err.message, diagnostics: err.diagnostics });
            return;
          }
          throw err;
        }
        return;
      }

      if (pathname === "/daemon/stop" && method === "POST") {
        const stopped = await deps.supervisor.stopTask("cli-stop");
        sendJson(res, 200, { ok: true, stopped, mode: deps.supervisor.mode });
        return;
      }

      if (pathname === "/daemon/pause" && method === "POST") {
        await deps.supervisor.addPauseReason("user-command");
        sendJson(res, 200, {
          ok: true,
          mode: deps.supervisor.mode,
          pauseReasons: deps.supervisor.getPauseReasons(),
        });
        return;
      }

      if (pathname === "/daemon/resume" && method === "POST") {
        const result = await deps.supervisor.resumeByUser();
        sendJson(res, 200, {
          ok: true,
          ...result,
          mode: deps.supervisor.mode,
        });
        return;
      }

      if (pathname === "/daemon/idle" && method === "POST") {
        const body = await readJsonBody<{
          reason?: unknown;
          quiet?: unknown;
          clear?: unknown;
        }>(req, res);
        if (!body) return;
        if (body.clear === true) {
          deps.setIdleState?.(null);
          sendJson(res, 200, { ok: true, idle: deps.getIdleState?.() ?? null });
          return;
        }
        if (deps.supervisor.activeTask !== null) {
          sendJson(res, 409, {
            ok: false,
            error: `Cannot enter idle mode while task "${deps.supervisor.activeTask.name}" is running — stop or wait for it first.`,
          });
          return;
        }
        const reason =
          typeof body.reason === "string" && body.reason.trim().length > 0
            ? body.reason.trim()
            : "Idle — waiting on owner";
        const quiet = body.quiet === true;
        const warnings: string[] = [];

        // Guard against parking under fire or within aggro range of live hostiles.
        if (deps.bridge.connected && deps.bridge.info?.lifecycle === "in-world") {
          const [self, combatState, monsters] = await Promise.all([
            deps.client.getSelf().catch(() => null),
            deps.client.getCombat().catch(() => null),
            deps.client
              .getEntities({
                category: "monster",
                maxDistance: IDLE_HOSTILE_GUARD_RANGE_M,
                limit: 30,
                includeFacts: true,
                worldOnly: true,
              })
              .catch(() => [] as LiveApiSchemas["EntitySummary"][]),
          ]);
          const lb = self?.position?.landblockId ?? null;
          const indoor = lb !== null && isIndoorLandblock(lb);
          const recentAttackers = new Set(combatState?.recentAttackers ?? []);
          const selfZ = self?.position?.coords.z ?? 0;
          const losMap =
            self?.position && monsters.length > 0
              ? await resolveRampHostileLos(deps.client, monsters, self.position, {
                  targetingOnly: false,
                  recentAttackers,
                  limit: 16,
                })
              : null;
          const threat = classifyThreatHostiles(monsters, selfZ, {
            indoor,
            recentAttackers,
            maxDistance: IDLE_HOSTILE_GUARD_RANGE_M,
            ...(losMap ? { losMap } : {}),
          });
          if (
            recentAttackers.size > 0 ||
            threat.isThreatened ||
            threat.visibleHostiles.length > 0
          ) {
            const threatNames = Array.from(
              new Set([...threat.immediateAttackers, ...threat.visibleHostiles].map((m) => m.name)),
            ).slice(0, 3);
            const label = threatNames.length > 0 ? threatNames.join(", ") : "recent attacker(s)";
            sendJson(res, 409, {
              ok: false,
              error: `Unsafe to enter idle mode: hostile threat nearby (${label}). Clear threats, move to safety, or recall to lifestone first.`,
            });
            return;
          }
          if (indoor && lb !== null && !SAFE_INDOOR_HUB_BLOCKS.has(landblockBlock(lb))) {
            warnings.push(
              "Parked in an indoor dungeon cell — respawns are possible; standby-defense remains armed and will wake you if attacked, or recall to lifestone/town for long AFK.",
            );
          }
        }

        const nextIdle: IdleState = { reason, quiet, enteredAt: Date.now() };
        deps.setIdleState?.(nextIdle);
        sendJson(res, 200, {
          ok: true,
          idle: deps.getIdleState?.() ?? nextIdle,
          ...(warnings.length > 0 ? { warnings } : {}),
        });
        return;
      }

      if (pathname === "/daemon/multiplayer" && method === "POST") {
        const body = await readJsonBody<{ enabled?: unknown }>(req, res);
        if (!body) return;
        if (typeof body.enabled !== "boolean") {
          sendJson(res, 400, { error: "Expected boolean 'enabled'" });
          return;
        }
        await deps.supervisor.setMultiplayer(body.enabled);
        sendJson(res, 200, { ok: true, multiplayer: deps.supervisor.multiplayer });
        return;
      }

      if (pathname === "/daemon/record" && method === "GET") {
        if (!deps.sessionLog) {
          sendJson(res, 501, { error: "Session recorder is not enabled" });
          return;
        }
        sendJson(res, 200, deps.sessionLog.getStatus());
        return;
      }

      if (pathname === "/daemon/record/start" && method === "POST") {
        if (!deps.sessionLog) {
          sendJson(res, 501, { error: "Session recorder is not enabled" });
          return;
        }
        const body = await readJsonBody<{ label?: unknown; keyframes?: unknown }>(req, res);
        if (!body) return;
        const label = typeof body.label === "string" ? body.label : undefined;
        const keyframes = body.keyframes === true;
        const status = deps.sessionLog.startRecording({
          ...(label ? { label } : {}),
          keyframes,
        });
        await deps.hud?.toast(
          `REC SLATE [${status.slateId}] ${status.label} | 00:00.000`,
          "info",
          "info",
        );
        await deps.hud?.printLocal(
          `[REC SLATE ${status.slateId}] ${status.label} — t=00:00.000`,
          "info",
        );
        sendJson(res, 200, { ok: true, ...status });
        return;
      }

      if (pathname === "/daemon/record/stop" && method === "POST") {
        if (!deps.sessionLog) {
          sendJson(res, 501, { error: "Session recorder is not enabled" });
          return;
        }
        const ended = deps.sessionLog.stopRecording();
        await deps.hud?.toast(
          `REC stopped [${ended.slateId}] (${ended.eventCount} events, ${ended.struggleCount} struggles)`,
          "success",
        );
        sendJson(res, 200, { ok: true, ended });
        return;
      }

      if (pathname === "/daemon/record/mark" && method === "POST") {
        if (!deps.sessionLog) {
          sendJson(res, 501, { error: "Session recorder is not enabled" });
          return;
        }
        const body = await readJsonBody<{ label?: unknown; note?: unknown }>(req, res);
        if (!body) return;
        if (typeof body.label !== "string" || body.label.trim().length === 0) {
          sendJson(res, 400, { error: "Missing required 'label' field" });
          return;
        }
        const note = typeof body.note === "string" ? body.note : undefined;
        const event = await deps.sessionLog.mark(body.label.trim(), note);
        sendJson(res, 200, { ok: true, event });
        return;
      }

      if (pathname === "/daemon/note" && method === "POST") {
        if (!deps.sessionLog) {
          sendJson(res, 501, { error: "Session recorder is not enabled" });
          return;
        }
        const body = await readJsonBody<{ kind?: unknown; text?: unknown }>(req, res);
        if (!body) return;
        if (typeof body.text !== "string" || body.text.trim().length === 0) {
          sendJson(res, 400, { error: "Missing required 'text' field" });
          return;
        }
        let noteKind: BrainNoteKind = "commentary";
        if (body.kind !== undefined && body.kind !== null) {
          if (!isBrainNoteKind(body.kind)) {
            sendJson(res, 400, {
              error: `Invalid note kind "${String(body.kind)}". Expected one of: ${BRAIN_NOTE_KINDS.join(", ")}`,
            });
            return;
          }
          noteKind = body.kind;
        }
        const event = deps.sessionLog.recordNote(noteKind, body.text.trim());
        sendJson(res, 200, { ok: true, event });
        return;
      }

      if (pathname === "/daemon/hud/sticky-markers" && method === "GET") {
        sendJson(res, 200, { groups: deps.hud?.getStickyMarkerSummary() ?? [] });
        return;
      }

      if (pathname === "/daemon/hud/sticky-markers" && method === "POST") {
        if (!deps.hud) {
          sendJson(res, 501, { error: "HUD controller is not enabled" });
          return;
        }
        const body = await readJsonBody<{
          namespace?: unknown;
          markers?: unknown;
          landblockId?: unknown;
          clear?: unknown;
        }>(req, res);
        if (!body) return;
        if (typeof body.namespace !== "string" || body.namespace.trim().length === 0) {
          sendJson(res, 400, { error: "Missing required non-empty 'namespace' field" });
          return;
        }
        if (!Array.isArray(body.markers)) {
          sendJson(res, 400, { error: "Expected 'markers' array" });
          return;
        }
        for (let i = 0; i < body.markers.length; i++) {
          const item = body.markers[i];
          if (
            !item ||
            typeof item !== "object" ||
            typeof (item as { id?: unknown }).id !== "string" ||
            !(item as { geometry?: unknown }).geometry ||
            typeof (item as { geometry?: unknown }).geometry !== "object"
          ) {
            sendJson(res, 400, {
              error: `Invalid marker at index ${i}: expected object with string 'id' and object 'geometry'.`,
            });
            return;
          }
        }
        const namespace = body.namespace.trim();
        const normalizedMarkers = (body.markers as LiveApiSchemas["HudMarkerSpec"][]).map(
          (marker) => ({
            ...marker,
            namespace,
          }),
        );

        let landblockId: number | null = null;
        if (typeof body.landblockId === "number" && Number.isFinite(body.landblockId)) {
          landblockId = body.landblockId;
        } else {
          const summaryLb = deps.bridge.getSelfSummary()?.landblockId;
          landblockId = summaryLb ? parseUint32Id(summaryLb) : null;
        }

        if (body.clear !== false || normalizedMarkers.length === 0) {
          await deps.client.hudClearMarkers(namespace).catch(() => {});
        }
        const result =
          normalizedMarkers.length > 0
            ? await upsertWorldMarkers(deps.client, normalizedMarkers)
            : {
                upserted: 0,
                chunks: 0,
                activeCount: null,
                capacity: HUD_MARKER_CAPACITY,
                nonResidentCount: null,
                overCapacity: false,
              };
        deps.hud.setStickyMarkers(namespace, normalizedMarkers, landblockId);
        const landblockPrefix =
          normalizedMarkers.length > 0 && landblockId !== null && isIndoorLandblock(landblockId)
            ? formatHexId(landblockBlock(landblockId))
            : null;
        sendJson(res, 200, {
          ok: true,
          namespace,
          sticky: normalizedMarkers.length > 0,
          landblockPrefix,
          ...result,
        });
        return;
      }

      if (pathname === "/daemon/hud/refresh" && method === "POST") {
        if (deps.hud) {
          const store = createStateStore({
            identity: resolveDaemonIdentity(deps.bridge.info, null, deps.bridge.getSelfSummary()),
          });
          deps.hud.setGoals(extractHudGoals(tryLoadStrategyDocument(store)));
          await deps.supervisor.syncHud();
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/daemon/escalate-strategist" && method === "POST") {
        const body = await readJsonBody<{ reason?: unknown; goal?: unknown; notes?: unknown }>(
          req,
          res,
        );
        if (!body) return;
        const reason = typeof body.reason === "string" ? body.reason.trim() : "";
        if (!reason) {
          sendJson(res, 400, { error: "Missing required non-empty 'reason' field" });
          return;
        }
        const userGoal = typeof body.goal === "string" ? body.goal.trim() : "";
        const tacticalNotes = typeof body.notes === "string" ? body.notes.trim() : "";
        const store = createStateStore({
          identity: resolveDaemonIdentity(deps.bridge.info, null, deps.bridge.getSelfSummary()),
        });
        const strategy = tryLoadStrategyDocument(store);
        const build = tryLoadBuildDocument(store);
        const lastReviewedTs = strategy?.lastReviewedTs ?? 0;
        const sessionFile = deps.sessionLog?.getStatus().filePath ?? null;
        deps.sessionLog?.recordNote("pivot", `Escalated to Strategist: ${reason}`);
        deps.onStrategistTriggered?.(Date.now());
        const prompt = buildStrategistBrief({
          reason: "escalated",
          detail: reason,
          ...(userGoal ? { userGoal } : {}),
          ...(tacticalNotes ? { tacticalNotes } : {}),
          sessionFile,
          lastReviewedTs,
          hasStrategy: strategy !== null,
          hasBuild: build !== null,
        });
        sendJson(res, 200, {
          ok: true,
          reason: "escalated",
          lastReviewedTs,
          sessionFile,
          hasStrategy: strategy !== null,
          hasBuild: build !== null,
          prompt,
        });
        return;
      }

      if (pathname === "/daemon/strategist-brief" && method === "POST") {
        const body = await readJsonBody<{
          reason?: unknown;
          detail?: unknown;
          goal?: unknown;
          notes?: unknown;
        }>(req, res);
        if (!body) return;
        const store = createStateStore({
          identity: resolveDaemonIdentity(deps.bridge.info, null, deps.bridge.getSelfSummary()),
        });
        const strategy = tryLoadStrategyDocument(store);
        const build = tryLoadBuildDocument(store);
        const lastReviewedTs = strategy?.lastReviewedTs ?? 0;
        const sessionFile = deps.sessionLog?.getStatus().filePath ?? null;
        const rawReason = typeof body.reason === "string" ? body.reason.trim().toLowerCase() : "";
        const reason: StrategistTriggerReason = isStrategistTriggerReason(rawReason)
          ? rawReason
          : strategy === null && build === null
            ? "cold-start"
            : "cadence";
        const detail = typeof body.detail === "string" ? body.detail.trim() : "";
        const userGoal = typeof body.goal === "string" ? body.goal.trim() : "";
        const tacticalNotes = typeof body.notes === "string" ? body.notes.trim() : "";
        deps.onStrategistTriggered?.(Date.now());
        const prompt = buildStrategistBrief({
          reason,
          ...(detail ? { detail } : {}),
          ...(userGoal ? { userGoal } : {}),
          ...(tacticalNotes ? { tacticalNotes } : {}),
          sessionFile,
          lastReviewedTs,
          hasStrategy: strategy !== null,
          hasBuild: build !== null,
        });
        sendJson(res, 200, {
          ok: true,
          reason,
          lastReviewedTs,
          sessionFile,
          hasStrategy: strategy !== null,
          hasBuild: build !== null,
          prompt,
        });
        return;
      }

      if (pathname === "/daemon/strategist-appraise" && method === "POST") {
        const body = await readJsonBody<{ guids?: unknown }>(req, res);
        if (!body) return;
        if (!Array.isArray(body.guids) || body.guids.length === 0) {
          sendJson(res, 400, { error: "Missing required non-empty 'guids' array" });
          return;
        }
        const guids: number[] = [];
        for (const raw of body.guids.slice(0, MAX_STRATEGIST_APPRAISE_BATCH)) {
          const parsed =
            typeof raw === "number" && Number.isFinite(raw)
              ? raw >>> 0
              : typeof raw === "string"
                ? parseUint32Id(raw)
                : null;
          if (parsed !== null && parsed > 0 && !guids.includes(parsed)) {
            guids.push(parsed);
          }
        }
        if (guids.length === 0) {
          sendJson(res, 400, { error: "No valid item GUIDs provided" });
          return;
        }
        const [equipment, inventory] = await Promise.all([
          deps.client.getEquipment().catch(() => null),
          deps.client.getInventory().catch(() => null),
        ]);
        const equippedByGuid = new Map(
          (equipment?.items ?? []).map((item) => [item.guid >>> 0, item]),
        );
        const backpackByGuid = new Map<number, LiveApiSchemas["InventoryItemView"]>();
        for (const container of inventory?.containers ?? []) {
          for (const item of container.items) {
            backpackByGuid.set(item.guid >>> 0, item);
          }
        }
        const items: StrategistGearDetail[] = [];
        const missing: number[] = [];
        const batchSize = 4;
        for (let i = 0; i < guids.length; i += batchSize) {
          const chunk = guids.slice(i, i + batchSize);
          const details = await Promise.all(
            chunk.map((guid) =>
              deps.client
                .appraiseEntityProperties(guid, undefined, { includeInspection: true })
                .catch(() => null),
            ),
          );
          for (let j = 0; j < chunk.length; j++) {
            const guid = chunk[j] as number;
            const detail = details[j];
            if (!detail) {
              missing.push(guid);
              continue;
            }
            const eq = equippedByGuid.get(guid);
            const bp = backpackByGuid.get(guid);
            items.push(
              projectStrategistGearDetail(detail, {
                location: eq ? "equipped" : "backpack",
                ...(eq ? { slots: eq.slots } : {}),
                ...(bp
                  ? { container: bp.container, category: bp.category, isRare: bp.isRare }
                  : {}),
              }),
            );
          }
        }
        sendJson(res, 200, { items, ...(missing.length > 0 ? { missing } : {}) });
        return;
      }

      if (pathname === "/daemon/strategist-context" && method === "GET") {
        const {
          info,
          self,
          sheet,
          equipment,
          enchantments,
          inventory,
          knownSpells,
          identity,
          equippedItems,
          equipmentDetails,
          unappraisedEquipmentGuids,
          eqDetailMap,
        } = await fetchCachedAuditState(deps);
        const store = createStateStore({ identity });
        const strategy = tryLoadStrategyDocument(store);
        const build = tryLoadBuildDocument(store);
        const lootRules = tryLoadLootRules(store);
        const sessionFile = deps.sessionLog?.getStatus().filePath ?? null;
        const candidateTrace = deps.rootDir ? path.join(deps.rootDir, ".bot", "trace.jsonl") : null;
        const traceFile = candidateTrace && fs.existsSync(candidateTrace) ? candidateTrace : null;

        // Attach cached EntityDetail stats for backpack gear candidates
        // (zero extra wire packets; unappraised GUIDs are listed for read-only `./bot strategist appraise`).
        const equippedSet = new Set(equippedItems.map((i) => i.guid >>> 0));
        const backpackGearCandidates: LiveApiSchemas["InventoryItemView"][] = [];
        for (const container of inventory?.containers ?? []) {
          if (inventory?.openWorldContainer === container.guid) continue;
          for (const item of container.items) {
            if (equippedSet.has(item.guid >>> 0)) continue;
            if (isStrategistBackpackGear(item)) {
              backpackGearCandidates.push(item);
              if (backpackGearCandidates.length >= MAX_BACKPACK_GEAR_DETAILS) break;
            }
          }
          if (backpackGearCandidates.length >= MAX_BACKPACK_GEAR_DETAILS) break;
        }

        const rawBpDetails = await Promise.all(
          backpackGearCandidates.map((item) =>
            deps.client.getEntityDetail(item.guid, { properties: true }).catch(() => null),
          ),
        );

        const backpackGearDetails: StrategistGearDetail[] = [];
        const unappraisedBackpackGearGuids: number[] = [];
        for (let i = 0; i < backpackGearCandidates.length; i++) {
          const item = backpackGearCandidates[i];
          const detail = rawBpDetails[i];
          if (!item || !detail) continue;
          const projected = projectStrategistGearDetail(detail, {
            location: "backpack",
            container: item.container,
            category: item.category,
            isRare: item.isRare,
          });
          backpackGearDetails.push(projected);
          if (!projected.appraised) unappraisedBackpackGearGuids.push(item.guid);
        }

        const quests: Record<string, unknown> = {};
        if (store.hasScope("character")) {
          for (const ns of store.list("character")) {
            if (!ns.startsWith("quest-")) continue;
            try {
              const doc = store.get("character", ns);
              if (doc !== null) quests[ns] = doc;
            } catch {
              // Ignore corrupt quest journal so strategist-context stays resilient.
            }
          }
        }
        const serverKnowledge = inspectServerKnowledge(identity.worldName, {
          includeContent: true,
          ...(deps.rootDir ? { repoRoot: deps.rootDir } : {}),
        });
        const recentSessionFiles = listRecentSessionFiles(deps.rootDir, sessionFile, 3);
        const lastReviewedTs = strategy?.lastReviewedTs ?? 0;
        const sessionDigest = buildSessionDigest(
          readSessionJsonlEvents(recentSessionFiles, lastReviewedTs),
          lastReviewedTs,
        );
        const essenceDetails = await fetchCachedEssenceDetails(deps, inventory);
        const inventorySlots = summarizeInventorySlots(inventory, self?.guid ?? null);
        const armorBuffTimestamps = loadArmorBuffTimestamps(store);
        const loadoutDigest = buildLoadoutDigest({
          self,
          sheet,
          inventory,
          inventorySlots,
          equipmentDetails,
          backpackGearDetails,
          essenceDetails,
          enchantments,
          knownSpells,
          armorBuffTimestamps,
        });
        const progressionDigest = buildProgressionDigest({
          sheet,
          inventory,
          equipmentDetails,
          backpackGearDetails,
          essenceDetails,
          knownSpells,
          loadoutDigest,
          sessionDigest,
        });
        const warnings = detectEquipmentSkillWarnings(
          sheet,
          equipment,
          eqDetailMap,
          knownSpells,
          enchantments,
        );

        const rootDir = deps.rootDir ?? process.cwd();
        const characterKey = formatIdentityCharacterKey(identity);
        const openCriticFindings = filterOpenFindingsForOwner(
          loadCriticFindings(rootDir),
          "strategist",
          characterKey,
        );

        sendJson(res, 200, {
          identity,
          clientProfile: resolveClientProfile(info ?? deps.bridge.info),
          sessionFile,
          recentSessionFiles,
          traceFile,
          lastReviewedTs,
          strategy,
          build,
          lootRules,
          quests,
          serverKnowledge,
          loadoutDigest,
          progressionDigest,
          sessionDigest,
          openCriticFindings,
          self,
          sheet,
          equipment,
          equipmentDetails,
          unappraisedEquipmentGuids,
          backpackGearDetails,
          unappraisedBackpackGearGuids,
          enchantments,
          knownSpells: knownSpells
            ? knownSpells.map((sp) => ({
                id: sp.id,
                name: sp.name,
                school: sp.school,
                power: sp.power,
                isBeneficial: sp.isBeneficial,
              }))
            : null,
          warnings,
          ...(inventorySlots ? { inventorySlots } : {}),
          inventory,
        });
        return;
      }

      if (pathname === "/daemon/sre-context" && method === "GET") {
        const sinceRaw = Number(parsedUrl.searchParams.get("since") ?? "0");
        const sinceTs = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
        const sessionFile = deps.sessionLog?.getStatus().filePath ?? null;
        const recentSessionFiles = listRecentSessionFiles(deps.rootDir, sessionFile, 3);
        const sreEvents = readSessionJsonlEvents(recentSessionFiles, sinceTs);
        const sessionDigest = buildSessionDigest(sreEvents, sinceTs);
        const timeline = buildSessionTimeline(sreEvents, sinceTs);
        const rootDir = deps.rootDir ?? process.cwd();
        const info = deps.bridge.info ?? (await deps.client.getInfo().catch(() => null));
        const clientProfile = info ? resolveClientProfile(info) : null;
        const worldName = info?.worldName ?? null;
        const serverKnowledge = inspectServerKnowledge(worldName, { repoRoot: rootDir });
        const openCriticFindings = filterOpenFindingsForOwner(loadCriticFindings(rootDir), "sre");
        sendJson(res, 200, {
          clientProfile,
          worldName,
          serverKnowledge,
          sessionFile,
          recentSessionFiles,
          sessionDigest,
          timeline,
          openCriticFindings,
          worktree: getSreWorktreeStatus(rootDir),
          staleness: checkDaemonStaleness(rootDir, deps.startedAt),
          clientRepros: loadClientRepros(rootDir),
        });
        return;
      }

      if (
        (pathname === "/daemon/sre-brief" || pathname === "/daemon/escalate-sre") &&
        method === "POST"
      ) {
        const body = await readJsonBody<{
          reason?: unknown;
          detail?: unknown;
          since?: unknown;
        }>(req, res);
        if (!body) return;
        const rootDir = deps.rootDir ?? process.cwd();
        const isEscalate = pathname === "/daemon/escalate-sre";
        const rawReason = typeof body.reason === "string" ? body.reason.trim() : "";
        const reason: SreTriggerReason = isEscalate
          ? "urgent"
          : isSreTriggerReason(rawReason)
            ? rawReason
            : "cadence";
        const detail = isEscalate
          ? rawReason || "Urgent stop-the-line harness bug"
          : typeof body.detail === "string"
            ? body.detail.trim()
            : "";
        if (isEscalate) {
          deps.sessionLog?.recordTaskEscalate("sre", detail, { reason: "urgent" });
        }
        const sessionFile = deps.sessionLog?.getStatus().filePath ?? null;
        const recentSessionFiles = listRecentSessionFiles(deps.rootDir, sessionFile, 3);
        const sinceRaw = typeof body.since === "number" ? body.since : Number.NaN;
        // Scope urgent escalations to the current daemon session unless caller passes an explicit `since`.
        const lastReviewedTs =
          Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : deps.startedAt;
        const digest = buildSessionDigest(
          readSessionJsonlEvents(recentSessionFiles, lastReviewedTs),
          lastReviewedTs,
        );
        const synced = syncSreWorktree(rootDir);
        const now = Date.now();
        deps.onSreTriggered?.(now);
        const prompt = buildSreBrief({
          reason,
          detail,
          sessionFile,
          worktreePath: synced.worktreePath,
          lastReviewedTs,
          sreReasons: digest.sreReasons,
        });
        sendJson(res, 200, {
          ok: true,
          reason,
          detail,
          sessionFile,
          worktree: synced,
          sreReasons: digest.sreReasons,
          prompt,
        });
        return;
      }

      if (pathname === "/daemon/critic-context" && method === "GET") {
        const sinceRaw = Number(parsedUrl.searchParams.get("since") ?? "0");
        const sinceTs = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : 0;
        const {
          info,
          self,
          sheet,
          enchantments,
          inventory,
          knownSpells,
          identity,
          equipmentDetails,
        } = await fetchCachedAuditState(deps);
        const store = createStateStore({ identity });
        const strategy = tryLoadStrategyDocument(store);
        const sessionFile = deps.sessionLog?.getStatus().filePath ?? null;
        const recentSessionFiles = listRecentSessionFiles(deps.rootDir, sessionFile, 3);
        const events = readSessionJsonlEvents(recentSessionFiles, sinceTs);
        const sessionDigest = buildSessionDigest(events, sinceTs);
        const timeline = buildSessionTimeline(events, sinceTs);
        const essenceDetails = await fetchCachedEssenceDetails(deps, inventory);
        const inventorySlots = summarizeInventorySlots(inventory, self?.guid ?? null);
        const armorBuffTimestamps = loadArmorBuffTimestamps(store);
        const loadoutDigest = buildLoadoutDigest({
          self,
          sheet,
          inventory,
          inventorySlots,
          equipmentDetails,
          essenceDetails,
          enchantments,
          knownSpells,
          armorBuffTimestamps,
        });
        const progressionDigest = buildProgressionDigest({
          sheet,
          inventory,
          equipmentDetails,
          essenceDetails,
          knownSpells,
          loadoutDigest,
          sessionDigest,
        });
        const rootDir = deps.rootDir ?? process.cwd();
        const serverKnowledge = inspectServerKnowledge(identity.worldName, { repoRoot: rootDir });
        const allFindings = loadCriticFindings(rootDir);
        const openFindings = allFindings.filter((f) => f.status === "open");
        const recentDismissedKeys = getRecentDismissedKeys(allFindings);
        sendJson(res, 200, {
          identity,
          clientProfile: resolveClientProfile(info ?? deps.bridge.info),
          serverKnowledge,
          sessionFile,
          recentSessionFiles,
          sinceTs,
          activeGoal: strategy?.activeGoal ?? null,
          huntingZone: strategy?.huntingZone ?? null,
          timeline,
          sessionDigest,
          loadoutDigest,
          progressionDigest,
          openFindings,
          recentDismissedKeys,
        });
        return;
      }

      if (pathname === "/daemon/critic-brief" && method === "POST") {
        const body = await readJsonBody<{
          reason?: unknown;
          detail?: unknown;
          since?: unknown;
        }>(req, res);
        if (!body) return;
        const rootDir = deps.rootDir ?? process.cwd();
        const rawReason = typeof body.reason === "string" ? body.reason.trim() : "";
        const reason: CriticTriggerReason = isCriticTriggerReason(rawReason) ? rawReason : "manual";
        const detail = typeof body.detail === "string" ? body.detail.trim() : "";
        const sinceRaw = typeof body.since === "number" ? body.since : Number.NaN;
        const sinceTs = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : deps.startedAt;
        const sessionFile = deps.sessionLog?.getStatus().filePath ?? null;
        const openFindingCount = loadCriticFindings(rootDir).filter(
          (f) => f.status === "open",
        ).length;
        const now = Date.now();
        deps.onCriticTriggered?.(now);
        const prompt = buildCriticBrief({
          reason,
          detail,
          sessionFile,
          sinceTs,
          openFindingCount,
        });
        sendJson(res, 200, {
          ok: true,
          reason,
          detail,
          sinceTs,
          sessionFile,
          openFindingCount,
          prompt,
        });
        return;
      }

      if (pathname === "/daemon/critic-record" && method === "POST") {
        const body = await readJsonBody<unknown>(req, res);
        if (body === null) return;
        const rootDir = deps.rootDir ?? process.cwd();
        const [info, self] = await Promise.all([
          deps.bridge.info
            ? Promise.resolve(deps.bridge.info)
            : deps.client.getInfo().catch(() => null),
          deps.client.getSelf().catch(() => null),
        ]);
        const identity = resolveDaemonIdentity(info, deps.bridge.info, self);
        const characterKey = formatIdentityCharacterKey(identity);
        let result: ReturnType<typeof recordCriticFindings>;
        try {
          result = recordCriticFindings(rootDir, body, { characterKey });
        } catch (err) {
          sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          return;
        }
        if (result.recorded.length > 0) {
          deps.onCriticFindingsRecorded?.(result.recorded);
        }
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (pathname === "/daemon/critic-findings" && method === "GET") {
        const rootDir = deps.rootDir ?? process.cwd();
        const statusFilter = parsedUrl.searchParams.get("status");
        const all = loadCriticFindings(rootDir);
        const findings =
          statusFilter === "open" || statusFilter === "addressed" || statusFilter === "dismissed"
            ? all.filter((f) => f.status === statusFilter)
            : all;
        sendJson(res, 200, { findings });
        return;
      }

      if (pathname === "/daemon/critic-resolve" && method === "POST") {
        const body = await readJsonBody<{
          id?: unknown;
          status?: unknown;
          by?: unknown;
          note?: unknown;
        }>(req, res);
        if (!body) return;
        const id = typeof body.id === "string" ? body.id.trim() : "";
        const status =
          body.status === "addressed" || body.status === "dismissed" ? body.status : null;
        const by: CriticResolverRole =
          body.by === "strategist" || body.by === "sre" || body.by === "owner" ? body.by : "owner";
        const note = typeof body.note === "string" ? body.note.trim() : undefined;
        if (!id || !status) {
          sendJson(res, 400, {
            error: 'Requires "id" and "status" ("addressed" | "dismissed").',
          });
          return;
        }
        const rootDir = deps.rootDir ?? process.cwd();
        try {
          const finding = resolveCriticFinding(rootDir, id, {
            status,
            by,
            ...(note ? { note } : {}),
          });
          sendJson(res, 200, { ok: true, finding });
        } catch (err) {
          sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }

      if (pathname === "/daemon/shutdown" && method === "POST") {
        sendJson(res, 200, { ok: true });
        void deps.onShutdown();
        return;
      }

      // --- Gated /v1/* proxy to h3d ---
      if (pathname.startsWith("/v1/")) {
        await proxyToLiveApi(req, res, parsedUrl, deps);
        return;
      }

      sendJson(res, 404, { error: `Unknown route: ${method} ${pathname}` });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: message });
    }
  });

  return {
    server,
    listen(port = 0): Promise<number> {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
          const addr = server.address();
          if (!addr || typeof addr === "string") {
            reject(new Error("Failed to determine bound daemon port"));
            return;
          }
          boundPort = addr.port;
          resolve(boundPort);
        });
      });
    },
  };
}

/** Extract targeted entity GUID from a `cast-spell` command (`aim.selection` or legacy `target`). */
function extractCastSpellTargetGuid(cmd: Record<string, unknown>): number | null {
  const aim = cmd.aim && typeof cmd.aim === "object" ? (cmd.aim as Record<string, unknown>) : null;
  if (typeof aim?.selection === "number") return aim.selection >>> 0;
  if (typeof cmd.target === "number") return cmd.target >>> 0;
  return null;
}

/** Mirror API-driven Tie spell casts and portal/lifestone interactions into `character/portal-ties`. */
export async function trackPortalTieFromCommand(
  deps: DaemonServerDeps,
  commandKind: string,
  cmd: Record<string, unknown>,
): Promise<void> {
  if (commandKind !== "cast-spell" && commandKind !== "use-entity") return;
  const spellId =
    commandKind === "cast-spell" && typeof cmd.spellId === "number" ? cmd.spellId : null;
  const spellSlot = spellId !== null ? (PORTAL_TIE_SPELL_SLOTS[spellId] ?? null) : null;
  if (commandKind === "cast-spell" && spellSlot === null) return;

  const targetGuid =
    commandKind === "cast-spell"
      ? extractCastSpellTargetGuid(cmd)
      : typeof cmd.guid === "number"
        ? cmd.guid >>> 0
        : null;
  if (targetGuid === null) return;

  const [detail, self] = await Promise.all([
    deps.client.getEntityDetail(targetGuid).catch(() => null),
    deps.client.getSelf().catch(() => null),
  ]);
  const info = deps.bridge.info;
  if (!info || !detail) return;

  const store = createStateStore({ identity: resolveDaemonIdentity(info, null, self) });
  const landblockId = detail.position?.landblockId ?? self?.position?.landblockId ?? 0;
  const outdoorCoords = self?.outdoorCoords ?? null;

  if (spellSlot !== null) {
    if (spellSlot !== "lifestone" && hasNoRecallOrTieRestriction(detail)) return;
    recordPortalTie(store, spellSlot, {
      label: detail.name,
      landblockId,
      outdoorCoords,
      source: "spell",
    });
    return;
  }

  if (detail.category === "lifestone") {
    recordPortalTie(store, "lifestone", {
      label: detail.name,
      landblockId,
      outdoorCoords,
      source: "portal",
    });
  } else if (detail.category === "portal") {
    if (hasNoRecallOrTieRestriction(detail)) return;
    recordPortalTie(store, "lastRecallablePortal", {
      label: detail.name,
      landblockId,
      outdoorCoords,
      source: "portal",
    });
  }
}

/** Summarize a direct CLI `/v1/command` invocation for the session timeline. */
function summarizeCliCommand(
  commandKind: string,
  cmd: Record<string, unknown>,
): { summary: string; details?: Record<string, unknown> } {
  const guid = typeof cmd.guid === "number" ? formatHexId(cmd.guid) : undefined;
  switch (commandKind) {
    case "use-entity":
      return {
        summary: guid ? `Used entity ${guid}` : "Used entity",
        ...(guid ? { details: { guid } } : {}),
      };
    case "use-item": {
      const source = typeof cmd.source === "number" ? formatHexId(cmd.source) : undefined;
      const target = typeof cmd.target === "number" ? formatHexId(cmd.target) : undefined;
      return {
        summary: target ? `Used item ${source ?? "?"} on ${target}` : `Used item ${source ?? "?"}`,
        details: { ...(source ? { source } : {}), ...(target ? { target } : {}) },
      };
    }
    case "cast-spell": {
      const spellId = typeof cmd.spellId === "number" ? cmd.spellId : undefined;
      const target = typeof cmd.target === "number" ? formatHexId(cmd.target) : undefined;
      return {
        summary: target
          ? `Cast spell #${spellId ?? "?"} on ${target}`
          : `Cast spell #${spellId ?? "?"}`,
        details: { ...(spellId !== undefined ? { spellId } : {}), ...(target ? { target } : {}) },
      };
    }
    case "set-combat-mode": {
      const mode = typeof cmd.mode === "string" ? cmd.mode : "?";
      return { summary: `Switched combat mode to ${mode}`, details: { mode } };
    }
    case "inventory": {
      const target =
        cmd.target && typeof cmd.target === "object"
          ? (cmd.target as Record<string, unknown>)
          : null;
      const targetKind = typeof target?.kind === "string" ? target.kind : "action";
      const item = typeof cmd.item === "number" ? formatHexId(cmd.item) : undefined;
      return {
        summary: `Inventory ${targetKind}${item ? ` (${item})` : ""}`,
        details: { targetKind, ...(item ? { item } : {}) },
      };
    }
    case "vendor": {
      const action =
        cmd.action && typeof cmd.action === "object"
          ? (cmd.action as Record<string, unknown>)
          : null;
      const actionKind = typeof action?.kind === "string" ? action.kind : "transaction";
      return { summary: `Vendor ${actionKind}`, details: { actionKind } };
    }
    default:
      return {
        summary: guid ? `${commandKind} (${guid})` : commandKind,
        ...(guid ? { details: { guid } } : {}),
      };
  }
}

async function proxyToLiveApi(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  parsedUrl: URL,
  deps: DaemonServerDeps,
): Promise<void> {
  const method = req.method ?? "GET";
  const caller = req.headers["x-holtburger-agent-caller"];
  const rawBody = method === "GET" || method === "HEAD" ? undefined : await readBody(req);

  if (method === "GET" && parsedUrl.pathname === "/v1/screenshot" && caller === "cli") {
    deps.sessionLog?.recordCliAction("screenshot", "Captured viewport screenshot");
  }

  const isCommandPost =
    method === "POST" && parsedUrl.pathname === "/v1/command" && rawBody !== undefined;
  let commandKind: string | null = null;
  let parsedCmd: Record<string, unknown> | null = null;
  const callerRole: "cli" | "worker" | "unknown" =
    caller === "cli" || caller === "worker" ? caller : "unknown";

  if (isCommandPost) {
    try {
      const parsed = JSON.parse(rawBody) as { command?: Record<string, unknown> };
      if (parsed.command && typeof parsed.command.kind === "string") {
        commandKind = parsed.command.kind;
        parsedCmd = parsed.command;
      }
    } catch {
      sendJson(res, 400, { code: "invalid_request", message: "Invalid JSON body" });
      return;
    }

    if (commandKind === "recall") {
      deps.onRecallDispatched?.();
    }

    // Keep daemon sticky-marker cache consistent whenever any caller clears markers.
    if (commandKind === "hud-clear-markers" && deps.hud) {
      const ns = typeof parsedCmd?.namespace === "string" ? parsedCmd.namespace : null;
      deps.hud.clearStickyMarkers(ns);
    }

    // Mirror CLI `./bot say` (`ui-print` / `chat`) into the session timeline.
    if (caller !== "worker" && parsedCmd) {
      if (commandKind === "ui-print" && typeof parsedCmd.message === "string") {
        deps.sessionLog?.recordBotSay("local", parsedCmd.message);
      } else if (
        commandKind === "chat" &&
        parsedCmd.action &&
        typeof parsedCmd.action === "object"
      ) {
        const action = parsedCmd.action as Record<string, unknown>;
        if (typeof action.message === "string" && typeof action.kind === "string") {
          deps.sessionLog?.recordBotSay(action.kind, action.message);
        }
      } else if (commandKind === "hud-set-status" && deps.hud) {
        const content = typeof parsedCmd.content === "string" ? parsedCmd.content : null;
        const title = typeof parsedCmd.title === "string" ? parsedCmd.title : null;
        deps.hud.setPinnedStatus(content, title);
        await deps.supervisor.syncHud();
        sendJson(res, 200, {
          accepted: true,
          correlationId: null,
          settled: true,
          timedOut: false,
          latestEventSeq: deps.bridge.latestEventSeq,
        });
        return;
      }
    }

    const isAlwaysAllowed =
      commandKind !== null &&
      (ALWAYS_ALLOWED_COMMAND_KINDS.has(commandKind) ||
        (commandKind === "chat" && caller !== "worker"));

    if (!isAlwaysAllowed) {
      if (deps.supervisor.isPaused()) {
        const pausedBody: BotPausedPayload = {
          code: "bot_paused",
          message: `Blocked gameplay command "${commandKind ?? "unknown"}" while paused (${deps.supervisor.getPauseReasons().join(", ")})`,
          reasons: deps.supervisor.getPauseReasons(),
        };
        sendJson(res, 423, pausedBody);
        return;
      }
      if (caller !== "worker") {
        deps.onActivityDetected?.(`cmd:${commandKind ?? "unknown"}`);
      }

      if (caller === "worker") {
        const active = deps.supervisor.activeTask;
        const headerTaskId = req.headers["x-holtburger-agent-task-id"];
        const workerTaskId = typeof headerTaskId === "string" ? headerTaskId : null;
        if (!active || (workerTaskId !== null && workerTaskId !== active.id)) {
          sendJson(res, 409, {
            code: "stale_worker_task",
            message: !active
              ? "Worker attempted a gameplay command with no active task"
              : `Worker task "${workerTaskId}" is no longer the active task ("${active.id}")`,
          });
          return;
        }
      }

      if (commandKind !== null && caller === "worker") {
        deps.supervisor.recordLastCommand(commandKind);
      } else if (commandKind !== null && caller === "cli" && parsedCmd) {
        const { summary, details } = summarizeCliCommand(commandKind, parsedCmd);
        deps.sessionLog?.recordCliAction(commandKind, summary, details);
      }
    }
  }

  const upstreamUrl = `${deps.apiUrl.replace(/\/+$/, "")}${parsedUrl.pathname}${parsedUrl.search}`;
  const upstreamHeaders: Record<string, string> = {};
  if (rawBody !== undefined) {
    upstreamHeaders["content-type"] = "application/json";
  }

  const upstreamAbort = new AbortController();
  const onClientClose = () => {
    if (!res.writableEnded) {
      upstreamAbort.abort();
    }
  };
  res.once("close", onClientClose);

  let upstreamRes: Response;
  try {
    upstreamRes = await fetch(upstreamUrl, {
      method,
      headers: upstreamHeaders,
      signal: upstreamAbort.signal,
      ...(rawBody !== undefined ? { body: rawBody } : {}),
    });
  } catch (err) {
    res.off("close", onClientClose);
    if (upstreamAbort.signal.aborted || res.destroyed) {
      return;
    }
    throw err;
  }

  const buf = Buffer.from(await upstreamRes.arrayBuffer());
  res.off("close", onClientClose);
  if (isCommandPost && commandKind !== null && deps.sessionLog) {
    let parsedRes: Record<string, unknown> | null = null;
    try {
      parsedRes = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
    } catch {
      parsedRes = null;
    }
    const outcome = parsedRes?.outcome as Record<string, unknown> | undefined;
    const completion = outcome?.completion as Record<string, unknown> | undefined;
    const isSpellNonCompleted =
      completion !== undefined &&
      typeof completion.kind === "string" &&
      completion.kind !== "completed";
    const isRejectedOutcome =
      outcome?.settledBy === "rejected" ||
      completion?.kind === "rejected" ||
      outcome?.succeeded === false;
    const isFailure =
      upstreamRes.status >= 400 ||
      parsedRes?.accepted === false ||
      parsedRes?.timedOut === true ||
      isRejectedOutcome;
    const isSettledSuccess = !isFailure && parsedRes?.settled === true && !isSpellNonCompleted;
    if (
      isSettledSuccess &&
      (commandKind === "cast-spell" || commandKind === "use-entity") &&
      parsedCmd
    ) {
      void trackPortalTieFromCommand(deps, commandKind, parsedCmd).catch(() => {});
    }
    if (callerRole === "cli" || isFailure) {
      const errMsg =
        typeof parsedRes?.message === "string"
          ? parsedRes.message
          : typeof outcome?.error === "string"
            ? outcome.error
            : typeof completion?.reason === "string"
              ? completion.reason
              : null;
      deps.sessionLog.recordCommandResult({
        caller: callerRole,
        commandKind,
        status: upstreamRes.status,
        ...(parsedCmd ? { command: parsedCmd } : {}),
        ...(outcome !== undefined ? { outcome } : {}),
        ...(errMsg !== null ? { error: errMsg } : {}),
        ...(parsedRes?.accepted === false ? { accepted: false } : {}),
        ...(parsedRes?.timedOut === true ? { timedOut: true } : {}),
      });
    }
  }
  if (res.destroyed || res.writableEnded) {
    return;
  }
  const contentType = upstreamRes.headers.get("content-type") ?? "application/octet-stream";
  res.writeHead(upstreamRes.status, {
    "content-type": contentType,
    "content-length": buf.byteLength,
  });
  res.end(buf);
}
