import type { LiveApiSchemas } from "../protocol/types.js";
import {
  extractSkillLevels,
  filterSpellsBySkill,
  getOwnedInventoryItems,
} from "./spell-helpers.js";
import { ensureCombatMode, type TaskContext } from "./task-runtime.js";

export interface SurvivalConfig {
  /** Trigger healing when `health / healthMax` drops below this fraction. */
  healThreshold: number;
  /** Trigger mana recovery when `mana / manaMax` drops below this fraction. */
  manaThreshold: number;
  /** Trigger stamina recovery when `stamina / staminaMax` drops below this fraction. */
  staminaThreshold: number;
  /** Minimum health fraction required before using Stamina-to-Mana / health-costing recovery. */
  safeHealthForManaConversion: number;
}

export const DEFAULT_SURVIVAL_CONFIG: SurvivalConfig = {
  healThreshold: 0.78,
  manaThreshold: 0.25,
  staminaThreshold: 0.35,
  safeHealthForManaConversion: 0.8,
};

/**
 * Survival thresholds for dungeon/travel sprints: protect against 50–60% HP chip damage and
 * stamina exhaustion (at 0 stamina Melee/Missile Defense drop to 0 and attacks fail).
 */
export const SPRINT_SURVIVAL_CONFIG: SurvivalConfig = {
  healThreshold: 0.65,
  manaThreshold: 0.15,
  staminaThreshold: 0.3,
  safeHealthForManaConversion: 0.85,
};

const DRINK_CONSUMABLE_RE = /potion|elixir|draught|tincture|brew|tonic|tea/i;
const STAMINA_FOOD_RE =
  /stew|pie|bread|cake|apple|meat|fish|ration|cheese|sausage|jerky|biscuit|cookie|bacon|ham|steak|chicken|pork|beef|cabbage/i;
const NON_CONSUMABLE_NAME_RE = /scarab|taper|pea|stone|shard|gem|scroll|key|ring|amulet/i;

const HEALING_KIT_TIERS: readonly [RegExp, number][] = [
  [/\bpeerless\b/i, 100],
  [/\bflawless\b/i, 90],
  [/\bplentiful\b/i, 85],
  [/\benhanced\b/i, 80],
  [/\btreated\b/i, 70],
  [/\badept\b/i, 60],
  [/\bexpert\b/i, 50],
  [/\btrained\b/i, 40],
  [/\bhandy\b/i, 35],
  [/\bplain\b|\bsimple\b|\bcrude\b/i, 20],
];

/**
 * Rank a healing kit's quality tier (`0` for non-kits, higher is better).
 * Used both by survival reflexes (prefer best carried kit) and loot filters (auto-grab upgrades).
 */
export function healingKitTierRank(name: string): number {
  if (!/healing kit/i.test(name)) return 0;
  for (const [pattern, rank] of HEALING_KIT_TIERS) {
    if (pattern.test(name)) return rank;
  }
  return 25;
}

export interface ReflexNoProgressEntry {
  spellId: number;
  lastVital: number;
  streak: number;
}

export interface SurvivalResources {
  healSelfSpell: LiveApiSchemas["SpellDefinitionView"] | null;
  /** Lower-tier fallback heal spells tried automatically if `healSelfSpell` fails (e.g. missing components). */
  healSelfFallbacks?: LiveApiSchemas["SpellDefinitionView"][];
  staminaToManaSpell: LiveApiSchemas["SpellDefinitionView"] | null;
  staminaToManaFallbacks?: LiveApiSchemas["SpellDefinitionView"][];
  revitalizeSelfSpell: LiveApiSchemas["SpellDefinitionView"] | null;
  revitalizeSelfFallbacks?: LiveApiSchemas["SpellDefinitionView"][];
  healingKit: LiveApiSchemas["InventoryItemView"] | null;
  healthPotion: LiveApiSchemas["InventoryItemView"] | null;
  manaPotion: LiveApiSchemas["InventoryItemView"] | null;
  staminaPotion: LiveApiSchemas["InventoryItemView"] | null;
  hasCasterEquipped: boolean;
  /** Per-vital circuit breaker tracking consecutive casts that produced no vital gain. */
  noProgressTracker?: Partial<Record<"heal" | "stamina" | "mana", ReflexNoProgressEntry>>;
}

export type SurvivalDecision =
  | { kind: "none" }
  | {
      kind: "cast-self-spell";
      spell: LiveApiSchemas["SpellDefinitionView"];
      reason: "heal" | "mana" | "stamina";
    }
  | { kind: "use-item-on-self"; item: LiveApiSchemas["InventoryItemView"]; reason: "heal" }
  | {
      kind: "use-consumable";
      item: LiveApiSchemas["InventoryItemView"];
      reason: "heal" | "mana" | "stamina";
    };

function pickAffordableSpell(
  primary: LiveApiSchemas["SpellDefinitionView"] | null,
  fallbacks: readonly LiveApiSchemas["SpellDefinitionView"][] | undefined,
  currentMana: number,
): LiveApiSchemas["SpellDefinitionView"] | null {
  if (primary && currentMana >= primary.baseMana) return primary;
  for (const fb of fallbacks ?? []) {
    if (currentMana >= fb.baseMana) return fb;
  }
  return null;
}

/**
 * Pure survival preemption decision evaluated at the top of real-time task ticks.
 * Priority order: emergency health -> stamina -> mana.
 */
export function evaluateSurvivalReflex(
  self: Pick<
    LiveApiSchemas["SelfView"],
    "health" | "healthMax" | "stamina" | "staminaMax" | "mana" | "manaMax"
  >,
  resources: SurvivalResources,
  config: SurvivalConfig = DEFAULT_SURVIVAL_CONFIG,
): SurvivalDecision {
  const hpFrac = self.healthMax > 0 ? self.health / self.healthMax : 1;
  const stamFrac = self.staminaMax > 0 ? self.stamina / self.staminaMax : 1;
  const manaFrac = self.manaMax > 0 ? self.mana / self.manaMax : 1;

  if (hpFrac < config.healThreshold) {
    const healSpell = resources.hasCasterEquipped
      ? pickAffordableSpell(resources.healSelfSpell, resources.healSelfFallbacks, self.mana)
      : null;
    if (healSpell) {
      return { kind: "cast-self-spell", spell: healSpell, reason: "heal" };
    }
    if (resources.healthPotion) {
      return { kind: "use-consumable", item: resources.healthPotion, reason: "heal" };
    }
    if (resources.healingKit) {
      return { kind: "use-item-on-self", item: resources.healingKit, reason: "heal" };
    }
  }

  if (stamFrac < config.staminaThreshold) {
    const stamSpell = resources.hasCasterEquipped
      ? pickAffordableSpell(
          resources.revitalizeSelfSpell,
          resources.revitalizeSelfFallbacks,
          self.mana,
        )
      : null;
    if (stamSpell) {
      return { kind: "cast-self-spell", spell: stamSpell, reason: "stamina" };
    }
    if (resources.staminaPotion) {
      return { kind: "use-consumable", item: resources.staminaPotion, reason: "stamina" };
    }
  }

  if (manaFrac < config.manaThreshold && hpFrac >= config.safeHealthForManaConversion) {
    const manaSpell =
      resources.hasCasterEquipped && stamFrac >= 0.4
        ? pickAffordableSpell(
            resources.staminaToManaSpell,
            resources.staminaToManaFallbacks,
            self.mana,
          )
        : null;
    if (manaSpell) {
      return { kind: "cast-self-spell", spell: manaSpell, reason: "mana" };
    }
    if (resources.manaPotion) {
      return { kind: "use-consumable", item: resources.manaPotion, reason: "mana" };
    }
  }

  return { kind: "none" };
}

function rankedSelfSpells(
  knownSpells: readonly LiveApiSchemas["SpellDefinitionView"][],
  pattern: RegExp,
): LiveApiSchemas["SpellDefinitionView"][] {
  return knownSpells
    .filter((s) => s.isBeneficial && s.castingRoute === "self-target" && pattern.test(s.name))
    .sort((a, b) => b.power - a.power || b.id - a.id);
}

/** Discover available healing/recovery spells and consumables for the active character. */
export async function loadSurvivalResources(ctx: TaskContext): Promise<SurvivalResources> {
  const [knownSpells, inventory, equipment, sheet] = await Promise.all([
    ctx.client
      .getSpells({ known: true, hasComponents: true }, ctx.signal)
      .catch(() => [] as LiveApiSchemas["SpellDefinitionView"][]),
    ctx.client.getInventory(ctx.signal),
    ctx.client.getEquipment(ctx.signal),
    ctx.client.getSelfSheet(ctx.signal).catch(() => null),
  ]);

  const skillLevels = sheet ? extractSkillLevels(sheet) : null;
  const castableSpells = skillLevels ? filterSpellsBySkill(knownSpells, skillLevels) : knownSpells;
  const owned = getOwnedInventoryItems(inventory);
  const hasCasterEquipped = equipment.items.some(
    (item) =>
      /wand|orb|staff|scepter|focus|caster/i.test(item.name ?? "") ||
      item.slots.some((s) => /wand|caster|held/i.test(s)),
  );

  const healCandidates = [
    ...rankedSelfSpells(
      castableSpells,
      /^(heal self|incantation of heal self|adja's intervention)/i,
    ),
    ...rankedSelfSpells(
      castableSpells,
      /^(mana to health|energize vitality|incantation of mana to health)/i,
    ),
  ];
  const [healSelfSpell = null, ...healSelfFallbacks] = healCandidates;

  const [staminaToManaSpell = null, ...staminaToManaFallbacks] = rankedSelfSpells(
    castableSpells,
    /^(stamina to mana|incantation of stamina to mana|meditative trance|dark meditation)/i,
  );
  const [revitalizeSelfSpell = null, ...revitalizeSelfFallbacks] = rankedSelfSpells(
    castableSpells,
    /^(revitalize self|incantation of revitalize self|robustification|mana to stamina|incantation of mana to stamina)/i,
  );

  const isDrinkableConsumable = (i: LiveApiSchemas["InventoryItemView"]): boolean =>
    i.category === "consumable" &&
    !NON_CONSUMABLE_NAME_RE.test(i.name) &&
    (DRINK_CONSUMABLE_RE.test(i.name) || STAMINA_FOOD_RE.test(i.name));
  const healingKit =
    owned
      .filter((i) => healingKitTierRank(i.name) > 0)
      .sort((a, b) => healingKitTierRank(b.name) - healingKitTierRank(a.name))[0] ?? null;
  const healthPotion =
    owned.find((i) => isDrinkableConsumable(i) && /health|healing|vital/i.test(i.name)) ?? null;
  const manaPotion = owned.find((i) => isDrinkableConsumable(i) && /mana/i.test(i.name)) ?? null;
  const staminaPotion =
    owned.find((i) => isDrinkableConsumable(i) && /stamina|stam/i.test(i.name)) ??
    owned.find(
      (i) =>
        isDrinkableConsumable(i) &&
        !/health|healing|vital|mana/i.test(i.name) &&
        STAMINA_FOOD_RE.test(i.name),
    ) ??
    null;

  return {
    healSelfSpell,
    healSelfFallbacks,
    staminaToManaSpell,
    staminaToManaFallbacks,
    revitalizeSelfSpell,
    revitalizeSelfFallbacks,
    healingKit,
    healthPotion,
    manaPotion,
    staminaPotion,
    hasCasterEquipped,
  };
}

function demoteReflexSpell(
  resources: SurvivalResources,
  reason: "heal" | "stamina" | "mana",
): void {
  if (reason === "heal") {
    resources.healSelfSpell = resources.healSelfFallbacks?.shift() ?? null;
  } else if (reason === "mana") {
    resources.staminaToManaSpell = resources.staminaToManaFallbacks?.shift() ?? null;
  } else {
    resources.revitalizeSelfSpell = resources.revitalizeSelfFallbacks?.shift() ?? null;
  }
}

/**
 * Execute one survival reflex check. Returns `{ acted: true, action }` when a survival action
 * preempted normal behavior so the caller can immediately re-evaluate the next tick.
 */
export async function runSurvivalReflex(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  resources: SurvivalResources,
  config: SurvivalConfig = DEFAULT_SURVIVAL_CONFIG,
  options?: { nonBlocking?: boolean },
): Promise<{ acted: boolean; action?: string }> {
  if (self.busy) {
    return { acted: false };
  }
  const decision = evaluateSurvivalReflex(self, resources, config);
  if (decision.kind === "none") {
    return { acted: false };
  }
  const nonBlocking = options?.nonBlocking === true;
  const emitReflexBeat = (action: string): void => {
    ctx.beat?.("reflex", `Survival reflex (${decision.reason}): ${action}`, {
      reason: decision.reason,
      action,
      hpPct: self.healthMax > 0 ? Math.round((self.health / self.healthMax) * 100) : null,
      manaPct: self.manaMax > 0 ? Math.round((self.mana / self.manaMax) * 100) : null,
      stamPct: self.staminaMax > 0 ? Math.round((self.stamina / self.staminaMax) * 100) : null,
    });
  };

  switch (decision.kind) {
    case "cast-self-spell": {
      // Circuit breaker: if the same recovery spell was cast twice without raising its target vital
      // (e.g. drain aura, debuff, or misclassified spell), demote it instead of looping forever.
      const currentVital =
        decision.reason === "heal"
          ? self.health
          : decision.reason === "mana"
            ? self.mana
            : self.stamina;
      if (!resources.noProgressTracker) {
        resources.noProgressTracker = {};
      }
      const tracker = resources.noProgressTracker;
      const prev = tracker[decision.reason];
      const streak =
        prev && prev.spellId === decision.spell.id && currentVital <= prev.lastVital
          ? prev.streak + 1
          : 0;
      if (streak >= 2) {
        demoteReflexSpell(resources, decision.reason);
        delete tracker[decision.reason];
        return { acted: false };
      }
      tracker[decision.reason] = {
        spellId: decision.spell.id,
        lastVital: currentVital,
        streak,
      };

      await ensureCombatMode(ctx, self.combatMode, "magic");
      const res = await ctx.client.command(
        { kind: "cast-spell", spellId: decision.spell.id, aim: { kind: "untargeted" } },
        nonBlocking ? { until: "accepted" } : { until: "settled", timeoutMs: 6_000 },
        ctx.signal,
      );
      if (nonBlocking) {
        if (!res.accepted) return { acted: false };
        const action = `cast ${decision.spell.name}`;
        emitReflexBeat(action);
        return { acted: true, action };
      }
      if (res.outcome?.kind === "busy" && !res.outcome.succeeded) {
        // Step down to the next lower-tier fallback spell (e.g., if higher-tier components are missing)
        // so we never spin-loop on an uncastable spell.
        demoteReflexSpell(resources, decision.reason);
        delete tracker[decision.reason];
        return { acted: false };
      }
      const action = `cast ${decision.spell.name}`;
      emitReflexBeat(action);
      return { acted: true, action };
    }

    case "use-item-on-self": {
      const res = await ctx.client.command(
        { kind: "use-item", source: decision.item.guid, target: self.guid },
        nonBlocking ? { until: "accepted" } : { until: "settled", timeoutMs: 5_000 },
        ctx.signal,
      );
      if (!res.accepted) return { acted: false };
      const action = `used ${decision.item.name}`;
      emitReflexBeat(action);
      return { acted: true, action };
    }

    case "use-consumable": {
      try {
        const res = await ctx.client.command(
          { kind: "use-entity", guid: decision.item.guid, unrestricted: false },
          nonBlocking ? { until: "accepted" } : { until: "settled", timeoutMs: 4_000 },
          ctx.signal,
        );
        if (!res.accepted) return { acted: false };
        const action = `consumed ${decision.item.name}`;
        emitReflexBeat(action);
        return { acted: true, action };
      } catch {
        // Clear unusable consumables (e.g. depleted or misclassified items) instead of crashing the task.
        if (decision.reason === "heal") resources.healthPotion = null;
        else if (decision.reason === "mana") resources.manaPotion = null;
        else resources.staminaPotion = null;
        return { acted: false };
      }
    }
  }
}
