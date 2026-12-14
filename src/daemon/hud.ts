import type { ActiveTaskSummary, BotMode, LiveApiSchemas, PauseReason } from "../protocol/types.js";
import type { LiveApiClient } from "../sdk/client.js";

/** Live Brain thinking context mirrored onto the HUD status panel. */
export interface HudThinkingState {
  message: string;
  startedAt: number;
}

/** Brain-pinned quest/goal outline kept visible above live task progress. */
export interface HudPinnedStatus {
  title: string | null;
  content: string;
}

interface HudSnapshot {
  mode: BotMode;
  pauseReasons: PauseReason[];
  multiplayer: boolean;
  activeTask: ActiveTaskSummary | null;
  thinking?: HudThinkingState | null;
  pinned?: HudPinnedStatus | null;
}

function formatThinkingHeader(startedAt: number, nowMs: number): string {
  const elapsedSec = nowMs > startedAt ? Math.floor((nowMs - startedAt) / 1_000) : 0;
  return elapsedSec >= 5 ? `**Thinking...** (${elapsedSec}s)` : "**Thinking...**";
}

/**
 * Formats the persistent `hud-set-status` markdown panel so the player always sees truthful bot state.
 */
export function formatHudStatus(
  state: HudSnapshot,
  nowMs = Date.now(),
): { title: string; content: string } {
  const baseTitle = state.pinned?.title?.trim() || "holtburger-agent";
  const title = state.multiplayer ? `${baseTitle} [MP]` : baseTitle;
  const lines: string[] = [];

  if (state.pinned?.content.trim()) {
    lines.push(state.pinned.content.trim());
    lines.push("---");
  }

  if (state.mode === "paused") {
    const reasons = state.pauseReasons.join(", ") || "paused";
    lines.push(`**PAUSED** (${reasons})`);
    if (state.activeTask) {
      lines.push(`Task suspended: **${state.activeTask.name}**`);
    }
    const needsResumeCmd =
      state.pauseReasons.includes("user-takeover") || state.pauseReasons.includes("user-command");
    const needsClientUnpause = state.pauseReasons.includes("client-paused");
    if (needsResumeCmd && needsClientUnpause) {
      lines.push("Unpause automation in client and run `/bot resume` (or `/bot stop`)");
    } else if (needsResumeCmd) {
      lines.push("Use `/bot resume` or `/bot stop`");
    } else {
      lines.push("Unpause automation in client to resume");
    }
  } else if (state.mode === "running" && state.activeTask) {
    lines.push(`**Running:** ${state.activeTask.name}`);
    if (state.activeTask.progressLines.length > 0) {
      lines.push(...state.activeTask.progressLines.slice(0, 6));
    }
    if (state.thinking) {
      lines.push(formatThinkingHeader(state.thinking.startedAt, nowMs));
      lines.push(`> ${state.thinking.message.slice(0, 96)}`);
    }
    lines.push("*`/bot pause` | `/bot stop`*");
  } else if (state.thinking) {
    lines.push(formatThinkingHeader(state.thinking.startedAt, nowMs));
    lines.push(`> ${state.thinking.message.slice(0, 96)}`);
  } else {
    lines.push("**Standby** — Ready");
    lines.push(
      state.multiplayer
        ? "Listening: `/bot ...` + fellowship `bot, ...`"
        : "Listening: `/bot <request>`",
    );
  }

  return { title, content: lines.join("\n") };
}

/**
 * Best-effort HUD & local-chat feedback wrapper. Never throws on missing `h3d.hud` capability.
 */
export class HudController {
  private readonly client: LiveApiClient;
  private hasHudCapability = true;
  private pinned: HudPinnedStatus | null = null;

  constructor(client: LiveApiClient) {
    this.client = client;
  }

  setCapabilities(capabilities: string[]): void {
    this.hasHudCapability = capabilities.includes("h3d.hud");
  }

  setPinnedStatus(content: string | null, title: string | null = null): void {
    const trimmed = content?.trim() ?? "";
    this.pinned = trimmed ? { title: title?.trim() || null, content: trimmed } : null;
  }

  async syncStatus(state: HudSnapshot): Promise<void> {
    if (!this.hasHudCapability) {
      return;
    }
    const { title, content } = formatHudStatus({ ...state, pinned: state.pinned ?? this.pinned });
    try {
      await this.client.hudSetStatus(content, title);
    } catch {
      // HUD feedback is best-effort; never disrupt daemon control loop.
    }
  }

  async clearStatus(): Promise<void> {
    if (!this.hasHudCapability) {
      return;
    }
    try {
      await this.client.hudSetStatus(null, null);
    } catch {
      // Best-effort teardown.
    }
  }

  async toast(
    message: string,
    level: LiveApiSchemas["HudToastLevel"] = "info",
    cue?: LiveApiSchemas["HudAudioCue"],
  ): Promise<void> {
    if (!this.hasHudCapability) {
      return;
    }
    try {
      await this.client.hudToast(message, level, cue);
    } catch {
      // Best-effort.
    }
  }

  async playCue(cue: LiveApiSchemas["HudAudioCue"]): Promise<void> {
    if (!this.hasHudCapability) {
      return;
    }
    try {
      await this.client.hudPlayCue(cue);
    } catch {
      // Best-effort.
    }
  }

  async clearMarkers(namespace: string | null = null): Promise<void> {
    if (!this.hasHudCapability) {
      return;
    }
    try {
      await this.client.hudClearMarkers(namespace);
    } catch {
      // Best-effort.
    }
  }

  async printLocal(
    message: string,
    style: LiveApiSchemas["UiPrintStyle"] = "system",
  ): Promise<void> {
    try {
      await this.client.uiPrint(message, style);
    } catch {
      // Best-effort.
    }
  }
}
