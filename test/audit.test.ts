import { describe, expect, it } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  buildLoadoutDigest,
  buildSessionDigest,
  DEATH_DEDUPE_MS,
  EXPIRING_BUFF_THRESHOLD_SEC,
  HIGH_BURDEN_WARNING_THRESHOLD,
  SRE_ANOMALY_SPIKE_THRESHOLD,
} from "../src/sdk/audit.js";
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
});
