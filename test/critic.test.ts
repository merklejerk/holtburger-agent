import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildCriticBrief,
  CRITIC_DISMISSED_COOLDOWN_MS,
  CRITIC_MIN_ACTIVITY_EVENTS,
  DEFAULT_CRITIC_CADENCE_MS,
  filterOpenFindingsForOwner,
  getRecentDismissedKeys,
  loadCriticFindings,
  MAX_FINDINGS_PER_CRITIC_RUN,
  recordCriticFindings,
  resolveCriticCadenceMs,
  resolveCriticFinding,
  shouldRunCriticCheckin,
} from "../src/sdk/critic.js";

describe("critic findings ledger & gating", () => {
  const tmpDirs: string[] = [];

  function makeRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-critic-"));
    tmpDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces MAX_FINDINGS_PER_CRITIC_RUN, dedupes open keys, and respects 24h dismissal cooldown with high-severity escalation override", () => {
    const root = makeRoot();
    const t0 = 1_798_700_000_000;

    // Exceeding MAX_FINDINGS_PER_CRITIC_RUN must reject loudly.
    const tooMany = Array.from({ length: MAX_FINDINGS_PER_CRITIC_RUN + 1 }, (_, i) => ({
      owner: "sre",
      severity: "medium",
      dedupeKey: `issue-${i}`,
      evidenceTs: t0 + i * 1000,
      symptom: `Symptom ${i}`,
      hypothesis: `Hypothesis ${i}`,
    }));
    expect(() => recordCriticFindings(root, tooMany, { now: t0 })).toThrow(
      `at most ${MAX_FINDINGS_PER_CRITIC_RUN}`,
    );

    // Record 2 distinct findings (1 strategist, 1 sre).
    const first = recordCriticFindings(
      root,
      [
        {
          owner: "strategist",
          severity: "medium",
          dedupeKey: "Missing Impen Armor!",
          evidenceTs: t0 - 5000,
          symptom: "0/8 worn armor has Impenetrability",
          hypothesis: "Item Enchantment untrained while buffbots cannot cast armor buffs",
        },
        {
          owner: "sre",
          severity: "high",
          dedupeKey: "flee-worsened",
          evidenceTs: t0 - 2000,
          symptom: "Flee ended with 9 attackers vs 6 before flee",
          hypothesis: "Outdoor flee ray ran into unaggroed spawns",
        },
      ],
      { characterKey: "coldeve:clank-0x5006d548", now: t0 },
    );
    expect(first.recorded).toHaveLength(2);
    expect(first.recorded[0]?.dedupeKey).toBe("missing-impen-armor");
    expect(first.openCount).toBe(2);

    // Re-recording the same open key must skip cleanly.
    const dup = recordCriticFindings(
      root,
      {
        owner: "strategist",
        severity: "medium",
        dedupeKey: "missing-impen-armor",
        evidenceTs: t0,
        symptom: "Duplicate symptom",
        hypothesis: "Duplicate hypothesis",
      },
      { characterKey: "coldeve:clank-0x5006d548", now: t0 + 1000 },
    );
    expect(dup.recorded).toHaveLength(0);
    expect(dup.skipped[0]?.reason).toBe("already-open");

    // Pull-side filtering isolates strategist findings by characterKey and sre findings globally.
    const all = loadCriticFindings(root);
    expect(filterOpenFindingsForOwner(all, "strategist", "coldeve:clank-0x5006d548")).toHaveLength(
      1,
    );
    expect(filterOpenFindingsForOwner(all, "strategist", "coldeve:other-0x50000002")).toHaveLength(
      0,
    );
    expect(filterOpenFindingsForOwner(all, "sre")).toHaveLength(1);

    // Dismiss the medium strategist finding -> suppressed for 24h at medium, but allowed if escalated to high.
    const stratId = first.recorded[0]?.id ?? "";
    resolveCriticFinding(root, stratId, {
      status: "dismissed",
      by: "strategist",
      note: "Holding credits for lv 70",
      now: t0 + 2000,
    });
    expect(getRecentDismissedKeys(loadCriticFindings(root), t0 + 3000)).toEqual([
      {
        dedupeKey: "missing-impen-armor",
        owner: "strategist",
        severity: "medium",
        resolutionNote: "Holding credits for lv 70",
      },
    ]);

    const suppressed = recordCriticFindings(
      root,
      {
        owner: "strategist",
        severity: "medium",
        dedupeKey: "missing-impen-armor",
        evidenceTs: t0 + 5000,
        symptom: "Still 0/8 Impen",
        hypothesis: "Still untrained",
      },
      { characterKey: "coldeve:clank-0x5006d548", now: t0 + 6000 },
    );
    expect(suppressed.recorded).toHaveLength(0);
    expect(suppressed.skipped[0]?.reason).toBe("dismissed-cooldown");

    // Escalation medium -> high overrides the dismissal cooldown.
    const escalated = recordCriticFindings(
      root,
      {
        owner: "strategist",
        severity: "high",
        dedupeKey: "missing-impen-armor",
        evidenceTs: t0 + 10_000,
        symptom: "Died twice to melee crits with 0/8 Impen",
        hypothesis: "Armor mitigation critically low without Impenetrability",
      },
      { characterKey: "coldeve:clank-0x5006d548", now: t0 + 11_000 },
    );
    expect(escalated.recorded).toHaveLength(1);

    // After dismissal cooldown expires, medium can be recorded again.
    const sreId = first.recorded[1]?.id ?? "";
    resolveCriticFinding(root, sreId, {
      status: "addressed",
      by: "sre",
      note: "Patched chooseFleeDestination",
      now: t0 + 5000,
    });
    // Old evidenceTs <= resolvedAt is suppressed as already-addressed.
    const oldEvidence = recordCriticFindings(
      root,
      {
        owner: "sre",
        severity: "high",
        dedupeKey: "flee-worsened",
        evidenceTs: t0 + 4000,
        symptom: "Stale evidence before fix",
        hypothesis: "Old incident",
      },
      { now: t0 + CRITIC_DISMISSED_COOLDOWN_MS + 10_000 },
    );
    expect(oldEvidence.skipped[0]?.reason).toBe("already-addressed");
  });

  it("gates cadence check-ins on real activity and parses env cadence cleanly", () => {
    expect(resolveCriticCadenceMs(undefined)).toBe(DEFAULT_CRITIC_CADENCE_MS);
    expect(resolveCriticCadenceMs("0")).toBe(0);

    const idleDigest = {
      window: { sinceTs: 0, latestTs: 60_000, durationMin: 1, eventCount: 5 },
      gameplay: {
        deaths: 0,
        overwhelmedAborts: 0,
        kills: 0,
        killsPerHour: null,
        avgTtkSec: null,
        ttkByCreature: {},
        targetSwitches: 0,
        targetSwitchesPerKill: null,
        unlootedKills: 0,
        arrowsPerKill: null,
        travelMs: 0,
        travelTimeShare: null,
      },
      anomalies: { counts: {}, repros: {} },
    };
    expect(shouldRunCriticCheckin(idleDigest)).toBe(false);

    // Active window with kills triggers Critic.
    expect(
      shouldRunCriticCheckin({
        ...idleDigest,
        window: { ...idleDigest.window, eventCount: CRITIC_MIN_ACTIVITY_EVENTS },
        gameplay: { ...idleDigest.gameplay, kills: 2 },
      }),
    ).toBe(true);

    // Death always triggers Critic even with few events.
    expect(
      shouldRunCriticCheckin({
        ...idleDigest,
        gameplay: { ...idleDigest.gameplay, deaths: 1 },
      }),
    ).toBe(true);

    const brief = buildCriticBrief({
      reason: "cadence",
      detail: "15m check-in",
      sessionFile: "/tmp/s.jsonl",
      sinceTs: 12345,
      openFindingCount: 1,
    });
    expect(brief).toContain("CRITIC.md");
    expect(brief).toContain("./bot critic context --since 12345");
    expect(brief).toContain("./bot critic record");
  });
});
