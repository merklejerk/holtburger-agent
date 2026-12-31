import type { paths } from "../generated/live-api.js";
import type { BotPausedPayload, LiveApiSchemas, PauseReason } from "../protocol/types.js";
import { sanitizeHudMarkerLabel } from "./hud-overlay.js";

/** Error returned by Holtburger or the local daemon proxy for non-2xx API responses. */
export class LiveApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "LiveApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** Specialized error thrown when a gameplay command is rejected because the bot or client is paused. */
export class BotPausedError extends LiveApiError {
  readonly reasons: PauseReason[];

  constructor(reasons: PauseReason[], message = "Automation is paused") {
    super(423, "bot_paused", message, { reasons });
    this.name = "BotPausedError";
    this.reasons = reasons;
  }
}

export type EntitiesQuery = NonNullable<paths["/v1/entities"]["get"]["parameters"]["query"]>;
export type SpellsQuery = NonNullable<paths["/v1/content/spells"]["get"]["parameters"]["query"]>;
export type SpellComponentsQuery = NonNullable<
  paths["/v1/content/spell-components"]["get"]["parameters"]["query"]
>;
export type WorldCellsQuery = NonNullable<paths["/v1/world/cells"]["get"]["parameters"]["query"]>;
export type EventsQuery = NonNullable<paths["/v1/events"]["get"]["parameters"]["query"]>;
export type ScreenshotQuery = NonNullable<paths["/v1/screenshot"]["get"]["parameters"]["query"]>;

/** Decoded viewport capture returned by `LiveApiClient.getScreenshot`, plus frame-atomic camera projection. */
export interface ScreenshotResult {
  bytes: Uint8Array;
  contentType: string;
  /** Frame-atomic AC-space pinhole camera projection, or `null` on non-world screens. */
  camera: LiveApiSchemas["ScreenshotCameraView"] | null;
}

export interface LiveApiClientOptions {
  /** Base URL for either a Holtburger client (`http://127.0.0.1:<port>`) or the daemon's gated `/v1/*` proxy. */
  baseUrl: string;
  /** Optional header identifying the caller (`worker`, `cli`, `daemon`) to the daemon proxy. */
  caller?: "worker" | "cli" | "daemon";
  /** Supervisor-assigned task ID sent by workers so the daemon rejects commands from stale/orphaned workers. */
  taskId?: string;
  /** Optional hook invoked when a gameplay command hits `BotPausedError` (used by TaskContext to suspend & signal). */
  onPaused?: (error: BotPausedError) => Promise<void>;
}

/** Standard prefix prepended to local `ui-print` messages. */
const BOT_UI_PREFIX = "🤖: ";

/** Prefix a local `ui-print` message with `🤖: ` unless it already starts with it. */
function formatUiPrintMessage(message: string): string {
  const trimmed = message.trimStart();
  if (trimmed.startsWith(BOT_UI_PREFIX)) {
    return trimmed;
  }
  return `${BOT_UI_PREFIX}${message}`;
}

const DEFAULT_WAIT: LiveApiSchemas["WaitPolicy"] = {
  until: "accepted",
  timeoutMs: 10_000,
};

function buildQueryString(
  params?: Record<string, string | number | boolean | null | undefined>,
): string {
  if (!params) {
    return "";
  }
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      search.set(key, String(value));
    }
  }
  const encoded = search.toString();
  return encoded.length > 0 ? `?${encoded}` : "";
}

function isBotPausedPayload(body: unknown): body is BotPausedPayload {
  return (
    typeof body === "object" &&
    body !== null &&
    "code" in body &&
    (body as { code: unknown }).code === "bot_paused" &&
    "reasons" in body &&
    Array.isArray((body as { reasons: unknown }).reasons)
  );
}

function isApiError(body: unknown): body is LiveApiSchemas["ApiError"] {
  return (
    typeof body === "object" &&
    body !== null &&
    "code" in body &&
    typeof (body as { code: unknown }).code === "string" &&
    "message" in body &&
    typeof (body as { message: unknown }).message === "string"
  );
}

/**
 * Strongly typed REST client for Holtburger's Live API (`v1`).
 * Points either directly at a Holtburger client (`h3d` or TUI) or at the daemon's gated `/v1/*` proxy.
 */
export class LiveApiClient {
  readonly baseUrl: string;
  private readonly caller: "worker" | "cli" | "daemon" | undefined;
  private readonly taskId: string | undefined;
  private readonly onPaused: ((error: BotPausedError) => Promise<void>) | undefined;

  constructor(options: LiveApiClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.caller = options.caller;
    this.taskId = options.taskId;
    this.onPaused = options.onPaused;
  }

  private headers(hasJsonBody: boolean): Record<string, string> {
    const out: Record<string, string> = {};
    if (hasJsonBody) {
      out["content-type"] = "application/json";
    }
    if (this.caller) {
      out["x-holtburger-agent-caller"] = this.caller;
    }
    if (this.taskId) {
      out["x-holtburger-agent-task-id"] = this.taskId;
    }
    return out;
  }

  private async requestJson<T>(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const init: RequestInit = {
      method,
      headers: this.headers(body !== undefined),
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }
    if (signal !== undefined) {
      init.signal = signal;
    }

    const res = await fetch(`${this.baseUrl}${path}`, init);
    const text = await res.text();
    let parsed: unknown = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!res.ok) {
      if (res.status === 423 && isBotPausedPayload(parsed)) {
        const pausedErr = new BotPausedError(parsed.reasons, parsed.message);
        if (this.onPaused) {
          await this.onPaused(pausedErr);
        }
        throw pausedErr;
      }
      if (isApiError(parsed)) {
        if (parsed.code === "automation_paused") {
          const pausedErr = new BotPausedError(["client-paused"], parsed.message);
          if (this.onPaused) {
            await this.onPaused(pausedErr);
          }
          throw pausedErr;
        }
        throw new LiveApiError(res.status, parsed.code, parsed.message, parsed);
      }
      throw new LiveApiError(
        res.status,
        "http_error",
        `HTTP ${res.status} on ${method} ${path}: ${typeof parsed === "string" ? parsed : res.statusText}`,
        parsed,
      );
    }

    return parsed as T;
  }

  // --- Read snapshots ---

  getInfo(signal?: AbortSignal): Promise<LiveApiSchemas["ApiInfo"]> {
    return this.requestJson("GET", "/v1/info", undefined, signal);
  }

  getSelf(signal?: AbortSignal): Promise<LiveApiSchemas["SelfView"]> {
    return this.requestJson("GET", "/v1/self", undefined, signal);
  }

  getSelfSheet(signal?: AbortSignal): Promise<LiveApiSchemas["CharacterSheetView"]> {
    return this.requestJson("GET", "/v1/self/sheet", undefined, signal);
  }

  getEnchantments(signal?: AbortSignal): Promise<LiveApiSchemas["ResolvedEnchantments"]> {
    return this.requestJson("GET", "/v1/self/enchantments", undefined, signal);
  }

  getComponentTargets(signal?: AbortSignal): Promise<LiveApiSchemas["ComponentTargets"]> {
    return this.requestJson("GET", "/v1/self/component-targets", undefined, signal);
  }

  getDeathLocations(signal?: AbortSignal): Promise<LiveApiSchemas["DeathLocationsView"]> {
    return this.requestJson("GET", "/v1/self/death-locations", undefined, signal);
  }

  getEntities(
    query?: EntitiesQuery,
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["EntitySummary"][]> {
    return this.requestJson(
      "GET",
      `/v1/entities${buildQueryString(query as Record<string, string | number | boolean | null | undefined>)}`,
      undefined,
      signal,
    );
  }

  getEntityDetail(
    guid: number,
    options?: { properties?: boolean },
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["EntityDetail"]> {
    const qs = options?.properties ? "?properties=true" : "";
    return this.requestJson("GET", `/v1/entities/${guid >>> 0}${qs}`, undefined, signal);
  }

  /**
   * Silently appraise `guid` (`factsOnly: true`, awaiting settlement) and fetch full
   * `WorldObject` properties (`?properties=true`). Returns `null` if the entity lookup fails.
   */
  async appraiseEntityProperties(
    guid: number,
    signal?: AbortSignal,
    options?: { includeInspection?: boolean },
  ): Promise<LiveApiSchemas["EntityDetail"] | null> {
    const normGuid = guid >>> 0;
    await this.command(
      {
        kind: "request-appraisal",
        guid: normGuid,
        factsOnly: !(options?.includeInspection === true),
      },
      { until: "settled", timeoutMs: 3_000 },
      signal,
    ).catch(() => null);
    return this.getEntityDetail(normGuid, { properties: true }, signal).catch(() => null);
  }

  getHudBars(signal?: AbortSignal): Promise<LiveApiSchemas["HudBarsView"]> {
    return this.requestJson("GET", "/v1/hud/bars", undefined, signal);
  }

  getHudMarkers(signal?: AbortSignal): Promise<LiveApiSchemas["HudMarkersView"]> {
    return this.requestJson("GET", "/v1/hud/markers", undefined, signal);
  }

  getInventory(signal?: AbortSignal): Promise<LiveApiSchemas["InventoryView"]> {
    return this.requestJson("GET", "/v1/inventory", undefined, signal);
  }

  getEquipment(signal?: AbortSignal): Promise<LiveApiSchemas["EquipmentView"]> {
    return this.requestJson("GET", "/v1/equipment", undefined, signal);
  }

  getCombat(signal?: AbortSignal): Promise<LiveApiSchemas["CombatView"]> {
    return this.requestJson("GET", "/v1/combat", undefined, signal);
  }

  getSocial(signal?: AbortSignal): Promise<LiveApiSchemas["SocialView"]> {
    return this.requestJson("GET", "/v1/social", undefined, signal);
  }

  getSelection(signal?: AbortSignal): Promise<LiveApiSchemas["SelectionView"]> {
    return this.requestJson("GET", "/v1/selection", undefined, signal);
  }

  getVendor(signal?: AbortSignal): Promise<LiveApiSchemas["VendorView"]> {
    return this.requestJson("GET", "/v1/vendor", undefined, signal);
  }

  getWorldCells(
    query?: WorldCellsQuery,
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["WorldCellsView"]> {
    return this.requestJson(
      "GET",
      `/v1/world/cells${buildQueryString(query as Record<string, string | number | boolean | null | undefined>)}`,
      undefined,
      signal,
    );
  }

  /** Capture a HUD-free 3D viewport screenshot and frame-atomic camera projection (`GET /v1/screenshot`, h3d only). */
  async getScreenshot(query?: ScreenshotQuery, signal?: AbortSignal): Promise<ScreenshotResult> {
    const view = await this.requestJson<LiveApiSchemas["ScreenshotView"]>(
      "GET",
      `/v1/screenshot${buildQueryString(query as Record<string, string | number | boolean | null | undefined>)}`,
      undefined,
      signal,
    );
    const bytes = new Uint8Array(Buffer.from(view.dataBase64, "base64"));
    return {
      bytes,
      contentType: view.contentType,
      camera: view.camera ?? null,
    };
  }

  getEvents(query?: EventsQuery, signal?: AbortSignal): Promise<LiveApiSchemas["EventsPage"]> {
    return this.requestJson(
      "GET",
      `/v1/events${buildQueryString(query as Record<string, string | number | boolean | null | undefined>)}`,
      undefined,
      signal,
    );
  }

  getSpells(
    query?: SpellsQuery,
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["SpellDefinitionView"][]> {
    return this.requestJson(
      "GET",
      `/v1/content/spells${buildQueryString(query as Record<string, string | number | boolean | null | undefined>)}`,
      undefined,
      signal,
    );
  }

  getSpellComponents(
    query?: SpellComponentsQuery,
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["SpellComponentView"][]> {
    return this.requestJson(
      "GET",
      `/v1/content/spell-components${buildQueryString(query as Record<string, string | number | boolean | null | undefined>)}`,
      undefined,
      signal,
    );
  }

  // --- Previews (pure, non-mutating) ---

  preview(
    request: LiveApiSchemas["ApiPreviewRequest"],
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["ApiPreviewResponse"]> {
    return this.requestJson("POST", "/v1/preview", request, signal);
  }

  // --- Commands ---

  command(
    command: LiveApiSchemas["ApiCommand"],
    wait: Partial<LiveApiSchemas["WaitPolicy"]> = {},
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["CommandResponse"]> {
    const timeoutMs = wait.timeoutMs ?? DEFAULT_WAIT.timeoutMs;
    const payload: LiveApiSchemas["CommandRequest"] = {
      command,
      wait: {
        until: wait.until ?? DEFAULT_WAIT.until,
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      },
    };
    return this.requestJson("POST", "/v1/command", payload, signal);
  }

  // --- Convenience HUD & Chat helpers ---

  uiPrint(
    message: string,
    style: LiveApiSchemas["UiPrintStyle"] = "system",
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["CommandResponse"]> {
    return this.command(
      { kind: "ui-print", message: formatUiPrintMessage(message), style },
      { until: "accepted" },
      signal,
    );
  }

  hudToast(
    message: string,
    level: LiveApiSchemas["HudToastLevel"] = "info",
    cue?: LiveApiSchemas["HudAudioCue"],
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["CommandResponse"]> {
    const cmd: LiveApiSchemas["ApiCommand"] =
      cue !== undefined
        ? { kind: "hud-toast", message, level, cue }
        : { kind: "hud-toast", message, level };
    return this.command(cmd, { until: "accepted" }, signal);
  }

  hudSetStatus(
    content: string | null,
    title?: string | null,
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["CommandResponse"]> {
    const cmd: LiveApiSchemas["ApiCommand"] =
      title !== undefined
        ? { kind: "hud-set-status", content, title }
        : { kind: "hud-set-status", content };
    return this.command(cmd, { until: "accepted" }, signal);
  }

  hudUpsertMarkers(
    markers: LiveApiSchemas["HudMarkerSpec"][],
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["CommandResponse"]> {
    const sanitized = markers.map((marker) =>
      marker.geometry.shape === "entity" && typeof marker.geometry.label === "string"
        ? {
            ...marker,
            geometry: {
              ...marker.geometry,
              label: sanitizeHudMarkerLabel(marker.geometry.label),
            },
          }
        : marker,
    );
    return this.command(
      { kind: "hud-upsert-markers", markers: sanitized },
      { until: "accepted" },
      signal,
    );
  }

  hudClearMarkers(
    namespace: string | null = null,
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["CommandResponse"]> {
    return this.command({ kind: "hud-clear-markers", namespace }, { until: "accepted" }, signal);
  }

  hudSetWaypoint(
    waypoint: LiveApiSchemas["HudWaypointInput"] | null,
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["CommandResponse"]> {
    return this.command({ kind: "hud-set-waypoint", waypoint }, { until: "accepted" }, signal);
  }

  hudPlayCue(
    cue: LiveApiSchemas["HudAudioCue"],
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["CommandResponse"]> {
    return this.command({ kind: "hud-play-cue", cue }, { until: "accepted" }, signal);
  }

  chat(
    action: LiveApiSchemas["ChatCommandSpec"],
    signal?: AbortSignal,
  ): Promise<LiveApiSchemas["CommandResponse"]> {
    return this.command({ kind: "chat", action }, { until: "accepted" }, signal);
  }

  /**
   * Sends a server chat command over local `Talk` using the server's `@` prefix.
   * Accepts `/cmd ...`, `@cmd ...`, or bare `cmd ...` (normalized by Holtburger).
   */
  serverCommand(command: string, signal?: AbortSignal): Promise<LiveApiSchemas["CommandResponse"]> {
    return this.chat({ kind: "server-command", command }, signal);
  }
}
