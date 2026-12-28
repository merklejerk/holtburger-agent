import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  filterChatMessages,
  isDaemonStale,
  isSafeWorldUseTarget,
  MAX_SAFE_CROSS_CELL_USE_DISTANCE_M,
  MAX_SAFE_RAW_WORLD_USE_DISTANCE_M,
  parseFlags,
  readChatMessages,
  validateCmdFlags,
} from "../src/cli/index.js";
import { MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M } from "../src/sdk/nav.js";
import { makeWorldPos } from "./helpers.js";

describe("CLI parseFlags", () => {
  it("does not swallow positional messages after declared boolean flags", () => {
    const res = parseFlags(["--fellowship", "Omw to dungeon!"], new Set(["local", "fellowship"]));
    expect(res.flags).toEqual({ fellowship: true });
    expect(res.positional).toEqual(["Omw to dungeon!"]);
  });

  it("supports boolean flags before value flags and --flag=value syntax", () => {
    const res = parseFlags(
      ["--multiplayer", "--port", "36539", "--url=http://127.0.0.1:36539"],
      new Set(["multiplayer", "mp"]),
    );
    expect(res.flags).toEqual({
      multiplayer: true,
      port: "36539",
      url: "http://127.0.0.1:36539",
    });
    expect(res.positional).toEqual([]);
  });

  it("stops flag parsing after -- separator", () => {
    const res = parseFlags(["--local", "--", "--not-a-flag"], new Set(["local"]));
    expect(res.flags).toEqual({ local: true });
    expect(res.positional).toEqual(["--not-a-flag"]);
  });
});

describe("CLI filterChatMessages", () => {
  it("filters chat, tells, speaker, channel, and returns the most recent tail", () => {
    const envelopes = [
      {
        seq: 1,
        timestampMs: 1000,
        topic: "chat" as const,
        event: {
          kind: "chat" as const,
          channel: "local",
          speaker: { kind: "non-player" as const, name: "Town Crier" },
          message: "Welcome to Holtburg!",
        },
      },
      {
        seq: 2,
        timestampMs: 2000,
        topic: "chat" as const,
        event: {
          kind: "tell" as const,
          speaker: { kind: "player" as const, name: "HoltBuffs" },
          message: "Queue #1: whisper b7, arch, mage, or melee.",
        },
      },
      {
        seq: 3,
        timestampMs: 3000,
        topic: "chat" as const,
        event: {
          kind: "channel-message" as const,
          channel: "fellowship" as const,
          speaker: { kind: "player" as const, name: "Buddy" },
          message: "omw",
        },
      },
      {
        seq: 4,
        timestampMs: 4000,
        topic: "chat" as const,
        event: {
          kind: "tell" as const,
          speaker: { kind: "player" as const, name: "HoltBuffs" },
          message: "Buffs complete!",
        },
      },
    ];

    expect(filterChatMessages(envelopes, { tellsOnly: true, from: "holtbuffs" })).toEqual([
      {
        seq: 2,
        ts: 2000,
        kind: "tell",
        channel: "tell",
        speaker: "HoltBuffs",
        message: "Queue #1: whisper b7, arch, mage, or melee.",
      },
      {
        seq: 4,
        ts: 4000,
        kind: "tell",
        channel: "tell",
        speaker: "HoltBuffs",
        message: "Buffs complete!",
      },
    ]);
    expect(filterChatMessages(envelopes, { tellsOnly: true, limit: 1 })).toHaveLength(1);
    expect(filterChatMessages(envelopes, { tellsOnly: true, limit: 1 })[0]?.seq).toBe(4);
    expect(filterChatMessages(envelopes, { channel: "fellowship" })[0]?.speaker).toBe("Buddy");
  });

  it("readChatMessages keeps polling past non-matching chat noise when --since and --wait are set", async () => {
    const getEvents = vi
      .fn()
      // Initial drain after cursor 100: only a magic buff line (not a tell).
      .mockResolvedValueOnce({
        nextSeq: 101,
        events: [
          {
            seq: 101,
            timestampMs: 1000,
            topic: "chat",
            event: {
              kind: "chat",
              channel: "magic",
              speaker: null,
              message: "HoltBuffs casts Strength Other VII on you.",
            },
          },
        ],
      })
      // First long-poll: still magic buff chatter.
      .mockResolvedValueOnce({
        nextSeq: 102,
        events: [
          {
            seq: 102,
            timestampMs: 2000,
            topic: "chat",
            event: {
              kind: "chat",
              channel: "magic",
              speaker: null,
              message: "HoltBuffs casts Coordination Other VII on you.",
            },
          },
        ],
      })
      // Second long-poll: the actual completion tell arrives!
      .mockResolvedValueOnce({
        nextSeq: 103,
        events: [
          {
            seq: 103,
            timestampMs: 3000,
            topic: "chat",
            event: {
              kind: "tell",
              speaker: { kind: "player", name: "HoltBuffs" },
              message: "Buffs complete!",
            },
          },
        ],
      });

    const res = await readChatMessages(getEvents, {
      tellsOnly: true,
      from: "holtbuffs",
      since: 100,
      waitMs: 5_000,
    });
    expect(getEvents).toHaveBeenCalledTimes(3);
    expect(res.nextSeq).toBe(103);
    expect(res.count).toBe(1);
    expect(res.messages[0]?.message).toBe("Buffs complete!");
  });
});

describe("CLI isSafeWorldUseTarget", () => {
  it("allows same-building indoor vendor use-entity across deep shop counters", () => {
    const vendor = {
      category: "vendor" as const,
      isVendor: true,
      position: makeWorldPos(0xa9b40141, 139.2, 18.3, 94.0),
    };
    expect(
      isSafeWorldUseTarget(
        "use-entity",
        0xa9b40143,
        vendor,
        MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M - 0.5,
      ),
    ).toBe(true);
    // Reject when standing outdoors trying to reach an indoor vendor without verified window LoS, or beyond counter range.
    expect(isSafeWorldUseTarget("use-entity", 0xa9b40029, vendor, 3.0)).toBe(false);
    // Allow when torso-height LoS across an open exterior service window has been verified.
    expect(isSafeWorldUseTarget("use-entity", 0xa9b40029, vendor, 3.0, true)).toBe(true);
    expect(
      isSafeWorldUseTarget(
        "use-entity",
        0xa9b40029,
        vendor,
        MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M + 0.5,
        true,
      ),
    ).toBe(false);
    expect(
      isSafeWorldUseTarget(
        "use-entity",
        0xa9b40143,
        vendor,
        MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M + 0.5,
      ),
    ).toBe(false);
    // Reject cross-landblock indoor vendor.
    expect(isSafeWorldUseTarget("use-entity", 0xa9b50143, vendor, 4.0)).toBe(false);
  });

  it("still guards non-vendor cross-cell indoor targets and distant outdoor targets", () => {
    const npc = {
      category: "npc" as const,
      isVendor: false,
      position: makeWorldPos(0xa9b40141, 139.2, 18.3, 94.0),
    };
    expect(
      isSafeWorldUseTarget("use-entity", 0xa9b40143, npc, MAX_SAFE_CROSS_CELL_USE_DISTANCE_M + 0.5),
    ).toBe(false);
    expect(
      isSafeWorldUseTarget("use-entity", 0xa9b40143, npc, MAX_SAFE_CROSS_CELL_USE_DISTANCE_M - 0.5),
    ).toBe(true);

    const outdoorTarget = {
      category: "npc" as const,
      isVendor: false,
      position: makeWorldPos(0xa9b40029, 130, 20, 94),
    };
    expect(
      isSafeWorldUseTarget(
        "use-entity",
        0xa9b40029,
        outdoorTarget,
        MAX_SAFE_RAW_WORLD_USE_DISTANCE_M + 0.5,
      ),
    ).toBe(false);
  });
});

describe("CLI isDaemonStale", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags daemons older than daemon/protocol/runtime sources and clears fresh daemons", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holtburger-agent-cli-"));
    tempDirs.push(dir);
    const daemonDir = path.join(dir, "src", "daemon");
    fs.mkdirSync(daemonDir, { recursive: true });
    const supFile = path.join(daemonDir, "supervisor.ts");
    fs.writeFileSync(supFile, "export {};\n");
    const mtimeMs = fs.statSync(supFile).mtimeMs;

    expect(isDaemonStale(dir, mtimeMs - 5_000)).toBe(true);
    expect(isDaemonStale(dir, mtimeMs + 5_000)).toBe(false);
  });

  it("rejects unknown flags passed to ./bot cmd while accepting supported flags", () => {
    expect(() => validateCmdFlags({ settled: true, timeout: "5000", force: true })).not.toThrow();
    expect(() => validateCmdFlags({ version: true })).toThrow(
      /Unknown flag\(s\) for \.\/bot cmd: --version/,
    );
  });
});
