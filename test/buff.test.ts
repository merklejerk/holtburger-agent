import { describe, expect, it, vi } from "vitest";
import buffTask, { MAX_BUFF_CAST_RETRIES, selectCandidateBuffs } from "../src/tasks/buff.js";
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
});
