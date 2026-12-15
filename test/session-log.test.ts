import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatHudStatus } from "../src/daemon/hud.js";
import {
  computeCompactFileDiff,
  POST_KILL_CANCEL_SUPPRESS_MS,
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

  it("formats elapsed seconds in HUD Thinking status once >= 5s have passed", () => {
    const start = 1_000_000;
    const early = formatHudStatus(
      {
        mode: "standby",
        pauseReasons: [],
        multiplayer: false,
        activeTask: null,
        thinking: { message: "Diagnosing picketed-pets error...", startedAt: start },
      },
      start + 2_000,
    );
    expect(early.content).toContain("**Thinking...**");
    expect(early.content).not.toContain("(2s)");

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
    expect(later.content).toContain("**Thinking...** (18s)");
    expect(later.content).toContain("> Diagnosing picketed-pets error...");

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
    expect(holding.content).toContain("**Running:** travel");
    expect(holding.content).toContain("**Thinking...** (12s)");
    expect(holding.content).toContain("> Solving travel: stuck");
  });

  it("preserves pinned quest outline and custom title above live task status", () => {
    const res = formatHudStatus({
      mode: "running",
      pauseReasons: [],
      multiplayer: true,
      activeTask: {
        id: "task-2",
        name: "travel",
        filePath: "/tmp/travel.ts",
        startedAt: 1_000_000,
        progressLines: ["- [ ] Running to Keep"],
        lastCommand: "steer",
      },
      pinned: { title: "Lady Aerfalle Quest", content: "- [x] Foundry\n- [ ] Keep" },
    });
    expect(res.title).toBe("Lady Aerfalle Quest [MP]");
    expect(res.content).toMatch(/- \[x\] Foundry\n- \[ \] Keep\n---\n\*\*Running:\*\* travel/);
  });

  it("suppresses benign post-kill ActionCancelled noise while keeping genuine combat failures", () => {
    const rootDir = createTempDir();
    let clock = 1_700_000_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "+Jorkle",
      now: () => clock,
    });
    const started = rec.startRecording({ label: "Combat Noise", keyframes: false });

    // 1. Kill followed immediately by AC's queued-swing ActionCancelled -> suppressed.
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
    clock += Math.floor(POST_KILL_CANCEL_SUPPRESS_MS / 2);
    rec.recordLiveApiEvent(
      {
        seq: 2,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "attack-done", ok: false, error: "ActionCancelled" },
        },
      },
      null,
    );

    // 2. Non-ActionCancelled error right after a kill -> still logged!
    rec.recordLiveApiEvent(
      {
        seq: 3,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "attack-done", ok: false, error: "OutOfRange" },
        },
      },
      null,
    );

    // 3. ActionCancelled well after the suppression window -> still logged!
    clock += POST_KILL_CANCEL_SUPPRESS_MS + 100;
    rec.recordLiveApiEvent(
      {
        seq: 4,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "attack-done", ok: false, error: "ActionCancelled" },
        },
      },
      null,
    );

    const ended = rec.stopRecording();
    expect(ended.struggleCount).toBe(2);
    const struggles = readJsonl(started.filePath).filter((e) => e.kind === "struggle");
    expect(struggles.map((s) => s.summary)).toEqual([
      "Attack failed: OutOfRange",
      "Attack failed: ActionCancelled",
    ]);
  });
});
