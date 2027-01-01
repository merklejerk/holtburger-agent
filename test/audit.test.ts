import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  ARMOR_BUFF_TIMESTAMPS_NAMESPACE,
  type ArmorBuffTimestamps,
  applyOptimisticPickup,
  BURDEN_UNITS_PER_STRENGTH,
  buildEquippedItemNameSet,
  buildLoadoutDigest,
  buildProgressionDigest,
  collectArmorBuffTimerWarnings,
  collectLaunchWarnings,
  DEFAULT_AMMO_BURDEN_UNITS,
  EXPIRING_BUFF_THRESHOLD_SEC,
  evaluateBurdenGuard,
  formatInventorySlotsWarning,
  formatLoosePyrealsWarning,
  HIGH_BURDEN_WARNING_THRESHOLD,
  HIGH_PYREAL_STACKS_WARNING_THRESHOLD,
  LOW_ESSENCE_CHARGES_THRESHOLD,
  LOW_FREE_SLOTS_WARNING_THRESHOLD,
  MAX_CHEAPEST_NEXT_RANKS,
  MAX_MAIN_PACK_SLOTS,
  MAX_SIDE_PACKS,
  MIN_ARMOR_SLOTS_FOR_IMPEN_WARNING,
  OVERBURDENED_THRESHOLD,
  parseArmorBuffCastOutcomeMessage,
  parseArmorBuffExpiryMessage,
  recordArmorBuffCast,
  recordArmorBuffExpiry,
  SPECIALIZATION_CREDITS_CAP,
  selectPickupContainerGuid,
  summarizeInventorySlots,
  summarizeSummonSupply,
} from "../src/sdk/audit-loadout.js";
import {
  BRAIN_STALL_WATCHDOG_MS,
  buildSessionDigest,
  CLI_STEER_CORRELATION_MS,
  DEATH_DEDUPE_MS,
  DEFAULT_IDLE_CHECK_MAX_ATTEMPTS,
  DEFAULT_IDLE_CHECK_MS,
  DEFAULT_IDLE_CHECK_REPEAT_MS,
  FLEE_PING_PONG_WINDOW_MS,
  RECALL_UNDER_FIRE_WINDOW_MS,
  SRE_ANOMALY_SPIKE_THRESHOLD,
  SRE_SUMMON_SPAWN_FAIL_THRESHOLD,
  SRE_TARGET_THRASH_MIN_KILLS,
  SRE_TARGET_THRASH_RATIO,
  stepBrainStallWatchdog,
  stepIdleCheckWatchdog,
  YOURE_TOO_BUSY_DEDUPE_MS,
} from "../src/sdk/audit-session.js";
import {
  buildSessionTimeline,
  MAX_TIMELINE_LINES,
  TIMELINE_IDLE_GAP_MS,
} from "../src/sdk/audit-timeline.js";
import {
  resolveIdleCheckMs,
  type StrategistGearDetail,
  shouldRunStrategistCadenceCheckin,
} from "../src/sdk/strategy.js";
import { createMemoryStateStore, makeContainer, makeInventoryItem } from "./helpers.js";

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
        activeImpenTier: 4,
        latentImpenTier: null,
        activeBanes: {},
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
          makeContainer({
            guid: 100,
            name: "Main",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            packCapacity: MAX_SIDE_PACKS,
            usedItemSlots: 0,
            usedPackSlots: 0,
            items: [],
          }),
        ],
        openWorldContainer: null,
      },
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

  it("suppresses full-container dialog and wrong-item NPC inventory rejections without masking server errors", () => {
    const t0 = 1_798_775_762_721;
    const events: Record<string, unknown>[] = [
      {
        ts: t0,
        kind: "dialog",
        channel: "system",
        message: "Unable to put Large Kite Shield into container",
      },
      {
        ts: t0,
        kind: "struggle",
        category: "error-notice",
        summary: "wire: Inventory save failed for 0x819A0D1E",
        details: { source: "wire", message: "Inventory save failed for 0x819A0D1E" },
      },
      {
        ts: t0 + 10_000,
        kind: "struggle",
        category: "error-notice",
        summary:
          "wire: Inventory save failed for 0x80127042: Warden doesn't know what to do with that.",
        details: {
          source: "wire",
          message:
            "Inventory save failed for 0x80127042: Warden doesn't know what to do with that.",
        },
      },
      {
        ts: t0 + 20_000,
        kind: "struggle",
        category: "error-notice",
        summary: "wire: Inventory save failed for 0x80000099: Database write timeout.",
        details: {
          source: "wire",
          message: "Inventory save failed for 0x80000099: Database write timeout.",
        },
      },
    ];
    const digest = buildSessionDigest(events, t0);
    expect(digest.anomalies.counts["inventory-save-failed"]).toBe(1);
    expect(digest.anomalies.repros["inventory-save-failed"]?.[0]?.summary).toContain(
      "Database write timeout",
    );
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

  it("uses the higher threshold for transient summon-spawn-failed notices before waking SRE", () => {
    const t0 = 1_700_150_000_000;
    const makeFailEvents = (count: number) =>
      Array.from({ length: count }, (_, idx) => ({
        ts: t0 + idx * 45_000,
        kind: "dialog",
        channel: "system",
        message: "Couldn't spawn Netherclank's Golem",
      }));

    const belowThreshold = buildSessionDigest(makeFailEvents(SRE_ANOMALY_SPIKE_THRESHOLD), t0);
    expect(belowThreshold.anomalies.counts["summon-spawn-failed"]).toBe(
      SRE_ANOMALY_SPIKE_THRESHOLD,
    );
    expect(belowThreshold.shouldTriggerSre).toBe(false);

    const atThreshold = buildSessionDigest(makeFailEvents(SRE_SUMMON_SPAWN_FAIL_THRESHOLD), t0);
    expect(atThreshold.anomalies.counts["summon-spawn-failed"]).toBe(
      SRE_SUMMON_SPAWN_FAIL_THRESHOLD,
    );
    expect(atThreshold.shouldTriggerSre).toBe(true);
    expect(atThreshold.sreReasons).toEqual([
      `${SRE_SUMMON_SPAWN_FAIL_THRESHOLD}x summon-spawn-failed`,
    ]);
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

  it("excludes openWorldContainer, reads server usedItemSlots/usedPackSlots, and clamps overflowing Pack0 free slots at 0", () => {
    const pack0Items = [
      ...Array.from({ length: MAX_MAIN_PACK_SLOTS + 2 }, (_, i) =>
        makeInventoryItem({
          guid: 1000 + i,
          name: `Item ${i}`,
          category: "item",
          container: selfGuid,
          useCapability: "unsupported",
        }),
      ),
      makeInventoryItem({
        guid: 0x80000100,
        name: "Pack 1",
        slotKind: "container",
        category: "container",
        container: selfGuid,
        useCapability: "unsupported",
      }),
    ];
    const sidePackItems = Array.from({ length: 20 }, (_, i) =>
      makeInventoryItem({
        guid: 2000 + i,
        name: `Side ${i}`,
        category: "item",
        container: 0x80000100,
        useCapability: "unsupported",
      }),
    );
    const corpseItems = Array.from({ length: 12 }, (_, i) =>
      makeInventoryItem({
        guid: 3000 + i,
        name: `Loot ${i}`,
        category: "item",
        container: 0x80999999,
        useCapability: "unsupported",
      }),
    );

    const summary = summarizeInventorySlots(
      {
        openWorldContainer: 0x80999999,
        containers: [
          makeContainer({
            guid: selfGuid,
            name: "Player",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            packCapacity: MAX_SIDE_PACKS,
            items: pack0Items,
          }),
          makeContainer({
            guid: 0x80000100,
            name: "Pack 1",
            itemCapacity: 24,
            items: sidePackItems,
          }),
          makeContainer({
            guid: 0x80999999,
            name: "Corpse",
            itemCapacity: 40,
            items: corpseItems,
          }),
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
          makeContainer({
            guid: selfGuid,
            name: "Player",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            packCapacity: MAX_SIDE_PACKS,
            usedItemSlots: MAX_MAIN_PACK_SLOTS + 2,
            usedPackSlots: 1,
            items: Array.from({ length: MAX_MAIN_PACK_SLOTS + 2 }, (_, i) =>
              makeInventoryItem({
                guid: 1000 + i,
                name: `Item ${i}`,
                category: "item",
                container: selfGuid,
                useCapability: "unsupported",
              }),
            ),
          }),
          makeContainer({
            guid: 0x80000100,
            name: "Pack 1",
            itemCapacity: 24,
            usedItemSlots: 24,
            usedPackSlots: 0,
            items: Array.from({ length: 24 }, (_, i) =>
              makeInventoryItem({
                guid: 2000 + i,
                name: `Side ${i}`,
                category: "item",
                container: 0x80000100,
                useCapability: "unsupported",
              }),
            ),
          }),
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

    const sidePacks = Array.from({ length: MAX_SIDE_PACKS }, (_, i) =>
      makeContainer({
        guid: 0x80000200 + i,
        name: `Pack ${i + 1}`,
        itemCapacity: 24,
        items: [],
      }),
    );
    const roomy = summarizeInventorySlots(
      {
        openWorldContainer: null,
        containers: [
          makeContainer({
            guid: selfGuid,
            name: "Player",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            packCapacity: MAX_SIDE_PACKS,
            usedItemSlots: MAX_MAIN_PACK_SLOTS - LOW_FREE_SLOTS_WARNING_THRESHOLD - 1,
            usedPackSlots: MAX_SIDE_PACKS,
            items: Array.from(
              { length: MAX_MAIN_PACK_SLOTS - LOW_FREE_SLOTS_WARNING_THRESHOLD - 1 },
              (_, i) =>
                makeInventoryItem({
                  guid: 1000 + i,
                  name: `Item ${i}`,
                  category: "item",
                  container: selfGuid,
                  useCapability: "unsupported",
                }),
            ),
          }),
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
          makeContainer({
            guid: selfGuid,
            name: "Player",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            packCapacity: MAX_SIDE_PACKS,
            usedItemSlots: 0,
            usedPackSlots: 2,
            items: [],
          }),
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

  it("counts Vanilla EoR spell foci toward sidePackCount (usedPackSlots) and NOT Pack0 item usage (usedItemSlots)", () => {
    const selfGuid = 0x5006d71c;
    const sixBags = Array.from({ length: MAX_SIDE_PACKS - 1 }, (_, i) =>
      makeContainer({
        guid: 0x80002000 + i,
        name: i === 1 ? "Sack" : "Pack",
        itemCapacity: 24,
        items: [],
      }),
    );
    const summary = summarizeInventorySlots(
      {
        openWorldContainer: null,
        containers: [
          makeContainer({
            guid: selfGuid,
            name: "Player",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            packCapacity: MAX_SIDE_PACKS,
            items: [
              ...sixBags.map((b) =>
                makeInventoryItem({
                  guid: b.guid,
                  name: b.name ?? "Pack",
                  slotKind: "container",
                  category: "container",
                  container: selfGuid,
                  useCapability: "unavailable",
                }),
              ),
              makeInventoryItem({
                guid: 0x80003001,
                name: "Foci of Shadow",
                slotKind: "foci",
                category: "item",
                container: selfGuid,
                useCapability: "unavailable",
              }),
              makeInventoryItem({
                guid: 0x80003002,
                name: "Lead Scarab",
                slotKind: "item",
                category: "item",
                container: selfGuid,
                useCapability: "unavailable",
              }),
            ],
          }),
          ...sixBags,
        ],
      },
      selfGuid,
    );
    expect(summary?.sidePackCount).toBe(MAX_SIDE_PACKS);
    expect(summary?.capacity).toBe(MAX_MAIN_PACK_SLOTS + (MAX_SIDE_PACKS - 1) * 24);
    expect(summary?.used).toBe(1);
    expect(summary?.bags[0]?.used).toBe(1);
    expect(formatInventorySlotsWarning(summary)).toBeNull();
  });

  it("routes pickup to the roomiest side pack when Pack0 usedItemSlots hits capacity or is excluded", () => {
    const selfGuid = 0x5006d71c;
    const sackGuid = 0x816eda93;
    const partialPackGuid = 0x801ebc12;
    const corpseGuid = 0x80999999;
    const fullPack0 = {
      openWorldContainer: corpseGuid,
      containers: [
        makeContainer({
          guid: selfGuid,
          name: "Player",
          itemCapacity: MAX_MAIN_PACK_SLOTS,
          packCapacity: MAX_SIDE_PACKS,
          items: [
            ...Array.from({ length: MAX_MAIN_PACK_SLOTS }, (_, i) =>
              makeInventoryItem({
                guid: 1000 + i,
                name: `Item ${i}`,
                slotKind: "item",
                category: "item",
                container: selfGuid,
                useCapability: "unavailable",
              }),
            ),
            makeInventoryItem({
              guid: 0x80b03877,
              name: "Foci of Artifice",
              slotKind: "foci",
              category: "item",
              container: selfGuid,
              useCapability: "unavailable",
            }),
            makeInventoryItem({
              guid: 0x8170c551,
              name: "Foci of Shadow",
              slotKind: "foci",
              category: "item",
              container: selfGuid,
              useCapability: "unavailable",
            }),
            makeInventoryItem({
              guid: sackGuid,
              name: "Sack",
              slotKind: "container",
              category: "container",
              container: selfGuid,
              useCapability: "unavailable",
            }),
            makeInventoryItem({
              guid: partialPackGuid,
              name: "Pack",
              slotKind: "container",
              category: "container",
              container: selfGuid,
              useCapability: "unavailable",
            }),
          ],
        }),
        makeContainer({
          guid: partialPackGuid,
          name: "Pack",
          itemCapacity: 24,
          items: Array.from({ length: 10 }, (_, i) =>
            makeInventoryItem({
              guid: 5000 + i,
              name: `Stored ${i}`,
              category: "item",
              container: partialPackGuid,
              useCapability: "unavailable",
            }),
          ),
        }),
        makeContainer({
          guid: sackGuid,
          name: "Sack",
          itemCapacity: 24,
          items: [],
        }),
        makeContainer({
          guid: corpseGuid,
          name: "Corpse",
          itemCapacity: 40,
          items: [],
        }),
      ],
    };

    const summary = summarizeInventorySlots(fullPack0, selfGuid);
    expect(summary?.bags[0]).toMatchObject({
      name: "Pack0",
      used: MAX_MAIN_PACK_SLOTS,
      capacity: MAX_MAIN_PACK_SLOTS,
      free: 0,
    });
    expect(summary?.sidePackCount).toBe(4);
    expect(formatInventorySlotsWarning(summary)).toContain("Pack0 full");
    expect(selectPickupContainerGuid(fullPack0, selfGuid)).toBe(sackGuid);
    expect(selectPickupContainerGuid(fullPack0, selfGuid, new Set([sackGuid]))).toBe(
      partialPackGuid,
    );

    const afterPickup = applyOptimisticPickup(fullPack0, sackGuid, selfGuid);
    expect(afterPickup.containers.find((c) => c.guid === sackGuid)?.usedItemSlots).toBe(1);
    expect(afterPickup.containers.find((c) => c.guid === sackGuid)?.pendingItemCount).toBe(1);
    expect(fullPack0.containers.find((c) => c.guid === sackGuid)?.usedItemSlots).toBe(0);
    expect(fullPack0.containers.find((c) => c.guid === sackGuid)?.pendingItemCount).toBe(0);

    // Pack0 with space returns null (default allocation), unless Pack0 itself is excluded.
    const pack0WithSpace = {
      ...fullPack0,
      containers: fullPack0.containers.map((c) =>
        c.guid === selfGuid ? { ...c, usedItemSlots: c.usedItemSlots - 1 } : c,
      ),
    };
    expect(selectPickupContainerGuid(pack0WithSpace, selfGuid)).toBeNull();
    expect(selectPickupContainerGuid(pack0WithSpace, selfGuid, new Set([selfGuid]))).toBe(sackGuid);
  });

  it("warns when Pack0 is nearly full while side packs remain roomy", () => {
    const selfGuid = 0x5006d71c;
    const makeSummary = (pack0Used: number) =>
      summarizeInventorySlots(
        {
          openWorldContainer: null,
          containers: [
            makeContainer({
              guid: selfGuid,
              name: "Player",
              itemCapacity: MAX_MAIN_PACK_SLOTS,
              packCapacity: MAX_SIDE_PACKS,
              usedItemSlots: pack0Used,
              usedPackSlots: MAX_SIDE_PACKS,
              items: Array.from({ length: pack0Used }, (_, i) =>
                makeInventoryItem({
                  guid: 1000 + i,
                  name: `Item ${i}`,
                  category: "item",
                  container: selfGuid,
                  useCapability: "unsupported",
                }),
              ),
            }),
            ...Array.from({ length: MAX_SIDE_PACKS }, (_, i) =>
              makeContainer({
                guid: 0x80000200 + i,
                name: `Pack ${i + 1}`,
                itemCapacity: 24,
                items: [],
              }),
            ),
          ],
        },
        selfGuid,
      );

    expect(
      formatInventorySlotsWarning(
        makeSummary(MAX_MAIN_PACK_SLOTS - LOW_FREE_SLOTS_WARNING_THRESHOLD - 1),
      ),
    ).toBeNull();
    const nearlyFull = formatInventorySlotsWarning(
      makeSummary(MAX_MAIN_PACK_SLOTS - LOW_FREE_SLOTS_WARNING_THRESHOLD),
    );
    expect(nearlyFull).toContain("Pack0 nearly full");
    expect(nearlyFull).toContain("compact Pyreals");
  });

  it("warns on uncompacted loose Pyreal stacks and ignores Trade Notes, Pyreal Scarabs, and open world containers", () => {
    const selfGuid = 0x5006d71c;
    const corpseGuid = 0x80999999;
    const makeMoney = (guid: number, name: string, stackCount: number, container = selfGuid) =>
      makeInventoryItem({
        guid,
        name,
        category: "money",
        container,
        stackCount,
        useCapability: "unsupported",
      });
    const playerBag = makeContainer({
      guid: selfGuid,
      name: "Player",
      itemCapacity: MAX_MAIN_PACK_SLOTS,
      packCapacity: MAX_SIDE_PACKS,
      items: [
        ...Array.from({ length: HIGH_PYREAL_STACKS_WARNING_THRESHOLD - 1 }, (_, i) =>
          makeMoney(2000 + i, "Pyreal", 25_000),
        ),
        makeMoney(2901, "Trade Note (250,000)", 1),
        makeInventoryItem({
          guid: 2902,
          name: "Pyreal Scarab",
          category: "consumable",
          container: selfGuid,
          stackCount: 50,
          useCapability: "unsupported",
        }),
      ],
    });
    const corpseBag = makeContainer({
      guid: corpseGuid,
      name: "Corpse",
      itemCapacity: 40,
      items: [makeMoney(3000, "Pyreal", 5_000, corpseGuid)],
    });
    const belowThreshold = {
      openWorldContainer: corpseGuid,
      containers: [playerBag, corpseBag],
    };
    expect(formatLoosePyrealsWarning(belowThreshold)).toBeNull();

    const bloated = {
      openWorldContainer: corpseGuid,
      containers: [
        {
          ...playerBag,
          usedItemSlots: playerBag.usedItemSlots + 1,
          items: [...playerBag.items, makeMoney(2500, "Pyreal", 12_500)],
        },
        corpseBag,
      ],
    };
    const msg = formatLoosePyrealsWarning(bloated);
    expect(msg).toContain(`Uncompacted Pyreals: ${HIGH_PYREAL_STACKS_WARNING_THRESHOLD} stack(s)`);
    expect(msg).toContain("Trade Notes");
    expect(
      collectLaunchWarnings({ self: { guid: selfGuid, burden: 0.5 }, inventory: bloated }).warnings,
    ).toContain(msg);
    expect(buildLoadoutDigest({ inventory: bloated }).warnings).toContain(msg);
  });

  it("warns on low carried scarabs or prismatic tapers without false-warning non-casters", () => {
    const selfGuid = 0x5006d71c;
    const baseInv = {
      openWorldContainer: null,
      containers: [
        makeContainer({
          guid: selfGuid,
          name: "Player",
          itemCapacity: MAX_MAIN_PACK_SLOTS,
          items: [
            makeInventoryItem({
              guid: 1,
              name: "Silver Scarab",
              category: "consumable",
              container: selfGuid,
              useCapability: "unavailable",
              stackCount: 2,
            }),
            makeInventoryItem({
              guid: 2,
              name: "Lead Scarab",
              category: "consumable",
              container: selfGuid,
              useCapability: "unavailable",
              stackCount: 25,
            }),
            makeInventoryItem({
              guid: 3,
              name: "Prismatic Taper",
              category: "spell_component",
              container: selfGuid,
              useCapability: "unavailable",
              stackCount: 1,
            }),
            makeInventoryItem({
              guid: 4,
              name: "Mechanical Scarab",
              category: "jewelry",
              container: selfGuid,
              useCapability: "unavailable",
              stackCount: 1,
            }),
            makeInventoryItem({
              guid: 5,
              name: "Decorative Scarab",
              category: "item",
              container: selfGuid,
              useCapability: "unavailable",
              stackCount: 1,
            }),
          ],
        }),
      ],
    };
    const digest = buildLoadoutDigest({ inventory: baseInv });
    expect(
      digest.warnings.some((w) =>
        w.includes("Low spell components: Prismatic Taper (1), Silver Scarab (2)"),
      ),
    ).toBe(true);
    expect(digest.warnings.some((w) => w.includes("Lead Scarab"))).toBe(false);
    expect(digest.warnings.some((w) => w.includes("Mechanical Scarab"))).toBe(false);
    expect(digest.warnings.some((w) => w.includes("Decorative Scarab"))).toBe(false);

    // Non-caster with 0 scarabs/tapers gets zero false warnings.
    const meleeDigest = buildLoadoutDigest({
      inventory: {
        openWorldContainer: null,
        containers: [
          makeContainer({
            guid: selfGuid,
            name: "Player",
            itemCapacity: MAX_MAIN_PACK_SLOTS,
            items: [],
          }),
        ],
      },
    });
    expect(meleeDigest.warnings.some((w) => w.includes("Low spell components"))).toBe(false);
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

  it("warns when >= MIN_ARMOR_SLOTS_FOR_IMPEN_WARNING slots lack Impenetrability, and clears once buffed", () => {
    const unbuffedArmor = [
      makeArmor(1, "Helmet", "Head", false),
      makeArmor(2, "Breastplate", "Chest", false),
      makeArmor(3, "Gauntlets", "Hands", false),
      makeArmor(4, "Boots", "Feet", false),
    ];
    expect(unbuffedArmor).toHaveLength(MIN_ARMOR_SLOTS_FOR_IMPEN_WARNING);
    const unbuffedDigest = buildLoadoutDigest({ equipmentDetails: unbuffedArmor });
    expect(
      unbuffedDigest.warnings.some((w) =>
        w.includes(
          `0/${MIN_ARMOR_SLOTS_FOR_IMPEN_WARNING} worn armor pieces (${MIN_ARMOR_SLOTS_FOR_IMPEN_WARNING} slots) have active Impenetrability`,
        ),
      ),
    ).toBe(true);

    const partialBuffed = [...unbuffedArmor.slice(0, 3), makeArmor(4, "Boots", "Feet", true)];
    const buffedDigest = buildLoadoutDigest({ equipmentDetails: partialBuffed });
    expect(buffedDigest.warnings.some((w) => w.includes("have active Impenetrability"))).toBe(
      false,
    );

    // Fewer than MIN_ARMOR_SLOTS_FOR_IMPEN_WARNING slots should not warn.
    const starterDigest = buildLoadoutDigest({ equipmentDetails: unbuffedArmor.slice(0, 3) });
    expect(starterDigest.warnings.some((w) => w.includes("have active Impenetrability"))).toBe(
      false,
    );
  });

  it("catches 2-piece Robe+Gloves latent Impen II when Impen V is known, and tracks Bane tiers without false positives", () => {
    const makeMultiSlotArmor = (
      guid: number,
      name: string,
      coverage: string[],
      spells: Array<{ id: number; role: string }>,
      enchantment?: string,
    ) =>
      makeGear({
        guid,
        name,
        slots: coverage,
        inspection: {
          guid,
          name,
          kind: "item",
          details: {
            armor: {
              effective: 200,
              unbuffed: 100,
              ...(enchantment ? { enchantment } : {}),
            },
            coverage,
            spells,
          },
        } as unknown as LiveApiSchemas["ObjectInspectionView"],
      });

    const knownSpells = [
      { id: 1485, name: "Impenetrability V" },
      { id: 1561, name: "Blade Bane V" },
      { id: 51, name: "Impenetrability I" },
    ];
    const robe = makeMultiSlotArmor(
      10,
      "Pathwarden Robe",
      ["chest", "abdomen", "upperarms", "lowerarms", "upperlegs", "lowerlegs", "feet", "head"],
      [{ id: 1482, role: "item" }],
    );
    const gloves = makeMultiSlotArmor(11, "Gloves", ["hands"], [{ id: 1482, role: "item" }]);

    const latentDigest = buildLoadoutDigest({
      equipmentDetails: [robe, gloves],
      knownSpells,
    });
    expect(latentDigest.warnings.some((w) => w.includes("latent item spell only"))).toBe(true);
    expect(latentDigest.warnings.some((w) => w.includes("Impenetrability V"))).toBe(true);
    expect(latentDigest.warnings.some((w) => w.includes("Blade Bane V (missing)"))).toBe(true);

    // Active Bane alone with opaque `enchantment: "beneficial"` must NOT count as active Impen.
    const baneOnlyRobe = makeMultiSlotArmor(
      10,
      "Pathwarden Robe",
      ["chest", "abdomen", "upperarms", "lowerarms", "upperlegs", "lowerlegs", "feet", "head"],
      [{ id: 1561, role: "active-enchantment" }],
      "beneficial",
    );
    const baneOnlyGloves = makeMultiSlotArmor(
      11,
      "Gloves",
      ["hands"],
      [{ id: 1561, role: "active-enchantment" }],
      "beneficial",
    );
    const baneOnlyDigest = buildLoadoutDigest({
      equipmentDetails: [baneOnlyRobe, baneOnlyGloves],
      knownSpells,
    });
    expect(baneOnlyDigest.armorCoverage.every((a) => !a.hasImpenetrability)).toBe(true);
    expect(baneOnlyDigest.warnings.some((w) => w.includes("Blade Bane V"))).toBe(false);

    // Matching active Impen V + Blade Bane V across all pieces clears both warnings.
    const fullBuffedRobe = makeMultiSlotArmor(
      10,
      "Pathwarden Robe",
      ["chest", "abdomen", "upperarms", "lowerarms", "upperlegs", "lowerlegs", "feet", "head"],
      [
        { id: 1485, role: "active-enchantment" },
        { id: 1561, role: "active-enchantment" },
      ],
    );
    const fullBuffedGloves = makeMultiSlotArmor(
      11,
      "Gloves",
      ["hands"],
      [
        { id: 1485, role: "active-enchantment" },
        { id: 1561, role: "active-enchantment" },
      ],
    );
    const fullDigest = buildLoadoutDigest({
      equipmentDetails: [fullBuffedRobe, fullBuffedGloves],
      knownSpells,
    });
    expect(fullDigest.warnings.some((w) => w.includes("Impenetrability"))).toBe(false);
    expect(fullDigest.warnings.some((w) => w.includes("Bane"))).toBe(false);

    const fullProg = buildProgressionDigest({
      loadoutDigest: fullDigest,
      knownSpells,
    });
    expect(fullProg.selfOnlyCoverage).toMatchObject({
      coveredSlotsCount: 9,
      armorWithImpenCount: 2,
      activeImpenMinTier: 5,
      bestKnownImpenTier: 5,
      activeBanes: { blade_bane: 5 },
      knownBaneFamilies: { blade_bane: 5 },
    });

    // Trained Item Enchantment with 0 Bane spells learned emits an explicit warning,
    // whereas untrained Item Enchantment stays silent.
    const impenOnlySpells = [
      { id: 1485, name: "Impenetrability V", school: "ItemEnchantment", power: 5 },
    ] as unknown as LiveApiSchemas["SpellDefinitionView"][];
    const makeItemEnchSheet = (training: string) =>
      ({
        skills: [
          {
            stat: {
              skillType: "ItemEnchantment",
              training,
              base: 220,
              current: 260,
            },
          },
        ],
      }) as unknown as LiveApiSchemas["CharacterSheetView"];
    const trainedNoBanes = buildLoadoutDigest({
      equipmentDetails: [fullBuffedRobe, fullBuffedGloves],
      knownSpells: impenOnlySpells,
      sheet: makeItemEnchSheet("Trained"),
    });
    expect(trainedNoBanes.warnings.some((w) => w.includes("0/7 armor Bane spells learned"))).toBe(
      true,
    );

    const untrainedNoBanes = buildLoadoutDigest({
      equipmentDetails: [fullBuffedRobe, fullBuffedGloves],
      knownSpells: impenOnlySpells,
      sheet: makeItemEnchSheet("Untrained"),
    });
    expect(untrainedNoBanes.warnings.some((w) => w.includes("Bane"))).toBe(false);
  });

  it("emits expired and <10m armor-buff timer warnings and skips untrained/unarmored characters", () => {
    const now = 1_798_785_500_000;
    const trainedSheet = {
      skills: [
        { stat: { skillType: "ItemEnchantment", training: "Trained", base: 200, current: 260 } },
      ],
    } as unknown as LiveApiSchemas["CharacterSheetView"];
    const untrainedSheet = {
      skills: [
        { stat: { skillType: "ItemEnchantment", training: "Untrained", base: 0, current: 0 } },
      ],
    } as unknown as LiveApiSchemas["CharacterSheetView"];
    const wornRobe = makeGear({
      guid: 10,
      name: "Pathwarden Robe",
      slots: ["chest"],
      inspection: {
        guid: 10,
        name: "Pathwarden Robe",
        kind: "item",
        details: {
          armor: { effective: 200, unbuffed: 100 },
          coverage: ["chest", "abdomen", "upperarms", "lowerarms", "upperlegs", "lowerlegs"],
          spells: [
            { id: 1486, role: "active-enchantment" },
            { id: 1497, role: "active-enchantment" },
          ],
        },
      } as unknown as LiveApiSchemas["ObjectInspectionView"],
    });

    const timestamps: ArmorBuffTimestamps = {
      impenetrability: { tier: 6, castAtMs: now - 2_200_000, durationSeconds: 2700 }, // 500s left (<10m)
      acid_bane: { tier: 5, castAtMs: now - 2_400_000, durationSeconds: 1800 }, // expired by time
      blade_bane: {
        tier: 5,
        castAtMs: now - 300_000,
        durationSeconds: 1800,
        expiredAtMs: now - 10_000,
        expiredItem: "Leather Sleeves",
      }, // expired via ACE chat
      flame_bane: { tier: 5, castAtMs: now - 100_000, durationSeconds: 1800 }, // fresh (>10m)
    };

    const digest = buildLoadoutDigest({
      sheet: trainedSheet,
      equipmentDetails: [wornRobe],
      armorBuffTimestamps: timestamps,
      nowMs: now,
    });
    expect(
      digest.warnings.some(
        (w) =>
          w.includes("Expired self armor buff(s)") &&
          w.includes("Acid Bane V") &&
          w.includes("Blade Bane V (on Leather Sleeves)"),
      ),
    ).toBe(true);
    expect(
      digest.warnings.some(
        (w) =>
          w.includes("Self armor buff(s) expiring <10m") &&
          w.includes("Impenetrability VI") &&
          !w.includes("Flame Bane"),
      ),
    ).toBe(true);

    // Compact summary when all 7 Banes expire together.
    const allBanesExpired: ArmorBuffTimestamps = {
      acid_bane: { tier: 5, castAtMs: now - 2_000_000, durationSeconds: 1800 },
      blade_bane: { tier: 5, castAtMs: now - 2_000_000, durationSeconds: 1800 },
      bludgeon_bane: { tier: 5, castAtMs: now - 2_000_000, durationSeconds: 1800 },
      flame_bane: { tier: 5, castAtMs: now - 2_000_000, durationSeconds: 1800 },
      frost_bane: { tier: 5, castAtMs: now - 2_000_000, durationSeconds: 1800 },
      lightning_bane: { tier: 5, castAtMs: now - 2_000_000, durationSeconds: 1800 },
      piercing_bane: { tier: 5, castAtMs: now - 2_000_000, durationSeconds: 1800 },
    };
    const compactWarnings = collectArmorBuffTimerWarnings(allBanesExpired, {
      sheet: trainedSheet,
      equipmentDetails: [wornRobe],
      nowMs: now,
    });
    expect(compactWarnings).toHaveLength(1);
    expect(compactWarnings[0]).toContain("7 Bane(s) T5");

    // Untrained Item Enchantment or no armor worn stays silent.
    expect(
      collectArmorBuffTimerWarnings(timestamps, {
        sheet: untrainedSheet,
        equipmentDetails: [wornRobe],
        nowMs: now,
      }),
    ).toEqual([]);
    expect(
      collectArmorBuffTimerWarnings(timestamps, {
        sheet: trainedSheet,
        equipmentDetails: [makeGear({ guid: 2, name: "Ring", slots: ["finger-wear-left"] })],
        nowMs: now,
      }),
    ).toEqual([]);
  });

  it("parses exact ACE item-enchantment expiry & surpassed chat strings and guards tier downgrades", () => {
    // Verified ACE `EnchantmentManager.cs:345` + Coldeve session JSONL lines.
    expect(
      parseArmorBuffExpiryMessage("The spell Impenetrability V on Baggy Tunic has expired."),
    ).toEqual({
      family: "impenetrability",
      tier: 5,
      spellName: "Impenetrability V",
      itemName: "Baggy Tunic",
    });
    expect(
      parseArmorBuffExpiryMessage("The spell Acid Bane V on Pathwarden Robe has expired."),
    ).toEqual({
      family: "acid_bane",
      tier: 5,
      spellName: "Acid Bane V",
      itemName: "Pathwarden Robe",
    });
    expect(
      parseArmorBuffExpiryMessage("The spell Strength Self VI on Netherclank has expired."),
    ).toBeNull();

    // Verified live Coldeve cast outcome lines (no trailing period).
    expect(
      parseArmorBuffCastOutcomeMessage(
        "You cast Impenetrability I on Baggy Tunic, but it is surpassed by Impenetrability VI",
      ),
    ).toEqual({
      kind: "surpassed",
      family: "impenetrability",
      tier: 1,
      spellName: "Impenetrability I",
      itemName: "Baggy Tunic",
      surpassedByTier: 6,
      surpassedByName: "Impenetrability VI",
    });
    expect(
      parseArmorBuffCastOutcomeMessage(
        "You cast Impenetrability VI on Baggy Tunic, refreshing Impenetrability VI",
      ),
    ).toMatchObject({ kind: "applied", family: "impenetrability", tier: 6 });
    expect(parseArmorBuffCastOutcomeMessage("You cast Acid Bane V on Baggy Tunic")).toMatchObject({
      kind: "applied",
      family: "acid_bane",
      tier: 5,
    });

    // Stateful expiry recording ignores lower-tier expiry and avoids redundant writes.
    const store = createMemoryStateStore();
    const setSpy = vi.spyOn(store, "set");

    recordArmorBuffCast(store, "impenetrability", 6, 2700, 1_000_000);
    setSpy.mockClear();

    // Lower-tier expiry on a swapped piece does NOT invalidate active tier 6 or write to disk.
    expect(
      recordArmorBuffExpiry(
        store,
        { family: "impenetrability", tier: 1, itemName: "Old Boots" },
        1_010_000,
      ),
    ).toBe(false);
    expect(setSpy).toHaveBeenCalledTimes(0);
    expect(
      store.get<ArmorBuffTimestamps>("character", ARMOR_BUFF_TIMESTAMPS_NAMESPACE)?.impenetrability
        ?.expiredAtMs,
    ).toBeUndefined();

    // Matching tier expiry marks expired once and suppresses duplicate writes across other armor pieces.
    expect(
      recordArmorBuffExpiry(
        store,
        { family: "impenetrability", tier: 6, itemName: "Leather Sleeves" },
        1_020_000,
      ),
    ).toBe(true);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(
      recordArmorBuffExpiry(
        store,
        { family: "impenetrability", tier: 6, itemName: "Baggy Tunic" },
        1_020_001,
      ),
    ).toBe(false);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(
      store.get<ArmorBuffTimestamps>("character", ARMOR_BUFF_TIMESTAMPS_NAMESPACE)?.impenetrability,
    ).toMatchObject({ tier: 6, expiredAtMs: 1_020_000, expiredItem: "Leather Sleeves" });

    // Fresh cast clears previous expiry metadata.
    recordArmorBuffCast(store, "impenetrability", 6, 2700, 1_050_000);
    expect(
      store.get<ArmorBuffTimestamps>("character", ARMOR_BUFF_TIMESTAMPS_NAMESPACE)?.impenetrability,
    ).toEqual({ tier: 6, castAtMs: 1_050_000, durationSeconds: 2700 });

    // Unequipped pack items (e.g. swapped-out Baggy Tunic) do NOT expire fresh worn armor buffs.
    const wornSet = buildEquippedItemNameSet({
      items: [{ guid: 1, equipMask: 0, name: "Amuli Coat", slots: ["chest-armor"] }],
    });
    expect(
      recordArmorBuffExpiry(
        store,
        { family: "impenetrability", tier: 6, itemName: "Baggy Tunic" },
        1_060_000,
        wornSet,
      ),
    ).toBe(false);
    expect(
      store.get<ArmorBuffTimestamps>("character", ARMOR_BUFF_TIMESTAMPS_NAMESPACE)?.impenetrability
        ?.expiredAtMs,
    ).toBeUndefined();

    // Currently equipped items DO mark expired as usual (case-insensitive).
    expect(
      recordArmorBuffExpiry(
        store,
        { family: "impenetrability", tier: 6, itemName: "amuli coat" },
        1_065_000,
        wornSet,
      ),
    ).toBe(true);
    expect(
      store.get<ArmorBuffTimestamps>("character", ARMOR_BUFF_TIMESTAMPS_NAMESPACE)?.impenetrability,
    ).toMatchObject({ tier: 6, expiredAtMs: 1_065_000, expiredItem: "amuli coat" });

    // Missing/unnamed equipped items fail safe to `undefined` so real expiries aren't dropped.
    expect(
      buildEquippedItemNameSet({
        items: [{ guid: 1, equipMask: 0, name: null, slots: ["chest-armor"] }],
      }),
    ).toBeUndefined();
    expect(buildEquippedItemNameSet(null)).toBeUndefined();
  });

  it("separates unfiltered known armor buffs from Vitae/unbuffed castable tiers in selfOnlyCoverage", () => {
    const knownSpells = [
      { id: 51, name: "Impenetrability I", school: "ItemEnchantment", power: 1 },
      { id: 1486, name: "Impenetrability VI", school: "ItemEnchantment", power: 250 },
      { id: 1497, name: "Acid Bane V", school: "ItemEnchantment", power: 200 },
    ] as unknown as LiveApiSchemas["SpellDefinitionView"][];
    const vitaeSheet = {
      skills: [
        {
          stat: {
            skillType: "ItemEnchantment",
            training: "Trained",
            base: 220,
            current: 210, // under -5% Vitae unbuffed: only power <= 190 passes +20 margin
          },
        },
      ],
    } as unknown as LiveApiSchemas["CharacterSheetView"];
    const bareRobe = makeGear({
      guid: 10,
      name: "Pathwarden Robe",
      slots: ["chest"],
      inspection: {
        guid: 10,
        name: "Pathwarden Robe",
        kind: "item",
        details: {
          armor: { effective: 100, unbuffed: 100 },
          coverage: ["chest", "abdomen", "upperarms", "lowerarms", "upperlegs", "lowerlegs"],
          spells: [],
        },
      } as unknown as LiveApiSchemas["ObjectInspectionView"],
    });

    const digest = buildLoadoutDigest({
      equipmentDetails: [bareRobe],
      knownSpells,
      sheet: vitaeSheet,
    });
    const prog = buildProgressionDigest({
      loadoutDigest: digest,
      knownSpells,
      sheet: vitaeSheet,
    });
    expect(prog.selfOnlyCoverage).toMatchObject({
      bestKnownImpenTier: 6,
      bestCastableImpenTier: 1,
      knownBaneFamilies: { acid_bane: 5 },
      castableBaneFamilies: {},
    });
    expect(digest.warnings.some((w) => w.includes("0/7 armor Bane spells learned"))).toBe(false);
    expect(
      digest.warnings.some(
        (w) =>
          w.includes("Impenetrability VI known") &&
          w.includes("castable now: Impenetrability I") &&
          w.includes("buffbot VIIs"),
      ),
    ).toBe(true);
    expect(
      digest.warnings.some(
        (w) => w.includes("Acid Bane V (missing, uncastable now)") && w.includes("buffbot VIIs"),
      ),
    ).toBe(true);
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
          data: { timing: { totalMs: 90_000, steerMs: 55_000, combatMs: 30_000 } },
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
        makeContainer({
          guid: 0x50000001,
          name: "Pack0",
          itemCapacity: MAX_MAIN_PACK_SLOTS,
          items: [
            makeInventoryItem({
              guid: 0x80001001,
              name: "Deadly Armor Piercing Arrow",
              wcid: 15431,
              stackCount: 150,
              container: 0x50000001,
              category: "weapon",
              useCapability: "unsupported",
            }),
            makeInventoryItem({
              guid: 0x80001002,
              name: "Deadly Armor Piercing Arrow",
              wcid: 15431,
              stackCount: 134,
              container: 0x50000001,
              category: "weapon",
              useCapability: "unsupported",
            }),
            makeInventoryItem({
              guid: 0x80001003,
              name: "Deadly Lightning Arrow",
              wcid: 15434,
              stackCount: 350,
              container: 0x50000001,
              category: "weapon",
              useCapability: "unsupported",
            }),
            makeInventoryItem({
              guid: 0x80001004,
              name: "Wrapped Bundle of Arrowheads",
              wcid: 99999,
              stackCount: 4,
              container: 0x50000001,
              category: "item",
              useCapability: "unsupported",
            }),
          ],
        }),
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
      coveredSlotsCount: 1,
      armorWithImpenCount: 0,
      activeImpenMinTier: null,
      bestKnownImpenTier: null,
      bestCastableImpenTier: null,
      activeBanes: {},
      knownBaneFamilies: {},
      castableBaneFamilies: {},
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
      {
        ts: t0 + 7_000,
        kind: "task-finish",
        task: "travel",
        summary: "Arrived at Danby's Outpost",
      },
      // Idle gap exceeding TIMELINE_IDLE_GAP_MS (after travel finished)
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

  it("suppresses brain-stall watchdog when CLI or task activity advances between polls", () => {
    const t0 = 1_798_755_284_000;
    // First unwatched tick arms baseline.
    const s1 = stepBrainStallWatchdog({
      active: true,
      nowMs: t0,
      unwatchedIdleSinceMs: null,
      lastBrainActivityMs: t0 - 5_000,
      alerted: false,
    });
    expect(s1.shouldAlert).toBe(false);
    expect(s1.unwatchedIdleSinceMs).toBe(t0);

    // 60s later, but Brain ran a CLI command / finished a task 1.4s ago -> no alert.
    const s2 = stepBrainStallWatchdog({
      active: true,
      nowMs: t0 + BRAIN_STALL_WATCHDOG_MS,
      unwatchedIdleSinceMs: s1.unwatchedIdleSinceMs,
      lastBrainActivityMs: t0 + BRAIN_STALL_WATCHDOG_MS - 1_400,
      alerted: s1.alerted,
    });
    expect(s2.shouldAlert).toBe(false);
    expect(s2.unwatchedIdleSinceMs).toBe(t0 + BRAIN_STALL_WATCHDOG_MS - 1_400);

    // True silence past BRAIN_STALL_WATCHDOG_MS -> alerts once.
    const s3 = stepBrainStallWatchdog({
      active: true,
      nowMs: (s2.unwatchedIdleSinceMs ?? 0) + BRAIN_STALL_WATCHDOG_MS,
      unwatchedIdleSinceMs: s2.unwatchedIdleSinceMs,
      lastBrainActivityMs: s2.unwatchedIdleSinceMs ?? 0,
      alerted: s2.alerted,
    });
    expect(s3.shouldAlert).toBe(true);
    expect(s3.alerted).toBe(true);

    // Subsequent poll without new activity does not spam.
    const s4 = stepBrainStallWatchdog({
      active: true,
      nowMs: (s2.unwatchedIdleSinceMs ?? 0) + BRAIN_STALL_WATCHDOG_MS + 15_000,
      unwatchedIdleSinceMs: s3.unwatchedIdleSinceMs,
      lastBrainActivityMs: s2.unwatchedIdleSinceMs ?? 0,
      alerted: s3.alerted,
    });
    expect(s4.shouldAlert).toBe(false);

    // New Brain activity resets alerted flag so a future stall alerts again.
    const wakeAt = (s2.unwatchedIdleSinceMs ?? 0) + BRAIN_STALL_WATCHDOG_MS + 20_000;
    const s5 = stepBrainStallWatchdog({
      active: true,
      nowMs: wakeAt + 5_000,
      unwatchedIdleSinceMs: s4.unwatchedIdleSinceMs,
      lastBrainActivityMs: wakeAt,
      alerted: s4.alerted,
    });
    expect(s5.shouldAlert).toBe(false);
    expect(s5.alerted).toBe(false);
    expect(s5.unwatchedIdleSinceMs).toBe(wakeAt);
  });

  it("does not emit idle-gap lines while a task is actively running between task-start and task-finish", () => {
    const t0 = 1_798_756_037_317;
    const timeline = buildSessionTimeline(
      [
        { ts: t0, kind: "task-start", task: "travel", args: { cells: "0x1E303C6" } },
        {
          ts: t0 + 72_000,
          kind: "task-finish",
          task: "travel",
          summary: "Reached indoor cell 0x01E303C6 in 9 legs.",
        },
        // Genuine unwatched idle gap AFTER task finished -> still emitted.
        {
          ts: t0 + 132_000,
          kind: "task-start",
          task: "travel",
          args: { cells: "0x1E30111" },
        },
      ],
      t0,
    );
    const gaps = timeline.filter((l) => l.includes("idle-gap:"));
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain("60s with no logged activity");
  });
});

describe("resourcePressure & summonSupply digests", () => {
  it("summarizes resourcePressure across empty windows, reflex beats, low-hp struggles, and combat-outcomes", () => {
    const empty = buildSessionDigest([]);
    expect(empty.gameplay.resourcePressure).toEqual({
      minHpPct: null,
      minManaPct: null,
      reflexHeals: 0,
      reflexMana: 0,
      reflexStamina: 0,
    });

    const t0 = 1_798_764_700_000;
    const digest = buildSessionDigest([
      {
        ts: t0,
        kind: "task-beat",
        task: "combat",
        category: "reflex",
        summary: "heal",
        data: { reason: "heal", hpPct: 37, manaPct: 90, stamPct: 93 },
      },
      {
        ts: t0 + 1_000,
        kind: "task-beat",
        task: "combat",
        category: "reflex",
        summary: "mana",
        data: { reason: "mana", hpPct: 60, manaPct: 67, stamPct: 95 },
      },
      {
        ts: t0 + 2_000,
        kind: "task-beat",
        task: "combat",
        category: "reflex",
        summary: "stamina",
        data: { reason: "stamina", hpPct: 80, manaPct: 88, stamPct: 40 },
      },
      {
        ts: t0 + 3_000,
        kind: "struggle",
        category: "low-hp",
        summary: "Clutch low HP: 49/150 (33%)",
        details: { health: 49, healthMax: 150 },
      },
      {
        ts: t0 + 4_000,
        kind: "combat-outcomes",
        reason: "task-finish",
        evadedOut: 0,
        evadedIn: 2,
        resistedOut: 0,
        resistedIn: 0,
        fizzled: 0,
        envHit: 0,
        landedOut: 2,
        landedIn: 1,
        zeroOutcomeCasts: 0,
        minHpPct: 4.7,
        minManaPct: 72.5,
      },
    ]);

    expect(digest.gameplay.resourcePressure).toEqual({
      minHpPct: 4.7,
      minManaPct: 67,
      reflexHeals: 1,
      reflexMana: 1,
      reflexStamina: 1,
    });
  });

  it("tracks summonSupply usable vs locked essences, threshold boundary, Encapsulated Spirit, and untrained Summoning", () => {
    const makeSheet = (level: number, training: string, current: number) =>
      ({
        level: { level },
        skills: [
          {
            stat: { skillType: "Summoning", training, current },
          },
        ],
      }) as unknown as LiveApiSchemas["CharacterSheetView"];

    const inv = {
      openWorldContainer: 999,
      containers: [
        {
          guid: 100,
          items: [
            { guid: 0x81920001, name: "Mud Golem Essence", stackCount: null },
            { guid: 0x81920002, name: "Lightning Phyntos Wasp Essence (50)", stackCount: null },
            { guid: 0x81920003, name: "Encapsulated Spirit", stackCount: 3 },
            { guid: 0x81920004, name: "Unappraised Fire Essence", stackCount: null },
          ],
        },
        {
          // Open world container must be ignored.
          guid: 999,
          items: [{ guid: 0x81920005, name: "Encapsulated Spirit", stackCount: 99 }],
        },
      ],
    } as unknown as LiveApiSchemas["InventoryView"];

    const makeEssenceDetail = (
      guid: number,
      name: string,
      current: number,
      max: number,
      reqLevel: number | null,
      reqSummoning: number,
    ) => ({
      guid,
      name,
      inspection: {
        guid,
        kind: "item" as const,
        name,
        details: {
          uses: { current, max },
          useRequirements: [
            {
              type: "skill",
              data: { skill: "Summoning", requirement: { minimum: reqSummoning } },
            },
            ...(reqLevel !== null ? [{ type: "level", data: { level: reqLevel } }] : []),
          ],
        },
      },
    });

    const lowSupply = summarizeSummonSupply({
      sheet: makeSheet(33, "Trained", 248),
      inventory: inv,
      essenceDetails: [
        makeEssenceDetail(
          0x81920001,
          "Mud Golem Essence",
          LOW_ESSENCE_CHARGES_THRESHOLD,
          50,
          null,
          50,
        ),
        makeEssenceDetail(0x81920002, "Lightning Phyntos Wasp Essence (50)", 50, 50, 40, 310),
      ],
    });
    expect(lowSupply.totalUsableCharges).toBe(LOW_ESSENCE_CHARGES_THRESHOLD);
    expect(lowSupply.encapsulatedSpiritCount).toBe(3);
    expect(lowSupply.lowChargeWarning).toBe(true);
    expect(lowSupply.unappraisedEssenceGuids).toEqual(["0x81920004"]);
    expect(lowSupply.essences.find((e) => e.name === "Mud Golem Essence")?.usableNow).toBe(true);
    expect(
      lowSupply.essences.find((e) => e.name === "Lightning Phyntos Wasp Essence (50)")?.usableNow,
    ).toBe(false);

    // buildLoadoutDigest surfaces the warning mentioning Encapsulated Spirit.
    const loadout = buildLoadoutDigest({
      sheet: makeSheet(33, "Trained", 248),
      inventory: inv,
      essenceDetails: [
        makeEssenceDetail(
          0x81920001,
          "Mud Golem Essence",
          LOW_ESSENCE_CHARGES_THRESHOLD,
          50,
          null,
          50,
        ),
      ],
    });
    expect(
      loadout.warnings.some(
        (w) => w.includes("Low summon essence charges") && w.includes("Encapsulated Spirit"),
      ),
    ).toBe(true);

    // Threshold + 1 clears warning.
    const healthySupply = summarizeSummonSupply({
      sheet: makeSheet(33, "Trained", 248),
      inventory: inv,
      essenceDetails: [
        makeEssenceDetail(
          0x81920001,
          "Mud Golem Essence",
          LOW_ESSENCE_CHARGES_THRESHOLD + 1,
          50,
          null,
          50,
        ),
      ],
    });
    expect(healthySupply.lowChargeWarning).toBe(false);

    // Untrained Summoning never emits a false warning.
    const untrained = summarizeSummonSupply({
      sheet: makeSheet(33, "Untrained", 0),
      inventory: inv,
      essenceDetails: [makeEssenceDetail(0x81920001, "Mud Golem Essence", 2, 50, null, 50)],
    });
    expect(untrained.totalUsableCharges).toBeNull();
    expect(untrained.lowChargeWarning).toBe(false);

    // Unappraised only -> totalUsableCharges is null and no false warning.
    const unappraisedOnly = summarizeSummonSupply({
      sheet: makeSheet(33, "Trained", 248),
      inventory: inv,
      essenceDetails: [],
    });
    expect(unappraisedOnly.totalUsableCharges).toBeNull();
    expect(unappraisedOnly.lowChargeWarning).toBe(false);
    expect(unappraisedOnly.unappraisedEssenceGuids).toHaveLength(3);
  });
});

describe("buildSessionDigest recall-under-fire", () => {
  it("flags slow CLI recall during active combat or post-disengage pressure, not peaceful town recalls", () => {
    const base = 1_700_000_000_000;
    const events: Record<string, unknown>[] = [
      // Peaceful recall in town -> must NOT flag.
      {
        ts: base,
        kind: "command-result",
        caller: "cli",
        commandKind: "recall",
        status: 200,
        command: { kind: "recall", destination: "lifestone" },
      },
      // Recall while combat task is active -> MUST flag.
      { ts: base + 20_000, kind: "task-start", task: "combat" },
      {
        ts: base + 21_000,
        kind: "command-result",
        caller: "cli",
        commandKind: "recall",
        status: 200,
        command: { kind: "recall", destination: "lifestone" },
      },
      {
        ts: base + 22_000,
        kind: "task-beat",
        category: "combat",
        summary: "Disengaging (overwhelmed: 5 attackers)",
      },
      { ts: base + 25_000, kind: "task-finish", task: "combat" },
      // Recall shortly after combat disengage -> MUST flag.
      {
        ts: base + 22_000 + RECALL_UNDER_FIRE_WINDOW_MS,
        kind: "command-result",
        caller: "cli",
        commandKind: "recall",
        status: 200,
        command: { kind: "recall", destination: "marketplace" },
      },
      // New task replacing combat without a combat task-finish clears combatTaskActive -> must NOT flag.
      { ts: base + 60_000, kind: "task-start", task: "combat" },
      { ts: base + 63_000, kind: "task-start", task: "travel" },
      { ts: base + 90_000, kind: "task-finish", task: "travel" },
      {
        ts: base + 120_000,
        kind: "command-result",
        caller: "cli",
        commandKind: "recall",
        status: 200,
        command: { kind: "recall", destination: "lifestone" },
      },
    ];

    const digest = buildSessionDigest(events, base);
    expect(digest.anomalies.counts["recall-under-fire"]).toBe(2);
    expect(digest.anomalies.repros["recall-under-fire"]?.[0]?.summary).toContain("lifestone");
    expect(digest.anomalies.repros["recall-under-fire"]?.[1]?.summary).toContain("marketplace");
  });
});

describe("stepIdleCheckWatchdog & strategist cadence gate", () => {
  it("anchors fresh entry to nowMs (preventing false-fire on login/unpause), backs off, caps attempts, and resets on activity or park", () => {
    const t0 = 1_700_000_000_000;
    // Fresh entry with stale pre-entry `lastActivityMs` (e.g. login or `./bot idle --clear`)
    // must anchor to `nowMs` instead of immediately firing `idle-check-due`.
    const tEnter = t0 + DEFAULT_IDLE_CHECK_MS * 2;
    const s1 = stepIdleCheckWatchdog({
      active: true,
      nowMs: tEnter,
      idleSinceMs: null,
      lastActivityMs: t0,
      attempts: 0,
      lastNotifiedAtMs: 0,
    });
    expect(s1.shouldNotify).toBe(false);
    expect(s1.attempts).toBe(0);
    expect(s1.idleSinceMs).toBe(tEnter);

    // At initial threshold after entry -> attempt 1 fires.
    const s2 = stepIdleCheckWatchdog({
      active: true,
      nowMs: tEnter + DEFAULT_IDLE_CHECK_MS,
      idleSinceMs: s1.idleSinceMs,
      lastActivityMs: t0,
      attempts: s1.attempts,
      lastNotifiedAtMs: s1.lastNotifiedAtMs,
    });
    expect(s2.shouldNotify).toBe(true);
    expect(s2.attempts).toBe(1);

    // Before repeat backoff -> suppressed.
    const s3 = stepIdleCheckWatchdog({
      active: true,
      nowMs: s2.lastNotifiedAtMs + DEFAULT_IDLE_CHECK_REPEAT_MS - 1,
      idleSinceMs: s2.idleSinceMs,
      lastActivityMs: t0,
      attempts: s2.attempts,
      lastNotifiedAtMs: s2.lastNotifiedAtMs,
    });
    expect(s3.shouldNotify).toBe(false);
    expect(s3.attempts).toBe(1);

    // At repeat backoff -> attempt 2 fires (reaches DEFAULT_IDLE_CHECK_MAX_ATTEMPTS).
    const s4 = stepIdleCheckWatchdog({
      active: true,
      nowMs: s2.lastNotifiedAtMs + DEFAULT_IDLE_CHECK_REPEAT_MS,
      idleSinceMs: s3.idleSinceMs,
      lastActivityMs: t0,
      attempts: s3.attempts,
      lastNotifiedAtMs: s3.lastNotifiedAtMs,
    });
    expect(s4.shouldNotify).toBe(true);
    expect(s4.attempts).toBe(DEFAULT_IDLE_CHECK_MAX_ATTEMPTS);

    // Further ticks after cap never fire again.
    const s5 = stepIdleCheckWatchdog({
      active: true,
      nowMs: s4.lastNotifiedAtMs + DEFAULT_IDLE_CHECK_REPEAT_MS * 10,
      idleSinceMs: s4.idleSinceMs,
      lastActivityMs: t0,
      attempts: s4.attempts,
      lastNotifiedAtMs: s4.lastNotifiedAtMs,
    });
    expect(s5.shouldNotify).toBe(false);

    // New Brain activity resets the idle baseline and attempt counter.
    const tActivity = s5.lastNotifiedAtMs + 1_000;
    const s6 = stepIdleCheckWatchdog({
      active: true,
      nowMs: tActivity + 10_000,
      idleSinceMs: s5.idleSinceMs,
      lastActivityMs: tActivity,
      attempts: s5.attempts,
      lastNotifiedAtMs: s5.lastNotifiedAtMs,
    });
    expect(s6.attempts).toBe(0);
    expect(s6.shouldNotify).toBe(false);

    // Entering idle mode or launching a task (`active: false`) clears all state.
    const s7 = stepIdleCheckWatchdog({
      active: false,
      nowMs: tActivity + DEFAULT_IDLE_CHECK_MS * 2,
      idleSinceMs: s6.idleSinceMs,
      lastActivityMs: tActivity,
      attempts: 1,
      lastNotifiedAtMs: tActivity,
    });
    expect(s7).toEqual({
      idleSinceMs: null,
      attempts: 0,
      lastNotifiedAtMs: 0,
      shouldNotify: false,
      elapsedMs: 0,
    });
  });

  it("gates Strategist cadence on open findings or non-passive activity and parses env cadence", () => {
    const base = 1_700_000_000_000;
    const passiveEvents: Record<string, unknown>[] = [
      { ts: base + 1_000, kind: "session-start" },
      { ts: base + 2_000, kind: "dialog", channel: "magic", message: "Your Bane VI has expired." },
    ];
    const passiveDigest = buildSessionDigest(passiveEvents, base);
    expect(shouldRunStrategistCadenceCheckin(passiveDigest, 0, passiveEvents)).toBe(false);
    expect(shouldRunStrategistCadenceCheckin(passiveDigest, 1, passiveEvents)).toBe(true);

    const activeEvents: Record<string, unknown>[] = [
      ...passiveEvents,
      { ts: base + 5_000, kind: "progression", category: "xp", message: "Earned 100,000 XP" },
    ];
    const activeDigest = buildSessionDigest(activeEvents, base);
    expect(shouldRunStrategistCadenceCheckin(activeDigest, 0, activeEvents)).toBe(true);

    expect(resolveIdleCheckMs(undefined)).toBe(DEFAULT_IDLE_CHECK_MS);
    expect(resolveIdleCheckMs("0")).toBe(0);
    expect(resolveIdleCheckMs("120000")).toBe(120_000);
  });

  it("classifies TUI navigationDetail (in-void / unavailable-owner) and correlates cli steer failures", () => {
    const base = 1_700_000_000_000;
    const digest = buildSessionDigest(
      [
        {
          ts: base + 1_000,
          kind: "struggle",
          category: "nav",
          summary: "Navigation timed-out (in-void)",
          details: {
            outcome: "timed-out",
            stuckDetail: null,
            navigationDetail: { inVoid: true, unavailableOwner: null, candidatePosition: null },
            landblockId: 0x8a0202d2,
          },
        },
        {
          ts: base + 2_000,
          kind: "struggle",
          category: "nav",
          summary: "Navigation stuck (unavailable-owner 0x8A020288)",
          details: {
            outcome: "stuck",
            stuckDetail: null,
            navigationDetail: {
              inVoid: false,
              unavailableOwner: 0x8a020288,
              candidatePosition: null,
            },
            landblockId: 0x8a0201d1,
          },
        },
        {
          ts: base + 2_000 + Math.floor(CLI_STEER_CORRELATION_MS / 2),
          kind: "command-result",
          caller: "cli",
          commandKind: "steer",
          outcome: {
            kind: "navigation",
            outcome: "stuck",
            stuckDetail: null,
            navigationDetail: {
              inVoid: false,
              unavailableOwner: 0x8a020288,
              candidatePosition: null,
            },
          },
        },
        {
          ts: base + 4_000,
          kind: "struggle",
          category: "nav",
          summary: "Navigation timed-out (timed-out)",
          details: {
            outcome: "timed-out",
            stuckDetail: null,
            navigationDetail: null,
            landblockId: 0x8a0201d1,
          },
        },
        {
          ts: base + 4_000 + Math.floor(CLI_STEER_CORRELATION_MS / 2),
          kind: "command-result",
          caller: "cli",
          commandKind: "steer",
          outcome: {
            kind: "navigation",
            outcome: "timed-out",
            stuckDetail: null,
            navigationDetail: null,
          },
        },
      ],
      base,
    );
    expect(digest.anomalies.counts["in-void"]).toBe(1);
    expect(digest.anomalies.counts["cli-steer-stuck"]).toBe(2);
    expect(digest.anomalies.counts["nav-stuck"]).toBeUndefined();
    expect(digest.anomalies.counts["timed-out"]).toBeUndefined();
    expect(digest.anomalies.counts["unavailable-owner"]).toBeUndefined();
  });
});
