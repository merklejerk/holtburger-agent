import { describe, expect, it, vi } from "vitest";
import type { LiveApiBridge } from "../src/daemon/live-api-bridge.js";
import {
  createStreamEmoteController,
  STREAM_EMOTE_COOLDOWN_MS,
  STREAM_EMOTE_MIN_HP_FRACTION,
  STREAM_EMOTE_POOLS,
} from "../src/daemon/stream-emotes.js";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { makeEntity, makeWorldPos } from "./helpers.js";

function createTestHarness(overrides?: {
  streamMode?: boolean;
  idle?: boolean;
  lifecycle?: string;
  combatMode?: LiveApiSchemas["SelfView"]["combatMode"];
  health?: number;
  healthMax?: number;
  busy?: LiveApiSchemas["SelfView"]["busy"];
  airborne?: boolean;
  combatState?: string;
  recentAttackers?: number[];
  monsters?: LiveApiSchemas["EntitySummary"][];
  failEntities?: boolean;
}) {
  let clock = 1_000_000;
  let idle = overrides?.idle ?? true;
  const sentTokens: string[] = [];

  const selfPos = makeWorldPos(0xe632000a, 40, 26, 28);
  const combatMode = overrides?.combatMode ?? "peace";

  const client = {
    getSelf: vi.fn(
      async () =>
        ({
          guid: 1,
          name: "+Lucia",
          combatMode,
          health: overrides?.health ?? 200,
          healthMax: overrides?.healthMax ?? 200,
          stamina: 300,
          staminaMax: 300,
          mana: 300,
          manaMax: 300,
          busy: overrides?.busy ?? null,
          airborne: overrides?.airborne ?? false,
          position: selfPos,
        }) as unknown as LiveApiSchemas["SelfView"],
    ),
    getCombat: vi.fn(
      async () =>
        ({
          combatMode,
          state: overrides?.combatState ?? "idle",
          recentAttackers: overrides?.recentAttackers ?? [],
        }) as unknown as LiveApiSchemas["CombatView"],
    ),
    getEntities: vi.fn(async () => {
      if (overrides?.failEntities) {
        throw new Error("API unavailable");
      }
      return overrides?.monsters ?? [];
    }),
    command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "chat" && cmd.action.kind === "soul-emote") {
        sentTokens.push(cmd.action.token);
      }
      return {
        accepted: true,
        correlationId: null,
        settled: false,
        timedOut: false,
        latestEventSeq: 1,
      };
    }),
  };

  const controller = createStreamEmoteController({
    client,
    getBridge: () => ({
      info: { lifecycle: overrides?.lifecycle ?? "in-world" } as NonNullable<LiveApiBridge["info"]>,
      self: { combatMode } as LiveApiSchemas["SelfView"],
    }),
    isStreamModeEnabled: () => overrides?.streamMode ?? true,
    isIdle: () => idle,
    now: () => clock,
  });

  return {
    controller,
    sentTokens,
    advanceMs: (ms: number) => {
      clock += ms;
    },
    setIdle: (v: boolean) => {
      idle = v;
    },
  };
}

describe("stream-emotes safety & mood pools", () => {
  it("never fires emotes in combat stance, with nearby hostiles, with attackers, low HP, busy, airborne, or when API fails", async () => {
    const hostile = makeEntity({
      guid: 99,
      name: "Olthoi Soldier",
      category: "monster",
      isHostile: true,
      isDead: false,
      position: makeWorldPos(0xe632000a, 45, 26, 28),
      distanceToSelf: 5,
    });

    const cases = [
      createTestHarness({ streamMode: false }),
      createTestHarness({ idle: false }),
      createTestHarness({ lifecycle: "portal-space" }),
      createTestHarness({ combatMode: "missile" }),
      createTestHarness({ combatMode: "magic" }),
      createTestHarness({ combatState: "attacking" }),
      createTestHarness({ recentAttackers: [99] }),
      createTestHarness({ monsters: [hostile] }),
      createTestHarness({
        health: Math.floor(200 * STREAM_EMOTE_MIN_HP_FRACTION) - 5,
        healthMax: 200,
      }),
      createTestHarness({ busy: "spell-cast" as LiveApiSchemas["SelfView"]["busy"] }),
      createTestHarness({ airborne: true }),
      createTestHarness({ failEntities: true }),
    ];

    for (const c of cases) {
      expect(await c.controller.trigger("celebrate")).toBeNull();
      expect(await c.controller.trigger("thinking")).toBeNull();
      expect(await c.controller.trigger("mistake")).toBeNull();
      expect(c.sentTokens).toEqual([]);
    }
  });

  it("rotates verified mood pools and enforces global cooldown when safely idle in peace", async () => {
    const h = createTestHarness();

    const first = await h.controller.trigger("thinking");
    expect(first).toBe(STREAM_EMOTE_POOLS.thinking[0]);

    // Blocked within cooldown window.
    h.advanceMs(STREAM_EMOTE_COOLDOWN_MS - 1_000);
    expect(await h.controller.trigger("celebrate")).toBeNull();

    // Allowed once cooldown elapses; advances thinking pool on next thinking trigger.
    h.advanceMs(1_500);
    const second = await h.controller.onTaskCompleted("loot", { raresLooted: ["Rare Gem"] });
    expect(second).toBe(STREAM_EMOTE_POOLS.celebrate[0]);

    h.advanceMs(STREAM_EMOTE_COOLDOWN_MS + 100);
    const third = await h.controller.onTaskStruggle("travel", "escalated");
    expect(third).toBe(STREAM_EMOTE_POOLS.mistake[0]);

    h.advanceMs(STREAM_EMOTE_COOLDOWN_MS + 100);
    const fourth = await h.controller.trigger("thinking");
    expect(fourth).toBe(STREAM_EMOTE_POOLS.thinking[1]);

    expect(h.sentTokens).toEqual([
      STREAM_EMOTE_POOLS.thinking[0],
      STREAM_EMOTE_POOLS.celebrate[0],
      STREAM_EMOTE_POOLS.mistake[0],
      STREAM_EMOTE_POOLS.thinking[1],
    ]);
  });
});
