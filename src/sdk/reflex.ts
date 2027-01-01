import type { LiveApiSchemas } from "../protocol/types.js";
import { BotPausedError, LiveApiError } from "./client.js";
import {
  extractSkillLevels,
  filterSpellsBySkill,
  getOwnedInventoryItems,
  normalizeSchoolKey,
} from "./spell-helpers.js";
import { ensureCombatMode, PausedInterruptedError, type TaskContext } from "./task-runtime.js";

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
  healThreshold: 0.65,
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
  manaThreshold: 0,
  staminaThreshold: 0.3,
  safeHealthForManaConversion: 0.85,
};

/**
 * Minimum stamina required before attempting a healing kit. Below this threshold AC deterministically
 * rejects kits with "You're Exhausted!" for 0 HP; skipping kits lets stamina food / Revitalize run
 * first while keeping immediate RNG retries whenever stamina is available.
 */
export const MIN_STAMINA_FOR_HEALING_KIT = 10;

export interface VitalVelocityConfig {
  /** Sliding observation window in milliseconds (default `4_000`). */
  windowMs: number;
  /** Peak-to-current HP fraction drop inside `windowMs` signaling burst lethality (default `0.45`). */
  hpBurstDropFrac: number;
  /** Maximum current HP fraction for an HP burst to trigger `overwhelmed` (default `0.55`). */
  hpBurstCeilingFrac: number;
  /** Stamina fraction drop inside `windowMs` under active HP loss signaling exhaustion collapse (default `0.25`). */
  stamCollapseDropFrac: number;
  /** Current Stamina fraction at or below which rapid drain becomes a 0-stamina death cliff (default `0.15`). */
  stamCollapseFloorFrac: number;
  /** Minimum concurrent HP drop inside `windowMs` confirming stamina drain is under attack (default `0.10`). */
  stamCollapseMinHpDropFrac: number;
  /** Maximum current HP fraction for stamina collapse so healthy fighters aren't bounced by melee stamina dips (default `0.55`). */
  stamCollapseHpCeilingFrac: number;
}

export const DEFAULT_VITAL_VELOCITY_CONFIG: VitalVelocityConfig = {
  windowMs: 4_000,
  hpBurstDropFrac: 0.45,
  hpBurstCeilingFrac: 0.55,
  stamCollapseDropFrac: 0.25,
  stamCollapseFloorFrac: 0.15,
  stamCollapseMinHpDropFrac: 0.1,
  stamCollapseHpCeilingFrac: 0.55,
};

export interface OverwhelmedVerdict {
  reason: "hp-burst" | "stamina-collapse";
  hpDropPct: number;
  stamDropPct: number;
  hpPct: number;
  stamPct: number;
  windowMs: number;
}

/** Format an `OverwhelmedVerdict` into a concise single-line summary for HUD beats and escalations. */
export function formatOverwhelmedVerdict(v: OverwhelmedVerdict): string {
  return `${v.reason}: -${v.hpDropPct}% HP / -${v.stamDropPct}% Stam in ${(v.windowMs / 1000).toFixed(1)}s, now ${v.hpPct}% HP / ${v.stamPct}% Stam`;
}

interface VitalSample {
  ts: number;
  hpFrac: number;
  stamFrac: number;
}

/**
 * Sliding-window vital burn-rate detector. Catches lethal burst damage and stamina collapse under
 * fire before static thresholds or delayed deaths catch up.
 */
export class VitalVelocityTracker {
  private readonly cfg: VitalVelocityConfig;
  private samples: VitalSample[] = [];

  constructor(config?: Partial<VitalVelocityConfig>) {
    this.cfg = { ...DEFAULT_VITAL_VELOCITY_CONFIG, ...config };
  }

  reset(): void {
    this.samples = [];
  }

  record(
    self: Pick<LiveApiSchemas["SelfView"], "health" | "healthMax" | "stamina" | "staminaMax">,
    nowMs = Date.now(),
  ): OverwhelmedVerdict | null {
    const hpFrac = self.healthMax > 0 ? self.health / self.healthMax : 1;
    const stamFrac = self.staminaMax > 0 ? self.stamina / self.staminaMax : 1;
    const cutoff = nowMs - this.cfg.windowMs;
    this.samples = this.samples.filter((s) => s.ts >= cutoff);
    this.samples.push({ ts: nowMs, hpFrac, stamFrac });

    if (this.samples.length < 2) {
      return null;
    }

    let peakHp = hpFrac;
    let peakStam = stamFrac;
    for (const s of this.samples) {
      if (s.hpFrac > peakHp) peakHp = s.hpFrac;
      if (s.stamFrac > peakStam) peakStam = s.stamFrac;
    }
    const hpDrop = Math.max(0, peakHp - hpFrac);
    const stamDrop = Math.max(0, peakStam - stamFrac);
    const oldest = this.samples[0] as VitalSample;
    const elapsedMs = Math.max(1, nowMs - oldest.ts);

    const hpBurst = hpDrop >= this.cfg.hpBurstDropFrac && hpFrac <= this.cfg.hpBurstCeilingFrac;
    const stamCollapse =
      stamFrac <= this.cfg.stamCollapseFloorFrac &&
      stamDrop >= this.cfg.stamCollapseDropFrac &&
      hpDrop >= this.cfg.stamCollapseMinHpDropFrac &&
      hpFrac <= this.cfg.stamCollapseHpCeilingFrac;

    if (!hpBurst && !stamCollapse) {
      return null;
    }

    return {
      reason: hpBurst ? "hp-burst" : "stamina-collapse",
      hpDropPct: Math.round(hpDrop * 100),
      stamDropPct: Math.round(stamDrop * 100),
      hpPct: Math.round(hpFrac * 100),
      stamPct: Math.round(stamFrac * 100),
      windowMs: elapsedMs,
    };
  }
}

export const DRINK_CONSUMABLE_RE =
  /potion|elixir|draught|tincture|brew|tonic|tea|philtre|philter|salve|vial|nectar/i;

/**
 * Return true only when the character has substantial in-combat stamina recovery (a Revitalize
 * spell or a drink/philtre/elixir), excluding low-yield food like `+4` stamina Apples so
 * `shouldFleeCombat` does not stay pinned until exhaustion.
 */
export function hasStrongStaminaRecovery(
  resources: Pick<SurvivalResources, "revitalizeSelfSpell" | "staminaPotion">,
): boolean {
  return Boolean(
    resources.revitalizeSelfSpell ||
      (resources.staminaPotion && DRINK_CONSUMABLE_RE.test(resources.staminaPotion.name)),
  );
}
const STAMINA_FOOD_RE =
  /stew|pie|bread|cake|apple|meat|fish|ration|cheese|sausage|jerky|biscuit|cookie|bacon|ham|steak|chicken|pork|beef|cabbage|bowl|soup|peas|grapes|water|ale|beer|wine/i;
const NON_CONSUMABLE_NAME_RE = /scarab|taper|\bpea\b|stone|shard|gem|scroll|key|ring|amulet/i;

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
  /** Additional carried healing kits (best-first) promoted when the active kit depletes or fails. */
  healingKitFallbacks?: LiveApiSchemas["InventoryItemView"][];
  healthPotion: LiveApiSchemas["InventoryItemView"] | null;
  healthPotionFallbacks?: LiveApiSchemas["InventoryItemView"][];
  manaPotion: LiveApiSchemas["InventoryItemView"] | null;
  manaPotionFallbacks?: LiveApiSchemas["InventoryItemView"][];
  staminaPotion: LiveApiSchemas["InventoryItemView"] | null;
  staminaPotionFallbacks?: LiveApiSchemas["InventoryItemView"][];
  hasCasterEquipped: boolean;
  /** Active combat stance matching currently equipped weapon (`melee`, `missile`, or `magic`). */
  preferredCombatMode?: "melee" | "missile" | "magic";
  /** Per-vital circuit breaker tracking consecutive casts that produced no vital gain. */
  noProgressTracker?: Partial<Record<"heal" | "stamina" | "mana", ReflexNoProgressEntry>>;
  /** Per-vital consumable backoff so failed/drained food or drinks never spin-loop out combat/flee. */
  consumableBackoff?: Partial<
    Record<
      "heal" | "stamina" | "mana",
      { guid: number; lastVital: number; streak: number; untilMs: number }
    >
  >;
  /** Learned effective full-HP cap if server rejects a heal with `IsAtFullHealth`. */
  fullHealthAt?: { value: number; untilMs: number };
}

/**
 * Infer active combat stance (`melee` | `missile` | `magic`) from equipped gear slots/names.
 * Shared by `inferCombatStyle` and mid-travel stance recovery so casters and archers never
 * attempt a rejected `melee` stance switch.
 */
export function inferEquipmentCombatMode(
  equipment: LiveApiSchemas["EquipmentView"],
): "melee" | "missile" | "magic" {
  // Prefer decoded EquipMask slot names over item-name regexes (avoids e.g. melee Quarterstaff -> magic).
  const slots = new Set(equipment.items.flatMap((i) => i.slots.map((s) => s.toLowerCase())));
  if (slots.has("missile-weapon")) return "missile";
  if (slots.has("caster") || slots.has("wand")) return "magic";
  if (slots.has("melee-weapon") || slots.has("two-handed")) return "melee";

  const names = equipment.items.map((i) => (i.name ?? "").toLowerCase()).join(" ");
  if (/bow|crossbow|atlatl|dart|throwing/i.test(names)) return "missile";
  if (/wand|orb|staff|scepter|focus/i.test(names)) return "magic";
  return "melee";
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

function vitalForReason(
  self: Pick<LiveApiSchemas["SelfView"], "health" | "stamina" | "mana">,
  reason: "heal" | "stamina" | "mana",
): number {
  return reason === "heal" ? self.health : reason === "mana" ? self.mana : self.stamina;
}

function isConsumableBackedOff(
  resources: SurvivalResources,
  reason: "heal" | "stamina" | "mana",
  item: LiveApiSchemas["InventoryItemView"] | null,
  nowMs: number,
): boolean {
  const backoff = resources.consumableBackoff?.[reason];
  return (
    backoff !== undefined && item !== null && backoff.guid === item.guid && nowMs < backoff.untilMs
  );
}

/** Fraction of max stamina at or below which we drink stamina / cast Revitalize before burning another healing kit (prevents draining straight to 0 stamina where MeleeD drops to 0). */
export const STAMINA_BEFORE_KIT_FRACTION = 0.25;
/** Critical HP fraction below which guaranteed health potions override RNG healing kits. */
export const CRITICAL_HP_POTION_FRACTION = 0.3;
/** Mid-low HP fraction below which low stamina prefers a guaranteed health potion over a kit. */
export const LOW_STAMINA_POTION_HP_FRACTION = 0.45;
/** Critical HP fraction below which stamina food is skipped unless it unblocks a healing kit. */
export const CRITICAL_HP_SKIP_STAMINA_FRACTION = 0.35;

/**
 * Pure survival preemption decision evaluated at the top of real-time task ticks.
 * Priority order: emergency health -> stamina -> mana (with low-stamina preemption ahead of
 * stamina-draining healing kits so MeleeD never collapses to 0 under sustained HP pressure).
 */
export function evaluateSurvivalReflex(
  self: Pick<
    LiveApiSchemas["SelfView"],
    "health" | "healthMax" | "stamina" | "staminaMax" | "mana" | "manaMax"
  >,
  resources: SurvivalResources,
  config: SurvivalConfig = DEFAULT_SURVIVAL_CONFIG,
  nowMs: number = Date.now(),
): SurvivalDecision {
  const hpFrac = self.healthMax > 0 ? self.health / self.healthMax : 1;
  const stamFrac = self.staminaMax > 0 ? self.stamina / self.staminaMax : 1;
  const manaFrac = self.manaMax > 0 ? self.mana / self.manaMax : 1;

  const fullHealthSuppressed =
    resources.fullHealthAt !== undefined &&
    nowMs < resources.fullHealthAt.untilMs &&
    self.health >= resources.fullHealthAt.value;

  const pickStaminaAction = (): SurvivalDecision | null => {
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
    const staminaSuppressed = isConsumableBackedOff(
      resources,
      "stamina",
      resources.staminaPotion,
      nowMs,
    );
    if (resources.staminaPotion && !staminaSuppressed) {
      return { kind: "use-consumable", item: resources.staminaPotion, reason: "stamina" };
    }
    return null;
  };

  if (hpFrac < config.healThreshold && !fullHealthSuppressed) {
    const healSpell = resources.hasCasterEquipped
      ? pickAffordableSpell(resources.healSelfSpell, resources.healSelfFallbacks, self.mana)
      : null;
    if (healSpell) {
      return { kind: "cast-self-spell", spell: healSpell, reason: "heal" };
    }
    // At critical HP (or low stamina under pressure), prefer guaranteed zero-fail health potions
    // over RNG healing kits so sustained damage doesn't kill us during a kit-fail streak.
    const healthPotionReady =
      resources.healthPotion !== null &&
      !isConsumableBackedOff(resources, "heal", resources.healthPotion, nowMs);
    const stamLow = self.staminaMax > 0 && stamFrac <= STAMINA_BEFORE_KIT_FRACTION;
    if (
      (hpFrac <= CRITICAL_HP_POTION_FRACTION ||
        (stamLow && hpFrac < LOW_STAMINA_POTION_HP_FRACTION)) &&
      healthPotionReady &&
      resources.healthPotion
    ) {
      return { kind: "use-consumable", item: resources.healthPotion, reason: "heal" };
    }
    // When HP is not immediately fatal but stamina is collapsing, recover stamina before the next
    // stamina-draining healing kit so sustained HP pressure doesn't starve MeleeD down to 0.
    if (stamLow && hpFrac >= LOW_STAMINA_POTION_HP_FRACTION) {
      const stamAction = pickStaminaAction();
      if (stamAction) return stamAction;
    }
    // Prefer carried healing kits when stamina allows (higher HP yield than vendor 25-HP potions
    // for trained Healing characters). Healing kits cost stamina and deterministically fail
    // ("You're Exhausted!") at 0 stamina, so fall back to health potions when exhausted so we don't
    // deadlock in an exhaustion loop. When stamina is sufficient, kits retry RNG fails immediately.
    const hasKitStamina = self.staminaMax <= 0 || self.stamina >= MIN_STAMINA_FOR_HEALING_KIT;
    if (resources.healingKit && hasKitStamina) {
      return { kind: "use-item-on-self", item: resources.healingKit, reason: "heal" };
    }
    if (healthPotionReady && resources.healthPotion) {
      return { kind: "use-consumable", item: resources.healthPotion, reason: "heal" };
    }
  }

  if (stamFrac < config.staminaThreshold) {
    const stamUnblocksKit =
      resources.healingKit !== null && self.stamina < MIN_STAMINA_FOR_HEALING_KIT;
    // At critical HP with no heal available, don't preempt fighting/fleeing to eat stamina food.
    const criticalWithoutHeal = hpFrac < CRITICAL_HP_SKIP_STAMINA_FRACTION && !stamUnblocksKit;
    if (!criticalWithoutHeal) {
      const stamAction = pickStaminaAction();
      if (stamAction) return stamAction;
    }
  }

  if (resources.hasCasterEquipped && manaFrac < config.manaThreshold) {
    // Only Stamina-to-Mana / health-costing spell conversion requires safe HP; mana potions cost 0 HP.
    const manaSpell =
      hpFrac >= config.safeHealthForManaConversion && stamFrac >= 0.4
        ? pickAffordableSpell(
            resources.staminaToManaSpell,
            resources.staminaToManaFallbacks,
            self.mana,
          )
        : null;
    if (manaSpell) {
      return { kind: "cast-self-spell", spell: manaSpell, reason: "mana" };
    }
    if (
      resources.manaPotion &&
      !isConsumableBackedOff(resources, "mana", resources.manaPotion, nowMs)
    ) {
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

/** True only when the character sheet explicitly reports Healing as untrained/unusable. */
export function isHealingUntrained(sheet: LiveApiSchemas["CharacterSheetView"] | null): boolean {
  for (const entry of sheet?.skills ?? []) {
    const stat = entry?.stat;
    if (!stat || normalizeSchoolKey(stat.skillType) !== "healing") {
      continue;
    }
    const training = String(stat.training ?? "").toLowerCase();
    return training !== "trained" && training !== "specialized";
  }
  return false;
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
  const healingUntrained = isHealingUntrained(sheet);
  const [healingKit = null, ...healingKitFallbacks] = healingUntrained
    ? []
    : owned
        .filter((i) => healingKitTierRank(i.name) > 0)
        .sort((a, b) => healingKitTierRank(b.name) - healingKitTierRank(a.name));
  const [healthPotion = null, ...healthPotionFallbacks] = owned.filter(
    (i) => isDrinkableConsumable(i) && /health|healing|vital/i.test(i.name),
  );
  const [manaPotion = null, ...manaPotionFallbacks] = owned.filter(
    (i) => isDrinkableConsumable(i) && /mana/i.test(i.name),
  );
  const staminaMatches = [
    ...owned.filter((i) => isDrinkableConsumable(i) && /stamina|stam/i.test(i.name)),
    ...owned.filter(
      (i) =>
        isDrinkableConsumable(i) &&
        !/health|healing|vital|mana|stamina|stam/i.test(i.name) &&
        STAMINA_FOOD_RE.test(i.name),
    ),
  ];
  const [staminaPotion = null, ...staminaPotionFallbacks] = staminaMatches;

  return {
    healSelfSpell,
    healSelfFallbacks,
    staminaToManaSpell,
    staminaToManaFallbacks,
    revitalizeSelfSpell,
    revitalizeSelfFallbacks,
    healingKit,
    healingKitFallbacks,
    healthPotion,
    healthPotionFallbacks,
    manaPotion,
    manaPotionFallbacks,
    staminaPotion,
    staminaPotionFallbacks,
    hasCasterEquipped,
    preferredCombatMode: inferEquipmentCombatMode(equipment),
  };
}

function promoteNextHealingKit(resources: SurvivalResources, depletedGuid: number): void {
  if (resources.healingKit?.guid !== depletedGuid) return;
  resources.healingKit = resources.healingKitFallbacks?.shift() ?? null;
}

function promoteNextConsumable(
  resources: SurvivalResources,
  reason: "heal" | "stamina" | "mana",
  depletedGuid: number,
): void {
  if (reason === "heal" && resources.healthPotion?.guid === depletedGuid) {
    resources.healthPotion = resources.healthPotionFallbacks?.shift() ?? null;
  } else if (reason === "mana" && resources.manaPotion?.guid === depletedGuid) {
    resources.manaPotion = resources.manaPotionFallbacks?.shift() ?? null;
  } else if (reason === "stamina" && resources.staminaPotion?.guid === depletedGuid) {
    resources.staminaPotion = resources.staminaPotionFallbacks?.shift() ?? null;
  }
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

/** Remaining healing kit uses at or below which reflex beats emit a low-uses warning. */
export const LOW_HEALING_KIT_USES_WARNING = 5;
const KIT_USES_LEFT_RE = /\b(\d+)\s+uses?\s+left\b/i;

function extractRemainingUses(messages: readonly string[] | undefined): number | null {
  if (!messages) return null;
  for (const msg of messages) {
    const match = KIT_USES_LEFT_RE.exec(msg);
    if (match?.[1]) return Number(match[1]);
  }
  return null;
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
  if (self.busy || self.health <= 0) {
    return { acted: false };
  }
  const decision = evaluateSurvivalReflex(self, resources, config);
  if (decision.kind === "none") {
    return { acted: false };
  }
  const nonBlocking = options?.nonBlocking === true;
  const emitReflexBeat = (action: string, extra?: Record<string, unknown>): void => {
    ctx.beat?.("reflex", `Survival reflex (${decision.reason}): ${action}`, {
      reason: decision.reason,
      action,
      hpPct: self.healthMax > 0 ? Math.round((self.health / self.healthMax) * 100) : null,
      manaPct: self.manaMax > 0 ? Math.round((self.mana / self.manaMax) * 100) : null,
      stamPct: self.staminaMax > 0 ? Math.round((self.stamina / self.staminaMax) * 100) : null,
      ...extra,
    });
  };

  switch (decision.kind) {
    case "cast-self-spell": {
      // Circuit breaker: if the same recovery spell was cast twice without raising its target vital
      // (e.g. drain aura, debuff, or misclassified spell), demote it instead of looping forever.
      const currentVital = vitalForReason(self, decision.reason);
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
      try {
        const res = await ctx.client.command(
          { kind: "use-item", source: decision.item.guid, target: self.guid },
          nonBlocking ? { until: "accepted" } : { until: "settled", timeoutMs: 5_000 },
          ctx.signal,
        );
        if (!res.accepted) return { acted: false };
        let usesLeft: number | null = null;
        if (res.outcome?.kind === "item-use") {
          usesLeft = extractRemainingUses(res.outcome.messages);
          if (res.outcome.removedItems.some((r) => r.guid === decision.item.guid)) {
            promoteNextHealingKit(resources, decision.item.guid);
          }
          const completion = res.outcome.completion;
          const weenieError = completion.kind === "completed" ? completion.weenieError : undefined;
          const rejectText = completion.kind === "rejected" ? completion.reason : "";
          const messagesText = `${rejectText} ${(res.outcome.messages ?? []).join(" ")}`;
          if (
            weenieError === "YouArentTrainedInHealing" ||
            /youarenttrainedinhealing|aren'?t trained in healing/i.test(messagesText)
          ) {
            // Clear every carried healing kit immediately so reflex falls back to potions.
            resources.healingKit = null;
            resources.healingKitFallbacks = [];
            return { acted: false };
          }
          if (weenieError === "IsAtFullHealth") {
            resources.fullHealthAt = { value: self.health, untilMs: Date.now() + 30_000 };
            return { acted: false };
          }
          if (completion.kind !== "completed") {
            return { acted: false };
          }
        }
        const lowTag =
          usesLeft !== null && usesLeft <= LOW_HEALING_KIT_USES_WARNING
            ? ` [LOW: ${usesLeft} uses left]`
            : "";
        const action = `used ${decision.item.name}${lowTag}`;
        emitReflexBeat(action, usesLeft !== null ? { usesLeft } : undefined);
        return { acted: true, action };
      } catch (err) {
        if (
          err instanceof PausedInterruptedError ||
          err instanceof BotPausedError ||
          ctx.signal.aborted
        ) {
          throw err;
        }
        // Only rotate depleted/missing kits (400/404); transient 409 busy/timeout preserves the kit.
        if (err instanceof LiveApiError && (err.status === 400 || err.status === 404)) {
          promoteNextHealingKit(resources, decision.item.guid);
        }
        return { acted: false };
      }
    }

    case "use-consumable": {
      const currentVital = vitalForReason(self, decision.reason);
      if (!resources.consumableBackoff) {
        resources.consumableBackoff = {};
      }
      const prev = resources.consumableBackoff[decision.reason];
      const streak =
        prev && prev.guid === decision.item.guid && currentVital <= prev.lastVital
          ? prev.streak + 1
          : 0;
      if (streak >= 2) {
        resources.consumableBackoff[decision.reason] = {
          guid: decision.item.guid,
          lastVital: currentVital,
          streak: 0,
          untilMs: Date.now() + 8_000,
        };
        return { acted: false };
      }
      resources.consumableBackoff[decision.reason] = {
        guid: decision.item.guid,
        lastVital: currentVital,
        streak,
        untilMs: 0,
      };
      try {
        const res = await ctx.client.command(
          { kind: "use-entity", guid: decision.item.guid, unrestricted: false },
          nonBlocking ? { until: "accepted" } : { until: "settled", timeoutMs: 4_000 },
          ctx.signal,
        );
        if (!res.accepted) return { acted: false };
        if (res.outcome?.kind === "busy" && !res.outcome.succeeded) {
          resources.consumableBackoff[decision.reason] = {
            guid: decision.item.guid,
            lastVital: currentVital,
            streak: 0,
            untilMs: Date.now() + 8_000,
          };
          return { acted: false };
        }
        const action = `consumed ${decision.item.name}`;
        emitReflexBeat(action);
        return { acted: true, action };
      } catch (err) {
        if (
          err instanceof PausedInterruptedError ||
          err instanceof BotPausedError ||
          ctx.signal.aborted
        ) {
          throw err;
        }
        // Only rotate depleted/unusable consumables (400/404); transient errors keep the item.
        if (err instanceof LiveApiError && (err.status === 400 || err.status === 404)) {
          promoteNextConsumable(resources, decision.reason, decision.item.guid);
        }
        return { acted: false };
      }
    }
  }
}
