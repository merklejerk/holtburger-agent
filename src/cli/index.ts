import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  DaemonRecord,
  DaemonStatus,
  LiveApiSchemas,
  WaitResponse,
} from "../protocol/types.js";
import {
  DEFAULT_UNPROJECT_MAX_DISTANCE_M,
  type PixelPoint,
  raycastScreenshotPixels,
} from "../sdk/camera.js";
import { LiveApiClient } from "../sdk/client.js";
import { formatMissingHudError, resolveClientProfile } from "../sdk/client-profile.js";
import {
  type CriticResolverRole,
  loadCriticFindings,
  resolveCriticFinding,
} from "../sdk/critic.js";
import {
  buildMetricRulerMarkers,
  type OverlayMarkerInput,
  resolveOverlayMarkers,
  upsertWorldMarkers,
} from "../sdk/hud-overlay.js";
import {
  createEmptyLoadout,
  importLoadoutFromHudBars,
  inspectItemForLoadout,
  loadCharacterLoadout,
  removeLoadoutItem,
  resolveEffectiveCombatLoadout,
  saveCharacterLoadout,
  upsertLoadoutItem,
  whitelistEquippedLoadout,
} from "../sdk/loadout.js";
import {
  loadLootRules,
  parseLootRulesDocument,
  removeLootRule,
  saveLootRules,
  upsertLootRule,
} from "../sdk/loot-rules.js";
import { hasInteractionLineOfSight, MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M } from "../sdk/nav.js";
import {
  ensureServerKnowledgeFile,
  inspectServerKnowledge,
  searchServerKnowledge,
} from "../sdk/server-knowledge.js";
import {
  formatHexId,
  isIndoorLandblock,
  landblockBlock,
  parseUint32Id,
  toUint32,
} from "../sdk/spatial.js";
import {
  applySreWorktreePatch,
  getSreWorktreeStatus,
  loadClientRepros,
  parseClientReproEntry,
  syncSreWorktree,
  upsertClientRepro,
} from "../sdk/sre.js";
import {
  createStateStore,
  resolvePrimaryRepoRoot,
  resolveStateIdentity,
  type StateIdentity,
  type StateScope,
  stateIdentityFromInfo,
} from "../sdk/state.js";
import {
  executeBuildXpSpend,
  loadBuildDocument,
  parseBuildDocument,
  parseStrategyDocument,
  saveBuildDocument,
  saveStrategyDocument,
} from "../sdk/strategy.js";
import { parseNumberArg, TASK_ROOTS } from "../sdk/task-runtime.js";
import {
  lookupWeaknessByCreatureType,
  lookupWeaknessByWcid,
  type ResolvedCreatureIntel,
  resolveCreatureIntel,
} from "../sdk/weaknesses.js";

function getRootDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return resolvePrimaryRepoRoot(path.resolve(here, "..", ".."));
}

function getRecordPath(rootDir: string): string {
  return path.join(rootDir, ".bot", "daemon.json");
}

function readDaemonRecord(rootDir: string): DaemonRecord | null {
  try {
    const raw = fs.readFileSync(getRecordPath(rootDir), "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonRecord>;
    if (
      typeof parsed.pid === "number" &&
      typeof parsed.ipcPort === "number" &&
      typeof parsed.apiUrl === "string" &&
      typeof parsed.startedAt === "number"
    ) {
      return parsed as DaemonRecord;
    }
    return null;
  } catch {
    return null;
  }
}

async function probeDaemon(ipcPort: number): Promise<{ ok: boolean; connected: boolean } | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${ipcPort}/daemon/health`, {
      signal: AbortSignal.timeout(1_500),
    });
    if (!res.ok) {
      return null;
    }
    return (await res.json()) as { ok: boolean; connected: boolean };
  } catch {
    return null;
  }
}

async function requireLiveDaemon(
  rootDir: string,
): Promise<{ record: DaemonRecord; baseUrl: string }> {
  const record = readDaemonRecord(rootDir);
  if (!record) {
    throw new Error(
      "No attached daemon found (.bot/daemon.json missing). Run `./bot attach` first.",
    );
  }
  const health = await probeDaemon(record.ipcPort);
  if (!health) {
    try {
      fs.unlinkSync(getRecordPath(rootDir));
    } catch {
      // Ignore cleanup race.
    }
    throw new Error("Daemon is no longer running (stale record cleaned up). Run `./bot attach`.");
  }
  return { record, baseUrl: `http://127.0.0.1:${record.ipcPort}` };
}

const BOOLEAN_FLAGS_BY_CMD: Record<string, ReadonlySet<string>> = {
  attach: new Set(["multiplayer", "mp"]),
  snapshot: new Set(["full"]),
  say: new Set(["local", "fellowship"]),
  chat: new Set(["tells"]),
  cmd: new Set(["settled"]),
  weakness: new Set(["guid", "type"]),
  loadout: new Set(["preferred"]),
  record: new Set(["keyframes"]),
  "spend-xp": new Set(["dry-run"]),
};

/** Normalized chat/tell/channel line returned by `./bot chat`. */
export interface FormattedChatMessage {
  seq: number;
  ts: number;
  kind: "chat" | "tell" | "channel-message";
  channel: string;
  speaker: string | null;
  message: string;
}

/** Filter options for reading recent or long-polled chat/tell events. */
export interface ChatReadOptions {
  tellsOnly?: boolean;
  channel?: string | null;
  from?: string | null;
  limit?: number;
  since?: number;
  waitMs?: number;
}

/** Extract, filter, and tail-slice chat/tell events from `/v1/events` envelopes. */
export function filterChatMessages(
  envelopes: readonly LiveApiSchemas["ApiEventEnvelope"][],
  options: Pick<ChatReadOptions, "tellsOnly" | "channel" | "from" | "limit"> = {},
): FormattedChatMessage[] {
  const channelNeedle = options.channel?.toLowerCase() ?? null;
  const fromNeedle = options.from?.toLowerCase() ?? null;
  const out: FormattedChatMessage[] = [];

  for (const env of envelopes) {
    const ev = env.event;
    let entry: FormattedChatMessage | null = null;
    if (ev.kind === "tell") {
      entry = {
        seq: env.seq,
        ts: env.timestampMs,
        kind: "tell",
        channel: "tell",
        speaker: ev.speaker.name,
        message: ev.message,
      };
    } else if (ev.kind === "chat") {
      entry = {
        seq: env.seq,
        ts: env.timestampMs,
        kind: "chat",
        channel: ev.channel,
        speaker: ev.speaker?.name ?? null,
        message: ev.message,
      };
    } else if (ev.kind === "channel-message") {
      entry = {
        seq: env.seq,
        ts: env.timestampMs,
        kind: "channel-message",
        channel: ev.channel,
        speaker: ev.speaker.name,
        message: ev.message,
      };
    }
    if (!entry) continue;
    if (options.tellsOnly && entry.kind !== "tell") continue;
    if (channelNeedle && entry.channel.toLowerCase() !== channelNeedle) continue;
    if (fromNeedle && !(entry.speaker ?? "").toLowerCase().includes(fromNeedle)) continue;
    out.push(entry);
  }

  const limit = Math.max(1, options.limit ?? 20);
  return out.length > limit ? out.slice(out.length - limit) : out;
}

const MAX_CHAT_POLL_STEP_MS = 30_000;
const MAX_CHAT_DRAIN_PAGES = 5;

/**
 * Read recent chat/tell messages from `/v1/events?topics=chat` and optionally long-poll until at
 * least one matching message arrives (continuing past non-matching chat noise up to `waitMs`).
 */
export async function readChatMessages(
  getEvents: Pick<LiveApiClient, "getEvents">["getEvents"],
  options: ChatReadOptions = {},
): Promise<{ nextSeq: number; count: number; messages: FormattedChatMessage[] }> {
  let cursor = options.since ?? 0;
  const collected: LiveApiSchemas["ApiEventEnvelope"][] = [];

  // Drain currently buffered pages so we always evaluate the true recent tail before waiting.
  for (let i = 0; i < MAX_CHAT_DRAIN_PAGES; i++) {
    const page = await getEvents({ topics: "chat", limit: 500, since: cursor });
    collected.push(...page.events);
    cursor = page.nextSeq;
    if (page.events.length < 500) break;
  }

  let messages = filterChatMessages(collected, options);
  const waitMs = Math.max(0, options.waitMs ?? 0);
  if (messages.length === 0 && waitMs > 0) {
    const deadline = Date.now() + waitMs;
    while (messages.length === 0) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      const page = await getEvents({
        topics: "chat",
        limit: 100,
        since: cursor,
        waitMs: Math.min(MAX_CHAT_POLL_STEP_MS, Math.max(100, remainingMs)),
      });
      cursor = page.nextSeq;
      if (page.events.length === 0) break;
      collected.push(...page.events);
      messages = filterChatMessages(collected, options);
    }
  }

  return { nextSeq: cursor, count: messages.length, messages };
}

/** Parse CLI positional arguments and `--flag` / `--flag=value` options cleanly. */
export function parseFlags(
  argv: readonly string[],
  booleanFlags?: ReadonlySet<string>,
): {
  positional: string[];
  flags: Record<string, string | boolean>;
} {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;

    if (token === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }

    if (token.startsWith("--") && token.length > 2) {
      const stripped = token.slice(2);
      const eqIdx = stripped.indexOf("=");
      if (eqIdx >= 0) {
        flags[stripped.slice(0, eqIdx)] = stripped.slice(eqIdx + 1);
      } else if (booleanFlags?.has(stripped)) {
        flags[stripped] = true;
      } else {
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("--")) {
          flags[stripped] = next;
          i++;
        } else {
          flags[stripped] = true;
        }
      }
    } else {
      positional.push(token);
    }
  }

  return { positional, flags };
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function daemonJson<T>(
  baseUrl: string,
  method: "GET" | "POST",
  route: string,
  body?: unknown,
): Promise<T> {
  const init: RequestInit = {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${route}`, init);
  const text = await res.text();
  const parsed: unknown = text.length > 0 ? JSON.parse(text) : null;
  if (!res.ok) {
    const msg =
      typeof parsed === "object" && parsed !== null && "error" in parsed
        ? String((parsed as { error: unknown }).error)
        : text || res.statusText;
    throw new Error(`Daemon HTTP ${res.status} on ${method} ${route}: ${msg}`);
  }
  return parsed as T;
}

function resolveAttachUrl(rootDir: string, flags: Record<string, string | boolean>): string {
  if (typeof flags.url === "string" && flags.url.trim().length > 0) {
    return flags.url.trim().replace(/\/+$/, "");
  }
  if (typeof flags.port === "string" && /^\d+$/.test(flags.port.trim())) {
    return `http://127.0.0.1:${flags.port.trim()}`;
  }
  if (process.env.HOLTBURGER_URL && process.env.HOLTBURGER_URL.trim().length > 0) {
    return process.env.HOLTBURGER_URL.trim().replace(/\/+$/, "");
  }
  const existing = readDaemonRecord(rootDir);
  if (existing) {
    return existing.apiUrl.replace(/\/+$/, "");
  }
  throw new Error(
    "Missing Holtburger Live API endpoint. Pass --url http://127.0.0.1:<port>, --port <port>, or set HOLTBURGER_URL (Holtburger binds a dynamic port per client instance).",
  );
}

const DAEMON_SOURCE_PATHS = [
  ["src", "daemon"],
  ["src", "protocol"],
  ["src", "sdk", "task-runtime.ts"],
] as const;

function maxMtimeMsForPath(targetPath: string): number {
  let st: fs.Stats;
  try {
    st = fs.statSync(targetPath);
  } catch {
    return 0;
  }
  if (st.isFile()) {
    return targetPath.endsWith(".ts") ? st.mtimeMs : 0;
  }
  if (!st.isDirectory()) {
    return 0;
  }
  let maxMtime = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const childMtime = maxMtimeMsForPath(path.join(targetPath, entry.name));
    if (childMtime > maxMtime) {
      maxMtime = childMtime;
    }
  }
  return maxMtime;
}

const ALLOWED_CMD_FLAGS = new Set(["settled", "wait", "timeout", "force", "url", "port"]);

/** Validate that `./bot cmd` only receives supported flags, rejecting typos like `--version`. */
export function validateCmdFlags(flags: Record<string, string | boolean>): void {
  const unknownFlags = Object.keys(flags).filter((key) => !ALLOWED_CMD_FLAGS.has(key));
  if (unknownFlags.length > 0) {
    throw new Error(
      `Unknown flag(s) for ./bot cmd: ${unknownFlags.map((f) => `--${f}`).join(", ")}. Allowed: --settled, --wait, --timeout, --force, --url, --port.`,
    );
  }
}

/** Returns true when any daemon source file on disk is newer than `startedAtMs`. */
export function isDaemonStale(rootDir: string, startedAtMs: number): boolean {
  for (const segs of DAEMON_SOURCE_PATHS) {
    if (maxMtimeMsForPath(path.join(rootDir, ...segs)) > startedAtMs) {
      return true;
    }
  }
  return false;
}

async function cmdAttach(rootDir: string, flags: Record<string, string | boolean>): Promise<void> {
  const apiUrl = resolveAttachUrl(rootDir, flags);
  const multiplayer = flags.multiplayer === true || flags.mp === true;

  // Verify Holtburger Live API is reachable before spawning daemon.
  const directClient = new LiveApiClient({ baseUrl: apiUrl });
  await directClient.getInfo(AbortSignal.timeout(4_000));

  const existing = readDaemonRecord(rootDir);
  if (existing) {
    const health = await probeDaemon(existing.ipcPort);
    if (health && existing.apiUrl === apiUrl) {
      const baseUrl = `http://127.0.0.1:${existing.ipcPort}`;
      const status = await daemonJson<DaemonStatus>(baseUrl, "GET", "/daemon/status");
      const staleDaemon = isDaemonStale(rootDir, existing.startedAt);
      if (staleDaemon && !status.activeTask) {
        await daemonJson(baseUrl, "POST", "/daemon/shutdown").catch(() => {});
      } else {
        if (multiplayer) {
          await daemonJson(baseUrl, "POST", "/daemon/multiplayer", { enabled: true });
        }
        printJson({
          alreadyAttached: true,
          ...(staleDaemon ? { staleDaemon: true } : {}),
          ...status,
        });
        return;
      }
    }
    if (health && existing.apiUrl !== apiUrl) {
      await daemonJson(`http://127.0.0.1:${existing.ipcPort}`, "POST", "/daemon/shutdown").catch(
        () => {},
      );
    }
    try {
      fs.unlinkSync(getRecordPath(rootDir));
    } catch {
      // Stale file already gone.
    }
  }

  const daemonEntry = path.join(rootDir, "src", "daemon", "index.ts");
  const logDir = path.join(rootDir, ".bot");
  fs.mkdirSync(logDir, { recursive: true });
  const logFd = fs.openSync(path.join(logDir, "daemon.log"), "a");

  const child = spawn(process.execPath, ["--import", "tsx", daemonEntry], {
    cwd: rootDir,
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: {
      ...process.env,
      HOLTBURGER_URL: apiUrl,
      HOLTBURGER_AGENT_MULTIPLAYER: multiplayer ? "true" : "false",
    },
  });
  child.unref();
  fs.closeSync(logFd);

  // Poll until daemon writes record and reports WS connected.
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const rec = readDaemonRecord(rootDir);
    if (rec) {
      const health = await probeDaemon(rec.ipcPort);
      if (health?.connected) {
        const status = await daemonJson<DaemonStatus>(
          `http://127.0.0.1:${rec.ipcPort}`,
          "GET",
          "/daemon/status",
        );
        printJson({ alreadyAttached: false, ...status });
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  throw new Error(
    `Timed out waiting for daemon to attach to ${apiUrl}. Check .bot/daemon.log for details.`,
  );
}

async function cmdDetach(rootDir: string): Promise<void> {
  const record = readDaemonRecord(rootDir);
  if (!record) {
    printJson({ detached: true, wasRunning: false });
    return;
  }
  const health = await probeDaemon(record.ipcPort);
  if (health) {
    await daemonJson(`http://127.0.0.1:${record.ipcPort}`, "POST", "/daemon/shutdown").catch(
      () => {},
    );
  }
  try {
    fs.unlinkSync(getRecordPath(rootDir));
  } catch {
    // Already removed by daemon shutdown.
  }
  printJson({ detached: true, wasRunning: health !== null });
}

async function cmdTasks(rootDir: string): Promise<void> {
  const tasks: Array<{ name: string; scope: "core" | "local"; file: string; description: string }> =
    [];

  for (const root of TASK_ROOTS) {
    const dir = path.join(rootDir, ...root.segments);
    if (!fs.existsSync(dir)) continue;
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".ts"))
      .sort();
    for (const file of files) {
      const fullPath = path.join(dir, file);
      const fallbackName = path.basename(file, ".ts");
      try {
        const mod = (await import(pathToFileURL(fullPath).href)) as {
          default?: { name?: string; description?: string };
        };
        tasks.push({
          name: mod.default?.name ?? fallbackName,
          scope: root.scope,
          file: `${root.prefix}/${file}`,
          description: mod.default?.description ?? "(no description)",
        });
      } catch (err) {
        tasks.push({
          name: fallbackName,
          scope: root.scope,
          file: `${root.prefix}/${file}`,
          description: `Error loading task: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  }

  printJson({ tasks });
}

function printHelp(): void {
  process.stdout.write(
    [
      "holtburger-agent CLI (./bot <command> | npm run bot -- <command>)",
      "",
      "Session & Listening:",
      "  attach (--url <url> | --port <port>) [--multiplayer]    Attach daemon to Holtburger (or set HOLTBURGER_URL)",
      "  detach                                                  Stop daemon and clear HUD",
      "  status                                                  Show daemon, mode, and active task",
      "  wait [--timeout <sec>] [--after <cursor>]               Block until next inbox event (0 = indefinite)",
      "  snapshot [--full]                                       Compact live game state summary",
      "",
      "Task Execution & Co-op Control:",
      "  tasks                                                   List available tasks in src/tasks/ and local-tasks/",
      "  run <task-or-path> [--arg value ...]                    Run (or replace) a hot-reloaded TS task",
      "  stop                                                    Stop active task and halt movement/combat",
      "  pause                                                   Pause automation and wait",
      "  resume                                                  Resume after user pause/takeover",
      '  idle "<reason>" [--quiet] | idle --clear                Park cleanly (keeps standby-defense; --quiet mutes wrap-up audits)',
      "  multiplayer <on|off>                                    Toggle fellowship 'bot, ...' listener",
      "",
      "Communication & HUD:",
      "  say <message> [--local | --fellowship | --tell <name>]  Reply to player (default --local) or fellowship",
      "  chat [--tells] [--channel <ch>] [--from <name>] [--limit 20] [--since <seq>] [--wait <sec>] Inspect recent chat/tells",
      "  server-cmd <command>                                    Send a server chat command (/cmd, @cmd, or bare cmd)",
      "  hud status <markdown> [--title <text>]                  Update persistent HUD panel",
      "  hud toast <message> [--level info|success|warn|error]   Show transient HUD toast",
      "  hud ruler [--grid] [--length 20] [--step 1] [--axes xy|x|y] Drop 1-shot 3D crossbar ruler or integer floor grid",
      "  hud markers <file.json|-> [--namespace <ns>] [--sticky] Upsert cell-resolved 3D markers (--sticky survives traps)",
      "  hud clear-markers [namespace]                           Clear 3D HUD markers (and matching sticky cache)",
      "  screenshot <out.jpg> [--camera-out <cam.json>] [--max-width <px>] [--quality <q>] Capture 3D viewport + camera",
      "  unproject <camera.json> <u1,v1> [u2,v2 ...] [--max-dist 60] [--doors] Unproject screenshot pixels via raycast",
      "  record <start|stop|mark|status> [--label <name>] [--keyframes] Record narrative/struggle session JSONL",
      "  note <text> [--kind hypothesis|diagnosis|pivot|commentary] Log behind-the-scenes Brain note to session log",
      "  cmd <json> [--settled | --wait settled] [--timeout <ms>] Send raw ApiCommand JSON via gated proxy",
      "",
      "Intel, Loadout & Persistent State:",
      "  weakness <wcid|guid|typeId> [--guid | --type]           Query creature weaknesses without loading raw JSON",
      "  loadout <list|add|add-equipped|import-bars|remove|clear> Manage character equipment whitelist for combat swaps",
      "  state <list|get|set|delete|path> [ns] [json] [--scope character|world|global] Read/write durable JSON state",
      "  server-knowledge <path|read|init|search <query>> [--world <name>] Inspect/init/search local-knowledge/<world>.md",
      "  escalate-strategist <reason> [--goal <text>] [--notes <text>] Log struggle & emit canonical Strategist brief",
      "  strategist <brief|context|appraise|set> ...             Canonical brief, context/gear appraisal, or validated directive write",
      "  escalate-sre <reason> [--since <ts>]                    Log urgent bug, sync .bot/sre-worktree, emit SRE brief",
      "  sre <brief|context|status|sync|apply|repros|add-repro>  SRE digest, reusable worktree lifecycle, or client repro ledger",
      "  critic <context|brief|record|list|resolve>              Session Critic timeline audit & typed findings ledger",
      "  spend-xp [--dry-run] [--max-steps <n>]                  Deterministically spend XP per character/build.json + maxRanks",
      "",
    ].join("\n"),
  );
}

async function tryResolveLiveClientAndIdentity(
  rootDir: string,
): Promise<{ client: LiveApiClient; identity: StateIdentity } | null> {
  const record = readDaemonRecord(rootDir);
  if (!record) return null;
  const health = await probeDaemon(record.ipcPort);
  if (!health) return null;
  const client = new LiveApiClient({
    baseUrl: `http://127.0.0.1:${record.ipcPort}`,
    caller: "cli",
  });
  const identity = await resolveStateIdentity(client).catch(() => ({}));
  return { client, identity };
}

function formatIntelForCli(intel: ResolvedCreatureIntel): Record<string, unknown> {
  const magicImmune = Array.from(intel.magic.immune);
  const physImmune = Array.from(intel.phys.immune);
  return {
    source: intel.source,
    wcid: intel.wcid,
    creatureType: intel.creatureType,
    creatureTypeName: intel.creatureTypeName,
    magicTiers: intel.magic.tiers,
    physTiers: intel.phys.tiers,
    magicImmune,
    ...(physImmune.join(",") !== magicImmune.join(",") ? { physImmune } : {}),
    nether: intel.nether,
    flags: intel.flags,
  };
}

function parseStateScope(raw: string | boolean | undefined, fallback: StateScope): StateScope {
  if (raw === undefined) return fallback;
  if (raw === "global" || raw === "world" || raw === "character") {
    return raw;
  }
  throw new Error(`Invalid --scope "${String(raw)}". Expected "character", "world", or "global".`);
}

function parseNumericId(raw: string | undefined, label: string): number {
  const parsed = raw !== undefined ? parseUint32Id(raw) : null;
  if (parsed === null) {
    throw new Error(`Expected numeric ${label} (decimal or 0xHEX), got "${raw ?? ""}".`);
  }
  return parsed;
}

async function cmdWeakness(
  rootDir: string,
  positional: readonly string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const id = parseNumericId(positional[0], "WCID, GUID, or CreatureType ID");

  if (flags.type === true) {
    const intel = lookupWeaknessByCreatureType(id);
    printJson({ found: intel !== null, intel: intel ? formatIntelForCli(intel) : null });
    return;
  }

  if (flags.guid !== true) {
    const exact = lookupWeaknessByWcid(id);
    printJson({
      found: exact !== null,
      wcid: id,
      intel: exact ? formatIntelForCli(exact) : null,
    });
    return;
  }

  const live = await tryResolveLiveClientAndIdentity(rootDir);
  if (!live) {
    throw new Error("`./bot weakness --guid` requires an attached daemon (`./bot attach`).");
  }

  const state = createStateStore({ identity: live.identity });
  const detail = await live.client.getEntityDetail(id).catch(() => null);
  if (!detail) {
    printJson({ found: false, guid: id, intel: null });
    return;
  }
  const intel = await resolveCreatureIntel(live.client, detail, { state });
  printJson({
    found: intel !== null,
    guid: detail.guid,
    name: detail.name,
    wcid: detail.wcid ?? null,
    intel: intel ? formatIntelForCli(intel) : null,
  });
}

async function cmdState(
  rootDir: string,
  positional: readonly string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const action = positional[0];
  const live = await tryResolveLiveClientAndIdentity(rootDir);
  const identity: StateIdentity = {
    worldName: typeof flags.world === "string" ? flags.world : (live?.identity.worldName ?? null),
    characterName:
      typeof flags.character === "string"
        ? flags.character
        : (live?.identity.characterName ?? null),
    characterGuid: live?.identity.characterGuid ?? null,
  };
  const defaultScope: StateScope =
    identity.characterName || identity.characterGuid ? "character" : "global";
  const scope = parseStateScope(flags.scope, defaultScope);
  const store = createStateStore({ identity });

  switch (action) {
    case "list":
      printJson({ scope, rootDir: store.rootDir, namespaces: store.list(scope) });
      return;

    case "path": {
      const ns = positional[1];
      printJson({
        scope,
        rootDir: store.rootDir,
        path: ns ? store.resolvePath(scope, ns) : store.rootDir,
      });
      return;
    }

    case "get": {
      const ns = positional[1];
      if (!ns)
        throw new Error("Usage: ./bot state get <namespace> [--scope character|world|global]");
      const value = store.get(scope, ns);
      printJson({ scope, namespace: ns, exists: value !== null, value });
      return;
    }

    case "set": {
      const ns = positional[1];
      const rawJson = positional.slice(2).join(" ").trim();
      if (!ns || !rawJson) {
        throw new Error(
          "Usage: ./bot state set <namespace> '<json>' [--scope character|world|global]",
        );
      }
      const parsed: unknown = JSON.parse(rawJson);
      store.set(scope, ns, parsed);
      printJson({ ok: true, scope, namespace: ns, path: store.resolvePath(scope, ns) });
      return;
    }

    case "delete": {
      const ns = positional[1];
      if (!ns) {
        throw new Error("Usage: ./bot state delete <namespace> [--scope character|world|global]");
      }
      printJson({ ok: true, scope, namespace: ns, deleted: store.delete(scope, ns) });
      return;
    }

    default:
      throw new Error(
        "Usage: ./bot state <list|get|set|delete|path> [namespace] [json] [--scope character|world|global]",
      );
  }
}

async function cmdServerKnowledge(
  rootDir: string,
  positional: readonly string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const action = (positional[0] ?? "read").toLowerCase();
  const live = await tryResolveLiveClientAndIdentity(rootDir);
  const worldName =
    typeof flags.world === "string" && flags.world.trim().length > 0
      ? flags.world.trim()
      : (live?.identity.worldName ?? null);
  if (!worldName) {
    throw new Error(
      "Could not determine server name. Attach to an in-world client or pass `--world <serverName>`.",
    );
  }

  switch (action) {
    case "path": {
      const summary = inspectServerKnowledge(worldName, { repoRoot: rootDir });
      printJson(summary);
      return;
    }

    case "init": {
      const seeded = ensureServerKnowledgeFile(worldName, { repoRoot: rootDir });
      const summary = inspectServerKnowledge(worldName, { repoRoot: rootDir });
      printJson({ ok: true, created: seeded.created, ...summary });
      return;
    }

    case "read": {
      const summary = inspectServerKnowledge(worldName, {
        repoRoot: rootDir,
        includeContent: true,
        maxContentBytes: 128 * 1024,
      });
      if (!summary?.exists) {
        printJson({
          worldName,
          exists: false,
          path: summary?.path ?? null,
          hint: `Run \`./bot server-knowledge init --world "${worldName}"\` to create the starter template.`,
        });
        return;
      }
      process.stdout.write(summary.content ?? "");
      if (summary.content && !summary.content.endsWith("\n")) {
        process.stdout.write("\n");
      }
      return;
    }

    case "search": {
      const query = positional.slice(1).join(" ").trim();
      if (!query) {
        throw new Error('Usage: ./bot server-knowledge search "<query>" [--world <name>]');
      }
      const summary = inspectServerKnowledge(worldName, { repoRoot: rootDir });
      const hits = searchServerKnowledge(worldName, query, { repoRoot: rootDir });
      printJson({
        worldName,
        path: summary?.path ?? null,
        exists: summary?.exists ?? false,
        query,
        hits,
      });
      return;
    }

    default:
      throw new Error(
        'Usage: ./bot server-knowledge <path|read|init|search "<query>"> [--world <name>]',
      );
  }
}

async function requireHudCapability(
  client: Pick<LiveApiClient, "getInfo">,
  action: string,
  hint?: string,
): Promise<void> {
  const info = await client.getInfo().catch(() => null);
  const profile = resolveClientProfile(info);
  if (!profile.hud) {
    throw new Error(formatMissingHudError(action, hint));
  }
}

async function cmdLoadout(
  rootDir: string,
  positional: readonly string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  const action = positional[0] ?? "list";
  const { baseUrl } = await requireLiveDaemon(rootDir);
  const client = new LiveApiClient({ baseUrl, caller: "cli" });
  const info = await client.getInfo();
  const profile = resolveClientProfile(info);
  const identity = stateIdentityFromInfo(info);
  const state = createStateStore({ identity });
  const preferred = flags.preferred === true;

  switch (action) {
    case "list": {
      const loadout = loadCharacterLoadout(state);
      const effective = await resolveEffectiveCombatLoadout(
        client,
        state,
        undefined,
        profile,
      ).catch(() => loadout);
      printJson({
        identity,
        path: state.resolvePath("character", "loadout"),
        loadout,
        effective,
      });
      return;
    }

    case "add": {
      const guid = parseNumericId(positional[1], "item GUID");
      const inspected = await inspectItemForLoadout(client, guid, { preferred });
      if (!inspected) {
        throw new Error(
          `Item ${formatHexId(guid)} could not be classified as a weapon, ammo stack, shield, or summoning essence.`,
        );
      }
      const next = upsertLoadoutItem(loadCharacterLoadout(state), inspected);
      saveCharacterLoadout(state, next);
      printJson({ ok: true, added: inspected, loadout: next });
      return;
    }

    case "add-equipped": {
      const result = await whitelistEquippedLoadout(client, state, { preferred });
      printJson({ ok: true, ...result });
      return;
    }

    case "import-bars": {
      if (!profile.hud) {
        throw new Error(
          formatMissingHudError(
            "`./bot loadout import-bars`",
            "On TUI, whitelist items with `./bot loadout add-equipped` or `./bot loadout add <guid>` instead.",
          ),
        );
      }
      const result = await importLoadoutFromHudBars(client, state);
      printJson({ ok: true, importedCount: result.imported.length, ...result });
      return;
    }

    case "remove": {
      const id = parseNumericId(positional[1], "weapon/shield/summon GUID or ammo WCID");
      const { loadout, removed } = removeLoadoutItem(loadCharacterLoadout(state), id);
      if (removed) {
        saveCharacterLoadout(state, loadout);
      }
      printJson({ ok: true, removed, loadout });
      return;
    }

    case "clear": {
      const empty = createEmptyLoadout();
      saveCharacterLoadout(state, empty);
      printJson({ ok: true, loadout: empty });
      return;
    }

    default:
      throw new Error(
        "Usage: ./bot loadout <list|add <guid>|add-equipped|import-bars|remove <guid|wcid>|clear> [--preferred]",
      );
  }
}

async function callDaemonAndPrint(
  rootDir: string,
  method: "GET" | "POST",
  endpoint: string,
  body?: unknown,
): Promise<void> {
  const { baseUrl } = await requireLiveDaemon(rootDir);
  printJson(await daemonJson(baseUrl, method, endpoint, body));
}

/** Connect to the live daemon as a CLI caller and record any piggybacked `--why` rationale. */
async function requireCliClient(
  rootDir: string,
  flags: Record<string, string | boolean>,
): Promise<{ baseUrl: string; client: LiveApiClient }> {
  const { baseUrl } = await requireLiveDaemon(rootDir);
  if (typeof flags.why === "string" && flags.why.trim().length > 0) {
    await daemonJson(baseUrl, "POST", "/daemon/note", {
      kind: "commentary",
      text: flags.why.trim(),
    }).catch(() => {});
  }
  return { baseUrl, client: new LiveApiClient({ baseUrl, caller: "cli" }) };
}

export const MAX_SAFE_RAW_WORLD_USE_DISTANCE_M = 4.5;
export const MAX_SAFE_CROSS_CELL_USE_DISTANCE_M = 3.5;

/**
 * True when an outdoor caller is targeting a same-block indoor vendor/NPC within interaction
 * range via `use-entity` or `inventory` (`give`) and therefore qualifies for a live LoS check
 * across an exterior walk-up service window.
 */
function isOutdoorWindowUseCandidate(
  commandKind: LiveApiSchemas["ApiCommand"]["kind"],
  selfCell: number,
  target: Pick<LiveApiSchemas["EntitySummary"], "category" | "isVendor" | "position">,
  dist: number,
): boolean {
  if (!target.position) return false;
  if (commandKind !== "use-entity" && commandKind !== "inventory") return false;
  if (!target.isVendor && target.category !== "npc") return false;
  const selfUnsigned = toUint32(selfCell);
  const targetCell = toUint32(target.position.landblockId);
  const maxDist = target.isVendor
    ? MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M
    : MAX_SAFE_RAW_WORLD_USE_DISTANCE_M;
  return (
    !isIndoorLandblock(selfUnsigned) &&
    isIndoorLandblock(targetCell) &&
    landblockBlock(selfUnsigned) === landblockBlock(targetCell) &&
    dist <= maxDist
  );
}

/**
 * Pure predicate deciding whether a raw CLI world-target interaction is safe from AC's blind
 * walk-to-use behavior. Allows same-building indoor vendor interactions across deep shop counters
 * up to `MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M`, as well as LoS-verified outdoor walk-up service
 * windows for indoor vendors/NPCs.
 */
export function isSafeWorldUseTarget(
  commandKind: LiveApiSchemas["ApiCommand"]["kind"],
  selfCell: number,
  target: Pick<LiveApiSchemas["EntitySummary"], "category" | "isVendor" | "position">,
  dist: number,
  hasOutdoorWindowLos = false,
): boolean {
  if (!target.position) return true;
  const selfUnsigned = toUint32(selfCell);
  const targetCell = toUint32(target.position.landblockId);
  const selfIndoor = isIndoorLandblock(selfUnsigned);
  const targetIndoor = isIndoorLandblock(targetCell);

  // Vendors behind deep shop counters live in a separate indoor cell within the same building
  // landblock and can be opened directly across the counter without walking around walls.
  if (
    commandKind === "use-entity" &&
    target.isVendor &&
    selfIndoor &&
    targetIndoor &&
    landblockBlock(selfUnsigned) === landblockBlock(targetCell) &&
    dist <= MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M
  ) {
    return true;
  }

  // Outdoor walk-up service windows/stalls: allow use-entity or give on an indoor vendor/NPC
  // when torso-height LoS across the open window has been verified empirically.
  if (hasOutdoorWindowLos && isOutdoorWindowUseCandidate(commandKind, selfUnsigned, target, dist)) {
    return true;
  }

  const outsideToInside = !selfIndoor && targetIndoor;
  const crossRoomIndoor =
    selfIndoor &&
    targetIndoor &&
    selfUnsigned !== targetCell &&
    target.category !== "door" &&
    dist > MAX_SAFE_CROSS_CELL_USE_DISTANCE_M;

  return !(dist > MAX_SAFE_RAW_WORLD_USE_DISTANCE_M || outsideToInside || crossRoomIndoor);
}

/**
 * Prevent raw `./bot cmd` `use-entity` / `use-item` / `inventory give` from triggering AC's
 * blind walk-to-use into walls/corners when targeting a distant or cross-room world entity.
 */
async function assertSafeWorldUseTarget(
  client: LiveApiClient,
  command: LiveApiSchemas["ApiCommand"],
): Promise<void> {
  let targetGuid: number | null = null;
  if (command.kind === "use-entity") {
    targetGuid = command.guid;
  } else if (command.kind === "use-item") {
    targetGuid = command.target ?? command.source;
  } else if (command.kind === "inventory" && command.target.kind === "give") {
    targetGuid = command.target.guid;
  }
  if (targetGuid === null) return;

  const [self, worldEntities] = await Promise.all([
    client.getSelf(),
    client.getEntities({ worldOnly: true, limit: 200 }).catch(() => []),
  ]);
  if (!self.position) return;
  const target = worldEntities.find((e) => toUint32(e.guid) === toUint32(targetGuid));
  if (!target?.position) return;

  const dist = target.distanceToSelf ?? Number.POSITIVE_INFINITY;
  const selfCell = toUint32(self.position.landblockId);
  const targetCell = toUint32(target.position.landblockId);

  let safe = isSafeWorldUseTarget(command.kind, selfCell, target, dist);
  if (!safe && isOutdoorWindowUseCandidate(command.kind, selfCell, target, dist)) {
    const hasOutdoorWindowLos = await hasInteractionLineOfSight(
      client,
      self.position,
      target.position,
    );
    safe = isSafeWorldUseTarget(command.kind, selfCell, target, dist, hasOutdoorWindowLos);
  }

  if (!safe) {
    throw new Error(
      `Refusing raw ${command.kind} on world target "${target.name}" (${formatHexId(target.guid)}) from ${dist.toFixed(1)}m away (${formatHexId(selfCell)} -> ${formatHexId(targetCell)}): AC walk-to-use walks blindly into walls/corners. Navigate there first with \`./bot run travel --entity ${formatHexId(target.guid)}\` (or pass --force to override).`,
    );
  }
}

function parseDirFlag(flags: Record<string, string | boolean>, name: string): 1 | -1 | undefined {
  const raw = flags[name];
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (n !== 1 && n !== -1) {
    throw new Error(`Invalid --${name} "${String(raw)}". Expected 1 or -1.`);
  }
  return n;
}

function parsePositiveNumberFlag(
  flags: Record<string, string | boolean>,
  name: string,
  fallback: number,
): number {
  const raw = flags[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid --${name} "${String(raw)}". Expected a positive number.`);
  }
  return n;
}

async function runHudRulerCommand(
  client: LiveApiClient,
  flags: Record<string, string | boolean>,
): Promise<void> {
  const self = await client.getSelf();
  const pos = self.position;
  if (!pos) {
    throw new Error("Character position is not available (is the client in-world?).");
  }
  const axesRaw = typeof flags.axes === "string" ? flags.axes.toLowerCase() : "xy";
  if (axesRaw !== "x" && axesRaw !== "y" && axesRaw !== "xy") {
    throw new Error(`Invalid --axes "${axesRaw}". Expected x, y, or xy.`);
  }
  let origin = pos.coords;
  if (typeof flags.origin === "string") {
    const parts = flags.origin.split(",").map((s) => Number(s.trim()));
    if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
      throw new Error(`Invalid --origin "${flags.origin}". Expected "x,y,z" (3 finite numbers).`);
    }
    origin = { x: parts[0] as number, y: parts[1] as number, z: parts[2] as number };
  }
  const namespace =
    typeof flags.namespace === "string" && flags.namespace.trim().length > 0
      ? flags.namespace.trim()
      : "ruler";
  let ttlMs: number | null = 120_000;
  if (typeof flags.ttl === "string") {
    const trimmed = flags.ttl.trim().toLowerCase();
    if (trimmed === "none" || trimmed === "null") {
      ttlMs = null;
    } else {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed) || parsed < 250) {
        throw new Error(`Invalid --ttl "${flags.ttl}". Expected >= 250 ms or "none".`);
      }
      ttlMs = Math.round(parsed);
    }
  }
  const cells = isIndoorLandblock(pos.landblockId)
    ? ((await client.getWorldCells().catch(() => null))?.cells ?? undefined)
    : undefined;
  const xDir = parseDirFlag(flags, "x-dir");
  const yDir = parseDirFlag(flags, "y-dir");
  const mode = flags.grid === true ? "grid" : "ruler";
  const built = buildMetricRulerMarkers({
    origin,
    landblockId: pos.landblockId,
    rotation: pos.rotation,
    ...(cells ? { cells } : {}),
    mode,
    axes: axesRaw,
    length: parsePositiveNumberFlag(flags, "length", 20),
    step: parsePositiveNumberFlag(flags, "step", 1),
    majorStep: parsePositiveNumberFlag(flags, "major", 5),
    superMajorStep: parsePositiveNumberFlag(flags, "super-major", 10),
    ...(xDir !== undefined ? { xDir } : {}),
    ...(yDir !== undefined ? { yDir } : {}),
    namespace,
    ttlMs,
  });
  await client.hudClearMarkers(namespace).catch(() => {});
  const upsert = await upsertWorldMarkers(client, built.markers);
  printJson({
    ok: true,
    namespace,
    mode: built.mode,
    origin: built.origin,
    axes: built.axes,
    xDir: built.xDir,
    yDir: built.yDir,
    length: built.length,
    step: built.step,
    majorStep: built.majorStep,
    superMajorStep: built.superMajorStep,
    truncated: built.truncated,
    legend:
      built.mode === "grid"
        ? "white=origin, cyan=X-integer(1m), green=Y-integer(1m), yellow=5m, red=10m"
        : "white=origin(0m), cyan=X-crossbar(1m), green=Y-crossbar(1m), yellow=5m, red=10m",
    ...upsert,
  });
}

async function runScreenshotCommand(
  client: LiveApiClient,
  outPathRaw: string | undefined,
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (!outPathRaw || outPathRaw.trim().length === 0) {
    throw new Error(
      "Usage: ./bot screenshot <out.jpg> [--camera-out <cam.json>] [--max-width <64..2560>] [--quality <0.1..1.0>]",
    );
  }
  const query: { maxWidth?: number; quality?: number } = {};
  if (flags["max-width"] !== undefined) {
    const mw = Number(flags["max-width"]);
    if (!Number.isInteger(mw) || mw < 64 || mw > 2560) {
      throw new Error(
        `Invalid --max-width "${String(flags["max-width"])}". Expected integer in [64, 2560].`,
      );
    }
    query.maxWidth = mw;
  }
  if (flags.quality !== undefined) {
    const q = Number(flags.quality);
    if (!Number.isFinite(q) || q < 0.1 || q > 1.0) {
      throw new Error(
        `Invalid --quality "${String(flags.quality)}". Expected number in [0.1, 1.0].`,
      );
    }
    query.quality = q;
  }
  const shot = await client.getScreenshot(query);
  const resolvedPath = path.resolve(outPathRaw);
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  fs.writeFileSync(resolvedPath, shot.bytes);

  let cameraPath: string | undefined;
  if (typeof flags["camera-out"] === "string" && flags["camera-out"].trim().length > 0) {
    if (shot.camera !== null) {
      cameraPath = path.resolve(flags["camera-out"]);
      fs.mkdirSync(path.dirname(cameraPath), { recursive: true });
      fs.writeFileSync(cameraPath, JSON.stringify(shot.camera, null, 2));
    }
  }

  printJson({
    ok: true,
    path: resolvedPath,
    bytes: shot.bytes.byteLength,
    contentType: shot.contentType,
    camera: shot.camera,
    ...(cameraPath ? { cameraPath } : {}),
  });
}

function parsePixelArg(raw: string): PixelPoint {
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`Invalid pixel "${raw}". Expected "u,v" (two finite numbers).`);
  }
  return { u: parts[0] as number, v: parts[1] as number };
}

async function runUnprojectCommand(
  client: LiveApiClient,
  cameraPathRaw: string | undefined,
  pixelArgs: readonly string[],
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (!cameraPathRaw || pixelArgs.length === 0) {
    throw new Error(
      "Usage: ./bot unproject <camera.json> <u1,v1> [u2,v2 ...] [--max-dist 60] [--doors]",
    );
  }
  const rawText =
    cameraPathRaw === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(cameraPathRaw, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid camera JSON from ${cameraPathRaw}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const rawCamera =
    parsed && typeof parsed === "object" && "camera" in parsed
      ? (parsed as { camera?: unknown }).camera
      : parsed;
  if (rawCamera === null || rawCamera === undefined) {
    throw new Error(
      `Camera JSON in ${cameraPathRaw} is null (screenshot was captured on a non-world screen).`,
    );
  }
  const camera = rawCamera as LiveApiSchemas["ScreenshotCameraView"];

  const pixels = pixelArgs.map(parsePixelArg);
  const maxDistance = parsePositiveNumberFlag(flags, "max-dist", DEFAULT_UNPROJECT_MAX_DISTANCE_M);
  const includeDynamicDoors = flags.doors === true;
  const results = await raycastScreenshotPixels(client, camera, pixels, {
    maxDistance,
    includeDynamicDoors,
  });

  printJson({
    ok: true,
    count: results.length,
    hits: results.map((r) => ({
      pixel: r.pixel,
      hit: r.hit,
      distance: r.distance,
      landblockId: r.position ? formatHexId(r.position.landblockId) : null,
      coords: r.position?.coords ?? null,
      normal: r.normal,
      entityGuid: r.entityGuid ? formatHexId(r.entityGuid) : null,
      uncovered: r.uncovered,
    })),
  });
}

async function runHudMarkersCommand(
  rootDir: string,
  client: LiveApiClient,
  source: string | undefined,
  flags: Record<string, string | boolean>,
): Promise<void> {
  if (!source) {
    throw new Error(
      "Usage: ./bot hud markers <file.json | -> [--namespace <ns>] [--sticky] [--no-clear]",
    );
  }
  const rawText = source === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(source, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Invalid JSON from ${source === "-" ? "stdin" : source}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let rawMarkers: OverlayMarkerInput[];
  let fileNamespace: string | undefined;
  if (Array.isArray(parsed)) {
    rawMarkers = parsed as OverlayMarkerInput[];
  } else if (
    parsed &&
    typeof parsed === "object" &&
    Array.isArray((parsed as { markers?: unknown }).markers)
  ) {
    const obj = parsed as { namespace?: unknown; markers: OverlayMarkerInput[] };
    rawMarkers = obj.markers;
    if (typeof obj.namespace === "string" && obj.namespace.trim().length > 0) {
      fileNamespace = obj.namespace.trim();
    }
  } else {
    throw new Error('Expected a JSON array of markers or an object with a "markers" array.');
  }

  const explicitNs =
    typeof flags.namespace === "string" && flags.namespace.trim().length > 0
      ? flags.namespace.trim()
      : undefined;
  const namespace = explicitNs ?? fileNamespace ?? "overlay";
  const sticky = flags.sticky === true;
  const clear = flags["no-clear"] !== true;

  const self = await client.getSelf();
  const pos = self.position;
  if (!pos) {
    throw new Error("Character position is not available (is the client in-world?).");
  }
  const cells = isIndoorLandblock(pos.landblockId)
    ? ((await client.getWorldCells().catch(() => null))?.cells ?? undefined)
    : undefined;
  const resolved = resolveOverlayMarkers(rawMarkers, {
    namespace,
    forceNamespace: explicitNs !== undefined || sticky,
    fallbackLandblockId: pos.landblockId,
    ...(cells ? { cells } : {}),
  });

  if (sticky) {
    await callDaemonAndPrint(rootDir, "POST", "/daemon/hud/sticky-markers", {
      namespace,
      markers: resolved,
      landblockId: pos.landblockId,
      clear,
    });
    return;
  }
  if (clear) {
    await client.hudClearMarkers(namespace).catch(() => {});
  }
  const upsert = await upsertWorldMarkers(client, resolved);
  printJson({
    ok: true,
    namespace,
    sticky: false,
    ...upsert,
  });
}

async function main(): Promise<void> {
  const rootDir = getRootDir();
  const [subcommand, ...rest] = process.argv.slice(2);

  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    printHelp();
    return;
  }

  const { positional, flags } = parseFlags(rest, BOOLEAN_FLAGS_BY_CMD[subcommand]);

  switch (subcommand) {
    case "attach":
      await cmdAttach(rootDir, flags);
      return;

    case "detach":
      await cmdDetach(rootDir);
      return;

    case "tasks":
      await cmdTasks(rootDir);
      return;

    case "status":
      await callDaemonAndPrint(rootDir, "GET", "/daemon/status");
      return;

    case "wait": {
      const { baseUrl } = await requireLiveDaemon(rootDir);
      const after = typeof flags.after === "string" ? flags.after : null;
      const timeoutSec = parseNumberArg(flags.timeout, 0);
      const deadline = timeoutSec > 0 ? Date.now() + Math.round(timeoutSec * 1_000) : null;

      // Chunk long-polls to 60s so neither Node's undici headersTimeout nor http.Server.requestTimeout
      // (both 300s by default) aborts an indefinite `./bot wait`.
      const WAIT_CHUNK_MS = 60_000;
      for (;;) {
        const remaining = deadline !== null ? deadline - Date.now() : WAIT_CHUNK_MS;
        const chunkMs =
          deadline !== null ? Math.max(1, Math.min(WAIT_CHUNK_MS, remaining)) : WAIT_CHUNK_MS;
        const qs = new URLSearchParams();
        if (after !== null) {
          qs.set("after", after);
        }
        qs.set("timeoutMs", String(chunkMs));
        const result = await daemonJson<WaitResponse>(
          baseUrl,
          "GET",
          `/daemon/wait?${qs.toString()}`,
        );
        if (!result.timedOut || (deadline !== null && Date.now() >= deadline)) {
          printJson(result);
          return;
        }
      }
    }

    case "snapshot":
      await callDaemonAndPrint(
        rootDir,
        "GET",
        `/daemon/snapshot${flags.full === true ? "?full=true" : ""}`,
      );
      return;

    case "run": {
      const task = positional[0];
      if (!task) {
        throw new Error('Usage: ./bot run <task-or-path> [--arg value ...] [--why "<intent>"]');
      }
      const { why, ...taskArgs } = flags;
      const whyText = typeof why === "string" && why.trim().length > 0 ? why.trim() : undefined;
      await callDaemonAndPrint(rootDir, "POST", "/daemon/run", {
        task,
        args: taskArgs,
        ...(whyText ? { why: whyText } : {}),
      });
      return;
    }

    case "stop":
    case "pause":
    case "resume":
      await callDaemonAndPrint(rootDir, "POST", `/daemon/${subcommand}`);
      return;

    case "idle": {
      const clear = flags.clear === true || positional[0]?.toLowerCase() === "off";
      if (clear) {
        await callDaemonAndPrint(rootDir, "POST", "/daemon/idle", { clear: true });
        return;
      }
      const reason = positional.join(" ").trim();
      const quiet = flags.quiet === true;
      await callDaemonAndPrint(rootDir, "POST", "/daemon/idle", {
        ...(reason ? { reason } : {}),
        ...(quiet ? { quiet: true } : {}),
      });
      return;
    }

    case "multiplayer":
    case "mp": {
      const val = positional[0]?.toLowerCase();
      if (val !== "on" && val !== "off") {
        throw new Error("Usage: ./bot multiplayer <on|off>");
      }
      await callDaemonAndPrint(rootDir, "POST", "/daemon/multiplayer", { enabled: val === "on" });
      return;
    }

    case "say": {
      const message = positional.join(" ").trim();
      if (!message) {
        throw new Error("Usage: ./bot say <message> [--local | --fellowship | --tell <name>]");
      }
      const { client } = await requireCliClient(rootDir, flags);
      if (flags.fellowship === true) {
        const res = await client.chat({ kind: "channel", channel: "fellowship", message });
        printJson({ ok: res.accepted, channel: "fellowship", message });
        return;
      }
      if (typeof flags.tell === "string") {
        const res = await client.chat({
          kind: "tell",
          target: { kind: "player", name: flags.tell },
          message,
        });
        printJson({ ok: res.accepted, tell: flags.tell, message });
        return;
      }
      const style = (
        typeof flags.style === "string" ? flags.style : "info"
      ) as LiveApiSchemas["UiPrintStyle"];
      const res = await client.uiPrint(message, style);
      printJson({ ok: res.accepted, channel: "local", message });
      return;
    }

    case "chat": {
      const { client } = await requireCliClient(rootDir, flags);
      const waitSec = typeof flags.wait === "string" ? parseNumberArg(flags.wait, 0, 0) : 0;
      const result = await readChatMessages((q) => client.getEvents(q), {
        tellsOnly: flags.tells === true,
        channel: typeof flags.channel === "string" ? flags.channel : null,
        from: typeof flags.from === "string" ? flags.from : null,
        limit: Math.min(200, Math.round(parseNumberArg(flags.limit, 20, 1))),
        ...(typeof flags.since === "string"
          ? { since: Math.round(parseNumberArg(flags.since, 0, 0)) }
          : {}),
        waitMs: Math.min(120_000, Math.round(waitSec * 1_000)),
      });
      printJson(result);
      return;
    }

    case "server-cmd": {
      const command = positional.join(" ").trim();
      if (!command) {
        throw new Error('Usage: ./bot server-cmd "<command>" (accepts /cmd, @cmd, or bare cmd)');
      }
      const { client } = await requireCliClient(rootDir, flags);
      const res = await client.serverCommand(command);
      printJson({ ok: res.accepted, command });
      return;
    }

    case "hud": {
      const action = positional[0];
      const { client } = await requireCliClient(rootDir, flags);
      await requireHudCapability(
        client,
        `\`./bot hud ${action ?? ""}\``.trim(),
        "Use `./bot say` for local chat narration on TUI.",
      );

      if (action === "status") {
        const content = positional.slice(1).join(" ").trim();
        const title = typeof flags.title === "string" ? flags.title : undefined;
        const res = await client.hudSetStatus(content.length > 0 ? content : null, title);
        printJson({ ok: res.accepted });
        return;
      }
      if (action === "toast") {
        const message = positional.slice(1).join(" ").trim();
        const level = (
          typeof flags.level === "string" ? flags.level : "info"
        ) as LiveApiSchemas["HudToastLevel"];
        const cue =
          typeof flags.cue === "string" ? (flags.cue as LiveApiSchemas["HudAudioCue"]) : undefined;
        const res = await client.hudToast(message, level, cue);
        printJson({ ok: res.accepted });
        return;
      }
      if (action === "clear-markers") {
        const ns = positional[1] ?? null;
        const res = await client.hudClearMarkers(ns);
        printJson({ ok: res.accepted, namespace: ns });
        return;
      }
      if (action === "ruler") {
        await runHudRulerCommand(client, flags);
        return;
      }
      if (action === "markers") {
        await runHudMarkersCommand(rootDir, client, positional[1], flags);
        return;
      }
      throw new Error("Usage: ./bot hud <status|toast|ruler|markers|clear-markers> ...");
    }

    case "screenshot": {
      const { client } = await requireCliClient(rootDir, flags);
      await requireHudCapability(
        client,
        "`./bot screenshot`",
        "Inspect live world state via `./bot snapshot`, `/v1/world/cells`, and `/v1/entities` on TUI.",
      );
      await runScreenshotCommand(client, positional[0], flags);
      return;
    }

    case "unproject": {
      const { client } = await requireCliClient(rootDir, flags);
      await runUnprojectCommand(client, positional[0], positional.slice(1), flags);
      return;
    }

    case "record": {
      const action = (positional[0] ?? "status").toLowerCase();
      if (action === "status") {
        await callDaemonAndPrint(rootDir, "GET", "/daemon/record");
        return;
      }
      if (action === "start") {
        const label =
          typeof flags.label === "string" ? flags.label : positional.slice(1).join(" ").trim();
        await callDaemonAndPrint(rootDir, "POST", "/daemon/record/start", {
          ...(label ? { label } : {}),
          keyframes: flags.keyframes === true,
        });
        return;
      }
      if (action === "stop") {
        await callDaemonAndPrint(rootDir, "POST", "/daemon/record/stop");
        return;
      }
      if (action === "mark") {
        const label =
          typeof flags.label === "string" ? flags.label : positional.slice(1).join(" ").trim();
        if (!label) {
          throw new Error('Usage: ./bot record mark "<label>" [--note "<details>"]');
        }
        const note = typeof flags.note === "string" ? flags.note : undefined;
        await callDaemonAndPrint(rootDir, "POST", "/daemon/record/mark", {
          label,
          ...(note ? { note } : {}),
        });
        return;
      }
      throw new Error(
        "Usage: ./bot record <start|stop|mark|status> [--label <name>] [--keyframes] [--note <text>]",
      );
    }

    case "note": {
      const text = positional.join(" ").trim();
      if (!text) {
        throw new Error(
          'Usage: ./bot note "<text>" [--kind hypothesis|diagnosis|pivot|commentary]',
        );
      }
      const kind = typeof flags.kind === "string" ? flags.kind.toLowerCase() : "commentary";
      await callDaemonAndPrint(rootDir, "POST", "/daemon/note", { kind, text });
      return;
    }

    case "cmd": {
      validateCmdFlags(flags);
      const rawJson = positional.join(" ").trim();
      if (!rawJson) {
        throw new Error(
          'Usage: ./bot cmd \'{"kind":"ui-print","message":"hi","style":"info"}\' [--settled | --wait settled] [--timeout <ms>] [--force]',
        );
      }
      const command = JSON.parse(rawJson) as LiveApiSchemas["ApiCommand"];
      const waitFlag = typeof flags.wait === "string" ? flags.wait.toLowerCase() : null;
      if (waitFlag !== null && waitFlag !== "accepted" && waitFlag !== "settled") {
        throw new Error(`Invalid --wait value "${flags.wait}". Expected "accepted" or "settled".`);
      }
      const waitUntil: LiveApiSchemas["WaitUntil"] =
        flags.settled === true || waitFlag === "settled" ? "settled" : "accepted";
      const parsedTimeout = parseNumberArg(flags.timeout, 0);
      const timeoutMs = parsedTimeout > 0 ? Math.round(parsedTimeout) : undefined;
      const { client } = await requireCliClient(rootDir, flags);
      if (flags.force !== true) {
        await assertSafeWorldUseTarget(client, command);
      }
      const waitPolicy: Partial<LiveApiSchemas["WaitPolicy"]> =
        timeoutMs !== undefined ? { until: waitUntil, timeoutMs } : { until: waitUntil };
      const res = await client.command(command, waitPolicy);
      printJson(res);
      return;
    }

    case "weakness":
      await cmdWeakness(rootDir, positional, flags);
      return;

    case "state":
      await cmdState(rootDir, positional, flags);
      return;

    case "server-knowledge":
      await cmdServerKnowledge(rootDir, positional, flags);
      return;

    case "loadout":
      await cmdLoadout(rootDir, positional, flags);
      return;

    case "escalate-sre": {
      const reason = positional.join(" ").trim();
      if (!reason) {
        throw new Error('Usage: ./bot escalate-sre "<reason>" [--since <ts>]');
      }
      const since =
        typeof flags.since === "string" && Number.isFinite(Number(flags.since))
          ? Number(flags.since)
          : undefined;
      await callDaemonAndPrint(rootDir, "POST", "/daemon/escalate-sre", {
        reason,
        ...(since !== undefined ? { since } : {}),
      });
      return;
    }

    case "sre": {
      const action = (positional[0] ?? "status").toLowerCase();
      if (action === "status") {
        printJson(getSreWorktreeStatus(rootDir));
        return;
      }
      if (action === "sync") {
        printJson(syncSreWorktree(rootDir));
        return;
      }
      if (action === "apply") {
        printJson(applySreWorktreePatch(rootDir));
        return;
      }
      if (action === "repros") {
        printJson({ repros: loadClientRepros(rootDir) });
        return;
      }
      if (action === "add-repro") {
        const rawJson = positional.slice(1).join(" ").trim();
        if (!rawJson) {
          throw new Error("Usage: ./bot sre add-repro '<JSON>'");
        }
        const entry = parseClientReproEntry(JSON.parse(rawJson));
        printJson({ ok: true, repros: upsertClientRepro(rootDir, entry) });
        return;
      }
      if (action === "brief") {
        const reason = typeof flags.reason === "string" ? flags.reason.trim() : undefined;
        const detail = typeof flags.detail === "string" ? flags.detail.trim() : undefined;
        const since =
          typeof flags.since === "string" && Number.isFinite(Number(flags.since))
            ? Number(flags.since)
            : undefined;
        await callDaemonAndPrint(rootDir, "POST", "/daemon/sre-brief", {
          ...(reason ? { reason } : {}),
          ...(detail ? { detail } : {}),
          ...(since !== undefined ? { since } : {}),
        });
        return;
      }
      if (action === "context") {
        const since =
          typeof flags.since === "string" && Number.isFinite(Number(flags.since))
            ? `?since=${Number(flags.since)}`
            : "";
        await callDaemonAndPrint(rootDir, "GET", `/daemon/sre-context${since}`);
        return;
      }
      throw new Error(
        `Unknown sre action "${action}". Expected: brief, context, status, sync, apply, repros, or add-repro.`,
      );
    }

    case "critic": {
      const action = (positional[0] ?? "list").toLowerCase();
      if (action === "list") {
        const all = loadCriticFindings(rootDir);
        const findings = flags.open === true ? all.filter((f) => f.status === "open") : all;
        printJson({ findings });
        return;
      }
      if (action === "resolve") {
        const id = positional[1]?.trim();
        const rawStatus = typeof flags.status === "string" ? flags.status.trim() : "";
        if (!id || (rawStatus !== "addressed" && rawStatus !== "dismissed")) {
          throw new Error(
            'Usage: ./bot critic resolve <id> --status addressed|dismissed [--by strategist|sre|owner] [--note "<reason>"]',
          );
        }
        const rawBy = typeof flags.by === "string" ? flags.by.trim() : "owner";
        const by: CriticResolverRole =
          rawBy === "strategist" || rawBy === "sre" || rawBy === "owner" ? rawBy : "owner";
        const note = typeof flags.note === "string" ? flags.note.trim() : undefined;
        const finding = resolveCriticFinding(rootDir, id, {
          status: rawStatus,
          by,
          ...(note ? { note } : {}),
        });
        printJson({ ok: true, finding });
        return;
      }
      if (action === "context") {
        const since =
          typeof flags.since === "string" && Number.isFinite(Number(flags.since))
            ? `?since=${Number(flags.since)}`
            : "";
        await callDaemonAndPrint(rootDir, "GET", `/daemon/critic-context${since}`);
        return;
      }
      if (action === "brief") {
        const reason = typeof flags.reason === "string" ? flags.reason.trim() : undefined;
        const detail = typeof flags.detail === "string" ? flags.detail.trim() : undefined;
        const since =
          typeof flags.since === "string" && Number.isFinite(Number(flags.since))
            ? Number(flags.since)
            : undefined;
        await callDaemonAndPrint(rootDir, "POST", "/daemon/critic-brief", {
          ...(reason ? { reason } : {}),
          ...(detail ? { detail } : {}),
          ...(since !== undefined ? { since } : {}),
        });
        return;
      }
      if (action === "record") {
        const rawJson = positional.slice(1).join(" ").trim();
        if (!rawJson) {
          throw new Error("Usage: ./bot critic record '<JSON finding or array of <=2 findings>'");
        }
        const payload = JSON.parse(rawJson) as unknown;
        await callDaemonAndPrint(rootDir, "POST", "/daemon/critic-record", payload);
        return;
      }
      throw new Error(
        `Unknown critic action "${action}". Expected: context, brief, record, list, or resolve.`,
      );
    }

    case "escalate-strategist": {
      const reason = positional.join(" ").trim();
      if (!reason) {
        throw new Error(
          'Usage: ./bot escalate-strategist "<reason>" [--goal "<user goal>"] [--notes "<tactical notes>"]',
        );
      }
      const goal = typeof flags.goal === "string" ? flags.goal.trim() : undefined;
      const notes = typeof flags.notes === "string" ? flags.notes.trim() : undefined;
      await callDaemonAndPrint(rootDir, "POST", "/daemon/escalate-strategist", {
        reason,
        ...(goal ? { goal } : {}),
        ...(notes ? { notes } : {}),
      });
      return;
    }

    case "strategist": {
      const action = (positional[0] ?? "context").toLowerCase();
      if (action === "brief") {
        const reason = typeof flags.reason === "string" ? flags.reason.trim() : undefined;
        const detail = typeof flags.detail === "string" ? flags.detail.trim() : undefined;
        const goal = typeof flags.goal === "string" ? flags.goal.trim() : undefined;
        const notes = typeof flags.notes === "string" ? flags.notes.trim() : undefined;
        await callDaemonAndPrint(rootDir, "POST", "/daemon/strategist-brief", {
          ...(reason ? { reason } : {}),
          ...(detail ? { detail } : {}),
          ...(goal ? { goal } : {}),
          ...(notes ? { notes } : {}),
        });
        return;
      }

      if (action === "appraise") {
        const rawGuids = positional.slice(1);
        if (rawGuids.length === 0) {
          throw new Error("Usage: ./bot strategist appraise <guid1> [guid2 ...]");
        }
        const guids = rawGuids.map((raw) => parseNumericId(raw, "item GUID"));
        await callDaemonAndPrint(rootDir, "POST", "/daemon/strategist-appraise", { guids });
        return;
      }

      if (action === "context") {
        const { baseUrl } = await requireLiveDaemon(rootDir);
        const context = await daemonJson<Record<string, unknown>>(
          baseUrl,
          "GET",
          "/daemon/strategist-context",
        );
        const sinceOverride =
          typeof flags.since === "string" && Number.isFinite(Number(flags.since))
            ? Number(flags.since)
            : null;
        const tailLimit =
          typeof flags.tail === "string"
            ? Math.min(500, Math.round(parseNumberArg(flags.tail, 0, 0)))
            : 0;
        const sinceTs =
          sinceOverride ??
          (typeof context.lastReviewedTs === "number" ? context.lastReviewedTs : 0);
        const sessionFile = typeof context.sessionFile === "string" ? context.sessionFile : null;
        if (tailLimit > 0 && sessionFile && fs.existsSync(sessionFile)) {
          const rawLines = fs.readFileSync(sessionFile, "utf8").split(/\r?\n/).filter(Boolean);
          const filtered: unknown[] = [];
          for (const line of rawLines) {
            try {
              const ev = JSON.parse(line) as { ts?: number };
              if (typeof ev.ts !== "number" || ev.ts >= sinceTs) {
                filtered.push(ev);
              }
            } catch {
              // Skip partial line if writer is mid-flush.
            }
          }
          context.recentSessionEvents =
            filtered.length > tailLimit ? filtered.slice(filtered.length - tailLimit) : filtered;
        }
        printJson(context);
        return;
      }

      if (action === "set") {
        const docKind = positional[1]?.toLowerCase();
        const rawJson = positional.slice(2).join(" ").trim();
        if (
          (docKind !== "strategy" && docKind !== "build" && docKind !== "loot-rules") ||
          !rawJson
        ) {
          throw new Error("Usage: ./bot strategist set <strategy|build|loot-rules> '<JSON>'");
        }
        const parsed = JSON.parse(rawJson) as unknown;
        const { baseUrl, client } = await requireCliClient(rootDir, flags);
        const identity = await resolveStateIdentity(client);
        const store = createStateStore({ identity });
        if (docKind === "strategy") {
          const doc = parseStrategyDocument(parsed, { defaultLastReviewedTs: Date.now() });
          saveStrategyDocument(store, doc);
          await daemonJson(baseUrl, "POST", "/daemon/hud/refresh").catch(() => {});
          printJson({ ok: true, namespace: "strategy", value: doc });
          return;
        }
        if (docKind === "build") {
          const doc = parseBuildDocument(parsed);
          saveBuildDocument(store, doc);
          printJson({ ok: true, namespace: "build", value: doc });
          return;
        }
        const doc = parseLootRulesDocument(parsed);
        saveLootRules(store, doc);
        printJson({ ok: true, namespace: "loot-rules", value: doc });
        return;
      }

      throw new Error(
        "Usage: ./bot strategist <brief [--reason <r>] [--goal <g>] [--notes <n>] | context [--since <ts>] [--tail <n>] | appraise <guid...> | set <strategy|build|loot-rules> '<JSON>'>",
      );
    }

    case "loot-rule": {
      const action = positional[0]?.toLowerCase();
      const { client } = await requireCliClient(rootDir, flags);
      const identity = await resolveStateIdentity(client);
      const store = createStateStore({ identity });
      const current = loadLootRules(store);
      if (action === "list") {
        printJson(current);
        return;
      }
      if (action === "upsert") {
        const rawJson = positional.slice(1).join(" ").trim();
        if (!rawJson) {
          throw new Error("Usage: ./bot loot-rule upsert '<rule JSON>'");
        }
        const next = upsertLootRule(current, JSON.parse(rawJson) as unknown);
        saveLootRules(store, next);
        printJson({ ok: true, count: next.rules.length, value: next });
        return;
      }
      if (action === "remove") {
        const id = positional[1]?.trim();
        if (!id) {
          throw new Error("Usage: ./bot loot-rule remove <id>");
        }
        const { doc: next, removed } = removeLootRule(current, id);
        saveLootRules(store, next);
        printJson({ ok: true, removed, count: next.rules.length, value: next });
        return;
      }
      throw new Error("Usage: ./bot loot-rule <list | upsert '<rule JSON>' | remove <id>>");
    }

    case "spend-xp": {
      const { client } = await requireCliClient(rootDir, flags);
      const identity = await resolveStateIdentity(client);
      const store = createStateStore({ identity });
      const build = loadBuildDocument(store);
      if (!build) {
        throw new Error(
          "No character/build.json saved. Set one via `./bot strategist set build '{\"targets\":[...]}'` first.",
        );
      }
      const dryRun = flags["dry-run"] === true;
      const maxSteps = Math.round(parseNumberArg(flags["max-steps"], 40, 1));
      const result = await executeBuildXpSpend(client, build, { dryRun, maxSteps });
      printJson(result);
      return;
    }

    default:
      throw new Error(`Unknown command "${subcommand}". Run \`./bot --help\` for usage.`);
  }
}

const isEntrypoint =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`Error: ${message}\n`);
    process.exit(1);
  });
}
