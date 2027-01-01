import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { ARMOR_BUFF_TIMESTAMPS_NAMESPACE } from "../src/sdk/index.js";
import buffTask, {
  filterSelfBuffsNeedingRefresh,
  MAX_BUFF_CAST_RETRIES,
  selectCandidateBuffs,
} from "../src/tasks/buff.js";
import { makeSelfView, makeSpellDef, makeTaskContext } from "./helpers.js";

describe("buff selectCandidateBuffs", () => {
  it("filters untrained mastery buffs while preserving Incantation/Aura and weapon-skill aliases", () => {
    const spells = [
      makeSpellDef({
        id: 1,
        name: "Incantation of Two Handed Weapon Mastery Self",
        school: "Creature Enchantment",
        isBeneficial: true,
        duration: 2700,
        castingRoute: "self-target",
        category: 10,
        power: 350,
      }),
      makeSpellDef({
        id: 2,
        name: "Summoning Mastery Self IV",
        school: "Creature Enchantment",
        isBeneficial: true,
        duration: 1800,
        castingRoute: "self-target",
        category: 11,
        power: 150,
      }),
      makeSpellDef({
        id: 3,
        name: "Heavy Weapon Mastery Self V",
        school: "Creature Enchantment",
        isBeneficial: true,
        duration: 2100,
        castingRoute: "self-target",
        category: 12,
        power: 200,
      }),
      makeSpellDef({
        id: 4,
        name: "Aura of Heart Seeker Self IV",
        school: "Item Enchantment",
        isBeneficial: true,
        duration: 1800,
        castingRoute: "self-target",
        category: 13,
        power: 150,
      }),
    ];

    const selected = selectCandidateBuffs(spells, {
      isOtherTarget: false,
      profile: "full",
      explicitTerms: [],
      trainedSkills: new Set(["twohandedcombat", "creatureenchantment", "itemenchantment"]),
    });

    expect(selected.map((s) => s.name)).toEqual([
      "Aura of Heart Seeker Self IV",
      "Incantation of Two Handed Weapon Mastery Self",
    ]);
  });

  it("includes Impenetrability in full self-buff profile even when castingRoute is selected-target", () => {
    const spells = [
      makeSpellDef({
        id: 1484,
        name: "Impenetrability IV",
        school: "Item Enchantment",
        isBeneficial: true,
        duration: 1800,
        castingRoute: "selected-target",
        category: 115,
        power: 150,
      }),
      makeSpellDef({
        id: 1614,
        name: "Blood Drinker IV",
        school: "Item Enchantment",
        isBeneficial: true,
        duration: 1800,
        castingRoute: "selected-target",
        category: 154,
        power: 150,
      }),
    ];

    expect(
      selectCandidateBuffs(spells, {
        isOtherTarget: false,
        profile: "full",
        explicitTerms: [],
      }).map((s) => s.name),
    ).toEqual(["Impenetrability IV"]);
    expect(
      selectCandidateBuffs(spells, {
        isOtherTarget: false,
        profile: "basic",
        explicitTerms: [],
      }),
    ).toEqual([]);
    expect(
      selectCandidateBuffs(spells, {
        isOtherTarget: true,
        profile: "full",
        explicitTerms: [],
      }),
    ).toEqual([]);
  });

  it("includes Banes in full self-buff profile and excludes them on other targets", () => {
    const spells = [
      makeSpellDef({
        id: 1561,
        name: "Blade Bane V",
        school: "Item Enchantment",
        isBeneficial: true,
        duration: 2100,
        castingRoute: "selected-target",
        category: 201,
        power: 200,
      }),
      makeSpellDef({
        id: 1551,
        name: "Flame Bane V",
        school: "Item Enchantment",
        isBeneficial: true,
        duration: 2100,
        castingRoute: "selected-target",
        category: 202,
        power: 200,
      }),
    ];

    expect(
      selectCandidateBuffs(spells, {
        isOtherTarget: false,
        profile: "full",
        explicitTerms: [],
      }).map((s) => s.name),
    ).toEqual(["Blade Bane V", "Flame Bane V"]);
    expect(
      selectCandidateBuffs(spells, {
        isOtherTarget: false,
        profile: "basic",
        explicitTerms: [],
      }),
    ).toEqual([]);
    expect(
      selectCandidateBuffs(spells, {
        isOtherTarget: true,
        profile: "full",
        explicitTerms: [],
      }),
    ).toEqual([]);
  });

  it("checks equipped armor active-enchantment tiers in filterSelfBuffsNeedingRefresh", () => {
    const impenV = makeSpellDef({
      id: 1485,
      name: "Impenetrability V",
      school: "Item Enchantment",
      isBeneficial: true,
      duration: 2100,
      castingRoute: "selected-target",
      category: 115,
      power: 200,
    });
    const bladeBaneV = makeSpellDef({
      id: 1561,
      name: "Blade Bane V",
      school: "Item Enchantment",
      isBeneficial: true,
      duration: 2100,
      castingRoute: "selected-target",
      category: 201,
      power: 200,
    });
    const emptyEnchants = { instances: [], groups: [], cooldowns: [] };

    const makePiece = (spells: Array<{ id: number; role: string }>) => ({
      guid: 1,
      name: "Robe",
      inspection: {
        details: { armor: { effective: 200, unbuffed: 100 }, coverage: ["Chest"], spells },
      } as unknown as LiveApiSchemas["ObjectInspectionView"],
    });

    // Latent Impen II only -> needs cast for both Impen V and Blade Bane V.
    expect(
      filterSelfBuffsNeedingRefresh([impenV, bladeBaneV], emptyEnchants, 120, [
        makePiece([{ id: 1482, role: "item" }]),
      ]).map((s) => s.name),
    ).toEqual(["Impenetrability V", "Blade Bane V"]);

    // Active Impen V on worn armor -> skips Impen V, still needs Blade Bane V.
    expect(
      filterSelfBuffsNeedingRefresh([impenV, bladeBaneV], emptyEnchants, 120, [
        makePiece([{ id: 1485, role: "active-enchantment" }]),
      ]).map((s) => s.name),
    ).toEqual(["Blade Bane V"]);

    // Active Impen IV < castable Impen V -> keeps Impen V in refresh queue.
    expect(
      filterSelfBuffsNeedingRefresh([impenV], emptyEnchants, 120, [
        makePiece([{ id: 1484, role: "active-enchantment" }]),
      ]).map((s) => s.name),
    ).toEqual(["Impenetrability V"]);

    // With timestamp map provided: missing record or expiring soon triggers refresh; fresh skips.
    const now = 1_000_000;
    const activePiece = [makePiece([{ id: 1485, role: "active-enchantment" }])];
    expect(
      filterSelfBuffsNeedingRefresh([impenV], emptyEnchants, 1800, activePiece, {}, now).map(
        (s) => s.name,
      ),
    ).toEqual(["Impenetrability V"]);
    expect(
      filterSelfBuffsNeedingRefresh(
        [impenV],
        emptyEnchants,
        1800,
        activePiece,
        { impenetrability: { tier: 5, castAtMs: now - 400_000, durationSeconds: 2100 } },
        now,
      ).map((s) => s.name),
    ).toEqual(["Impenetrability V"]);
    expect(
      filterSelfBuffsNeedingRefresh(
        [impenV],
        emptyEnchants,
        1800,
        activePiece,
        { impenetrability: { tier: 5, castAtMs: now - 100_000, durationSeconds: 2100 } },
        now,
      ),
    ).toEqual([]);
    // Marked expired via ACE expiry chat -> refreshes immediately even if castAtMs looks fresh.
    expect(
      filterSelfBuffsNeedingRefresh(
        [impenV],
        emptyEnchants,
        120,
        activePiece,
        {
          impenetrability: {
            tier: 5,
            castAtMs: now - 10_000,
            durationSeconds: 2100,
            expiredAtMs: now - 1_000,
            expiredItem: "Robe",
          },
        },
        now,
      ).map((s) => s.name),
    ).toEqual(["Impenetrability V"]);
  });

  it("does not overwrite armor-buff-timestamps when a downgraded cast is surpassed on all pieces", async () => {
    const impenI = makeSpellDef({
      id: 51,
      name: "Impenetrability I",
      school: "Item Enchantment",
      isBeneficial: true,
      duration: 1800,
      baseMana: 10,
      castingRoute: "selected-target",
      category: 115,
      power: 1,
    });
    const appraiseEntityProperties = vi.fn(async () => null);
    let eventPoll = 0;
    const getEvents = vi.fn(async () => {
      eventPoll++;
      if (eventPoll === 1) {
        return { events: [], nextSeq: 10, droppedBefore: null };
      }
      return {
        events: [
          {
            seq: 11,
            timestampMs: 1_798_785_555_064,
            event: {
              kind: "chat",
              channel: "magic",
              speaker: null,
              message:
                "You cast Impenetrability I on Baggy Tunic, but it is surpassed by Impenetrability VI",
            },
          },
          {
            seq: 12,
            timestampMs: 1_798_785_555_065,
            event: {
              kind: "chat",
              channel: "magic",
              speaker: null,
              message:
                "You cast Impenetrability I on Leather Sleeves, but it is surpassed by Impenetrability VI",
            },
          },
        ],
        nextSeq: 12,
        droppedBefore: null,
      };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            guid: 0x50001111,
            name: "Netherclank",
            combatMode: "magic",
            mana: 200,
            manaMax: 200,
            spellComponentsRequired: false,
          }),
        ),
        getSpells: vi.fn(async () => [impenI]),
        getEnchantments: vi.fn(async () => ({ instances: [], groups: [], cooldowns: [] })),
        getInventory: vi.fn(async () => ({
          containers: [],
          mainPack: [],
          openWorldContainer: null,
        })),
        getEquipment: vi.fn(async () => ({
          items: [{ guid: 10, name: "Baggy Tunic", slots: ["chest"] }],
        })),
        getEntityDetail: vi.fn(async () => ({
          guid: 10,
          name: "Baggy Tunic",
          inspection: {
            details: {
              armor: { effective: 200, unbuffed: 100 },
              coverage: ["Chest"],
              spells: [{ id: 1486, role: "active-enchantment" }],
            },
          } as unknown as LiveApiSchemas["ObjectInspectionView"],
        })),
        getSelfSheet: vi.fn(async () => ({ skills: [] })),
        getEvents,
        appraiseEntityProperties,
        command: vi.fn(async () => ({
          accepted: true,
          settled: true,
          timedOut: false,
          outcome: {
            kind: "busy",
            operation: "cast-spell",
            succeeded: true,
            error: null,
            timedOut: false,
          },
        })),
      },
    });
    const sayLocal = vi.fn<(msg: string, level?: string) => Promise<void>>(async () => {});
    ctx.sayLocal = sayLocal;
    ctx.state.set("character", ARMOR_BUFF_TIMESTAMPS_NAMESPACE, {
      impenetrability: { tier: 6, castAtMs: 1_798_783_449_000, durationSeconds: 2700 },
    });

    const res = await buffTask.run(ctx, { target: "self", profile: "full", force: true });
    expect(res.data).toMatchObject({ castCount: 1, failedCount: 0 });
    expect(
      ctx.state.get<Record<string, { tier: number; castAtMs: number; durationSeconds: number }>>(
        "character",
        ARMOR_BUFF_TIMESTAMPS_NAMESPACE,
      )?.impenetrability,
    ).toEqual({ tier: 6, castAtMs: 1_798_783_449_000, durationSeconds: 2700 });
    expect(appraiseEntityProperties).not.toHaveBeenCalled();
    expect(
      sayLocal.mock.calls.some(
        (call) =>
          typeof call[0] === "string" &&
          call[0].includes("surpassed by Impenetrability VI") &&
          call[1] === "warn",
      ),
    ).toBe(true);
  });

  it("honors --force and records armor-buff cast timestamps on self casts", async () => {
    const impenV = makeSpellDef({
      id: 1485,
      name: "Impenetrability V",
      school: "Item Enchantment",
      isBeneficial: true,
      duration: 2100,
      baseMana: 20,
      castingRoute: "selected-target",
      category: 115,
      power: 200,
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            guid: 0x50001111,
            name: "Netherclank",
            combatMode: "magic",
            mana: 200,
            manaMax: 200,
            spellComponentsRequired: false,
          }),
        ),
        getSpells: vi.fn(async () => [impenV]),
        getEnchantments: vi.fn(async () => ({ instances: [], groups: [], cooldowns: [] })),
        getInventory: vi.fn(async () => ({
          containers: [],
          mainPack: [],
          openWorldContainer: null,
        })),
        getEquipment: vi.fn(async () => ({ items: [{ guid: 1, name: "Robe", slots: ["chest"] }] })),
        getEntityDetail: vi.fn(async () => ({
          guid: 1,
          name: "Robe",
          inspection: {
            details: {
              armor: { effective: 200, unbuffed: 100 },
              coverage: ["Chest"],
              spells: [{ id: 1485, role: "active-enchantment" }],
            },
          } as unknown as LiveApiSchemas["ObjectInspectionView"],
        })),
        getSelfSheet: vi.fn(async () => ({ skills: [] })),
        command: vi.fn(async () => ({
          accepted: true,
          settled: true,
          timedOut: false,
          outcome: {
            kind: "busy",
            operation: "cast-spell",
            succeeded: true,
            error: null,
            timedOut: false,
          },
        })),
      },
    });
    ctx.sayLocal = vi.fn(async () => {});

    // First run with --force casts even though active-enchantment already matches tier 5.
    const forced = await buffTask.run(ctx, {
      target: "self",
      spells: "Impenetrability V",
      force: true,
    });
    expect(forced.data).toMatchObject({ castCount: 1, failedCount: 0 });
    const saved = ctx.state.get<Record<string, { tier: number; durationSeconds: number }>>(
      "character",
      ARMOR_BUFF_TIMESTAMPS_NAMESPACE,
    );
    expect(saved?.impenetrability).toMatchObject({ tier: 5, durationSeconds: 2100 });

    // Immediate non-forced follow-up sees the fresh timestamp and skips recasting.
    const skipped = await buffTask.run(ctx, {
      target: "self",
      spells: "Impenetrability V",
      "min-remaining": "1800",
    });
    expect(skipped.data).toMatchObject({ castCount: 0 });
  });

  it("re-appraises worn armor pieces (and skips jewelry) after casting self Impenetrability/Banes", async () => {
    const impenVI = makeSpellDef({
      id: 1486,
      name: "Impenetrability VI",
      school: "Item Enchantment",
      isBeneficial: true,
      duration: 2700,
      baseMana: 25,
      castingRoute: "selected-target",
      category: 115,
      power: 250,
    });
    const appraiseEntityProperties = vi.fn(async () => null);
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            guid: 0x50001111,
            name: "Netherclank",
            combatMode: "magic",
            mana: 200,
            manaMax: 200,
            spellComponentsRequired: false,
          }),
        ),
        getSpells: vi.fn(async () => [impenVI]),
        getEnchantments: vi.fn(async () => ({ instances: [], groups: [], cooldowns: [] })),
        getInventory: vi.fn(async () => ({
          containers: [],
          mainPack: [],
          openWorldContainer: null,
        })),
        getEquipment: vi.fn(async () => ({
          items: [
            { guid: 10, name: "Leather Sleeves", slots: ["upper-arms", "lower-arms"] },
            { guid: 20, name: "Ring", slots: ["finger-wear-left"] },
          ],
        })),
        getEntityDetail: vi.fn(async (guid: number) =>
          guid === 10
            ? {
                guid: 10,
                name: "Leather Sleeves",
                inspection: {
                  details: {
                    armor: { effective: 396 },
                    coverage: ["UpperArms", "LowerArms"],
                    spells: [{ id: 1485, role: "active-enchantment" }],
                  },
                } as unknown as LiveApiSchemas["ObjectInspectionView"],
              }
            : {
                guid: 20,
                name: "Ring",
                inspection: {
                  details: { spells: [{ id: 1330, role: "item" }] },
                } as unknown as LiveApiSchemas["ObjectInspectionView"],
              },
        ),
        appraiseEntityProperties,
        getSelfSheet: vi.fn(async () => ({ skills: [] })),
        command: vi.fn(async () => ({
          accepted: true,
          settled: true,
          timedOut: false,
          outcome: {
            kind: "busy",
            operation: "cast-spell",
            succeeded: true,
            error: null,
            timedOut: false,
          },
        })),
      },
    });
    ctx.sayLocal = vi.fn(async () => {});

    const res = await buffTask.run(ctx, { target: "self", spells: "Impenetrability VI" });
    expect(res.data).toMatchObject({ castCount: 1, failedCount: 0 });
    expect(appraiseEntityProperties).toHaveBeenCalledTimes(1);
    expect(appraiseEntityProperties).toHaveBeenCalledWith(10, expect.anything(), {
      includeInspection: true,
    });
  });
});

describe("buff task target self", () => {
  it("treats --target self identically to omitting --target instead of scanning nearby players", async () => {
    const impenV = makeSpellDef({
      id: 1485,
      name: "Impenetrability V",
      school: "Item Enchantment",
      isBeneficial: true,
      duration: 2100,
      baseMana: 20,
      castingRoute: "selected-target",
      category: 115,
      power: 200,
    });
    const getEntities = vi.fn(async () => []);
    const command = vi.fn(async () => ({
      accepted: true,
      settled: true,
      timedOut: false,
      outcome: {
        kind: "busy",
        operation: "cast-spell",
        succeeded: true,
        error: null,
        timedOut: false,
      },
    }));

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            guid: 0x50001111,
            name: "Netherclank",
            combatMode: "magic",
            mana: 200,
            manaMax: 200,
            spellComponentsRequired: false,
          }),
        ),
        getSpells: vi.fn(async () => [impenV]),
        getEnchantments: vi.fn(async () => ({ instances: [], groups: [], cooldowns: [] })),
        getInventory: vi.fn(async () => ({
          containers: [],
          mainPack: [],
          openWorldContainer: null,
        })),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => ({ skills: [] })),
        getEntities,
        command,
      },
    });
    ctx.sayLocal = vi.fn(async () => {});

    const res = await buffTask.run(ctx, { target: "self", spells: "Impenetrability V" });
    expect(getEntities).not.toHaveBeenCalled();
    expect(res.data).toMatchObject({ target: "Netherclank", castCount: 1, failedCount: 0 });
  });
});

describe("buff task cast retries", () => {
  it("retries fizzled buff casts up to MAX_BUFF_CAST_RETRIES and stops immediately when unaccepted", async () => {
    const spell = makeSpellDef({
      id: 100,
      name: "Strength Self IV",
      school: "Creature Enchantment",
      isBeneficial: true,
      duration: 1800,
      baseMana: 10,
      castingRoute: "self-target",
      category: 1,
      power: 150,
    });
    let casts = 0;
    const command = vi.fn(async (cmd: { kind: string }) => {
      if (cmd.kind === "cast-spell") {
        casts++;
        if (casts <= MAX_BUFF_CAST_RETRIES) {
          return {
            accepted: true,
            settled: true,
            timedOut: false,
            outcome: {
              kind: "busy",
              operation: "cast-spell",
              succeeded: false,
              error: "Fizzled",
              timedOut: false,
            },
          };
        }
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          outcome: {
            kind: "busy",
            operation: "cast-spell",
            succeeded: true,
            error: null,
            timedOut: false,
          },
        };
      }
      return { accepted: true, outcome: null };
    });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            combatMode: "magic",
            mana: 200,
            manaMax: 200,
            spellComponentsRequired: false,
          }),
        ),
        getSpells: vi.fn(async () => [spell]),
        getEnchantments: vi.fn(async () => ({ instances: [], groups: [], cooldowns: [] })),
        getInventory: vi.fn(async () => ({
          containers: [],
          mainPack: [],
          openWorldContainer: null,
        })),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => ({ skills: [] })),
        command,
      },
    });
    ctx.sayLocal = vi.fn(async () => {});

    const res = await buffTask.run(ctx, { profile: "basic" });
    expect(casts).toBe(MAX_BUFF_CAST_RETRIES + 1);
    expect(res.data).toMatchObject({ castCount: 1, failedCount: 0 });
  });

  it("bypasses the +20 skill margin for explicit --spells requests and avoids 'All 0 buffs are fresh'", async () => {
    const impenVI = makeSpellDef({
      id: 1486,
      name: "Impenetrability VI",
      school: "Item Enchantment",
      isBeneficial: true,
      duration: 2400,
      castingRoute: "selected-target",
      category: 115,
      power: 250,
    });
    const skills = new Map([["itemenchantment", 268]]);

    // Automatic profile mode still guards reliability (+20 margin).
    expect(
      selectCandidateBuffs([impenVI], {
        isOtherTarget: false,
        profile: "full",
        explicitTerms: [],
        skillLevels: skills,
      }),
    ).toEqual([]);

    // Explicit `--spells` keeps borderline spells so callers can deliberately cast them.
    expect(
      selectCandidateBuffs([impenVI], {
        isOtherTarget: false,
        profile: "basic",
        explicitTerms: ["impenetrability vi"],
        skillLevels: skills,
      }).map((s) => s.name),
    ).toEqual(["Impenetrability VI"]);

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ name: "Caster", combatMode: "peace" })),
        getSpells: vi.fn(async () => [impenVI]),
        getEnchantments: vi.fn(async () => ({ instances: [], groups: [], cooldowns: [] })),
        getInventory: vi.fn(async () => ({
          containers: [],
          mainPack: [],
          openWorldContainer: null,
        })),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => ({ skills: [] })),
      },
    });
    ctx.sayLocal = vi.fn(async () => {});

    const missing = await buffTask.run(ctx, { target: "self", spells: "Nonexistent Buff" });
    expect(missing.summary).toContain("No known beneficial buffs matching");
    expect(missing.summary).not.toContain("All 0 buffs");
    expect(missing.data).toMatchObject({ castCount: 0, candidateCount: 0 });
  });

  it("uses fast mana recovery (mana potion) before lying rest and bumps mana floor on OOM cast rejection", async () => {
    const baneSpell = makeSpellDef({
      id: 1539,
      name: "Lightning Bane V",
      school: "Item Enchantment",
      isBeneficial: true,
      duration: 2400,
      baseMana: 40,
      castingRoute: "selected-target",
      category: 120,
      power: 200,
    });
    let curMana = 50;
    let castAttempts = 0;
    let drankPotion = 0;
    let restCommands = 0;
    const command = vi.fn(async (cmd: Record<string, unknown>) => {
      if (cmd.kind === "use-entity" && cmd.guid === 9001) {
        drankPotion++;
        curMana = 200;
        return { accepted: true, timedOut: false, outcome: { kind: "busy", succeeded: true } };
      }
      if (cmd.kind === "cast-spell" && cmd.spellId === 1539) {
        castAttempts++;
        if (castAttempts === 1) {
          // Server reports OOM even though curMana (50) >= spell.baseMana (40).
          return {
            accepted: true,
            timedOut: false,
            outcome: {
              kind: "busy",
              operation: "spell-cast",
              succeeded: false,
              error: "You dont have enough mana to cast.",
            },
          };
        }
        return { accepted: true, timedOut: false, outcome: { kind: "busy", succeeded: true } };
      }
      if (cmd.kind === "set-posture") {
        restCommands++;
      }
      return { accepted: true, timedOut: false };
    });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            name: "Caster",
            combatMode: "magic",
            health: 200,
            healthMax: 200,
            stamina: 250,
            staminaMax: 250,
            mana: curMana,
            manaMax: 300,
          }),
        ),
        getSpells: vi.fn(async () => [baneSpell]),
        getEnchantments: vi.fn(async () => ({ instances: [], groups: [], cooldowns: [] })),
        getInventory: vi.fn(async () => ({
          containers: [
            {
              guid: 1,
              name: "Pack0",
              items: [
                {
                  guid: 9001,
                  wcid: 100,
                  name: "Mana Tincture",
                  category: "consumable",
                  stackCount: 5,
                },
              ],
            },
          ],
          mainPack: [],
          openWorldContainer: null,
        })),
        getEquipment: vi.fn(async () => ({
          items: [{ guid: 200, equipMask: 0, name: "Plain Orb", slots: ["caster"] }],
        })),
        getEntityDetail: vi.fn(async () => null),
        getSelfSheet: vi.fn(async () => ({ skills: [] })),
        command,
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    ctx.sleep = vi.fn(async () => {});

    const res = await buffTask.run(ctx, { target: "self", profile: "full", force: true });
    expect(res.data).toMatchObject({ castCount: 1, failedCount: 0 });
    expect(drankPotion).toBe(1);
    expect(castAttempts).toBe(2);
    expect(restCommands).toBe(0);
  });
});
