import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { extractHudGoals, formatHudStatus } from "../src/daemon/hud.js";
import {
  BUFFBOT_CAST_REFRESH_MS,
  computeCompactFileDiff,
  type SessionEvent,
  SessionRecorder,
  slugifyLabel,
} from "../src/daemon/session-log.js";

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "holtburger-session-log-"));
}

function readJsonl(filePath: string): SessionEvent[] {
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line) as SessionEvent);
}

describe("session-log", () => {
  it("computes compact diffs between task revisions and returns null when unchanged", () => {
    const before = ["const a = 1;", "await ensureCombatMode(ctx, 'peace');", "return a;"].join(
      "\n",
    );
    const after = ["const a = 1;", "await ensureCombatMode(ctx, null, 'peace');", "return a;"].join(
      "\n",
    );

    expect(computeCompactFileDiff(before, before)).toBeNull();
    const diff = computeCompactFileDiff(before, after);
    expect(diff).not.toBeNull();
    expect(diff?.added).toBe(1);
    expect(diff?.removed).toBe(1);
    expect(diff?.excerpt).toContain("-await ensureCombatMode(ctx, 'peace');");
    expect(diff?.excerpt).toContain("+await ensureCombatMode(ctx, null, 'peace');");

    // Distant multi-region edits in a large file emit separate compact hunks without inflating counts.
    const filler = Array.from({ length: 120 }, (_, i) => `const unchangedLine${i} = ${i};`);
    const bigBefore = ["const top = 1;", ...filler, "const bottom = 1;"].join("\n");
    const bigAfter = ["const top = 2;", ...filler, "const bottom = 2;"].join("\n");
    const multi = computeCompactFileDiff(bigBefore, bigAfter);
    expect(multi?.added).toBe(2);
    expect(multi?.removed).toBe(2);
    expect(multi?.excerpt).toContain("+const top = 2;");
    expect(multi?.excerpt).toContain("+const bottom = 2;");
  });

  it("slugifies labels safely for filenames", () => {
    expect(slugifyLabel("Protecting Picketed Pets!")).toBe("protecting-picketed-pets");
    expect(slugifyLabel("   ")).toBe("session");
  });

  it("records timecoded narrative beats, struggle events, and automatic code diffs on retry", async () => {
    const rootDir = createTempDir();
    let clock = 1_700_000_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "+Jorkle",
      now: () => clock,
    });

    const started = rec.startRecording({ label: "Picketed Pets", keyframes: false });
    expect(started.explicit).toBe(true);
    expect(started.label).toBe("Picketed Pets");
    expect(started.elapsedMs).toBe(0);

    // First task run creates baseline file snapshot.
    const taskFile = path.join(rootDir, "local-tasks", "demo.ts");
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(taskFile, "export default 1;\n", "utf8");
    clock += 1_000;
    rec.recordTaskStart("demo", taskFile, { step: "north" });

    // Simulate nav stuck + failed jump + clutch low HP + task crash.
    clock += 2_000;
    rec.recordLiveApiEvent(
      {
        seq: 1,
        timestampMs: clock,
        topic: "movement",
        event: {
          kind: "navigation-finished",
          finished: {
            correlationId: 1,
            outcome: "stuck",
            stuckDetail: { reason: "edge-drop" },
          },
        },
      },
      null,
    );
    rec.recordLiveApiEvent(
      {
        seq: 2,
        timestampMs: clock,
        topic: "movement",
        event: {
          kind: "jump-finished",
          finished: {
            correlationId: 2,
            origin: "automation",
            outcome: "rejected-unreachable",
            matchedTarget: false,
            unreachableReason: "blocked",
          },
        },
      },
      null,
    );
    rec.recordLiveApiEvent(
      {
        seq: 3,
        timestampMs: clock,
        topic: "vitals",
        event: { kind: "vitals-updated" },
      },
      {
        guid: 1,
        name: "+Jorkle",
        lifecycle: "in-world",
        health: 100,
        healthMax: 380,
        stamina: 500,
        staminaMax: 500,
        mana: 400,
        manaMax: 500,
        combatMode: "magic",
        outdoorCoords: null,
        landblockId: "0x5860013b",
        burden: 0.6,
      },
      {
        landblockId: 0x5860013b,
        coords: { x: 50, y: -70, z: 0 },
        rotation: { w: 1, x: 0, y: 0, z: 0 },
      },
    );
    rec.recordTaskFail("demo", "TypeError: oops", "jump-to");

    // Brain edits task file and retries -> automatic brain-code-edit diff emitted!
    clock += 5_000;
    rec.recordNote("diagnosis", "Fixed jump target cell");
    fs.writeFileSync(taskFile, "export default 2;\n", "utf8");
    rec.recordTaskStart("demo", taskFile, { step: "north" });
    await rec.mark("bubba-rescued", "Bubba safely caged");

    const ended = rec.stopRecording();
    expect(ended.struggleCount).toBe(4); // nav + jump + low-hp + task-failed

    const events = readJsonl(started.filePath);
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain("session-start");
    expect(kinds).toContain("brain-code-edit");
    expect(kinds).toContain("brain-note");
    expect(kinds).toContain("marker");
    expect(kinds).toContain("session-end");

    const editEvt = events.find((e) => e.kind === "brain-code-edit");
    expect(editEvt?.kind).toBe("brain-code-edit");
    if (editEvt?.kind === "brain-code-edit") {
      expect(editEvt.added).toBe(1);
      expect(editEvt.removed).toBe(1);
      expect(editEvt.diffExcerpt).toContain("+export default 2;");
      expect(editEvt.tMs).toBe(8_000);
    }
  });

  it("formats elapsed seconds in HUD Thinking status without echoing raw prompts", () => {
    const start = 1_000_000;
    const silent = formatHudStatus(
      {
        mode: "standby",
        pauseReasons: [],
        multiplayer: false,
        activeTask: null,
        thinking: { message: "", startedAt: start },
      },
      start + 2_000,
    );
    expect(silent.content).toContain("🎯 **Long:** *pending Strategist*");
    expect(silent.content).toContain("📌 **Short:** *pending Strategist*");
    expect(silent.content).toContain("⚡ **Now:** 💭 **Thinking...**");
    expect(silent.content).not.toContain("(2s)");
    expect(silent.content).not.toContain("—");

    const later = formatHudStatus(
      {
        mode: "standby",
        pauseReasons: [],
        multiplayer: false,
        activeTask: null,
        thinking: { message: "Diagnosing picketed-pets error...", startedAt: start },
      },
      start + 18_500,
    );
    expect(later.content).toContain("💭 **Thinking...** (18s) — Diagnosing picketed-pets error...");

    // Escalated holding task still displays Brain thinking status inside the running HUD panel.
    const holding = formatHudStatus(
      {
        mode: "running",
        pauseReasons: [],
        multiplayer: false,
        activeTask: {
          id: "task-1",
          name: "travel",
          filePath: "/tmp/travel.ts",
          startedAt: start,
          progressLines: ["- [!] Escalated (stuck) — holding safely"],
          lastCommand: "steer",
        },
        thinking: { message: "Solving travel: stuck", startedAt: start },
      },
      start + 12_000,
    );
    expect(holding.content).toContain("⚡ **Now:** travel");
    expect(holding.content).toContain("💭 **Thinking...** (12s) — Solving travel: stuck");
    expect(holding.content).not.toContain("/bot pause");
  });

  it("renders Long/Short goals, upcoming milestones, and trims progress lines", () => {
    const goals = extractHudGoals({
      version: 1,
      updatedAt: "2026-12-30T00:00:00Z",
      lastReviewedTs: 1_000_000,
      longTermGoal: "Reach Lv 64 with upgraded 2H gear",
      activeGoal: "Finish Town Stamps (4/6) and clear Vitae",
      milestones: {
        done: ["Al Arqas stamp"],
        upcoming: ["Yanshi stamp", "Shoushi stamp", "Third overflow milestone"],
      },
      upgradeTargets: [],
      directives: [],
    });
    const res = formatHudStatus({
      mode: "running",
      pauseReasons: [],
      multiplayer: true,
      activeTask: {
        id: "task-2",
        name: "travel",
        filePath: "/tmp/travel.ts",
        startedAt: 1_000_000,
        progressLines: ["Line 1", "Line 2", "Line 3", "Line 4"],
        lastCommand: "steer",
      },
      goals,
      pinned: { title: "Lady Aerfalle Quest", content: "Note: lever first" },
    });
    expect(res.title).toBe("Lady Aerfalle Quest [MP]");
    expect(res.content).toBe(
      [
        "🎯 **Long:** Reach Lv 64 with upgraded 2H gear",
        "📌 **Short:** Finish Town Stamps (4/6) and clear Vitae",
        "- [ ] Yanshi stamp",
        "- [ ] Shoushi stamp",
        "Note: lever first",
        "⚡ **Now:** travel",
        "Line 1",
        "Line 2",
        "Line 3",
      ].join("\n"),
    );
  });

  it("ignores clean ok:true attack-done events while logging ok:false combat failures", () => {
    const rootDir = createTempDir();
    let clock = 1_700_000_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "+Jorkle",
      now: () => clock,
    });
    const started = rec.startRecording({ label: "Combat Noise", keyframes: false });

    // 1. Clean sequence-ended after a kill (`ok: true`) is NOT logged as a struggle.
    rec.recordLiveApiEvent(
      {
        seq: 1,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "killer-notification", deathMessage: "You cleaved Drudge in twain!" },
        },
      },
      null,
    );
    clock += 500;
    rec.recordLiveApiEvent(
      {
        seq: 2,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "attack-done", ok: true, outcome: "sequence-ended", error: null },
        },
      },
      null,
    );

    // 2. Genuine failed attack -> logged with outcome & error!
    rec.recordLiveApiEvent(
      {
        seq: 3,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "attack-done", ok: false, outcome: "failed", error: "OutOfRange" },
        },
      },
      null,
    );

    // 3. Genuine interrupted attack -> logged with outcome & error!
    clock += 1_000;
    rec.recordLiveApiEvent(
      {
        seq: 4,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "attack-done",
            ok: false,
            outcome: "interrupted",
            error: "ActionCancelled",
          },
        },
      },
      null,
    );

    const ended = rec.stopRecording();
    expect(ended.struggleCount).toBe(2);
    const struggles = readJsonl(started.filePath).filter((e) => e.kind === "struggle");
    expect(struggles.map((s) => s.summary)).toEqual([
      "Attack failed: OutOfRange",
      "Attack interrupted: ActionCancelled",
    ]);
  });

  it("emits sync slateId, task beats, CLI actions, progression milestones, and ambient chatter tags", () => {
    const rootDir = createTempDir();
    let clock = 1_700_000_042_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "+Lucia",
      now: () => clock,
    });
    const started = rec.startRecording({ label: "Mayoi Run", keyframes: false });
    expect(started.slateId).toMatch(/^REC-[0-9A-F]{4}$/);

    clock += 1_000;
    rec.recordTaskBeat("combat", "combat", "Loadout swap: Pierce Compound Bow", {
      target: "Olthoi Soldier",
    });
    rec.recordCliAction("use-entity", "Used entity 0x7E632010", { guid: "0x7E632010" });

    // Progression messages become structured `progression` events rather than generic dialog.
    rec.recordLiveApiEvent(
      {
        seq: 10,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "system",
          speaker: null,
          message: "You have reached level 120!",
        },
      },
      null,
    );
    // Routine equipment-mana & spell-resist spam are tagged `ambient: true`; enemy debuffs & NPC speech are not.
    rec.recordLiveApiEvent(
      {
        seq: 11,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "magic",
          speaker: null,
          message: "Your Doublet is low on Mana.",
        },
      },
      null,
    );
    rec.recordLiveApiEvent(
      {
        seq: 12,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "magic",
          speaker: null,
          message: "You resist the spell cast by Banderling Aggressor",
        },
      },
      null,
    );
    rec.recordLiveApiEvent(
      {
        seq: 13,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "say",
          speaker: { kind: "non-player", name: "Wing Collector" },
          message: "I collect only phyntos wasp wings.",
        },
      },
      null,
    );
    // Scratch hits (0-1% max HP) must NOT log as `heavy-hit`; >= 20% max HP chunks MUST log.
    rec.recordLiveApiEvent(
      {
        seq: 14,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "defender-notification",
            attackerName: "Banderling Aggressor",
            damage: 1,
            damageType: "BLUDGEON",
            healthPercent: 0.004,
            criticalHit: false,
            damageLocation: "chest",
          },
        },
      },
      null,
    );
    rec.recordLiveApiEvent(
      {
        seq: 15,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "defender-notification",
            attackerName: "Dark Inferno",
            damage: 68,
            damageType: "FIRE",
            healthPercent: 0.28,
            criticalHit: false,
            damageLocation: "chest",
          },
        },
      },
      null,
    );

    const ended = rec.stopRecording();
    expect(ended.slateId).toBe(started.slateId);

    const events = readJsonl(started.filePath);
    const beat = events.find((e) => e.kind === "task-beat");
    expect(beat).toMatchObject({
      kind: "task-beat",
      task: "combat",
      category: "combat",
      summary: "Loadout swap: Pierce Compound Bow",
    });
    const cli = events.find((e) => e.kind === "cli-action");
    expect(cli).toMatchObject({
      kind: "cli-action",
      action: "use-entity",
      summary: "Used entity 0x7E632010",
    });
    const prog = events.find((e) => e.kind === "progression");
    expect(prog).toMatchObject({
      kind: "progression",
      category: "level-up",
      message: "You have reached level 120!",
    });

    const heavyHits = events.filter((e) => e.kind === "combat-beat" && e.beat === "heavy-hit");
    expect(heavyHits).toHaveLength(1);
    expect(heavyHits[0]?.kind === "combat-beat" ? heavyHits[0].message : "").toContain(
      "Dark Inferno hit for 68 FIRE (28% of max HP)",
    );

    const dialogs = events.filter((e) => e.kind === "dialog");
    expect(dialogs).toHaveLength(3);
    expect(dialogs[0]).toMatchObject({ message: "Your Doublet is low on Mana.", ambient: true });
    expect(dialogs[1]).toMatchObject({
      message: "You resist the spell cast by Banderling Aggressor",
      ambient: true,
    });
    expect(dialogs[2]).toMatchObject({ message: "I collect only phyntos wasp wings." });
    expect(dialogs[2]?.kind === "dialog" ? dialogs[2].ambient : undefined).toBeUndefined();
  });

  it("logs spell heavy-hits, task-start origin, and flushes pending edits on session end", () => {
    const rootDir = createTempDir();
    let clock = 1_700_000_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "+Lucia",
      now: () => clock,
    });
    const started = rec.startRecording({ label: "Polish", keyframes: false });

    const taskFile = path.join(rootDir, "local-tasks", "farm.ts");
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(taskFile, "export const v = 1;\n", "utf8");
    rec.recordTaskStart("combat", taskFile, { defensive: true }, "standby-defense");

    const selfSummary = {
      guid: 1,
      name: "+Lucia",
      lifecycle: "in-world",
      health: 28,
      healthMax: 238,
      stamina: 340,
      staminaMax: 375,
      mana: 330,
      manaMax: 330,
      combatMode: "missile",
      outdoorCoords: null,
      landblockId: "0x31310021",
      burden: 0.7,
    };

    // Heavy spell nuke (>= 20% max HP) emits a heavy-hit combat-beat; self-heal does not.
    rec.recordLiveApiEvent(
      {
        seq: 1,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "magic",
          speaker: null,
          message: "Peerless Drudge depletes you for 171 points with Martyr's Hecatomb V.",
        },
      },
      selfSummary,
    );
    rec.recordLiveApiEvent(
      {
        seq: 2,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "magic",
          speaker: null,
          message: "You heal yourself for 176 Health points.",
        },
      },
      selfSummary,
    );

    // Edit file AFTER the last task-start -> stopRecording() flushes brain-code-edit before session-end.
    clock += 2_000;
    fs.writeFileSync(taskFile, "export const v = 2;\n", "utf8");
    rec.stopRecording();

    const events = readJsonl(started.filePath);
    const startEvt = events.find((e) => e.kind === "task-start");
    expect(startEvt).toMatchObject({
      kind: "task-start",
      task: "combat",
      origin: "standby-defense",
    });

    const heavyHits = events.filter((e) => e.kind === "combat-beat" && e.beat === "heavy-hit");
    expect(heavyHits).toHaveLength(1);
    expect(heavyHits[0]?.kind === "combat-beat" ? heavyHits[0].message : "").toContain(
      "72% of max HP",
    );

    const editIdx = events.findIndex((e) => e.kind === "brain-code-edit");
    const endIdx = events.findIndex((e) => e.kind === "session-end");
    expect(editIdx).toBeGreaterThan(-1);
    expect(editIdx).toBeLessThan(endIdx);
  });

  it("records lossless command-result entries for failed, rejected, and CLI commands", () => {
    const rootDir = createTempDir();
    let clock = 1_700_000_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "+Jorkle",
      now: () => clock,
    });
    const started = rec.startRecording({ label: "Command Results", keyframes: false });

    clock += 500;
    rec.recordCommandResult({
      caller: "cli",
      commandKind: "raise-skill",
      status: 400,
      command: { kind: "raise-skill", skill: "missile_weapons", xp: 1000 },
      error: "Progression request already in flight",
    });
    clock += 500;
    rec.recordCommandResult({
      caller: "worker",
      commandKind: "inventory",
      status: 200,
      outcome: { kind: "inventory", settledBy: "rejected" },
      error: "You have solved this quest too recently!",
    });

    rec.stopRecording();
    const cmdEvents = readJsonl(started.filePath).filter((e) => e.kind === "command-result");
    expect(cmdEvents).toHaveLength(2);
    expect(cmdEvents[0]).toMatchObject({
      kind: "command-result",
      caller: "cli",
      commandKind: "raise-skill",
      status: 400,
      error: "Progression request already in flight",
    });
    expect(cmdEvents[1]).toMatchObject({
      kind: "command-result",
      caller: "worker",
      commandKind: "inventory",
      status: 200,
      outcome: { kind: "inventory", settledBy: "rejected" },
      error: "You have solved this quest too recently!",
    });
  });

  it("dedupes paired self death notifications and ignores nearby player-killed broadcasts", () => {
    const rootDir = createTempDir();
    let clock = 1_700_000_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "+Chonk",
      now: () => clock,
    });
    const started = rec.startRecording({ label: "Deaths", keyframes: false });
    const selfSummary = {
      guid: 0x50000001,
      name: "+Chonk",
      lifecycle: "in-world",
      health: 0,
      healthMax: 300,
      stamina: 100,
      staminaMax: 300,
      mana: 100,
      manaMax: 300,
      combatMode: "melee",
      outdoorCoords: null,
      landblockId: "0xA9B40019",
      burden: 0.4,
    };

    rec.recordLiveApiEvent(
      {
        seq: 1,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "victim-notification",
            deathMessage: "You died!",
          },
        },
      },
      selfSummary,
    );
    clock += 1;
    rec.recordLiveApiEvent(
      {
        seq: 2,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "player-killed",
            killerId: 0x80001234,
            victimId: 0x50000001,
            deathMessage: "+Chonk died!",
          },
        },
      },
      selfSummary,
    );
    clock += 5_000;
    // Different player dying nearby must not count as our death.
    rec.recordLiveApiEvent(
      {
        seq: 3,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "player-killed",
            killerId: 0x80001234,
            victimId: 0x50009999,
            deathMessage: "Stranger died!",
          },
        },
      },
      selfSummary,
    );

    const ended = rec.stopRecording();
    expect(ended.struggleCount).toBe(1);
    const deaths = readJsonl(started.filePath).filter(
      (e) => e.kind === "struggle" && e.category === "death",
    );
    expect(deaths).toHaveLength(1);
    expect(deaths[0]?.kind === "struggle" ? deaths[0].summary : "").toBe("You died!");
  });

  it("tracks lastBrainActivityAt only for Brain-driven actions and ignores ambient chatter or worker commands", () => {
    const rootDir = createTempDir();
    let clock = 1_798_755_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "Netherclank",
      now: () => clock,
    });
    expect(rec.getLastBrainActivityAt()).toBe(0);

    clock += 1_000;
    rec.recordCliAction("inventory", "Inventory give");
    expect(rec.getLastBrainActivityAt()).toBe(clock);
    const afterCli = clock;

    // Worker command result and ambient dialog must not advance Brain activity timestamp.
    clock += 5_000;
    rec.recordCommandResult({ caller: "worker", commandKind: "steer", status: 200 });
    expect(rec.getLastBrainActivityAt()).toBe(afterCli);

    clock += 5_000;
    rec.recordCommandResult({ caller: "cli", commandKind: "inventory", status: 200 });
    expect(rec.getLastBrainActivityAt()).toBe(clock);

    clock += 5_000;
    rec.recordTaskFinish("travel", "Reached Warden");
    expect(rec.getLastBrainActivityAt()).toBe(clock);

    clock += 5_000;
    rec.recordTaskFail("combat", "boom");
    expect(rec.getLastBrainActivityAt()).toBe(clock);
  });

  it("tracks inbound magic casts from a recently messaged player/buffbot without bumping brain activity or matching hostile debuffs", () => {
    const rootDir = createTempDir();
    let clock = 1_798_796_229_885;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "Netherclank",
      now: () => clock,
    });
    rec.recordCommandResult({
      caller: "cli",
      commandKind: "chat",
      status: 200,
      command: {
        kind: "chat",
        action: {
          kind: "tell",
          target: { kind: "player", name: "The Buffing Cow" },
          message: "void",
        },
      },
    });
    const afterTell = clock;
    expect(rec.getLastBrainActivityAt()).toBe(afterTell);
    expect(rec.getLastInboundBuffAt()).toBe(0);

    // Hostile mob debuff must NOT advance inbound buff liveness.
    clock += 20_000;
    rec.recordLiveApiEvent(
      {
        seq: 1,
        topic: "chat",
        timestampMs: clock,
        event: {
          kind: "chat",
          channel: "magic",
          message: "Demented Zharalim cast Vulnerability Other IV on you",
        },
      },
      null,
    );
    expect(rec.getLastInboundBuffAt()).toBe(0);

    // Matching buffbot cast advances inbound buff liveness and refreshes window across 160s sequence.
    clock += 42_000;
    rec.recordLiveApiEvent(
      {
        seq: 2,
        topic: "chat",
        timestampMs: clock,
        event: {
          kind: "chat",
          channel: "magic",
          message: "The Buffing Cow cast Web of Deflection on you, refreshing Web of Deflection",
        },
      },
      null,
    );
    expect(rec.getLastInboundBuffAt()).toBe(clock);
    expect(rec.getLastBrainActivityAt()).toBe(afterTell);

    clock += 50_000;
    rec.recordLiveApiEvent(
      {
        seq: 3,
        topic: "chat",
        timestampMs: clock,
        event: {
          kind: "chat",
          channel: "magic",
          message: "The Buffing Cow cast Web of Defense on you, refreshing Web of Defense",
        },
      },
      null,
    );
    expect(rec.getLastInboundBuffAt()).toBe(clock);

    // After BUFFBOT_CAST_REFRESH_MS of silence the refresh window expires.
    clock += BUFFBOT_CAST_REFRESH_MS + 1_000;
    const prevBuffAt = rec.getLastInboundBuffAt();
    rec.recordLiveApiEvent(
      {
        seq: 4,
        topic: "chat",
        timestampMs: clock,
        event: {
          kind: "chat",
          channel: "magic",
          message: "The Buffing Cow cast Web of Resistance on you, refreshing Web of Resistance",
        },
      },
      null,
    );
    expect(rec.getLastInboundBuffAt()).toBe(prevBuffAt);
  });

  it("logs TUI navigationDetail (inVoid / unavailableOwner / candidatePosition) on navigation-finished stalls", () => {
    const rootDir = createTempDir();
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "Netherclank",
      now: () => 1_700_000_000_000,
    });
    const started = rec.startRecording({ label: "TUI Nav", keyframes: false });

    rec.recordLiveApiEvent(
      {
        seq: 1,
        timestampMs: 1_700_000_001_000,
        topic: "movement",
        event: {
          kind: "navigation-finished",
          finished: {
            correlationId: 10,
            outcome: "timed-out",
            stuckDetail: null,
            navigationDetail: {
              inVoid: true,
              unavailableOwner: null,
              candidatePosition: {
                landblockId: 0x8a0202d2,
                coords: { x: 10.5, y: -2.5, z: -0.4 },
                rotation: { w: 1, x: 0, y: 0, z: 0 },
              },
            },
          },
        },
      },
      null,
    );
    rec.recordLiveApiEvent(
      {
        seq: 2,
        timestampMs: 1_700_000_002_000,
        topic: "movement",
        event: {
          kind: "navigation-finished",
          finished: {
            correlationId: 11,
            outcome: "stuck",
            stuckDetail: null,
            navigationDetail: {
              inVoid: false,
              unavailableOwner: 0x8a020288,
              candidatePosition: null,
            },
          },
        },
      },
      null,
    );

    rec.stopRecording();
    const struggles = readJsonl(started.filePath).filter((e) => e.kind === "struggle");
    expect(struggles).toHaveLength(2);
    expect(struggles[0]?.summary).toContain("Navigation timed-out (in-void");
    expect(struggles[0]?.details).toMatchObject({
      reason: "in-void",
      navigationDetail: { inVoid: true },
    });
    expect(struggles[1]?.summary).toContain("unavailable-owner 0x8A020288");
    expect(struggles[1]?.details).toMatchObject({
      reason: "unavailable-owner",
      navigationDetail: { unavailableOwner: 0x8a020288 },
    });
  });
});
