import { describe, expect, it } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  BURDEN_UNITS_PER_STRENGTH,
  buildLoadoutDigest,
  buildProgressionDigest,
  collectLaunchWarnings,
  DEFAULT_AMMO_BURDEN_UNITS,
  EXPIRING_BUFF_THRESHOLD_SEC,
  evaluateBurdenGuard,
  formatInventorySlotsWarning,
  HIGH_BURDEN_WARNING_THRESHOLD,
  LOW_FREE_SLOTS_WARNING_THRESHOLD,
  MAX_CHEAPEST_NEXT_RANKS,
  MAX_MAIN_PACK_SLOTS,
  MAX_SIDE_PACKS,
  MIN_ARMOR_PIECES_FOR_IMPEN_WARNING,
  OVERBURDENED_THRESHOLD,
  SPECIALIZATION_CREDITS_CAP,
  summarizeInventorySlots,
} from "../src/sdk/audit-loadout.js";
import {
  buildSessionDigest,
  CLI_STEER_CORRELATION_MS,
  DEATH_DEDUPE_MS,
  FLEE_PING_PONG_WINDOW_MS,
  SRE_ANOMALY_SPIKE_THRESHOLD,
  SRE_TARGET_THRASH_MIN_KILLS,
  SRE_TARGET_THRASH_RATIO,
  YOURE_TOO_BUSY_DEDUPE_MS,
} from "../src/sdk/audit-session.js";
import {
  buildSessionTimeline,
  MAX_TIMELINE_LINES,
  TIMELINE_IDLE_GAP_MS,
} from "../src/sdk/audit-timeline.js";
import type { StrategistGearDetail } from "../src/sdk/strategy.js";

function makeGear(
  overrides: Partial<StrategistGearDetail> & { guid: number; name: string },
): StrategistGearDetail {
  return {
    location: "equipped",
    appraised: true,
    weaponProfile: null,
    armorProfile: null,
    inspection: null,
    keyProps: {},
    ...overrides,
  };
}

describe("buildLoadoutDigest", () => {
  it("flags missing protections, expiring buffs, dead jewelry, Vitae cliffs, and unbuffed armor upgrades", () => {
    const digest = buildLoadoutDigest({
      self: { burden: 0.52 },
      sheet: {
        vitae: 1,
        attributes: [{ attrType: "StrengthAttr", current: 200 }],
        skills: [
          {
            stat: { skillType: "ArcaneLore", training: "Specialized", base: 192 },
            current: 200,
          },
        ],
      } as unknown as LiveApiSchemas["CharacterSheetView"],
      knownSpells: [
        { id: 1330, name: "Strength Self IV" },
        { id: 1351, name: "Endurance Self III" },
        { id: 1352, name: "Endurance Self IV" },
      ],
      enchantments: {
        instances: [
          {
            kind: "beneficial",
            key: { spellId: 1330, layer: 1 },
            spellCategory: 1,
            remainingSeconds: EXPIRING_BUFF_THRESHOLD_SEC - 60,
          },
          // Overridden lower layer in same category must NOT false-alarm when effective layer is fresh.
          {
            kind: "beneficial",
            key: { spellId: 1351, layer: 1 },
            spellCategory: 2,
            remainingSeconds: 10,
          },
          {
            kind: "beneficial",
            key: { spellId: 1352, layer: 1 },
            spellCategory: 2,
            remainingSeconds: 1200,
          },
        ],
        groups: [
          {
            affectedStat: { kind: "resistance", key: "fire" },
            effective: { spellId: 1092 },
            overridden: [{ spellId: 1091 }],
          },
          {
            affectedStat: { kind: "resistance", key: "slash" },
            effective: { spellId: 1112 },
            overridden: [],
          },
        ],
      } as unknown as LiveApiSchemas["ResolvedEnchantments"],
      equipmentDetails: [
        makeGear({
          guid: 0x800006c4,
          name: "Bandana",
          slots: ["head-wear"],
          inspection: {
            details: {
              armor: { unbuffed: 218, effective: 368 },
              coverage: ["Head"],
              spells: [{ id: 1485, role: "active-enchantment" }],
              useRequirements: [
                { type: "skill", data: { skill: "ArcaneLore", requirement: { minimum: 189 } } },
              ],
            },
          } as unknown as LiveApiSchemas["ObjectInspectionView"],
        }),
        makeGear({
          guid: 0x8000364e,
          name: "Chainmail Breastplate",
          slots: ["chest-armor"],
          inspection: {
            details: { armor: { unbuffed: 100, effective: 200 }, coverage: ["Chest"] },
          } as unknown as LiveApiSchemas["ObjectInspectionView"],
        }),
        makeGear({
          guid: 0x80002adf,
          name: "Bracelet",
          slots: ["wrist-wear-right"],
          inspection: {
            details: { spells: [{ id: 1091, role: "item" }] },
          } as unknown as LiveApiSchemas["ObjectInspectionView"],
        }),
      ],
      backpackGearDetails: [
        makeGear({
          guid: 0x800016b1,
          name: "Chainmail Shirt",
          location: "backpack",
          keyProps: { EncumbranceVal: 1132, ArmorLevel: 215 },
          inspection: {
            details: { armor: { unbuffed: 215 }, coverage: ["Chest"] },
          } as unknown as LiveApiSchemas["ObjectInspectionView"],
        }),
        // Active-enchantment Impen-inflated pack item with null unbuffed must NOT be flagged.
        makeGear({
          guid: 0x80000b68,
          name: "Inflated Bandana",
          location: "backpack",
          keyProps: { ArmorLevel: 318 },
          inspection: {
            details: {
              armor: { effective: 318, enchantment: "beneficial", unbuffed: null },
              coverage: ["Head"],
              spells: [{ id: 1485, role: "active-enchantment" }],
            },
          } as unknown as LiveApiSchemas["ObjectInspectionView"],
        }),
        // Latent `role: "item"` Impen with `enchantment: null` reports real unbuffed AL (h3d leaves unbuffed null).
        makeGear({
          guid: 0x80001199,
          name: "Leather Hauberk",
          location: "backpack",
          keyProps: { ArmorLevel: 213 },
          inspection: {
            details: {
              armor: { effective: 213, enchantment: null, unbuffed: null },
              coverage: ["Chest"],
              spells: [{ id: 1485, role: "item" }],
            },
          } as unknown as LiveApiSchemas["ObjectInspectionView"],
        }),
      ],
    });

    expect(digest.missingProtections).toEqual(["acid", "bludgeon", "cold", "electric", "pierce"]);
    expect(digest.expiringBuffs.map((b) => b.spellName)).toEqual(["Strength Self IV"]);
    expect(digest.overriddenJewelry.map((j) => j.guid)).toEqual(["0x80002ADF"]);
    expect(digest.arcaneLore).toMatchObject({ base: 192, maxEquippedReq: 189, margin: 3 });
    expect(digest.armorCoverage.map((a) => a.guid)).toEqual(["0x800006C4", "0x8000364E"]);
    expect(digest.missingCoverage).toContain("feet");
    expect(digest.backpackArmorUpgrades).toEqual([
      expect.objectContaining({ guid: "0x800016B1", deltaAl: 115, activable: true }),
      expect.objectContaining({ guid: "0x80001199", deltaAl: 113, activable: true }),
    ]);
  });

  it("includes active-Impen worn gear in armorCoverage when h3d omits unbuffed and flags 0-mana items", () => {
    const digest = buildLoadoutDigest({
      equipmentDetails: [
        makeGear({
          guid: 0x800016b1,
          name: "Chainmail Shirt",
          slots: ["chest-armor"],
          keyProps: { ArmorLevel: 315, ItemCurMana: 0, ItemMaxMana: 500 },
          inspection: {
            details: {
              armor: { effective: 315, enchantment: "beneficial", unbuffed: null },
              coverage: ["Chest"],
              mana: { current: 0, max: 500 },
              spells: [
                { id: 1092, role: "item" },
                { id: 1484, role: "active-enchantment" },
              ],
            },
          } as unknown as LiveApiSchemas["ObjectInspectionView"],
        }),
      ],
    });

    expect(digest.armorCoverage).toEqual([
      {
        guid: "0x800016B1",
        name: "Chainmail Shirt",
        coverage: ["chest"],
        unbuffedAl: null,
        effectiveAl: 315,
        hasImpenetrability: true,
      },
    ]);
    expect(digest.missingCoverage).toContain("feet");
    expect(digest.zeroManaEquipped).toEqual([
      {
        guid: "0x800016B1",
        name: "Chainmail Shirt",
        slots: ["chest-armor"],
        currentMana: 0,
        maxMana: 500,
      },
    ]);
    expect(digest.warnings.some((w) => w.includes("0-mana equipped enchanted item"))).toBe(true);
    expect(digest.warnings.some((w) => w.includes("Uncovered armor slot(s)"))).toBe(true);
  });

  it("suppresses missingCoverage false positives when equipped armor is unappraised after reconnect", () => {
    const withUnappraisedArmor = buildLoadoutDigest({
      equipmentDetails: [
        makeGear({
          guid: 0x800016b1,
          name: "Chainmail Shirt",
          slots: ["chest-armor", "abdomen-armor", "upper-arm-armor"],
          inspection: null,
        }),
        makeGear({
          guid: 0x80006b95,
          name: "Tetsubo Slugger",
          slots: ["two-handed"],
          inspection: null,
        }),
      ],
    });
    expect(withUnappraisedArmor.missingCoverage).toEqual([]);

    // Unappraised weapons (e.g. `two-handed`, `main-hand`) must not masquerade as body armor.
    const weaponOnly = buildLoadoutDigest({
      equipmentDetails: [
        makeGear({
          guid: 0x80006b95,
          name: "Tetsubo Slugger",
          slots: ["two-handed"],
          inspection: null,
        }),
      ],
    });
    expect(weaponOnly.missingCoverage).toHaveLength(9);
  });

  it("warns on high burden in buildLoadoutDigest", () => {
    const digest = buildLoadoutDigest({
      self: { burden: HIGH_BURDEN_WARNING_THRESHOLD },
    });
    expect(digest.warnings.some((w) => w.includes("High burden:"))).toBe(true);
  });

  it("classifies burden thresholds cleanly in evaluateBurdenGuard", () => {
    expect(evaluateBurdenGuard(null)).toEqual({
      level: "ok",
      burden: null,
      pct: null,
      warning: null,
    });
    expect(evaluateBurdenGuard(HIGH_BURDEN_WARNING_THRESHOLD - 0.01).level).toBe("ok");
    const high = evaluateBurdenGuard(HIGH_BURDEN_WARNING_THRESHOLD);
    expect(high.level).toBe("high");
    expect(high.warning).toContain("High burden:");
    const over = evaluateBurdenGuard(OVERBURDENED_THRESHOLD + 0.243);
    expect(over.level).toBe("overburdened");
    expect(over.pct).toBe(124);
    expect(over.warning).toContain("OVERBURDENED:");
    expect(over.warning).toContain("--allow-overburdened");
  });

  it("collects burden, inventory slot, side pack, and expiring buff warnings in collectLaunchWarnings", () => {
    const summary = collectLaunchWarnings({
      self: { guid: 100, burden: OVERBURDENED_THRESHOLD + 0.1 },
      inventory: {
        containers: [
          {
            guid: 100,
            name: "Main",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            pendingItemCount: 0,
            items: [],
          },
        ],
        openWorldContainer: null,
      } as unknown as LiveApiSchemas["InventoryView"],
      enchantments: {
        groups: [],
        instances: [
          {
            kind: "beneficial",
            key: { spellId: 42 },
            spellCategory: 42,
            remainingSeconds: Math.max(1, EXPIRING_BUFF_THRESHOLD_SEC - 60),
          },
        ],
      } as unknown as LiveApiSchemas["ResolvedEnchantments"],
      knownSpells: [{ id: 42, name: "Strength Self VI" }],
    });

    expect(summary.burden).toBe(1.1);
    expect(summary.sidePackCount).toBe(0);
    expect(summary.inventorySlots?.free).toBe(MAX_MAIN_PACK_SLOTS);
    expect(summary.expiringBuffs).toHaveLength(1);
    expect(summary.expiringBuffs[0]?.spellName).toBe("Strength Self VI");
    expect(summary.warnings.some((w) => w.includes("OVERBURDENED:"))).toBe(true);
    expect(summary.warnings.some((w) => w.includes(`0/${MAX_SIDE_PACKS} side packs`))).toBe(true);
    expect(summary.warnings.some((w) => w.includes("Strength Self VI"))).toBe(true);
  });
});

describe("buildSessionDigest", () => {
  it("groups gameplay TTK, anomaly repros, and triggers SRE on spikes", () => {
    const t0 = 1_000_000;
    const events: Record<string, unknown>[] = [
      {
        ts: t0 + 1000,
        kind: "task-beat",
        category: "combat",
        summary: "Engaged Tumerok Major (melee/stand)",
        data: { targetGuid: "0x80001111", target: "Tumerok Major" },
      },
      {
        ts: t0 + 5000,
        kind: "task-beat",
        category: "combat",
        summary: "Cleared Tumerok Major (kill #1)",
        data: { targetGuid: "0x80001111", target: "Tumerok Major" },
      },
      {
        ts: t0 + 60_000,
        kind: "struggle",
        category: "error-notice",
        summary: "wire: You're too busy!",
        details: { message: "You're too busy!" },
      },
    ];
    for (let i = 0; i < SRE_ANOMALY_SPIKE_THRESHOLD; i++) {
      events.push({
        ts: t0 + 10_000 + i * 1000,
        kind: "struggle",
        category: "nav",
        summary: "Navigation stuck (edge-drop)",
        details: { stuckDetail: { reason: "edge-drop" }, landblockId: "0x5777017C" },
      });
    }

    const digest = buildSessionDigest(events, t0);
    expect(digest.gameplay.kills).toBe(1);
    expect(digest.gameplay.avgTtkSec).toBe(4);
    expect(digest.gameplay.ttkByCreature["Tumerok Major"]).toEqual({ kills: 1, avgSec: 4 });
    expect(digest.anomalies.counts["edge-drop"]).toBe(SRE_ANOMALY_SPIKE_THRESHOLD);
    expect(digest.anomalies.counts.YoureTooBusy).toBe(1);
    expect(digest.anomalies.repros["edge-drop"]?.[0]?.landblockId).toBe("0x5777017C");
    expect(digest.shouldTriggerSre).toBe(true);
    expect(digest.sreReasons).toEqual([`${SRE_ANOMALY_SPIKE_THRESHOLD}x edge-drop`]);
  });

  it("dedupes paired death notifications and bounds durationMin to event span when sinceTs is 0", () => {
    const t0 = 1_798_600_000_000;
    const events: Record<string, unknown>[] = [
      {
        ts: t0,
        kind: "struggle",
        category: "death",
        summary: "You catch K'nath Ban'ry's attack, with dire consequences!",
      },
      {
        ts: t0 + 1,
        kind: "struggle",
        category: "death",
        summary: "+Chonk catches K'nath Ban'ry's attack, with dire consequences!",
      },
      {
        ts: t0 + DEATH_DEDUPE_MS + 1_000,
        kind: "struggle",
        category: "death",
        summary: "Second distinct death",
      },
      {
        ts: t0 + 10 * 60_000,
        kind: "task-beat",
        category: "combat",
        summary: "Cleared Drudge (kill #1)",
        data: { targetGuid: "0x80009999" },
      },
    ];

    const digest = buildSessionDigest(events, 0);
    expect(digest.gameplay.deaths).toBe(2);
    expect(digest.window.durationMin).toBe(10);
    expect(digest.gameplay.killsPerHour).toBe(6);
  });

  it("counts combat attack-done ActionCancelled and YoureTooBusy errors toward SRE spikes", () => {
    const t0 = 2_000_000;
    const events: Record<string, unknown>[] = [];
    for (let i = 0; i < SRE_ANOMALY_SPIKE_THRESHOLD; i++) {
      events.push({
        ts: t0 + i * 500,
        kind: "struggle",
        category: "combat",
        summary: "Attack interrupted: ActionCancelled",
        details: { outcome: "interrupted", error: "ActionCancelled" },
      });
    }
    events.push({
      ts: t0 + 10_000,
      kind: "struggle",
      category: "combat",
      summary: "Attack interrupted: YoureTooBusy",
      details: { outcome: "interrupted", error: "YoureTooBusy" },
    });

    const digest = buildSessionDigest(events, t0);
    expect(digest.anomalies.counts["action-cancelled"]).toBe(SRE_ANOMALY_SPIKE_THRESHOLD);
    expect(digest.anomalies.counts.YoureTooBusy).toBe(1);
    expect(digest.shouldTriggerSre).toBe(true);
    expect(digest.sreReasons).toEqual([`${SRE_ANOMALY_SPIKE_THRESHOLD}x action-cancelled`]);
  });

  it("ignores reflex-induced ActionCancelled interrupts while still flagging real bursts and failures", () => {
    const t0 = 3_000_000;
    const events: Record<string, unknown>[] = [];
    // Blocking heal interrupts (cancel followed ~1.6s later by reflex beat).
    for (let i = 0; i < SRE_ANOMALY_SPIKE_THRESHOLD; i++) {
      events.push(
        {
          ts: t0 + i * 30_000,
          kind: "struggle",
          category: "combat",
          summary: "Attack interrupted: ActionCancelled",
          details: { outcome: "interrupted", error: "ActionCancelled" },
        },
        {
          ts: t0 + i * 30_000 + 1_600,
          kind: "task-beat",
          category: "reflex",
          summary: "Survival reflex (heal): used Peerless Healing Kit",
        },
      );
    }
    // Non-blocking reflex beat immediately before its swing-cancel notification.
    events.push(
      {
        ts: t0 + 120_000,
        kind: "task-beat",
        category: "reflex",
        summary: "Survival reflex (heal): used Peerless Healing Kit",
      },
      {
        ts: t0 + 120_200,
        kind: "struggle",
        category: "combat",
        summary: "Attack interrupted: ActionCancelled",
        details: { outcome: "interrupted", error: "ActionCancelled" },
      },
    );
    expect(buildSessionDigest(events, t0).anomalies.counts["action-cancelled"] ?? 0).toBe(0);

    // One reflex beat must not mask a real multi-cancel burst + outcome:"failed" event.
    const realBurst: Record<string, unknown>[] = [
      {
        ts: t0,
        kind: "struggle",
        category: "combat",
        summary: "Attack interrupted: ActionCancelled",
        details: { outcome: "interrupted", error: "ActionCancelled" },
      },
      {
        ts: t0 + 300,
        kind: "struggle",
        category: "combat",
        summary: "Attack interrupted: ActionCancelled",
        details: { outcome: "interrupted", error: "ActionCancelled" },
      },
      {
        ts: t0 + 600,
        kind: "struggle",
        category: "combat",
        summary: "Attack interrupted: ActionCancelled",
        details: { outcome: "interrupted", error: "ActionCancelled" },
      },
      {
        ts: t0 + 900,
        kind: "task-beat",
        category: "reflex",
        summary: "Survival reflex (heal): used Peerless Healing Kit",
      },
      {
        ts: t0 + 1_200,
        kind: "struggle",
        category: "combat",
        summary: "Attack failed: ActionCancelled",
        details: { outcome: "failed", error: "ActionCancelled" },
      },
    ];
    const burstDigest = buildSessionDigest(realBurst, t0);
    expect(burstDigest.anomalies.counts["action-cancelled"]).toBe(SRE_ANOMALY_SPIKE_THRESHOLD);
    expect(burstDigest.shouldTriggerSre).toBe(true);
  });

  it("excludes normal closed-door steer endings from SRE anomaly counts while keeping other nav stucks", () => {
    const t0 = 1_700_000_000_000;
    const events: Record<string, unknown>[] = [
      {
        ts: t0,
        kind: "struggle",
        category: "nav",
        summary: "Navigation stuck (closed-door)",
        details: {
          outcome: "stuck",
          stuckDetail: { reason: "closed-door" },
          landblockId: "0x0166015A",
        },
      },
      {
        ts: t0 + 1_000,
        kind: "struggle",
        category: "nav",
        summary: "Navigation stuck (static-obstacle)",
        details: {
          outcome: "stuck",
          stuckDetail: { reason: "static-obstacle" },
          landblockId: "0x0166015A",
        },
      },
    ];
    const digest = buildSessionDigest(events, t0);
    expect(digest.anomalies.counts["closed-door"]).toBeUndefined();
    expect(digest.anomalies.counts["static-obstacle"]).toBe(1);
  });

  it("ignores reflex-induced YoureTooBusy, dedupes paired notices, and covers slower reflex heals", () => {
    const t0 = 1_800_000_000_000;
    const events: Record<string, unknown>[] = [
      // Tincture reflex followed by paired wire + combat YoureTooBusy must not trigger SRE.
      {
        ts: t0,
        kind: "task-beat",
        category: "reflex",
        summary: "Survival reflex (stamina): consumed Stamina Tincture",
      },
      {
        ts: t0 + 20,
        kind: "struggle",
        category: "error-notice",
        summary: "wire: You're too busy!",
        details: { message: "You're too busy!" },
      },
      {
        ts: t0 + 21,
        kind: "struggle",
        category: "combat",
        summary: "Attack interrupted: YoureTooBusy",
        details: { outcome: "interrupted", error: "YoureTooBusy" },
      },
      // Slow healing kit followed 1.7s later by ActionCancelled is still reflex-induced.
      {
        ts: t0 + 10_000,
        kind: "task-beat",
        category: "reflex",
        summary: "Survival reflex (heal): used Treated Healing Kit",
      },
      {
        ts: t0 + 11_700,
        kind: "struggle",
        category: "combat",
        summary: "Attack interrupted: ActionCancelled",
        details: { outcome: "interrupted", error: "ActionCancelled" },
      },
      // Unprovoked paired YoureTooBusy counts once, not twice.
      {
        ts: t0 + 30_000,
        kind: "struggle",
        category: "error-notice",
        summary: "wire: You're too busy!",
        details: { message: "You're too busy!" },
      },
      {
        ts: t0 + 30_000 + Math.min(10, YOURE_TOO_BUSY_DEDUPE_MS),
        kind: "struggle",
        category: "combat",
        summary: "Attack interrupted: YoureTooBusy",
        details: { outcome: "interrupted", error: "YoureTooBusy" },
      },
      // Second distinct unprovoked occurrence > dedupe window counts separately.
      {
        ts: t0 + 30_000 + YOURE_TOO_BUSY_DEDUPE_MS + 100,
        kind: "struggle",
        category: "combat",
        summary: "Attack interrupted: YoureTooBusy",
        details: { outcome: "interrupted", error: "YoureTooBusy" },
      },
    ];
    const digest = buildSessionDigest(events, t0);
    expect(digest.anomalies.counts["action-cancelled"] ?? 0).toBe(0);
    expect(digest.anomalies.counts.YoureTooBusy).toBe(2);
    expect(digest.shouldTriggerSre).toBe(false);
  });

  it("ignores expected AC inventory-save rejections while still triggering on unexpected ones", () => {
    const t0 = 1_798_600_000_000;
    const expectedOnly: Record<string, unknown>[] = [
      {
        ts: t0,
        kind: "struggle",
        category: "error-notice",
        summary: "wire: Inventory save failed for 0x8088AAB6: Attuned item.",
        details: {
          source: "wire",
          message: "Inventory save failed for 0x8088AAB6: Attuned item.",
        },
      },
      {
        ts: t0 + 1_000,
        kind: "struggle",
        category: "error-notice",
        summary:
          "wire: Inventory save failed for 0x80EAFD22: You have solved this quest too recently.",
        details: {
          source: "wire",
          message: "Inventory save failed for 0x80EAFD22: You have solved this quest too recently.",
        },
      },
      {
        ts: t0 + 2_000,
        kind: "struggle",
        category: "error-notice",
        summary:
          "wire: Inventory save failed for 0x80E4E267: You have solved this quest too many times.",
        details: {
          source: "wire",
          message:
            "Inventory save failed for 0x80E4E267: You have solved this quest too many times.",
        },
      },
    ];
    const benignDigest = buildSessionDigest(expectedOnly, t0);
    expect(benignDigest.anomalies.counts["inventory-save-failed"] ?? 0).toBe(0);
    expect(benignDigest.shouldTriggerSre).toBe(false);

    const unexpected: Record<string, unknown>[] = Array.from(
      { length: SRE_ANOMALY_SPIKE_THRESHOLD },
      (_, i) => ({
        ts: t0 + i * 1_000,
        kind: "struggle",
        category: "error-notice",
        summary: `wire: Inventory save failed for 0x8000000${i}: Server error.`,
        details: {
          source: "wire",
          message: `Inventory save failed for 0x8000000${i}: Server error.`,
        },
      }),
    );
    const unexpectedDigest = buildSessionDigest(unexpected, t0);
    expect(unexpectedDigest.anomalies.counts["inventory-save-failed"]).toBe(
      SRE_ANOMALY_SPIKE_THRESHOLD,
    );
    expect(unexpectedDigest.shouldTriggerSre).toBe(true);
    expect(unexpectedDigest.sreReasons).toEqual([
      `${SRE_ANOMALY_SPIKE_THRESHOLD}x inventory-save-failed`,
    ]);
  });

  it("attributes manual CLI steer stuck outcomes separately from autonomous nav anomalies", () => {
    const t0 = 1_798_600_000_000;
    const events: Record<string, unknown>[] = [];
    for (let i = 0; i < SRE_ANOMALY_SPIKE_THRESHOLD + 1; i++) {
      const ts = t0 + i * 5_000;
      const struggleEv = {
        ts,
        kind: "struggle",
        category: "nav",
        summary: "Navigation stuck (static-obstacle)",
        details: {
          outcome: "stuck",
          stuckDetail: { reason: "static-obstacle" },
          landblockId: "0x7D64013B",
        },
      };
      const cmdEv = {
        ts: ts + Math.min(1, CLI_STEER_CORRELATION_MS),
        kind: "command-result",
        caller: "cli",
        commandKind: "steer",
        status: 200,
        outcome: {
          kind: "navigation",
          correlationId: 500 + i,
          outcome: "stuck",
          stuckDetail: { reason: "static-obstacle" },
        },
      };
      // Exercise both arrival orders (WS-before-HTTP and HTTP-before-WS).
      if (i % 2 === 0) {
        events.push(struggleEv, cmdEv);
      } else {
        events.push({ ...cmdEv, ts }, { ...struggleEv, ts: cmdEv.ts });
      }
    }
    // One genuine autonomous task nav event still counts under `static-obstacle`.
    events.push({
      ts: t0 + 60_000,
      kind: "struggle",
      category: "nav",
      summary: "Navigation stuck (static-obstacle)",
      details: {
        outcome: "stuck",
        stuckDetail: { reason: "static-obstacle" },
        landblockId: "0x7D640140",
      },
    });

    const digest = buildSessionDigest(events, t0);
    expect(digest.anomalies.counts["cli-steer-stuck"]).toBe(SRE_ANOMALY_SPIKE_THRESHOLD + 1);
    expect(digest.anomalies.counts["static-obstacle"]).toBe(1);
    expect(digest.shouldTriggerSre).toBe(false);
    expect(digest.sreReasons).toEqual([]);
  });

  it("suppresses bare inventory-save-failed notices paired with NPC too-busy-to-accept-gifts wire messages", () => {
    const t0 = 1_798_672_082_788;
    const events: Record<string, unknown>[] = [
      {
        ts: t0,
        kind: "struggle",
        category: "error-notice",
        summary: "wire: Inventory save failed for 0x81078681",
        details: { source: "wire", message: "Inventory save failed for 0x81078681" },
      },
      {
        ts: t0,
        kind: "struggle",
        category: "error-notice",
        summary: "wire: Lord Aleval is too busy to accept gifts right now.",
        details: {
          source: "wire",
          message: "Lord Aleval is too busy to accept gifts right now.",
        },
      },
    ];
    const digest = buildSessionDigest(events, t0);
    expect(digest.anomalies.counts["inventory-save-failed"] ?? 0).toBe(0);
    expect(digest.anomalies.counts.YoureTooBusy ?? 0).toBe(0);
  });

  it("tracks silent quality-of-play signals: overwhelmed aborts, summon failures, flee incomplete, and flee ping-pong", () => {
    const t0 = 1_798_673_200_000;
    const events: Record<string, unknown>[] = [
      {
        ts: t0 + 1_000,
        kind: "dialog",
        channel: "system",
        message: "Couldn't spawn Clank Hill's Spectre",
      },
      {
        ts: t0 + 2_000,
        kind: "dialog",
        channel: "say",
        speaker: "Bystander",
        message: "Couldn't spawn my pet either",
      },
      {
        ts: t0 + 3_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Disengaging (overwhelmed: 7 attackers, HP 127/219, Stam 261/282)",
      },
      {
        ts: t0 + 4_000,
        kind: "task-beat",
        task: "combat",
        category: "nav",
        summary: "Disengaging and fleeing to break aggro leash",
      },
      {
        ts: t0 + 5_000,
        kind: "task-beat",
        task: "combat",
        category: "nav",
        summary: "Flee hop 1: 0x00400110 -> 0x00400112 (18m, avoid, LoS-break)",
        data: { fromCell: "0x00400110", toCell: "0x00400112" },
      },
      {
        ts: t0 + 6_000,
        kind: "task-beat",
        task: "combat",
        category: "nav",
        summary: "Flee hop 2: 0x00400112 -> 0x00400110 (18m, avoid)",
        data: { fromCell: "0x00400112", toCell: "0x00400110" },
      },
      {
        ts: t0 + 7_000,
        kind: "task-beat",
        task: "combat",
        category: "nav",
        summary: "Flee incomplete after 3 hop(s) (2 hostiles still nearby)",
      },
      {
        ts: t0 + 8_000,
        kind: "dialog",
        channel: "system",
        message: "You must be a Primalist to use the Lightning Wisp Essence (50)",
      },
    ];
    const digest = buildSessionDigest(events, t0);
    expect(digest.gameplay.overwhelmedAborts).toBe(1);
    expect(digest.anomalies.counts["summon-spawn-failed"]).toBe(1);
    expect(digest.anomalies.counts["summon-rejected"]).toBe(1);
    expect(digest.anomalies.counts["flee-ping-pong"]).toBe(1);
    expect(digest.anomalies.counts["flee-incomplete"]).toBe(1);
  });

  it("flags cross-flee A->B then B->A ping-pong within 2m while ignoring forward flees, expired history, and post-teleport flees", () => {
    const t0 = 1_700_200_000_000;
    const crossFlee = buildSessionDigest(
      [
        {
          ts: t0,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Disengaging and fleeing to break aggro leash",
        },
        {
          ts: t0 + 2_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Flee hop 1: 0x00400110 -> 0x00400112 (20m, avoid)",
          data: { fromCell: "0x00400110", toCell: "0x00400112" },
        },
        {
          ts: t0 + 3_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Fled to safety in 1 hop(s) (20m)",
        },
        // Forward flee to a new cell 20s later must not false-positive.
        {
          ts: t0 + 23_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Disengaging and fleeing to break aggro leash",
        },
        {
          ts: t0 + 25_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Flee hop 1: 0x00400112 -> 0x00400114 (20m, avoid)",
          data: { fromCell: "0x00400112", toCell: "0x00400114" },
        },
        {
          ts: t0 + 26_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Fled to safety in 1 hop(s) (20m)",
        },
        // Bouncing back to 0x00400110 within 2m MUST flag cross-flee ping-pong.
        {
          ts: t0 + 40_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Disengaging and fleeing to break aggro leash",
        },
        {
          ts: t0 + 42_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Flee hop 1: 0x00400114 -> 0x00400110 (25m, avoid)",
          data: { fromCell: "0x00400114", toCell: "0x00400110" },
        },
      ],
      t0,
    );
    expect(crossFlee.anomalies.counts["flee-ping-pong"]).toBe(1);
    expect(crossFlee.anomalies.repros["flee-ping-pong"]?.[0]?.summary).toMatch(/^cross-flee /);

    // After rolling window expires, revisiting is allowed without ping-pong.
    const expired = buildSessionDigest(
      [
        {
          ts: t0,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Flee hop 1: 0x00400110 -> 0x00400112 (20m, avoid)",
          data: { fromCell: "0x00400110", toCell: "0x00400112" },
        },
        {
          ts: t0 + 1_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Fled to safety in 1 hop(s) (20m)",
        },
        {
          ts: t0 + FLEE_PING_PONG_WINDOW_MS + 5_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Flee hop 1: 0x00400112 -> 0x00400110 (20m, avoid)",
          data: { fromCell: "0x00400112", toCell: "0x00400110" },
        },
      ],
      t0,
    );
    expect(expired.anomalies.counts["flee-ping-pong"] ?? 0).toBe(0);

    // Teleport/death interruption clears rolling history.
    const afterTeleport = buildSessionDigest(
      [
        {
          ts: t0,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Flee hop 1: 0x00400110 -> 0x00400112 (20m, avoid)",
          data: { fromCell: "0x00400110", toCell: "0x00400112" },
        },
        {
          ts: t0 + 1_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Flee interrupted by teleport/death (500m)",
        },
        {
          ts: t0 + 10_000,
          kind: "task-beat",
          task: "combat",
          category: "nav",
          summary: "Flee hop 1: 0x00400112 -> 0x00400110 (20m, avoid)",
          data: { fromCell: "0x00400112", toCell: "0x00400110" },
        },
      ],
      t0,
    );
    expect(afterTeleport.anomalies.counts["flee-ping-pong"] ?? 0).toBe(0);
  });
});

describe("summarizeInventorySlots & formatInventorySlotsWarning", () => {
  const selfGuid = 0x50001234;

  it("excludes openWorldContainer, side packs in Pack0, and clamps overflowing Pack0 free slots at 0", () => {
    const pack0Items = [
      ...Array.from({ length: MAX_MAIN_PACK_SLOTS + 2 }, (_, i) => ({
        guid: 1000 + i,
        name: `Item ${i}`,
        category: "item",
        container: selfGuid,
        isRare: false,
        useCapability: "unsupported" as const,
      })),
      {
        guid: 0x80000100,
        name: "Pack 1",
        category: "container",
        container: selfGuid,
        isRare: false,
        useCapability: "unsupported" as const,
      },
    ];
    const sidePackItems = Array.from({ length: 20 }, (_, i) => ({
      guid: 2000 + i,
      name: `Side ${i}`,
      category: "item",
      container: 0x80000100,
      isRare: false,
      useCapability: "unsupported" as const,
    }));
    const corpseItems = Array.from({ length: 12 }, (_, i) => ({
      guid: 3000 + i,
      name: `Loot ${i}`,
      category: "item",
      container: 0x80999999,
      isRare: false,
      useCapability: "unsupported" as const,
    }));

    const summary = summarizeInventorySlots(
      {
        openWorldContainer: 0x80999999,
        containers: [
          {
            guid: selfGuid,
            name: "Player",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            items: pack0Items,
            pendingItemCount: 0,
          },
          {
            guid: 0x80000100,
            name: "Pack 1",
            itemCapacity: 24,
            items: sidePackItems,
            pendingItemCount: 0,
          },
          {
            guid: 0x80999999,
            name: "Corpse",
            itemCapacity: 40,
            items: corpseItems,
            pendingItemCount: 0,
          },
        ],
      },
      selfGuid,
    );

    expect(summary).not.toBeNull();
    expect(summary?.bags).toHaveLength(2);
    expect(summary?.sidePackCount).toBe(1);
    expect(summary?.bags[0]).toMatchObject({
      name: "Pack0",
      used: MAX_MAIN_PACK_SLOTS + 2,
      capacity: MAX_MAIN_PACK_SLOTS,
      free: 0,
    });
    expect(summary?.bags[1]).toMatchObject({ name: "Pack 1", used: 20, capacity: 24, free: 4 });
    // Overflow (-2) in Pack0 must NOT reduce the 4 free slots in Pack 1.
    expect(summary?.free).toBe(4);
    const warning = formatInventorySlotsWarning(summary);
    expect(warning).toContain("Low inventory space: 4 free slot(s)");
    expect(warning).toContain(`Only 1/${MAX_SIDE_PACKS} side packs — buy 65p vendor Packs`);
  });

  it("warns loudly when all bags are full, warns when under 7 side packs, and stays quiet at 7/7 with ample free slots", () => {
    const full = summarizeInventorySlots(
      {
        openWorldContainer: null,
        containers: [
          {
            guid: selfGuid,
            name: "Player",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            items: Array.from({ length: MAX_MAIN_PACK_SLOTS + 2 }, (_, i) => ({
              guid: 1000 + i,
              name: `Item ${i}`,
              category: "item",
              container: selfGuid,
              isRare: false,
              useCapability: "unsupported" as const,
            })),
            pendingItemCount: 0,
          },
          {
            guid: 0x80000100,
            name: "Pack 1",
            itemCapacity: 24,
            items: Array.from({ length: 24 }, (_, i) => ({
              guid: 2000 + i,
              name: `Side ${i}`,
              category: "item",
              container: 0x80000100,
              isRare: false,
              useCapability: "unsupported" as const,
            })),
            pendingItemCount: 0,
          },
        ],
      },
      selfGuid,
    );
    expect(full?.free).toBe(0);
    expect(full?.sidePackCount).toBe(1);
    expect(formatInventorySlotsWarning(full)).toContain("Inventory full: 0 free slot(s)");
    expect(formatInventorySlotsWarning(full)).toContain("No open inventory slots");
    expect(formatInventorySlotsWarning(full)).toContain(
      `Only 1/${MAX_SIDE_PACKS} side packs — buy 65p vendor Packs`,
    );

    const sidePacks = Array.from({ length: MAX_SIDE_PACKS }, (_, i) => ({
      guid: 0x80000200 + i,
      name: `Pack ${i + 1}`,
      itemCapacity: 24,
      items: [],
      pendingItemCount: 0,
    }));
    const roomy = summarizeInventorySlots(
      {
        openWorldContainer: null,
        containers: [
          {
            guid: selfGuid,
            name: "Player",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            items: Array.from(
              { length: MAX_MAIN_PACK_SLOTS - LOW_FREE_SLOTS_WARNING_THRESHOLD - 1 },
              (_, i) => ({
                guid: 1000 + i,
                name: `Item ${i}`,
                category: "item",
                container: selfGuid,
                isRare: false,
                useCapability: "unsupported" as const,
              }),
            ),
            pendingItemCount: 0,
          },
          ...sidePacks,
        ],
      },
      selfGuid,
    );
    expect(roomy?.sidePackCount).toBe(MAX_SIDE_PACKS);
    expect(formatInventorySlotsWarning(roomy)).toBeNull();

    const underPacked = summarizeInventorySlots(
      {
        openWorldContainer: null,
        containers: [
          {
            guid: selfGuid,
            name: "Player",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            items: [],
            pendingItemCount: 0,
          },
          ...sidePacks.slice(0, 2),
        ],
      },
      selfGuid,
    );
    expect(underPacked?.sidePackCount).toBe(2);
    expect(formatInventorySlotsWarning(underPacked)).toBe(
      `Only 2/${MAX_SIDE_PACKS} side packs — buy 65p vendor Packs`,
    );
    const loadoutDigest = buildLoadoutDigest({ inventorySlots: underPacked });
    expect(loadoutDigest.sidePackCount).toBe(2);
    expect(loadoutDigest.warnings).toContain(
      `Only 2/${MAX_SIDE_PACKS} side packs — buy 65p vendor Packs`,
    );
  });
});

describe("buildSessionDigest combat efficiency telemetry", () => {
  it("tracks targetSwitches, target-thrashing SRE trigger, unlootedKills, and structured arrowsPerKill", () => {
    const t0 = 1_798_680_000_000;
    const events: Record<string, unknown>[] = [];
    // Kill 1: A -> B -> A -> Cleared A (2 switches, 6 arrows, looted by normalized corpse name)
    events.push(
      {
        ts: t0 + 1_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged K'nath Di'vda (missile/kite, 8.0m)",
        data: { targetGuid: "0x80000001", targetName: "K'nath Di'vda" },
      },
      {
        ts: t0 + 2_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged K'nath K'ram (missile/kite, 6.0m)",
        data: { targetGuid: "0x80000002", targetName: "K'nath K'ram" },
      },
      {
        ts: t0 + 3_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged K'nath Di'vda (missile/kite, 5.0m)",
        data: { targetGuid: "0x80000001", targetName: "K'nath Di'vda" },
      },
      {
        ts: t0 + 4_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Cleared K'nath Di'vda (kill #1)",
        data: { targetGuid: "0x80000001", targetName: "K'nath Di'vda", arrowsUsed: 6 },
      },
      {
        ts: t0 + 5_000,
        kind: "task-beat",
        task: "loot",
        category: "loot",
        summary: "Looted 2/2 item(s) from Corpse of K'nath Di'vda: Pyreals, Robe",
        data: { corpse: "Corpse of K'nath Di'vda", corpseGuid: "0x80999001" },
      },
      // Chest loot must NOT satisfy unlooted kills.
      {
        ts: t0 + 5_500,
        kind: "task-beat",
        task: "loot",
        category: "loot",
        summary: "Looted 1 item(s) from Chest",
        data: { container: "Chest" },
      },
    );
    // Kill 2: B -> C -> D -> Cleared D (2 switches, 10 arrows, unlooted)
    events.push(
      {
        ts: t0 + 6_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged K'nath K'ram (missile/kite, 6.0m)",
        data: { targetGuid: "0x80000002", targetName: "K'nath K'ram" },
      },
      {
        ts: t0 + 7_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged Voltarc (missile/kite, 7.0m)",
        data: { targetGuid: "0x80000003", targetName: "Voltarc" },
      },
      {
        ts: t0 + 8_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged K'nath Di'vda (missile/kite, 9.0m)",
        data: { targetGuid: "0x80000004", targetName: "K'nath Di'vda" },
      },
      {
        ts: t0 + 9_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Cleared K'nath Di'vda (kill #2)",
        data: { targetGuid: "0x80000004", targetName: "K'nath Di'vda", arrowsUsed: 10 },
      },
    );
    // Kill 3: B -> C -> E -> Cleared E (2 switches, non-missile kill with no arrowsUsed, matched by GUID)
    events.push(
      {
        ts: t0 + 10_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged K'nath K'ram (melee/stand, 2.0m)",
        data: { targetGuid: "0x80000002", targetName: "K'nath K'ram" },
      },
      {
        ts: t0 + 11_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged Voltarc (melee/stand, 2.0m)",
        data: { targetGuid: "0x80000003", targetName: "Voltarc" },
      },
      {
        ts: t0 + 12_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged Drudge (melee/stand, 2.0m)",
        data: { targetGuid: "0x80000005", targetName: "Drudge" },
      },
      {
        ts: t0 + 13_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Cleared Drudge (kill #3)",
        data: { targetGuid: "0x80000005", targetName: "Drudge" },
      },
      {
        ts: t0 + 14_000,
        kind: "task-beat",
        task: "loot",
        category: "loot",
        summary: "Inspected Corpse of Drudge: skipped all 1 item(s)",
        data: { corpse: "Corpse of Drudge", corpseGuid: "0x80000005" },
      },
    );

    const digest = buildSessionDigest(events, t0);
    expect(digest.gameplay.kills).toBe(SRE_TARGET_THRASH_MIN_KILLS);
    expect(digest.gameplay.targetSwitches).toBe(6);
    expect(digest.gameplay.targetSwitchesPerKill).toBe(SRE_TARGET_THRASH_RATIO);
    expect(digest.gameplay.unlootedKills).toBe(1);
    // Average only over kills with finite numeric arrowsUsed: (6 + 10) / 2 = 8.
    expect(digest.gameplay.arrowsPerKill).toBe(8);
    expect(digest.anomalies.counts["target-thrashing"]).toBe(1);
    expect(digest.shouldTriggerSre).toBe(true);
    expect(digest.sreReasons.some((r) => r.includes("target-thrashing"))).toBe(true);
  });

  it("does not trigger target-thrashing below min kills or after normal post-kill/disengage retargets", () => {
    const t0 = 1_798_680_100_000;
    const events: Record<string, unknown>[] = [
      {
        ts: t0 + 1_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged A",
        data: { targetGuid: "0x80000001", targetName: "A" },
      },
      {
        ts: t0 + 2_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Disengaging (overwhelmed: 5 attackers)",
      },
      {
        ts: t0 + 3_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged B",
        data: { targetGuid: "0x80000002", targetName: "B" },
      },
      {
        ts: t0 + 4_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged C",
        data: { targetGuid: "0x80000003", targetName: "C" },
      },
      {
        ts: t0 + 5_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged B",
        data: { targetGuid: "0x80000002", targetName: "B" },
      },
      {
        ts: t0 + 6_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Cleared B (kill #1)",
        data: { targetGuid: "0x80000002", targetName: "B" },
      },
      {
        ts: t0 + 7_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Engaged C",
        data: { targetGuid: "0x80000003", targetName: "C" },
      },
      {
        ts: t0 + 8_000,
        kind: "task-beat",
        task: "combat",
        category: "combat",
        summary: "Cleared C (kill #2)",
        data: { targetGuid: "0x80000003", targetName: "C" },
      },
    ];
    const digest = buildSessionDigest(events, t0);
    expect(digest.gameplay.targetSwitches).toBe(2);
    expect(digest.gameplay.targetSwitchesPerKill).toBe(1);
    expect(digest.gameplay.arrowsPerKill).toBeNull();
    expect(digest.anomalies.counts["target-thrashing"] ?? 0).toBe(0);
    expect(digest.shouldTriggerSre).toBe(false);
  });
});

describe("buildLoadoutDigest armor Impenetrability warning & buildProgressionDigest", () => {
  function makeArmor(guid: number, name: string, slot: string, hasImpen: boolean) {
    return makeGear({
      guid,
      name,
      slots: [slot],
      inspection: {
        guid,
        name,
        kind: "item",
        details: {
          armor: {
            effective: hasImpen ? 480 : 280,
            unbuffed: 280,
          },
          coverage: [slot],
          spells: hasImpen ? [{ id: 1486, role: "active-enchantment" }] : [],
        },
      } as unknown as LiveApiSchemas["ObjectInspectionView"],
    });
  }

  it("warns when >= MIN_ARMOR_PIECES_FOR_IMPEN_WARNING pieces lack Impenetrability, and clears once buffed", () => {
    const unbuffedArmor = [
      makeArmor(1, "Helmet", "Head", false),
      makeArmor(2, "Breastplate", "Chest", false),
      makeArmor(3, "Gauntlets", "Hands", false),
      makeArmor(4, "Boots", "Feet", false),
    ];
    expect(unbuffedArmor).toHaveLength(MIN_ARMOR_PIECES_FOR_IMPEN_WARNING);
    const unbuffedDigest = buildLoadoutDigest({ equipmentDetails: unbuffedArmor });
    expect(
      unbuffedDigest.warnings.some((w) =>
        w.includes(
          `0/${MIN_ARMOR_PIECES_FOR_IMPEN_WARNING} worn armor pieces have Impenetrability`,
        ),
      ),
    ).toBe(true);

    const partialBuffed = [...unbuffedArmor.slice(0, 3), makeArmor(4, "Boots", "Feet", true)];
    const buffedDigest = buildLoadoutDigest({ equipmentDetails: partialBuffed });
    expect(buffedDigest.warnings.some((w) => w.includes("have Impenetrability"))).toBe(false);

    // Fewer than MIN_ARMOR_PIECES_FOR_IMPEN_WARNING pieces should not warn.
    const starterDigest = buildLoadoutDigest({ equipmentDetails: unbuffedArmor.slice(0, 3) });
    expect(starterDigest.warnings.some((w) => w.includes("have Impenetrability"))).toBe(false);
  });

  it("computes cheapestNextRanks, spec credit usage, selfOnlyCoverage, travelTimeShare, and ammoBurden", () => {
    const t0 = 1_798_690_000_000;
    const sessionDigest = buildSessionDigest(
      [
        {
          ts: t0,
          kind: "task-start",
          task: "travel",
        },
        {
          ts: t0 + 120_000,
          kind: "task-finish",
          task: "travel",
          summary: "Arrived",
          data: { timing: { totalMs: 60_000, steerMs: 55_000 } },
        },
      ],
      t0,
    );
    expect(sessionDigest.gameplay.travelMs).toBe(60_000);
    expect(sessionDigest.gameplay.travelTimeShare).toBe(0.5);

    const sheet = {
      level: {
        level: 60,
        currentXp: "133877941",
        unspentXp: "255767",
        unspentSkillPoints: 8,
        availableLuminance: "0",
        nextLevelXp: "139147200",
        xpIntoLevel: "4957624",
        xpForNextLevel: "10226883",
      },
      attributes: [
        {
          attrType: "StrengthAttr",
          base: 100,
          current: 100,
          ranks: 90,
          maxRanks: 190,
          spentXp: 5_000_000,
          nextRankXp: 11_000_000,
          start: 10,
        },
      ],
      vitals: [
        {
          vitalType: "Stamina",
          base: 200,
          buffedMax: 300,
          current: 300,
          ranks: 95,
          maxRanks: 196,
          spentXp: 1_000_000,
          nextRankXp: 2_600_000,
          start: 100,
        },
      ],
      skills: [
        {
          availableInEor: true,
          stat: {
            skillType: "Jump",
            training: "Trained",
            ranks: 35,
            base: 100,
            current: 140,
            init: 65,
            maxRanks: 208,
            spentXp: 10_000,
            nextRankXp: 31_500,
            trainedCost: 0,
            specializedCost: 4,
          },
        },
        {
          availableInEor: true,
          stat: {
            skillType: "MissileWeapons",
            training: "Specialized",
            ranks: 171,
            base: 290,
            current: 340,
            init: 119,
            maxRanks: 226,
            spentXp: 50_000_000,
            nextRankXp: 80_980_000,
            trainedCost: 6,
            specializedCost: 6,
          },
        },
        {
          availableInEor: true,
          stat: {
            skillType: "MeleeDefense",
            training: "Specialized",
            ranks: 156,
            base: 260,
            current: 310,
            init: 104,
            maxRanks: 226,
            spentXp: 30_000_000,
            nextRankXp: 40_590_000,
            trainedCost: 8,
            specializedCost: 12,
          },
        },
        {
          availableInEor: true,
          stat: {
            skillType: "ItemEnchantment",
            training: "Untrained",
            ranks: 0,
            base: 0,
            current: 0,
            init: 0,
            maxRanks: 0,
            spentXp: 0,
            nextRankXp: null,
            trainedCost: 8,
            specializedCost: 8,
          },
        },
      ],
    } as unknown as LiveApiSchemas["CharacterSheetView"];

    const inventory = {
      openWorldContainer: null,
      projectileSupply: { kind: "finite" as const, count: 168 },
      containers: [
        {
          guid: 0x50000001,
          name: "Pack0",
          itemCapacity: MAX_MAIN_PACK_SLOTS,
          pendingItemCount: 0,
          items: [
            {
              guid: 0x80001001,
              name: "Deadly Armor Piercing Arrow",
              wcid: 15431,
              stackCount: 150,
              container: 0x50000001,
              category: "weapon",
              isRare: false,
              useCapability: "unsupported" as const,
            },
            {
              guid: 0x80001002,
              name: "Deadly Armor Piercing Arrow",
              wcid: 15431,
              stackCount: 134,
              container: 0x50000001,
              category: "weapon",
              isRare: false,
              useCapability: "unsupported" as const,
            },
            {
              guid: 0x80001003,
              name: "Deadly Lightning Arrow",
              wcid: 15434,
              stackCount: 350,
              container: 0x50000001,
              category: "weapon",
              isRare: false,
              useCapability: "unsupported" as const,
            },
            {
              guid: 0x80001004,
              name: "Wrapped Bundle of Arrowheads",
              wcid: 99999,
              stackCount: 4,
              container: 0x50000001,
              category: "item",
              isRare: false,
              useCapability: "unsupported" as const,
            },
          ],
        },
      ],
    };

    const equipmentDetails = [
      makeArmor(1, "Helmet", "Head", false),
      makeGear({
        guid: 0x80001005,
        name: "Deadly Fire Arrow",
        slots: ["ammo"],
        keyProps: { EncumbranceVal: 840 },
        inspection: {
          guid: 0x80001005,
          name: "Deadly Fire Arrow",
          kind: "item",
          details: { burden: 840, stack: { current: 168, max: 1000 } },
        } as unknown as LiveApiSchemas["ObjectInspectionView"],
      }),
    ];

    const loadoutDigest = buildLoadoutDigest({ equipmentDetails });
    const prog = buildProgressionDigest({
      sheet,
      inventory,
      equipmentDetails,
      knownSpells: [],
      loadoutDigest,
      sessionDigest,
    });

    expect(prog.unspentXp).toBe(255_767);
    expect(prog.unspentCredits).toBe(8);
    expect(prog.specCreditsUsed).toBe(32); // MeleeD (8+12) + MissileW (6+6)
    expect(prog.specCreditsCap).toBe(SPECIALIZATION_CREDITS_CAP);
    expect(prog.cheapestNextRanks.length).toBeLessThanOrEqual(MAX_CHEAPEST_NEXT_RANKS);
    expect(prog.cheapestNextRanks[0]).toMatchObject({
      kind: "skill",
      name: "Jump",
      nextRankXp: 21_500,
    });
    expect(prog.cheapestNextRanks[1]).toMatchObject({
      kind: "vital",
      name: "Stamina",
      nextRankXp: 1_600_000,
    });
    expect(prog.selfOnlyCoverage).toEqual({
      hasItemEnchantment: false,
      hasManaConversion: false,
      hasPortalTieSpell: false,
      armorPieceCount: 1,
      armorWithImpenCount: 0,
      travelTimeShare: 0.5,
    });
    // Arrows: 284 AP (estimated) + 350 Lightning (estimated) + 168 Fire (appraised 840 BU) = 802 arrows
    expect(prog.ammoBurden.totalCount).toBe(802);
    const expectedBurden = (284 + 350) * DEFAULT_AMMO_BURDEN_UNITS + 840;
    expect(prog.ammoBurden.totalBurdenUnits).toBe(expectedBurden);
    expect(prog.ammoBurden.pctOfMaxBurden).toBe(
      Number(((expectedBurden / (100 * BURDEN_UNITS_PER_STRENGTH)) * 100).toFixed(1)),
    );
  });
});

describe("brain-stall anomaly & buildSessionTimeline", () => {
  it("triggers SRE immediately when a brain-stall struggle event is recorded", () => {
    const t0 = 1_798_700_000_000;
    const digest = buildSessionDigest(
      [
        {
          ts: t0,
          kind: "struggle",
          category: "brain-stall",
          summary: "Brain stall: no active task and no ./bot wait listener for 65s",
        },
      ],
      t0,
    );
    expect(digest.anomalies.counts["brain-stall"]).toBe(1);
    expect(digest.shouldTriggerSre).toBe(true);
    expect(digest.sreReasons).toContain("1 brain-stall event(s)");
  });

  it("renders chronological timeline with grouped CLI error bursts, flee attacker deltas, rejected loot, idle gaps, and maxLines cap", () => {
    const t0 = 1_798_700_000_000;
    const events: Record<string, unknown>[] = [
      {
        ts: t0,
        kind: "task-start",
        task: "travel",
        args: { to: "Danby's Outpost" },
      },
      // Consecutive CLI use-item failures should collapse into a single grouped burst line.
      {
        ts: t0 + 2_000,
        kind: "command-result",
        caller: "cli",
        commandKind: "use-item",
        outcome: { completion: { errorMessage: "You must be in peace mode to trade." } },
      },
      {
        ts: t0 + 4_000,
        kind: "command-result",
        caller: "cli",
        commandKind: "use-item",
        outcome: { completion: { errorMessage: "You must be in peace mode to trade." } },
      },
      {
        ts: t0 + 6_000,
        kind: "command-result",
        caller: "cli",
        commandKind: "use-item",
        outcome: { completion: { errorMessage: "You must be in peace mode to trade." } },
      },
      // Idle gap exceeding TIMELINE_IDLE_GAP_MS
      {
        ts: t0 + 6_000 + TIMELINE_IDLE_GAP_MS + 10_000,
        kind: "task-beat",
        task: "combat",
        category: "nav",
        summary: "Flee incomplete after 2 hop(s) (3 hostiles still nearby)",
        data: { baselineAttackers: 6, activeAttackers: 9 },
      },
      {
        ts: t0 + 6_000 + TIMELINE_IDLE_GAP_MS + 11_000,
        kind: "task-beat",
        task: "combat",
        category: "nav",
        summary: "Fled to safety (safer: 6->1 attackers, 0 nearby) in 1 hop(s)",
        data: { baselineAttackers: 6, activeAttackers: 1 },
      },
      {
        ts: t0 + 6_000 + TIMELINE_IDLE_GAP_MS + 12_000,
        kind: "task-beat",
        task: "loot",
        category: "loot",
        summary: "Looted 0/3 (3 rejected: No open inventory slots)",
        data: { rejectedCount: 3, importantRejected: ["Northern Forge Essence"] },
      },
      {
        ts: t0 + 6_000 + TIMELINE_IDLE_GAP_MS + 15_000,
        kind: "user-prompt",
        text: "we stuck?",
      },
    ];

    const timeline = buildSessionTimeline(events, t0);
    expect(timeline.some((l) => l.includes("start travel (--to Danby's Outpost)"))).toBe(true);
    expect(
      timeline.some((l) =>
        l.includes("cli: 3x use-item [3 err: You must be in peace mode to trade.]"),
      ),
    ).toBe(true);
    expect(timeline.some((l) => l.includes("idle-gap:"))).toBe(true);
    expect(timeline.some((l) => l.includes("[attackers 6->9]"))).toBe(true);
    // When summary already shows `6->1 attackers`, do not duplicate `[attackers 6->1]`.
    expect(
      timeline.some((l) => l.includes("6->1 attackers") && !l.includes("[attackers 6->1]")),
    ).toBe(true);
    expect(timeline.some((l) => l.includes("loot: Looted 0/3"))).toBe(true);
    expect(timeline.some((l) => l.includes('owner: "we stuck?"'))).toBe(true);
    // Exact epoch timestamp tag is preserved for Critic evidenceTs grounding.
    expect(timeline.every((l) => /@\d+\]/.test(l))).toBe(true);

    // Budget enforcement: > maxLines trims routine lines while preserving high-priority lines.
    const noisy: Record<string, unknown>[] = Array.from(
      { length: MAX_TIMELINE_LINES + 20 },
      (_, i) => ({
        ts: t0 + i * 1_000,
        kind: "task-start",
        task: `routine-${i}`,
      }),
    );
    noisy.push({
      ts: t0 + (MAX_TIMELINE_LINES + 25) * 1_000,
      kind: "struggle",
      category: "death",
      summary: "You have been slain!",
    });
    const bounded = buildSessionTimeline(noisy, t0, 20);
    expect(bounded.length).toBeLessThanOrEqual(20);
    expect(bounded[0]).toContain("omitted");
    expect(bounded.some((l) => l.includes("death: You have been slain!"))).toBe(true);
  });
});
