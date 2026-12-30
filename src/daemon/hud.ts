import type { ActiveTaskSummary, BotMode, LiveApiSchemas, PauseReason } from "../protocol/types.js";
import type { LiveApiClient } from "../sdk/client.js";
import { upsertWorldMarkers } from "../sdk/hud-overlay.js";
import { formatHexId, isIndoorLandblock, landblockBlock } from "../sdk/spatial.js";
import type { StrategyDocument } from "../sdk/strategy.js";

/** Maximum characters per single-line Long/Short goal entry on the HUD panel. */
export const HUD_GOAL_MAX_LEN = 72;
/** Maximum upcoming milestones shown as checkboxes under the Short goal. */
export const HUD_MILESTONE_MAX_ITEMS = 2;
/** Maximum characters per upcoming milestone checkbox line. */
export const HUD_MILESTONE_MAX_LEN = 64;
/** Maximum live task `progressLines` displayed under `Now`. */
export const HUD_PROGRESS_MAX_LINES = 3;
/** Maximum characters for concise Brain status text beside `Thinking...`. */
const HUD_THINKING_MAX_LEN = 80;

/** Cached sticky marker group re-applied across same-landblock portal-space transitions. */
export interface StickyMarkerSummary {
  namespace: string;
  count: number;
  landblockPrefix: string | null;
}

interface StickyMarkerGroup {
  landblockPrefix: number | null;
  markers: LiveApiSchemas["HudMarkerSpec"][];
}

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

/** Durable strategic goals mirrored from `character/strategy.json` onto the HUD panel. */
export interface HudGoalSummary {
  longTerm?: string;
  shortTerm?: string;
  upcomingMilestones: string[];
}

interface HudSnapshot {
  mode: BotMode;
  pauseReasons: PauseReason[];
  multiplayer: boolean;
  activeTask: ActiveTaskSummary | null;
  goals?: HudGoalSummary | null;
  thinking?: HudThinkingState | null;
  pinned?: HudPinnedStatus | null;
}

function singleLine(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, maxLen - 1).trimEnd()}…`;
}

/** Extract a compact HUD goal summary from a persisted `StrategyDocument`. */
export function extractHudGoals(strategy: StrategyDocument | null): HudGoalSummary | null {
  if (!strategy) return null;
  const longTerm = strategy.longTermGoal?.trim() || undefined;
  const shortTerm = strategy.activeGoal.trim() || undefined;
  const upcomingMilestones = (strategy.milestones?.upcoming ?? [])
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, HUD_MILESTONE_MAX_ITEMS);
  if (!longTerm && !shortTerm && upcomingMilestones.length === 0) return null;
  return {
    ...(longTerm ? { longTerm } : {}),
    ...(shortTerm ? { shortTerm } : {}),
    upcomingMilestones,
  };
}

function formatThinkingLine(thinking: HudThinkingState, nowMs: number): string {
  const elapsedSec =
    nowMs > thinking.startedAt ? Math.floor((nowMs - thinking.startedAt) / 1_000) : 0;
  const header = elapsedSec >= 5 ? `💭 **Thinking...** (${elapsedSec}s)` : "💭 **Thinking...**";
  const detail = singleLine(thinking.message, HUD_THINKING_MAX_LEN);
  return detail ? `${header} — ${detail}` : header;
}

/**
 * Formats the persistent `hud-set-status` markdown panel with a compact Long / Short / Now
 * goal ladder so viewers understand the plan at a glance without noisy prompt echoes.
 */
export function formatHudStatus(
  state: HudSnapshot,
  nowMs = Date.now(),
): { title: string; content: string } {
  const baseTitle = state.pinned?.title?.trim() || "holtburger-agent";
  const title = state.multiplayer ? `${baseTitle} [MP]` : baseTitle;
  const lines: string[] = [];

  const longGoal = state.goals?.longTerm
    ? singleLine(state.goals.longTerm, HUD_GOAL_MAX_LEN)
    : null;
  const shortGoal = state.goals?.shortTerm
    ? singleLine(state.goals.shortTerm, HUD_GOAL_MAX_LEN)
    : null;
  lines.push(`🎯 **Long:** ${longGoal ?? "*pending Strategist*"}`);
  lines.push(`📌 **Short:** ${shortGoal ?? "*pending Strategist*"}`);
  for (const milestone of (state.goals?.upcomingMilestones ?? []).slice(
    0,
    HUD_MILESTONE_MAX_ITEMS,
  )) {
    lines.push(`- [ ] ${singleLine(milestone, HUD_MILESTONE_MAX_LEN)}`);
  }

  if (state.pinned?.content.trim()) {
    lines.push(state.pinned.content.trim());
  }

  if (state.mode === "paused") {
    const reasons = state.pauseReasons.join(", ") || "paused";
    lines.push(`⏸️ **PAUSED** (${reasons})`);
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
    lines.push(`⚡ **Now:** ${state.activeTask.name}`);
    if (state.activeTask.progressLines.length > 0) {
      lines.push(...state.activeTask.progressLines.slice(0, HUD_PROGRESS_MAX_LINES));
    }
    if (state.thinking) {
      lines.push(formatThinkingLine(state.thinking, nowMs));
    }
  } else if (state.thinking) {
    lines.push(`⚡ **Now:** ${formatThinkingLine(state.thinking, nowMs)}`);
  } else {
    lines.push("⚡ **Now:** Standby");
  }

  return { title, content: lines.join("\n") };
}

/**
 * Best-effort HUD & local-chat feedback wrapper. Never throws on missing `h3d.hud` capability.
 */
export class HudController {
  private readonly client: LiveApiClient;
  private hasHudCapability = true;
  private goals: HudGoalSummary | null = null;
  private pinned: HudPinnedStatus | null = null;
  private readonly stickyMarkers = new Map<string, StickyMarkerGroup>();

  constructor(client: LiveApiClient) {
    this.client = client;
  }

  setCapabilities(capabilities: string[]): void {
    this.hasHudCapability = capabilities.includes("h3d.hud");
  }

  setGoals(goals: HudGoalSummary | null): void {
    this.goals = goals;
  }

  setPinnedStatus(content: string | null, title: string | null = null): void {
    const trimmed = content?.trim() ?? "";
    this.pinned = trimmed ? { title: title?.trim() || null, content: trimmed } : null;
  }

  async syncStatus(state: HudSnapshot): Promise<void> {
    if (!this.hasHudCapability) {
      return;
    }
    const { title, content } = formatHudStatus({
      ...state,
      goals: state.goals !== undefined ? state.goals : this.goals,
      pinned: state.pinned ?? this.pinned,
    });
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
    this.clearStickyMarkers(namespace);
    if (!this.hasHudCapability) {
      return;
    }
    try {
      await this.client.hudClearMarkers(namespace);
    } catch {
      // Best-effort.
    }
  }

  /**
   * Cache a marker namespace so the daemon automatically re-upserts it after same-landblock
   * `portal-space` transitions (e.g. floor-puzzle teleport traps) and auto-evicts it on exit.
   * Passing an empty array clears the namespace.
   */
  setStickyMarkers(
    namespace: string,
    markers: readonly LiveApiSchemas["HudMarkerSpec"][],
    landblockId: number | null,
  ): void {
    if (markers.length === 0) {
      this.stickyMarkers.delete(namespace);
      return;
    }
    const landblockPrefix =
      landblockId !== null && isIndoorLandblock(landblockId) ? landblockBlock(landblockId) : null;
    const normalized = markers.map((marker) => ({ ...marker, namespace }));
    this.stickyMarkers.set(namespace, { landblockPrefix, markers: normalized });
  }

  /** Forget one sticky marker namespace (or all when `namespace === null`). */
  clearStickyMarkers(namespace: string | null = null): void {
    if (namespace === null) {
      this.stickyMarkers.clear();
      return;
    }
    this.stickyMarkers.delete(namespace);
  }

  hasStickyMarkers(): boolean {
    return this.stickyMarkers.size > 0;
  }

  getStickyMarkerSummary(): StickyMarkerSummary[] {
    return [...this.stickyMarkers.entries()].map(([namespace, group]) => ({
      namespace,
      count: group.markers.length,
      landblockPrefix: group.landblockPrefix !== null ? formatHexId(group.landblockPrefix) : null,
    }));
  }

  /**
   * Re-apply cached sticky markers that still match the current location, and evict indoor
   * groups whose dungeon landblock prefix no longer matches. When `landblockId` is `null`
   * (e.g. transient refresh failure), indoor groups are preserved rather than falsely evicted.
   */
  async syncStickyMarkersForLocation(
    landblockId: number | null,
  ): Promise<{ reappliedNamespaces: string[]; evictedNamespaces: string[] }> {
    const reappliedNamespaces: string[] = [];
    const evictedNamespaces: string[] = [];
    if (this.stickyMarkers.size === 0) {
      return { reappliedNamespaces, evictedNamespaces };
    }

    const hasKnownLocation = landblockId !== null;
    const currentIndoorPrefix =
      hasKnownLocation && isIndoorLandblock(landblockId) ? landblockBlock(landblockId) : null;

    for (const [namespace, group] of [...this.stickyMarkers.entries()]) {
      if (
        hasKnownLocation &&
        group.landblockPrefix !== null &&
        group.landblockPrefix !== currentIndoorPrefix
      ) {
        this.stickyMarkers.delete(namespace);
        evictedNamespaces.push(namespace);
        continue;
      }
      if (!this.hasHudCapability) {
        continue;
      }
      try {
        await upsertWorldMarkers(this.client, group.markers, { verify: false });
        reappliedNamespaces.push(namespace);
      } catch {
        // Best-effort HUD recovery; never disrupt daemon control loop.
      }
    }

    return { reappliedNamespaces, evictedNamespaces };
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
