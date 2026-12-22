import type { LiveApiClient } from "../sdk/client.js";
import { hasSameFloorHostile } from "../sdk/combat.js";
import type { LiveApiBridge } from "./live-api-bridge.js";

/** Minimum interval (ms) between automatic stream-mode soul emotes. */
export const STREAM_EMOTE_COOLDOWN_MS = 35_000;

/** Minimum health fraction required before firing any automatic stream emote. */
export const STREAM_EMOTE_MIN_HP_FRACTION = 0.75;

/** Radius (meters) that must be free of living same-floor hostiles before firing a stream emote. */
export const STREAM_EMOTE_SAFE_RADIUS_M = 25;

/** Mood categories mapped strictly to ACE-verified soul-emote tokens. */
export type StreamEmoteMood = "thinking" | "celebrate" | "mistake";

/**
 * Curated ACE-verified soul-emote pools:
 * - `celebrate` and `mistake` use one-shots only (auto-complete cleanly).
 * - `thinking` rotates across varied idle poses/gestures strictly during safe standby lulls.
 */
export const STREAM_EMOTE_POOLS: Record<StreamEmoteMood, readonly string[]> = {
  thinking: ["scratch head", "bow", "atoyot", "drudgedance", "snow angel"],
  celebrate: ["cheer", "ymca", "wave"],
  mistake: ["smack your head"],
};

/** Decide whether a completed task represents a stream-worthy celebration milestone. */
export function shouldCelebrateTaskCompletion(
  taskName: string,
  data?: Record<string, unknown>,
): boolean {
  if (taskName === "combat") {
    return Number(data?.kills ?? 0) >= 3;
  }
  if (taskName === "loot") {
    const hasRare = Array.isArray(data?.raresLooted) && data.raresLooted.length > 0;
    return hasRare || Number(data?.corpsesLooted ?? 0) >= 3;
  }
  if (taskName === "craft") {
    return Number(data?.crafted ?? data?.salvaged ?? 0) > 0;
  }
  return false;
}

export interface StreamEmoteControllerDeps {
  client: Pick<LiveApiClient, "getSelf" | "getCombat" | "getEntities" | "command">;
  getBridge: () => Pick<LiveApiBridge, "info" | "self"> | null;
  isStreamModeEnabled: () => boolean;
  isIdle: () => boolean;
  now?: () => number;
}

export interface StreamEmoteController {
  /** Attempt to fire a verified soul emote for `mood`; fails closed whenever combat/hazard risk exists. */
  trigger(mood: StreamEmoteMood): Promise<string | null>;
  /** Trigger a celebration emote if the finished task is a notable milestone and the character is safe. */
  onTaskCompleted(taskName: string, data?: Record<string, unknown>): Promise<string | null>;
  /** Trigger a mistake/facepalm emote after a non-holding escalation/failure if the character is safe. */
  onTaskStruggle(taskName: string, kind: "escalated" | "failed"): Promise<string | null>;
}

/**
 * Centralized, fail-closed stream emote controller.
 * Never forces a combat-mode switch and suppresses all emotes unless the character is idle in
 * peace mode, grounded, healthy (`>= 75%` HP), not busy, and clear of same-floor hostiles (`25m`).
 */
export function createStreamEmoteController(
  deps: StreamEmoteControllerDeps,
): StreamEmoteController {
  const now = deps.now ?? (() => Date.now());
  let lastEmoteAt = 0;
  const moodCursors: Record<StreamEmoteMood, number> = {
    thinking: 0,
    celebrate: 0,
    mistake: 0,
  };

  const trigger = async (mood: StreamEmoteMood): Promise<string | null> => {
    if (!deps.isStreamModeEnabled()) return null;
    if (!deps.isIdle()) return null;

    const ts = now();
    if (lastEmoteAt > 0 && ts - lastEmoteAt < STREAM_EMOTE_COOLDOWN_MS) {
      return null;
    }

    const bridge = deps.getBridge();
    if (bridge?.info?.lifecycle !== "in-world" || bridge.self?.combatMode !== "peace") {
      return null;
    }

    // Fresh live safety verification (fail closed on any read error so we never lock animation near danger).
    const [self, combat, monsters] = await Promise.all([
      deps.client.getSelf().catch(() => null),
      deps.client.getCombat().catch(() => null),
      deps.client
        .getEntities({
          category: "monster",
          maxDistance: STREAM_EMOTE_SAFE_RADIUS_M,
          limit: 16,
          worldOnly: true,
        })
        .catch(() => null),
    ]);

    if (!self || !combat || !monsters) return null;
    if (!deps.isIdle()) return null;
    if (self.combatMode !== "peace") return null;
    if (self.busy !== null && self.busy !== undefined) return null;
    if (self.airborne) return null;
    if (self.healthMax <= 0 || self.health / self.healthMax < STREAM_EMOTE_MIN_HP_FRACTION) {
      return null;
    }
    if ((combat.recentAttackers?.length ?? 0) > 0 || combat.state !== "idle") {
      return null;
    }
    const selfZ = self.position?.coords.z ?? 0;
    if (hasSameFloorHostile(monsters, selfZ)) {
      return null;
    }

    const pool = STREAM_EMOTE_POOLS[mood];
    const token = pool[moodCursors[mood] % pool.length] ?? "wave";
    moodCursors[mood] += 1;
    lastEmoteAt = now();

    await deps.client
      .command({ kind: "chat", action: { kind: "soul-emote", token } }, { until: "accepted" })
      .catch(() => {});
    return token;
  };

  return {
    trigger,
    async onTaskCompleted(taskName, data) {
      if (!shouldCelebrateTaskCompletion(taskName, data)) return null;
      return trigger("celebrate");
    },
    async onTaskStruggle(_taskName, _kind) {
      return trigger("mistake");
    },
  };
}
