import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type SessionEvent, SessionRecorder } from "../src/daemon/session-log.js";
import type { CompactSelfSummary } from "../src/protocol/types.js";
import { buildSessionDigest } from "../src/sdk/audit-session.js";
import { buildSessionTimeline } from "../src/sdk/audit-timeline.js";
import {
  COMBAT_OUTCOME_DEDUPE_MS,
  COMBAT_OUTCOMES_FLUSH_INTERVAL_MS,
  classifyCombatChatMessage,
  formatCombatOutcomesCompact,
  isSpellFizzleErrorNotice,
  MAX_OUTCOME_TARGET_ENTRIES,
  summarizeCombatOutcomes,
  TARGETED_CAST_MATCH_WINDOW_MS,
  ZERO_OUTCOME_CAST_WINDOW_MS,
} from "../src/sdk/combat-outcomes.js";

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holtburger-combat-outcomes-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function readJsonl(filePath: string): SessionEvent[] {
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return [];
  return raw.split("\n").map((line) => JSON.parse(line) as SessionEvent);
}

function makeSelf(overrides: Partial<CompactSelfSummary> = {}): CompactSelfSummary {
  return {
    guid: 0x50000001,
    name: "Tester",
    lifecycle: "in-game",
    health: 100,
    healthMax: 100,
    stamina: 100,
    staminaMax: 100,
    mana: 100,
    manaMax: 100,
    combatMode: "magic",
    outdoorCoords: null,
    landblockId: "0x57490193",
    burden: 0.42,
    ...overrides,
  };
}

describe("combat-outcomes parsers", () => {
  it("classifies exact ACE combat chat strings and ignores unrelated chatter", () => {
    expect(classifyCombatChatMessage("system", "Your missile attack hit the environment.")).toEqual(
      { kind: "env-hit" },
    );
    expect(classifyCombatChatMessage("magic", "Drudge Robber resists your spell")).toEqual({
      kind: "resist-out",
      targetName: "Drudge Robber",
    });
    expect(classifyCombatChatMessage("magic", "You resist the spell cast by Shadow")).toEqual({
      kind: "resist-in",
      casterName: "Shadow",
    });
    expect(classifyCombatChatMessage("magic", "Your movement disrupted spell casting!")).toEqual({
      kind: "fizzle",
    });
    expect(
      classifyCombatChatMessage(
        "magic",
        "You eradicate Drudge Robber for 37 points with Nether Bolt I.",
      ),
    ).toEqual({ kind: "spell-hit-out", spellName: "Nether Bolt I" });
    expect(
      classifyCombatChatMessage(
        "magic",
        "Critical hit! Overpower! Sneak Attack! You eradicate Banderling Scout for 140 points with Nether Bolt IV. Your critical hit was avoided with their augmentation!",
      ),
    ).toEqual({ kind: "spell-hit-out", spellName: "Nether Bolt IV" });
    expect(
      classifyCombatChatMessage("magic", "Shadow sears you for 24 points with Frost Bolt."),
    ).toEqual({ kind: "spell-hit-in", spellName: "Frost Bolt" });
    expect(
      classifyCombatChatMessage(
        "magic",
        "The spell consumed the following components: Prismatic Taper",
      ),
    ).toEqual({ kind: "components-consumed" });
    expect(classifyCombatChatMessage("local", "Drudge Robber resists your spell")).toBeNull();
    expect(classifyCombatChatMessage("magic", "The spell Strength on you has expired.")).toBeNull();
  });

  it("detects spell fizzles from both weenieError and fallback message", () => {
    expect(isSpellFizzleErrorNotice("YourSpellFizzled", "Cast failed")).toBe(true);
    expect(isSpellFizzleErrorNotice(null, "Your spell fizzled!")).toBe(true);
    expect(isSpellFizzleErrorNotice(null, "Your movement disrupted spell casting!")).toBe(true);
    expect(isSpellFizzleErrorNotice("YoureTooBusy", "You're too busy.")).toBe(false);
  });
});

describe("summarizeCombatOutcomes", () => {
  it("returns null rates on empty windows and merges totals + top targets", () => {
    const empty = summarizeCombatOutcomes([]);
    expect(empty.evadeOutRate).toBeNull();
    expect(empty.evadeInRate).toBeNull();
    expect(empty.resistOutRate).toBeNull();
    expect(empty.resistInRate).toBeNull();
    expect(empty.fizzleRate).toBeNull();
    expect(empty.zeroOutcomeRate).toBeNull();
    expect(empty.hasAnomalies).toBe(false);

    const manyTargets: Record<string, number> = {};
    for (let i = 1; i <= MAX_OUTCOME_TARGET_ENTRIES + 3; i++) {
      manyTargets[`Mob ${i}`] = i;
    }

    const summary = summarizeCombatOutcomes([
      {
        kind: "combat-outcomes",
        evadedOut: 2,
        evadedIn: 1,
        resistedOut: 3,
        resistedIn: 2,
        fizzled: 1,
        envHit: 2,
        landedOut: 5,
        landedIn: 3,
        zeroOutcomeCasts: 1,
        airborneZeroOutcome: 1,
        resistedTargets: manyTargets,
        evadedTargets: { "Male Tusker": 2 },
      },
      {
        kind: "combat-outcomes",
        evadedOut: 0,
        evadedIn: 0,
        resistedOut: 1,
        resistedIn: 0,
        fizzled: 0,
        envHit: 0,
        landedOut: 3,
        landedIn: 1,
        zeroOutcomeCasts: 0,
        resistedTargets: { "Mob 11": 2 },
        evadedTargets: { "Male Tusker": 1 },
      },
    ]);

    expect(summary.evadedOut).toBe(2);
    expect(summary.landedOut).toBe(8);
    expect(summary.evadeOutRate).toBe(0.2);
    expect(summary.evadeInRate).toBe(0.2);
    expect(summary.resistedOut).toBe(4);
    expect(summary.resistOutRate).toBe(0.333);
    expect(summary.resistInRate).toBe(0.333);
    expect(summary.fizzled).toBe(1);
    expect(summary.zeroOutcomeCasts).toBe(1);
    expect(summary.airborneZeroOutcome).toBe(1);
    expect(summary.evadedTargets).toEqual({ "Male Tusker": 3 });
    expect(Object.keys(summary.resistedTargets)).toHaveLength(MAX_OUTCOME_TARGET_ENTRIES);
    expect(summary.resistedTargets["Mob 11"]).toBe(13);
    expect(summary.hasAnomalies).toBe(true);
  });

  it("formats compact timeline lines only when anomaly counters are non-zero (excluding evadedIn-only)", () => {
    expect(
      formatCombatOutcomesCompact({
        evadedOut: 0,
        evadedIn: 0,
        resistedOut: 0,
        resistedIn: 0,
        fizzled: 0,
        envHit: 0,
        landedOut: 10,
        landedIn: 4,
        zeroOutcomeCasts: 0,
      }),
    ).toBeNull();

    // Pure dodge window (good defense) is NOT an anomaly and must not emit a timeline line.
    const dodgeOnly = summarizeCombatOutcomes([
      {
        kind: "combat-outcomes",
        evadedOut: 0,
        evadedIn: 9,
        resistedOut: 0,
        resistedIn: 0,
        fizzled: 0,
        envHit: 0,
        landedOut: 0,
        landedIn: 1,
        zeroOutcomeCasts: 0,
      },
    ]);
    expect(dodgeOnly.evadeInRate).toBe(0.9);
    expect(dodgeOnly.hasAnomalies).toBe(false);
    expect(formatCombatOutcomesCompact(dodgeOnly)).toBeNull();

    const line = formatCombatOutcomesCompact({
      evadedOut: 2,
      evadedIn: 0,
      resistedOut: 3,
      resistedIn: 1,
      fizzled: 1,
      envHit: 2,
      landedOut: 8,
      landedIn: 2,
      zeroOutcomeCasts: 1,
      airborneZeroOutcome: 1,
      lastCombatMode: "magic",
      lastBurden: 0.42,
    });
    expect(line).toBe(
      "outcomes: evOut=2 (20%) resOut=3 resIn=1 fizzle=1 envHit=2 zeroCast=1 [airborne=1 mode=magic burden=0.42]",
    );
  });
});

describe("SessionRecorder combat-outcomes aggregation", () => {
  it("aggregates without per-swing spam, dedupes chat+feedback, tracks ambient resists, and distinguishes self-buffs from zero-outcome casts", () => {
    const rootDir = createTempDir();
    let clock = 1_790_000_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "Tester",
      now: () => clock,
    });
    const status = rec.getStatus();
    const self = makeSelf();

    // 1. Incoming resist via chat (marked ambient: true) + paired combat-feedback within dedupe window.
    rec.recordLiveApiEvent(
      {
        seq: 1,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "magic",
          message: "You resist the spell cast by Shadow",
        },
      },
      self,
    );
    clock += Math.floor(COMBAT_OUTCOME_DEDUPE_MS / 2);
    rec.recordLiveApiEvent(
      {
        seq: 2,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "spell-resisted",
            selfResisted: true,
            message: "You resist the spell cast by Shadow",
          },
        },
      },
      self,
    );

    // 2. Outgoing resist via chat + paired combat-feedback (deduped to 1).
    clock += COMBAT_OUTCOME_DEDUPE_MS + 100;
    rec.recordLiveApiEvent(
      {
        seq: 3,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "magic",
          message: "Male Tusker resists your spell",
        },
      },
      self,
    );
    rec.recordLiveApiEvent(
      {
        seq: 4,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "spell-resisted",
            selfResisted: false,
            message: "Male Tusker resists your spell",
          },
        },
      },
      self,
    );

    // 3. Physical evades + landed hits + missile env hit + spell fizzle.
    clock += 200;
    rec.recordLiveApiEvent(
      {
        seq: 5,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "evasion-attacker", defenderName: "Male Tusker" },
        },
      },
      self,
    );
    rec.recordLiveApiEvent(
      {
        seq: 6,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "evasion-defender", attackerName: "Male Tusker" },
        },
      },
      self,
    );
    rec.recordLiveApiEvent(
      {
        seq: 7,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "attacker-notification",
            defenderName: "Male Tusker",
            damage: 25,
            damageType: "Slash",
            healthPercent: 0.7,
            criticalHit: false,
          },
        },
      },
      self,
    );
    rec.recordLiveApiEvent(
      {
        seq: 8,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "system",
          message: "Your missile attack hit the environment.",
        },
      },
      self,
    );
    rec.recordLiveApiEvent(
      {
        seq: 9,
        timestampMs: clock,
        topic: "errors",
        event: {
          kind: "error-notice",
          source: "weenie",
          message: "Your spell fizzled!",
          weenieError: "YourSpellFizzled",
        },
      },
      self,
    );

    // 4. Self-buff component burn (no recent non-self target) must NOT count as zeroOutcomeCasts.
    clock += TARGETED_CAST_MATCH_WINDOW_MS + 100;
    rec.recordLiveApiEvent(
      {
        seq: 10,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "magic",
          message: "The spell consumed the following components: Prismatic Taper",
        },
      },
      self,
      null,
      true,
    );

    // 5. Targeted offensive component burn while airborne with no outcome -> zeroOutcomeCasts + airborneZeroOutcome.
    clock += 100;
    rec.recordLiveApiEvent(
      {
        seq: 11,
        timestampMs: clock,
        topic: "combat",
        event: { kind: "spell-cast-target-updated", target: 0x80ee81d5 },
      },
      self,
      null,
      true,
    );
    clock += 100;
    rec.recordLiveApiEvent(
      {
        seq: 12,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "magic",
          message: "The spell consumed the following components: Prismatic Taper",
        },
      },
      self,
      null,
      true,
    );

    // Advance past ZERO_OUTCOME_CAST_WINDOW_MS and flush via task-finish.
    clock += ZERO_OUTCOME_CAST_WINDOW_MS + 100;
    rec.recordTaskFinish("combat", "Done");

    const events = readJsonl(status.filePath);
    const outcomeEvents = events.filter((e) => e.kind === "combat-outcomes");
    expect(outcomeEvents).toHaveLength(1);

    const out = outcomeEvents[0];
    if (out?.kind !== "combat-outcomes") throw new Error("expected combat-outcomes event");
    expect(out.reason).toBe("task-finish");
    expect(out.resistedIn).toBe(1);
    expect(out.resistedOut).toBe(1);
    expect(out.evadedOut).toBe(1);
    expect(out.evadedIn).toBe(1);
    expect(out.landedOut).toBe(1);
    expect(out.envHit).toBe(1);
    expect(out.fizzled).toBe(1);
    expect(out.zeroOutcomeCasts).toBe(1);
    expect(out.airborneZeroOutcome).toBe(1);
    expect(out.resistedTargets).toEqual({ "Male Tusker": 1 });
    expect(out.evadedTargets).toEqual({ "Male Tusker": 1 });

    // Confirm buildSessionDigest and buildSessionTimeline expose it cleanly.
    const digest = buildSessionDigest(events as unknown as Record<string, unknown>[]);
    expect(digest.gameplay.combatOutcomes.zeroOutcomeCasts).toBe(1);
    expect(digest.gameplay.combatOutcomes.airborneZeroOutcome).toBe(1);
    expect(digest.gameplay.combatOutcomes.envHit).toBe(1);

    const timeline = buildSessionTimeline(events as unknown as Record<string, unknown>[]);
    expect(timeline.some((l) => l.includes("outcomes: evOut=1 (50%)"))).toBe(true);
    expect(timeline.some((l) => l.includes("envHit=1 zeroCast=1 [airborne=1"))).toBe(true);
  });

  it("flushes periodically during long fights, on task-fail, and on stopRecording without emitting empty records", () => {
    const rootDir = createTempDir();
    let clock = 1_790_000_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "Tester",
      now: () => clock,
    });
    const status = rec.getStatus();
    const self = makeSelf();

    // Clean window flush produces nothing.
    expect(rec.flushCombatOutcomes("periodic")).toBeNull();

    // Periodic flush after COMBAT_OUTCOMES_FLUSH_INTERVAL_MS.
    rec.recordLiveApiEvent(
      {
        seq: 1,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: { kind: "evasion-attacker", defenderName: "Drudge" },
        },
      },
      self,
    );
    clock += COMBAT_OUTCOMES_FLUSH_INTERVAL_MS + 1;
    rec.recordLiveApiEvent(
      { seq: 2, timestampMs: clock, topic: "vitals", event: { kind: "vitals-updated" } },
      self,
    );

    // Task-fail flush.
    rec.recordLiveApiEvent(
      {
        seq: 3,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "system",
          message: "Your missile attack hit the environment.",
        },
      },
      self,
    );
    rec.recordTaskFail("combat", "boom");

    // Shutdown flush via stopRecording.
    rec.recordLiveApiEvent(
      {
        seq: 4,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "defender-notification",
            attackerName: "Drudge",
            damage: 5,
            damageLocation: "torso",
            damageType: "Bludgeon",
            healthPercent: 0.95,
            criticalHit: false,
          },
        },
      },
      self,
    );
    rec.stopRecording();

    const events = readJsonl(status.filePath);
    const outcomeEvents = events.filter((e) => e.kind === "combat-outcomes");
    expect(outcomeEvents.map((e) => (e.kind === "combat-outcomes" ? e.reason : ""))).toEqual([
      "periodic",
      "task-fail",
      "shutdown",
    ]);

    // Hit-only shutdown flush must NOT clutter timeline.
    const timeline = buildSessionTimeline(
      outcomeEvents.filter(
        (e) => e.kind === "combat-outcomes" && e.reason === "shutdown",
      ) as unknown as Record<string, unknown>[],
    );
    expect(timeline).toEqual([]);
  });

  it("counts lethal killer-notification blows as landedOut and keeps newest combat-outcomes under saturated timeline cap", () => {
    const rootDir = createTempDir();
    let clock = 1_790_000_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "Tester",
      now: () => clock,
    });
    const status = rec.getStatus();
    const self = makeSelf();

    // One-shot kill: targeted cast -> component burn -> killer-notification (no damage chat line).
    rec.recordLiveApiEvent(
      {
        seq: 0,
        timestampMs: clock,
        topic: "vitals",
        event: { kind: "vitals-updated" },
      },
      makeSelf({ health: 7, healthMax: 150, mana: 83, manaMax: 100 }),
    );
    rec.recordLiveApiEvent(
      {
        seq: 1,
        timestampMs: clock,
        topic: "combat",
        event: { kind: "spell-cast-target-updated", target: 0x80dd9c87 },
      },
      self,
    );
    clock += 1_000;
    rec.recordLiveApiEvent(
      {
        seq: 2,
        timestampMs: clock,
        topic: "chat",
        event: {
          kind: "chat",
          channel: "magic",
          message: "The spell consumed the following components: Prismatic Taper, Prismatic Taper",
        },
      },
      self,
    );
    clock += 50;
    rec.recordLiveApiEvent(
      {
        seq: 3,
        timestampMs: clock,
        topic: "combat",
        event: {
          kind: "combat-feedback",
          detail: {
            kind: "killer-notification",
            deathMessage: "Banderling Scout is dessicated by your attack!",
          },
        },
      },
      self,
    );
    clock += ZERO_OUTCOME_CAST_WINDOW_MS + 100;
    rec.recordTaskFinish("combat", "Killed Scout");

    const events = readJsonl(status.filePath);
    const out = events.find((e) => e.kind === "combat-outcomes");
    if (out?.kind !== "combat-outcomes") throw new Error("expected combat-outcomes event");
    expect(out.landedOut).toBe(1);
    expect(out.zeroOutcomeCasts).toBe(0);
    expect(out.minHpPct).toBe(4.7);
    expect(out.minManaPct).toBe(83);

    // Case A: high-priority saturation must still preserve the latest combat-outcomes line.
    const t0 = 1_798_763_400_000;
    const highSaturated: Record<string, unknown>[] = [];
    highSaturated.push({
      ts: t0,
      kind: "combat-outcomes",
      reason: "periodic",
      evadedOut: 2,
      evadedIn: 0,
      resistedOut: 1,
      resistedIn: 0,
      fizzled: 0,
      envHit: 0,
      landedOut: 4,
      landedIn: 0,
      zeroOutcomeCasts: 0,
    });
    for (let i = 0; i < 30; i++) {
      highSaturated.push({
        ts: t0 + (i + 1) * 1_000,
        kind: "struggle",
        category: "task-failed",
        summary: `fail-${i}`,
      });
    }
    const highCapped = buildSessionTimeline(highSaturated, 0, 15);
    expect(highCapped.length).toBeLessThanOrEqual(15);
    expect(highCapped.some((l) => l.includes("outcomes: evOut=2 (33%) resOut=1"))).toBe(true);

    // Case B: normal-entry truncation must anchor the tail normal entry alongside combat-outcomes.
    const normalSaturated: Record<string, unknown>[] = [];
    for (let i = 0; i < 5; i++) {
      normalSaturated.push({
        ts: t0 + i * 1_000,
        kind: "struggle",
        category: "task-failed",
        summary: `fail-${i}`,
      });
    }
    normalSaturated.push({
      ts: t0 + 10_000,
      kind: "combat-outcomes",
      reason: "periodic",
      evadedOut: 2,
      evadedIn: 0,
      resistedOut: 1,
      resistedIn: 0,
      fizzled: 0,
      envHit: 0,
      landedOut: 4,
      landedIn: 0,
      zeroOutcomeCasts: 0,
    });
    for (let i = 0; i < 20; i++) {
      normalSaturated.push({
        ts: t0 + 15_000 + i * 1_000,
        kind: "task-start",
        task: "travel",
        args: { step: String(i) },
      });
    }
    const capped = buildSessionTimeline(normalSaturated, 0, 15);
    expect(capped.length).toBeLessThanOrEqual(15);
    expect(capped.some((l) => l.includes("outcomes: evOut=2 (33%) resOut=1"))).toBe(true);
    expect(capped.some((l) => l.includes("start travel (--step 19)"))).toBe(true);
  });

  it("dedupes duplicate error-notice fizzles and paired chat+error-notice fizzles", () => {
    const rootDir = createTempDir();
    let clock = 1_700_000_000_000;
    const rec = new SessionRecorder({
      rootDir,
      characterName: () => "Tester",
      now: () => clock,
    });
    const status = rec.startRecording({ label: "fizzle-dedupe", keyframes: false });
    const self = makeSelf({ lifecycle: "in-world", landblockId: "0x00010001", burden: 0.4 });

    // Duplicate error-notice fizzles within the 2.5s lastErrorKey guard -> count once.
    rec.recordLiveApiEvent(
      {
        seq: 1,
        timestampMs: clock,
        topic: "errors",
        event: {
          kind: "error-notice",
          source: "wire",
          message: "Your spell fizzled.",
          weenieError: "YourSpellFizzled",
        },
      },
      self,
    );
    clock += 800;
    rec.recordLiveApiEvent(
      {
        seq: 2,
        timestampMs: clock,
        topic: "errors",
        event: {
          kind: "error-notice",
          source: "wire",
          message: "Your spell fizzled.",
          weenieError: "YourSpellFizzled",
        },
      },
      self,
    );

    // Next distinct fizzle emits paired chat + error-notice 100ms apart -> count once.
    clock += 3_000;
    rec.recordLiveApiEvent(
      {
        seq: 3,
        timestampMs: clock,
        topic: "chat",
        event: { kind: "chat", channel: "magic", message: "Your spell fizzled!" },
      },
      self,
    );
    clock += 100;
    rec.recordLiveApiEvent(
      {
        seq: 4,
        timestampMs: clock,
        topic: "errors",
        event: {
          kind: "error-notice",
          source: "wire",
          message: "Your spell fizzled.",
          weenieError: "YourSpellFizzled",
        },
      },
      self,
    );

    rec.recordTaskFinish("combat", "Done");
    const events = readJsonl(status.filePath);
    const out = events.find((e) => e.kind === "combat-outcomes");
    if (out?.kind !== "combat-outcomes") throw new Error("expected combat-outcomes event");
    expect(out.fizzled).toBe(2);
  });
});
