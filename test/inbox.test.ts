import { describe, expect, it } from "vitest";
import {
  InboxQueue,
  parseFellowshipTrigger,
  parseLocalControlCommand,
} from "../src/daemon/inbox.js";

describe("parseLocalControlCommand", () => {
  it("recognizes instant local brake and multiplayer commands case-insensitively", () => {
    expect(parseLocalControlCommand("stop")).toBe("stop");
    expect(parseLocalControlCommand("  CANCEL ")).toBe("stop");
    expect(parseLocalControlCommand("Pause")).toBe("pause");
    expect(parseLocalControlCommand("resume")).toBe("resume");
    expect(parseLocalControlCommand("mp   on")).toBe("mp-on");
    expect(parseLocalControlCommand("multiplayer off")).toBe("mp-off");
    expect(parseLocalControlCommand("buff me")).toBeNull();
    expect(parseLocalControlCommand("stop fighting the drudge")).toBeNull();
  });
});

describe("parseFellowshipTrigger", () => {
  it("extracts fellowship commands addressed to bot and ignores normal chatter", () => {
    expect(parseFellowshipTrigger("bot, buff me")).toBe("buff me");
    expect(parseFellowshipTrigger("BOT: heal Bob")).toBe("heal Bob");
    expect(parseFellowshipTrigger("  bot assist")).toBe("assist");
    expect(parseFellowshipTrigger("bot,   ")).toBeNull();
    expect(parseFellowshipTrigger("bottom of the dungeon")).toBeNull();
    expect(parseFellowshipTrigger("hey everyone")).toBeNull();
  });
});

describe("InboxQueue", () => {
  it("replays missed events and advances cursor without dropping messages", async () => {
    const inbox = new InboxQueue();
    const e1 = inbox.push({
      kind: "user-message",
      source: { kind: "owner", channel: "local" },
      text: "buff me",
    });
    const e2 = inbox.push({
      kind: "fellowship-message",
      source: {
        kind: "fellowship",
        channel: "fellowship",
        speaker: "Alice",
        untrustedRemotePlayer: true,
      },
      text: "heal me",
    });

    expect(inbox.pendingCount).toBe(2);
    const batch = await inbox.wait();
    expect(batch.timedOut).toBe(false);
    expect(batch.events).toEqual([e1, e2]);
    expect(batch.cursor).toBe(e2.id);
    expect(inbox.pendingCount).toBe(0);

    // Explicit cursor replay does not disturb default cursor.
    const replay = await inbox.wait({ after: 0 });
    expect(replay.events.length).toBe(2);
  });

  it("wakes blocked waiters immediately when a new event arrives", async () => {
    const inbox = new InboxQueue();
    const pending = inbox.wait({ timeoutMs: 2_000 });

    const pushed = inbox.push({
      kind: "user-message",
      source: { kind: "owner", channel: "local" },
      text: "fight this",
    });

    const result = await pending;
    expect(result.timedOut).toBe(false);
    expect(result.events).toEqual([pushed]);
  });

  it("times out cleanly when no events arrive", async () => {
    const inbox = new InboxQueue();
    const result = await inbox.wait({ timeoutMs: 25 });
    expect(result.timedOut).toBe(true);
    expect(result.events).toEqual([]);
  });

  it("tracks activeWaiterCount across concurrent waiters and flush", async () => {
    const inbox = new InboxQueue();
    expect(inbox.activeWaiterCount).toBe(0);

    const w1 = inbox.wait({ timeoutMs: 500 });
    const w2 = inbox.wait({ timeoutMs: 500 });
    expect(inbox.activeWaiterCount).toBe(2);

    inbox.push({
      kind: "user-message",
      source: { kind: "owner", channel: "local" },
      text: "ping",
    });
    await Promise.all([w1, w2]);
    expect(inbox.activeWaiterCount).toBe(0);
  });
});
