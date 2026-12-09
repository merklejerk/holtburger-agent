import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SURVIVAL_CONFIG,
  evaluateSurvivalReflex,
  runSurvivalReflex,
  type SurvivalResources,
} from "../src/sdk/reflex.js";
import { makeInventoryItem, makeSelfView, makeSpellDef, makeTaskContext } from "./helpers.js";

describe("evaluateSurvivalReflex", () => {
  const baseResources: SurvivalResources = {
    healSelfSpell: makeSpellDef({ id: 101, name: "Incantation of Heal Self", baseMana: 50 }),
    staminaToManaSpell: makeSpellDef({
      id: 102,
      name: "Incantation of Stamina to Mana",
      baseMana: 10,
    }),
    revitalizeSelfSpell: makeSpellDef({
      id: 103,
      name: "Incantation of Revitalize Self",
      baseMana: 20,
    }),
    healingKit: makeInventoryItem({
      guid: 501,
      name: "Treated Healing Kit",
      category: "healing_kit",
    }),
    healthPotion: makeInventoryItem({ guid: 502, name: "Health Elixir" }),
    manaPotion: makeInventoryItem({ guid: 503, name: "Mana Elixir" }),
    staminaPotion: makeInventoryItem({ guid: 504, name: "Stamina Elixir" }),
    hasCasterEquipped: true,
  };

  it("prioritizes emergency healing over stamina and mana", () => {
    const decision = evaluateSurvivalReflex(
      { health: 100, healthMax: 300, stamina: 20, staminaMax: 300, mana: 80, manaMax: 400 },
      baseResources,
      DEFAULT_SURVIVAL_CONFIG,
    );
    expect(decision.kind).toBe("cast-self-spell");
    if (decision.kind === "cast-self-spell") {
      expect(decision.reason).toBe("heal");
      expect(decision.spell.id).toBe(101);
    }
  });

  it("falls back to health potion or healing kit when no caster is equipped", () => {
    const meleeResources: SurvivalResources = {
      ...baseResources,
      hasCasterEquipped: false,
      healthPotion: null,
    };
    const decision = evaluateSurvivalReflex(
      { health: 100, healthMax: 300, stamina: 300, staminaMax: 300, mana: 400, manaMax: 400 },
      meleeResources,
    );
    expect(decision.kind).toBe("use-item-on-self");
    if (decision.kind === "use-item-on-self") {
      expect(decision.item.guid).toBe(501);
    }
  });

  it("refuses stamina-to-mana conversion when health is below safety threshold", () => {
    const midHealth = Math.round(
      300 *
        ((DEFAULT_SURVIVAL_CONFIG.healThreshold +
          DEFAULT_SURVIVAL_CONFIG.safeHealthForManaConversion) /
          2),
    );
    const decision = evaluateSurvivalReflex(
      { health: midHealth, healthMax: 300, stamina: 300, staminaMax: 300, mana: 40, manaMax: 400 },
      baseResources,
    );
    expect(decision.kind).toBe("none");
  });

  it("triggers stamina-to-mana when health and stamina are healthy and mana is low", () => {
    const decision = evaluateSurvivalReflex(
      { health: 290, healthMax: 300, stamina: 300, staminaMax: 300, mana: 40, manaMax: 400 },
      baseResources,
    );
    expect(decision.kind).toBe("cast-self-spell");
    if (decision.kind === "cast-self-spell") {
      expect(decision.reason).toBe("mana");
    }
  });

  it("demotes a recovery spell after consecutive casts produce no vital gain", async () => {
    const command = vi.fn().mockResolvedValue({
      accepted: true,
      outcome: { kind: "busy", operation: "spell", succeeded: true },
    });
    const ctx = makeTaskContext({ client: { command } });
    const resources: SurvivalResources = {
      ...baseResources,
      revitalizeSelfSpell: makeSpellDef({
        id: 103,
        name: "Broken Stamina Spell",
        baseMana: 20,
      }),
      revitalizeSelfFallbacks: [],
    };
    const lowStamSelf = makeSelfView({
      stamina: 20,
      mana: 300,
      manaMax: 400,
      combatMode: "magic",
    });

    const first = await runSurvivalReflex(ctx, lowStamSelf, resources);
    const second = await runSurvivalReflex(ctx, lowStamSelf, resources);
    const third = await runSurvivalReflex(ctx, lowStamSelf, resources);

    expect(first.acted).toBe(true);
    expect(second.acted).toBe(true);
    expect(third.acted).toBe(false);
    expect(resources.revitalizeSelfSpell).toBeNull();
    expect(command).toHaveBeenCalledTimes(2);
  });
});
