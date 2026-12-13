import type { CompactSelfSummary, LiveApiSchemas } from "../protocol/types.js";
import type { LiveApiClient } from "../sdk/client.js";
import { formatHexId } from "../sdk/spatial.js";

const SUBSCRIBED_TOPICS: LiveApiSchemas["ApiEventTopic"][] = [
  "lifecycle",
  "busy",
  "confirmations",
  "errors",
  "vitals",
  "enchantments",
  "combat",
  "magic",
  "chat",
  "social",
  "movement",
  "hud",
  "automation",
];

interface LiveApiBridgeHandlers {
  onConnected: (info: LiveApiSchemas["ApiInfo"]) => void;
  onDisconnected: (reason: string) => void;
  onEvent: (envelope: LiveApiSchemas["ApiEventEnvelope"]) => void;
}

/**
 * Maintains the single persistent `WS /v1/ws` session to a Holtburger client (`h3d` or TUI),
 * tracks live metadata, and auto-reconnects with sequence replay if the client restarts.
 */
export class LiveApiBridge {
  readonly apiUrl: string;
  readonly client: LiveApiClient;
  private readonly handlers: LiveApiBridgeHandlers;

  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectDelayMs = 500;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private selfRefreshTimer: NodeJS.Timeout | null = null;
  private nextFrameId = 1;

  private _connected = false;
  private _info: LiveApiSchemas["ApiInfo"] | null = null;
  private _self: LiveApiSchemas["SelfView"] | null = null;
  private _latestEventSeq = 0;

  constructor(apiUrl: string, client: LiveApiClient, handlers: LiveApiBridgeHandlers) {
    this.apiUrl = apiUrl.replace(/\/+$/, "");
    this.client = client;
    this.handlers = handlers;
  }

  get connected(): boolean {
    return this._connected;
  }

  get info(): LiveApiSchemas["ApiInfo"] | null {
    return this._info;
  }

  get self(): LiveApiSchemas["SelfView"] | null {
    return this._self;
  }

  get latestEventSeq(): number {
    return this._latestEventSeq;
  }

  getSelfSummary(): CompactSelfSummary | null {
    if (!this._self) {
      return null;
    }
    return {
      guid: this._self.guid,
      name: this._self.name ?? this._info?.characterName ?? null,
      lifecycle: this._info?.lifecycle ?? "unknown",
      health: this._self.health,
      healthMax: this._self.healthMax,
      stamina: this._self.stamina,
      staminaMax: this._self.staminaMax,
      mana: this._self.mana,
      manaMax: this._self.manaMax,
      combatMode: this._self.combatMode,
      outdoorCoords: this._self.outdoorCoords ?? null,
      landblockId: this._self.position ? formatHexId(this._self.position.landblockId) : null,
      burden: this._self.burden ?? null,
    };
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connectOnce();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.selfRefreshTimer) {
      clearTimeout(this.selfRefreshTimer);
      this.selfRefreshTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this._connected = false;
  }

  async refreshSelf(): Promise<void> {
    if (this.selfRefreshTimer) {
      clearTimeout(this.selfRefreshTimer);
      this.selfRefreshTimer = null;
    }
    try {
      this._self = await this.client.getSelf();
      if (this._info && this._info.lifecycle !== "in-world") {
        this._info = await this.client.getInfo().catch(() => this._info);
      }
    } catch {
      // Character may be in character-selection or portal-space.
    }
  }

  private scheduleSelfRefresh(): void {
    if (this.selfRefreshTimer) {
      return;
    }
    this.selfRefreshTimer = setTimeout(() => {
      this.selfRefreshTimer = null;
      void this.refreshSelf();
    }, 250);
  }

  private wsUrl(): string {
    const url = new URL(this.apiUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.pathname = "/v1/ws";
    return url.toString();
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) {
      return;
    }

    try {
      const info = await this.client.getInfo();
      this._info = info;
      if (this._latestEventSeq === 0) {
        this._latestEventSeq = info.latestEventSeq;
      } else if (info.latestEventSeq < this._latestEventSeq) {
        // Client restarted and reset its monotonic event sequence; resync to the new session.
        this._latestEventSeq = info.latestEventSeq;
        this._self = null;
      }
      await this.refreshSelf();
    } catch {
      this.scheduleReconnect();
      return;
    }

    const ws = new WebSocket(this.wsUrl());
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.stopped || this.ws !== ws) {
        ws.close();
        return;
      }
      this._connected = true;
      this.reconnectDelayMs = 500;

      const subscribeFrame: LiveApiSchemas["WsClientFrame"] = {
        id: this.nextFrameId++,
        kind: "subscribe",
        topics: SUBSCRIBED_TOPICS,
        since: this._latestEventSeq,
        includeMotionHz: null,
      };
      ws.send(JSON.stringify(subscribeFrame));

      if (this._info) {
        this.handlers.onConnected(this._info);
      }
    });

    ws.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        return;
      }
      let frame: LiveApiSchemas["WsServerFrame"];
      try {
        frame = JSON.parse(event.data) as LiveApiSchemas["WsServerFrame"];
      } catch {
        return;
      }

      if (frame.kind === "event") {
        const envelope = frame.envelope;
        if (envelope.seq > this._latestEventSeq) {
          this._latestEventSeq = envelope.seq;
        }
        this.updateMirrorFromEvent(envelope.event);
        this.handlers.onEvent(envelope);
      }
    });

    ws.addEventListener("close", (ev) => {
      if (this.ws === ws) {
        this.ws = null;
      }
      const wasConnected = this._connected;
      this._connected = false;
      if (wasConnected) {
        this.handlers.onDisconnected(`ws closed (${ev.code})`);
      }
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });

    ws.addEventListener("error", () => {
      // Close event handles reconnect cleanly.
    });
  }

  private updateMirrorFromEvent(event: LiveApiSchemas["ApiEvent"]): void {
    switch (event.kind) {
      case "lifecycle-changed":
        if (this._info) {
          this._info = { ...this._info, lifecycle: event.lifecycle.kind };
        }
        this.scheduleSelfRefresh();
        break;
      case "automation-paused-changed":
        if (this._info) {
          this._info = { ...this._info, automationPaused: event.paused };
        }
        break;
      case "vitals-updated":
      case "combat-mode-updated":
      case "navigation-finished":
      case "jump-finished":
      case "teleport-started":
        this.scheduleSelfRefresh();
        break;
      default:
        break;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) {
      return;
    }
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 5_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectOnce();
    }, delay);
  }
}
