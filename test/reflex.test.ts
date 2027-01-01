import { describe, expect, it, vi } from "vitest";
import { BotPausedError, LiveApiError } from "../src/sdk/client.js";
import {
  CRITICAL_HP_POTION_FRACTION,
  DEFAULT_SURVIVAL_CONFIG,
  DEFAULT_VITAL_VELOCITY_CONFIG,
  evaluateSurvivalReflex,
  hasStrongStaminaRecovery,
  healingKitTierRank,
  LOW_HEALING_KIT_USES_WARNING,
  loadSurvivalResources,
  MIN_STAMINA_FOR_HEALING_KIT,
  runSurvivalReflex,
  SPRINT_SURVIVAL_CONFIG,
  type SurvivalResources,
  VitalVelocityTracker,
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

  it("prefers guaranteed health potions over RNG healing kits at critical HP", () => {
    const meleeResources: SurvivalResources = {
      ...baseResources,
      hasCasterEquipped: false,
    };
    const healthMax = 206;
    const criticalHp = Math.floor(healthMax * CRITICAL_HP_POTION_FRACTION) - 5;
    const decision = evaluateSurvivalReflex(
      { health: criticalHp, healthMax, stamina: 200, staminaMax: 206, mana: 100, manaMax: 200 },
      meleeResources,
    );
    expect(decision).toMatchObject({ kind: "use-consumable", reason: "heal", item: { guid: 502 } });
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

  it("refuses stamina-to-mana conversion below safety HP, but still uses mana potions", () => {
    const midHealth = Math.round(
      300 *
        ((DEFAULT_SURVIVAL_CONFIG.healThreshold +
          DEFAULT_SURVIVAL_CONFIG.safeHealthForManaConversion) /
          2),
    );
    expect(
      evaluateSurvivalReflex(
        {
          health: midHealth,
          healthMax: 300,
          stamina: 300,
          staminaMax: 300,
          mana: 40,
          manaMax: 400,
        },
        { ...baseResources, manaPotion: null },
      ).kind,
    ).toBe("none");

    const decision = evaluateSurvivalReflex(
      { health: midHealth, healthMax: 300, stamina: 300, staminaMax: 300, mana: 40, manaMax: 400 },
      baseResources,
    );
    expect(decision).toEqual({
      kind: "use-consumable",
      item: baseResources.manaPotion,
      reason: "mana",
    });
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

  it("picks the highest-tier healing kit and falls back to stamina food for non-casters", async () => {
    expect(healingKitTierRank("Peerless Healing Kit")).toBeGreaterThan(
      healingKitTierRank("Treated Healing Kit"),
    );
    expect(healingKitTierRank("Treated Healing Kit")).toBeGreaterThan(
      healingKitTierRank("Handy Healing Kit"),
    );

    const ctx = makeTaskContext({
      client: {
        getSpells: vi.fn().mockResolvedValue([]),
        getEquipment: vi.fn().mockResolvedValue({ items: [] }),
        getSelfSheet: vi.fn().mockResolvedValue(null),
        getInventory: vi.fn().mockResolvedValue({
          containers: [
            {
              guid: 1,
              items: [
                makeInventoryItem({
                  guid: 601,
                  name: "Handy Healing Kit",
                  category: "healing_kit",
                }),
                makeInventoryItem({
                  guid: 602,
                  name: "Treated Healing Kit",
                  category: "healing_kit",
                }),
                makeInventoryItem({ guid: 603, name: "Apple", category: "consumable" }),
              ],
            },
          ],
          openWorldContainer: null,
        }),
      },
    });

    const resources = await loadSurvivalResources(ctx);
    expect(resources.healingKit?.guid).toBe(602);
    expect(resources.staminaPotion?.guid).toBe(603);

    const sprintHeal = evaluateSurvivalReflex(
      {
        health: Math.floor(SPRINT_SURVIVAL_CONFIG.healThreshold * 100) - 5,
        healthMax: 100,
        stamina: 100,
        staminaMax: 100,
        mana: 100,
        manaMax: 100,
      },
      resources,
      SPRINT_SURVIVAL_CONFIG,
    );
    expect(sprintHeal.kind).toBe("use-item-on-self");

    const sprintStam = evaluateSurvivalReflex(
      {
        health: 100,
        healthMax: 100,
        stamina: Math.floor(SPRINT_SURVIVAL_CONFIG.staminaThreshold * 100) - 5,
        staminaMax: 100,
        mana: 100,
        manaMax: 100,
      },
      resources,
      SPRINT_SURVIVAL_CONFIG,
    );
    expect(sprintStam.kind).toBe("use-consumable");
    if (sprintStam.kind === "use-consumable") {
      expect(sprintStam.reason).toBe("stamina");
      expect(sprintStam.item.guid).toBe(603);
    }
  });

  it("skips healingKit when stamina is exhausted so stamina food fires first, while preserving retries when stamina is ok", () => {
    const resources: SurvivalResources = {
      healSelfSpell: null,
      staminaToManaSpell: null,
      revitalizeSelfSpell: null,
      healingKit: makeInventoryItem({
        guid: 701,
        name: "Treated Healing Kit",
        category: "healing_kit",
      }),
      healthPotion: null,
      manaPotion: null,
      staminaPotion: makeInventoryItem({
        guid: 702,
        name: "Bowl of Black-Eyed Peas",
        category: "consumable",
      }),
      hasCasterEquipped: false,
    };

    // Exhausted (stamina < MIN_STAMINA_FOR_HEALING_KIT) -> must eat stamina food instead of looping on kit.
    const exhaustedDecision = evaluateSurvivalReflex(
      {
        health: 30,
        healthMax: 200,
        stamina: MIN_STAMINA_FOR_HEALING_KIT - 1,
        staminaMax: 200,
        mana: 100,
        manaMax: 100,
      },
      resources,
      SPRINT_SURVIVAL_CONFIG,
    );
    expect(exhaustedDecision.kind).toBe("use-consumable");
    if (exhaustedDecision.kind === "use-consumable") {
      expect(exhaustedDecision.reason).toBe("stamina");
      expect(exhaustedDecision.item.guid).toBe(702);
    }

    // With stamina available, low HP immediately uses healingKit on repeated calls (RNG retry friendly).
    const okStamSelf = {
      health: 30,
      healthMax: 200,
      stamina: MIN_STAMINA_FOR_HEALING_KIT + 20,
      staminaMax: 200,
      mana: 100,
      manaMax: 100,
    };
    expect(evaluateSurvivalReflex(okStamSelf, resources, SPRINT_SURVIVAL_CONFIG).kind).toBe(
      "use-item-on-self",
    );
    expect(evaluateSurvivalReflex(okStamSelf, resources, SPRINT_SURVIVAL_CONFIG).kind).toBe(
      "use-item-on-self",
    );
  });

  it("honors consumableBackoff across heal, stamina, and mana consumables", () => {
    const now = 50_000;
    const resources: SurvivalResources = {
      healSelfSpell: null,
      staminaToManaSpell: null,
      revitalizeSelfSpell: null,
      healingKit: null,
      healthPotion: makeInventoryItem({ guid: 801, name: "Health Potion", category: "consumable" }),
      staminaPotion: makeInventoryItem({ guid: 802, name: "Stamina Food", category: "consumable" }),
      manaPotion: makeInventoryItem({ guid: 803, name: "Mana Potion", category: "consumable" }),
      hasCasterEquipped: false,
      consumableBackoff: {
        heal: { guid: 801, lastVital: 40, streak: 0, untilMs: now + 5_000 },
        stamina: { guid: 802, lastVital: 30, streak: 0, untilMs: now + 5_000 },
        mana: { guid: 803, lastVital: 20, streak: 0, untilMs: now + 5_000 },
      },
    };
    const lowAll = {
      health: 40,
      healthMax: 200,
      stamina: 30,
      staminaMax: 200,
      mana: 20,
      manaMax: 200,
    };
    expect(evaluateSurvivalReflex(lowAll, resources, DEFAULT_SURVIVAL_CONFIG, now).kind).toBe(
      "none",
    );
    // Once backoff expires, health potion fires first.
    const expired = evaluateSurvivalReflex(lowAll, resources, DEFAULT_SURVIVAL_CONFIG, now + 6_000);
    expect(expired.kind).toBe("use-consumable");
    if (expired.kind === "use-consumable") {
      expect(expired.reason).toBe("heal");
      expect(expired.item.guid).toBe(801);
    }
    // With HP/stamina healthy and no caster equipped, melee characters do not burn mana potions.
    const lowManaOnly = {
      health: 200,
      healthMax: 200,
      stamina: 200,
      staminaMax: 200,
      mana: 20,
      manaMax: 200,
    };
    expect(
      evaluateSurvivalReflex(lowManaOnly, resources, DEFAULT_SURVIVAL_CONFIG, now + 6_000).kind,
    ).toBe("none");
    // With a caster equipped, mana potion is suppressed until backoff expires, then fires.
    const casterResources: SurvivalResources = { ...resources, hasCasterEquipped: true };
    expect(
      evaluateSurvivalReflex(lowManaOnly, casterResources, DEFAULT_SURVIVAL_CONFIG, now).kind,
    ).toBe("none");
    const manaAfter = evaluateSurvivalReflex(
      lowManaOnly,
      casterResources,
      DEFAULT_SURVIVAL_CONFIG,
      now + 6_000,
    );
    expect(manaAfter.kind).toBe("use-consumable");
    if (manaAfter.kind === "use-consumable") {
      expect(manaAfter.reason).toBe("mana");
      expect(manaAfter.item.guid).toBe(803);
    }
  });
});

describe("VitalVelocityTracker", () => {
  it("ignores a manageable single hit from full HP but triggers on lethal HP burst or stamina collapse under fire", () => {
    const tracker = new VitalVelocityTracker();
    // Single 35% crit from 100% -> 65% stays above hpBurstDropFrac & ceiling -> no abort.
    expect(
      tracker.record({ health: 200, healthMax: 200, stamina: 200, staminaMax: 200 }, 1000),
    ).toBeNull();
    expect(
      tracker.record({ health: 130, healthMax: 200, stamina: 190, staminaMax: 200 }, 2000),
    ).toBeNull();

    // Another big chunk inside the 4s window drops total to 45% (-55% HP in 2s) -> hp-burst!
    const burst = tracker.record(
      { health: 90, healthMax: 200, stamina: 160, staminaMax: 200 },
      3000,
    );
    expect(burst?.reason).toBe("hp-burst");
    expect(burst?.hpDropPct).toBeGreaterThanOrEqual(50);

    // Full-HP caster converting Stamina-to-Mana after a small 10% chip hit (HP 85%) does NOT false-trigger.
    tracker.reset();
    expect(
      tracker.record({ health: 190, healthMax: 200, stamina: 100, staminaMax: 200 }, 5_000),
    ).toBeNull();
    expect(
      tracker.record({ health: 170, healthMax: 200, stamina: 20, staminaMax: 200 }, 7_000),
    ).toBeNull();

    // Stamina collapse under attack does NOT trigger above the HP ceiling (healthy fighters can kit-heal).
    tracker.reset();
    const healthMax = 200;
    const stamMax = 200;
    const aboveCeilingHp = Math.ceil(
      healthMax * (DEFAULT_VITAL_VELOCITY_CONFIG.stamCollapseHpCeilingFrac + 0.1),
    );
    const belowCeilingHp = Math.floor(
      healthMax * DEFAULT_VITAL_VELOCITY_CONFIG.stamCollapseHpCeilingFrac,
    );
    expect(
      tracker.record({ health: 180, healthMax, stamina: 100, staminaMax: stamMax }, 10_000),
    ).toBeNull();
    expect(
      tracker.record(
        { health: aboveCeilingHp, healthMax, stamina: 20, staminaMax: stamMax },
        11_000,
      ),
    ).toBeNull();
    const collapse = tracker.record(
      { health: belowCeilingHp, healthMax, stamina: 20, staminaMax: stamMax },
      12_000,
    );
    expect(collapse?.reason).toBe("stamina-collapse");
    expect(collapse?.stamPct).toBe(10);
  });
});

describe("loadSurvivalResources & runSurvivalReflex error handling", () => {
  it("recognizes Bowl of Black-Eyed Peas as stamina food while rejecting Lead Pea spell components", async () => {
    const ctx = makeTaskContext({
      client: {
        getSpells: vi.fn(async () => []),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [
            {
              guid: 1,
              items: [
                makeInventoryItem({ guid: 901, name: "Lead Pea", category: "consumable" }),
                makeInventoryItem({
                  guid: 902,
                  name: "Bowl of Black-Eyed Peas",
                  category: "consumable",
                }),
              ],
            },
          ],
        })),
        getEquipment: vi.fn(async () => ({
          items: [{ guid: 950, name: "Orb of the Bunny", slots: ["caster"] }],
        })),
        getSelfSheet: vi.fn(async () => null),
      },
    });
    const res = await loadSurvivalResources(ctx);
    expect(res.staminaPotion?.guid).toBe(902);
    expect(res.preferredCombatMode).toBe("magic");
  });

  it("rethrows pause errors, preserves healingKit on 409 busy, and clears it on 404 missing", async () => {
    const mkRes = (): SurvivalResources => ({
      healSelfSpell: null,
      staminaToManaSpell: null,
      revitalizeSelfSpell: null,
      healingKit: makeInventoryItem({
        guid: 801,
        name: "Treated Healing Kit",
        category: "healing_kit",
      }),
      healthPotion: null,
      manaPotion: null,
      staminaPotion: null,
      hasCasterEquipped: false,
    });
    const lowSelf = makeSelfView({
      health: 40,
      healthMax: 200,
      stamina: 100,
      staminaMax: 200,
    });

    // 409 busy must keep healingKit intact.
    const res409 = mkRes();
    const ctx409 = makeTaskContext({
      client: {
        command: vi.fn(async () => {
          throw new LiveApiError(409, "busy", "You're too busy!");
        }),
      },
    });
    expect((await runSurvivalReflex(ctx409, lowSelf, res409, SPRINT_SURVIVAL_CONFIG)).acted).toBe(
      false,
    );
    expect(res409.healingKit?.guid).toBe(801);

    // 404 missing/depleted clears healingKit cleanly.
    const res404 = mkRes();
    const ctx404 = makeTaskContext({
      client: {
        command: vi.fn(async () => {
          throw new LiveApiError(404, "not-found", "Item not found");
        }),
      },
    });
    expect((await runSurvivalReflex(ctx404, lowSelf, res404, SPRINT_SURVIVAL_CONFIG)).acted).toBe(
      false,
    );
    expect(res404.healingKit).toBeNull();

    // BotPausedError must propagate instead of being swallowed.
    const resPause = mkRes();
    const ctxPause = makeTaskContext({
      client: {
        command: vi.fn(async () => {
          throw new BotPausedError(["client-paused"]);
        }),
      },
    });
    await expect(
      runSurvivalReflex(ctxPause, lowSelf, resPause, SPRINT_SURVIVAL_CONFIG),
    ).rejects.toBeInstanceOf(BotPausedError);
    expect(resPause.healingKit?.guid).toBe(801);
  });

  it("ignores dead players, backs off after no-gain stamina food, and skips stamina food at critical HP without a kit", async () => {
    const command = vi.fn().mockResolvedValue({
      accepted: true,
      outcome: { kind: "busy", operation: "use", succeeded: true },
    });
    const ctx = makeTaskContext({ client: { command } });
    const resources: SurvivalResources = {
      healSelfSpell: null,
      staminaToManaSpell: null,
      revitalizeSelfSpell: null,
      healingKit: null,
      healthPotion: null,
      manaPotion: null,
      staminaPotion: makeInventoryItem({
        guid: 955,
        name: "Bowl of Black-Eyed Peas",
        category: "consumable",
      }),
      hasCasterEquipped: false,
    };

    // Dead player -> must never fire reflex consumables.
    const deadSelf = makeSelfView({ health: 0, healthMax: 140, stamina: 10, staminaMax: 160 });
    expect((await runSurvivalReflex(ctx, deadSelf, resources)).acted).toBe(false);
    expect(command).not.toHaveBeenCalled();

    // Critical HP (10%) with no healing kit/potion -> must not preempt combat/flee to eat peas.
    const critSelf = makeSelfView({ health: 14, healthMax: 140, stamina: 20, staminaMax: 160 });
    expect(evaluateSurvivalReflex(critSelf, resources).kind).toBe("none");

    // Healthy HP (80%), low stamina, no stamina gain -> backs off after 2 attempts instead of spin-looping.
    const stamLowSelf = makeSelfView({ health: 112, healthMax: 140, stamina: 20, staminaMax: 160 });
    expect((await runSurvivalReflex(ctx, stamLowSelf, resources)).acted).toBe(true);
    expect((await runSurvivalReflex(ctx, stamLowSelf, resources)).acted).toBe(true);
    expect((await runSurvivalReflex(ctx, stamLowSelf, resources)).acted).toBe(false);
    expect(command).toHaveBeenCalledTimes(2);
  });

  it("recovers stamina before burning another kit at <=25% stamina, and prefers zero-stamina health potion at critical HP", () => {
    const resources: SurvivalResources = {
      healSelfSpell: null,
      staminaToManaSpell: null,
      revitalizeSelfSpell: null,
      healingKit: makeInventoryItem({
        guid: 801,
        name: "Adept Healing Kit",
        category: "healing_kit",
      }),
      healthPotion: makeInventoryItem({
        guid: 802,
        name: "Potion of Healing",
        category: "consumable",
      }),
      manaPotion: null,
      staminaPotion: makeInventoryItem({
        guid: 803,
        name: "Stamina Tincture",
        category: "consumable",
      }),
      hasCasterEquipped: false,
    };

    // Moderate low HP (54%) + collapsing stamina (20%) -> drink Stamina Tincture before next kit.
    const midHpLowStam = evaluateSurvivalReflex(
      { health: 108, healthMax: 200, stamina: 40, staminaMax: 200, mana: 100, manaMax: 100 },
      resources,
    );
    expect(midHpLowStam.kind).toBe("use-consumable");
    if (midHpLowStam.kind === "use-consumable") {
      expect(midHpLowStam.reason).toBe("stamina");
      expect(midHpLowStam.item.guid).toBe(803);
    }

    // Critical HP (24%) + collapsing stamina (16%) -> drink zero-stamina Potion of Healing first.
    const critHpLowStam = evaluateSurvivalReflex(
      { health: 48, healthMax: 200, stamina: 32, staminaMax: 200, mana: 100, manaMax: 100 },
      resources,
    );
    expect(critHpLowStam.kind).toBe("use-consumable");
    if (critHpLowStam.kind === "use-consumable") {
      expect(critHpLowStam.reason).toBe("heal");
      expect(critHpLowStam.item.guid).toBe(802);
    }
  });

  it("ignores rejected/aborted healing-kit outcomes instead of logging false uses during portal transitions", async () => {
    const command = vi.fn().mockResolvedValue({
      accepted: true,
      outcome: {
        kind: "item-use",
        removedItems: [],
        completion: {
          kind: "rejected",
          reason: "The originating character is no longer in the world.",
        },
      },
    });
    const beat = vi.fn();
    const ctx = makeTaskContext({ client: { command } });
    ctx.beat = beat;
    const resources: SurvivalResources = {
      healSelfSpell: null,
      staminaToManaSpell: null,
      revitalizeSelfSpell: null,
      healingKit: makeInventoryItem({
        guid: 810,
        name: "Adept Healing Kit",
        category: "healing_kit",
      }),
      healthPotion: null,
      manaPotion: null,
      staminaPotion: null,
      hasCasterEquipped: false,
    };

    const res = await runSurvivalReflex(
      ctx,
      makeSelfView({ health: 80, healthMax: 200, stamina: 200, staminaMax: 200 }),
      resources,
    );
    expect(res.acted).toBe(false);
    expect(beat).not.toHaveBeenCalled();
  });

  it("recognizes Philtres and rotates to fallback healing kits when depleted", async () => {
    const kit1 = makeInventoryItem({
      guid: 901,
      name: "Treated Healing Kit",
      category: "healing_kit",
    });
    const kit2 = makeInventoryItem({
      guid: 902,
      name: "Treated Healing Kit",
      category: "healing_kit",
    });
    const hpPhiltre = makeInventoryItem({
      guid: 903,
      name: "Health Philtre",
      category: "consumable",
    });
    const mpPhiltre = makeInventoryItem({
      guid: 904,
      name: "Mana Philtre",
      category: "consumable",
    });

    const ctx = makeTaskContext({
      client: {
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [{ guid: 100, items: [kit1, kit2, hpPhiltre, mpPhiltre] }],
        })),
        command: vi.fn(async () => ({
          accepted: true,
          outcome: {
            kind: "item-use",
            removedItems: [{ guid: 901, name: "Treated Healing Kit", container: 100 }],
            completion: { kind: "completed" },
          },
        })),
      },
    });

    const resources = await loadSurvivalResources(ctx);
    expect(resources.healthPotion?.guid).toBe(903);
    expect(resources.manaPotion?.guid).toBe(904);
    expect(resources.healingKit?.guid).toBe(901);

    const res = await runSurvivalReflex(
      ctx,
      makeSelfView({ health: 80, healthMax: 200, stamina: 200, staminaMax: 200 }),
      resources,
    );
    expect(res.acted).toBe(true);
    expect(resources.healingKit?.guid).toBe(902);
  });

  it("treats only spells or drink consumables (not Apples) as strong stamina recovery", () => {
    expect(
      hasStrongStaminaRecovery({
        revitalizeSelfSpell: null,
        staminaPotion: makeInventoryItem({ guid: 1, name: "Apple", category: "consumable" }),
      }),
    ).toBe(false);
    expect(
      hasStrongStaminaRecovery({
        revitalizeSelfSpell: null,
        staminaPotion: makeInventoryItem({
          guid: 2,
          name: "Stamina Philtre",
          category: "consumable",
        }),
      }),
    ).toBe(true);
    expect(
      hasStrongStaminaRecovery({
        revitalizeSelfSpell: makeSpellDef({ id: 9, name: "Revitalize Self V", baseMana: 20 }),
        staminaPotion: null,
      }),
    ).toBe(true);
  });

  it("flags low remaining healing kit uses in reflex beats", async () => {
    const kit = makeInventoryItem({
      guid: 910,
      name: "Treated Healing Kit",
      category: "healing_kit",
    });
    const beats: Array<{ msg: string; data: Record<string, unknown> | undefined }> = [];
    let usesLeft = LOW_HEALING_KIT_USES_WARNING;

    const ctx = makeTaskContext({
      client: {
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [{ guid: 100, items: [kit] }],
        })),
        command: vi.fn(async () => ({
          accepted: true,
          outcome: {
            kind: "item-use",
            messages: [
              `You heal yourself for 80 Health points. Your Treated Healing Kit has ${usesLeft} uses left.`,
            ],
            removedItems: [],
            completion: { kind: "completed" },
          },
        })),
      },
    });
    ctx.beat = (_cat, msg, data) => {
      beats.push({ msg, data });
    };

    const resources = await loadSurvivalResources(ctx);
    const self = makeSelfView({ health: 80, healthMax: 200, stamina: 200, staminaMax: 200 });
    await runSurvivalReflex(ctx, self, resources);
    expect(beats[0]?.msg).toContain(`[LOW: ${LOW_HEALING_KIT_USES_WARNING} uses left]`);
    expect(beats[0]?.data?.usesLeft).toBe(LOW_HEALING_KIT_USES_WARNING);

    usesLeft = LOW_HEALING_KIT_USES_WARNING + 1;
    await runSurvivalReflex(ctx, self, resources);
    expect(beats[1]?.msg).not.toContain("[LOW:");
    expect(beats[1]?.data?.usesLeft).toBe(LOW_HEALING_KIT_USES_WARNING + 1);
  });

  it("skips healing kits when Healing is untrained and clears kits immediately on YouArentTrainedInHealing", async () => {
    const kit = makeInventoryItem({
      guid: 2156344651,
      name: "Handy Healing Kit",
      category: "item",
    });
    const backupKit = makeInventoryItem({
      guid: 2156344652,
      name: "Treated Healing Kit",
      category: "item",
    });
    const potion = makeInventoryItem({
      guid: 2157279641,
      name: "Potion of Healing",
      category: "consumable",
    });

    // 1. loadSurvivalResources skips kits when sheet explicitly marks Healing as Untrained.
    const untrainedCtx = makeTaskContext({
      client: {
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => ({
          skills: [{ stat: { skillType: "Healing", training: "Untrained" } }],
        })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [{ guid: 100, items: [kit, backupKit, potion] }],
        })),
      },
    });
    const loaded = await loadSurvivalResources(untrainedCtx);
    expect(loaded.healingKit).toBeNull();
    expect(loaded.healingKitFallbacks).toEqual([]);
    expect(loaded.healthPotion?.guid).toBe(potion.guid);

    // 2. Runtime YouArentTrainedInHealing clears healingKit + fallbacks and next tick uses potion.
    const usedItems: number[] = [];
    const runtimeCtx = makeTaskContext({
      client: {
        command: vi.fn(async (cmd: { kind: string; source?: number; guid?: number }) => {
          const itemGuid = cmd.source ?? cmd.guid;
          if (itemGuid !== undefined) usedItems.push(itemGuid);
          if (cmd.source === kit.guid) {
            return {
              accepted: true,
              outcome: {
                kind: "item-use",
                messages: ["You arent trained in healing."],
                removedItems: [],
                completion: { kind: "completed", weenieError: "YouArentTrainedInHealing" },
              },
            };
          }
          return {
            accepted: true,
            outcome: {
              kind: "item-use",
              messages: ["You drink the Potion of Healing."],
              removedItems: [],
              completion: { kind: "completed" },
            },
          };
        }),
      },
    });
    const runtimeResources: SurvivalResources = {
      healSelfSpell: null,
      staminaToManaSpell: null,
      revitalizeSelfSpell: null,
      healingKit: kit,
      healingKitFallbacks: [backupKit],
      healthPotion: potion,
      manaPotion: null,
      staminaPotion: null,
      hasCasterEquipped: false,
    };
    const lowSelf = makeSelfView({ health: 60, healthMax: 113, stamina: 105, staminaMax: 125 });

    const first = await runSurvivalReflex(runtimeCtx, lowSelf, runtimeResources);
    expect(first.acted).toBe(false);
    expect(runtimeResources.healingKit).toBeNull();
    expect(runtimeResources.healingKitFallbacks).toEqual([]);

    const second = await runSurvivalReflex(runtimeCtx, lowSelf, runtimeResources);
    expect(second.acted).toBe(true);
    expect(second.action).toContain("Potion of Healing");
    expect(usedItems).toEqual([kit.guid, potion.guid]);
  });
});
