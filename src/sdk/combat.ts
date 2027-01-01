import type { LiveApiSchemas } from "../protocol/types.js";
import { LiveApiError } from "./client.js";
import {
  COMBAT_OUTCOME_DEDUPE_MS,
  classifyCombatChatMessage,
  isSpellFizzleErrorNotice,
  MISSILE_ENV_HIT_RE,
  SPELL_RESIST_CASTER_RE,
  TARGETED_CAST_MATCH_WINDOW_MS,
  ZERO_OUTCOME_CAST_WINDOW_MS,
} from "./combat-outcomes.js";
import {
  buildCornerScanRays,
  CORNER_RAY_COUNT,
  chooseClearStrafeDirection,
  chooseSafeNoclipStrafeDestination,
  collectIndoorSafeCandidates,
  computeAttackerCentroid,
  evaluateMeleeCornerRays,
  findIndoorVoidFloorRecovery,
  findLoSCoverDestination,
  isFacingTarget,
  pickCornerEscapePoint,
} from "./combat-positioning.js";
import {
  assessNearbyThreats,
  checkTargetsLineOfSight,
  rankHostileCandidates,
  SAME_FLOOR_MAX_DZ,
} from "./combat-threats.js";
import {
  type CombatStyle,
  createLoadoutSwapSession,
  ensureActiveCombatSummon,
  ensureOptimalCombatLoadout,
  inferOwnedAmmoFromItem,
  isSummonRejectNotice,
  type LoadoutSwapSession,
  resolveEffectiveCombatLoadout,
  SUMMON_BLOCKED_MOVE_M,
  SUMMON_NO_ROOM_BACKOFF_MS,
  SUMMON_REJECT_WINDOW_MS,
  SUMMON_TRANSIENT_FAIL_RE,
} from "./loadout.js";
import { navigateToEntity } from "./nav.js";
import { makePathGoal, recordSafeIndoorCell } from "./nav-primitives.js";
import {
  DEFAULT_SURVIVAL_CONFIG,
  formatOverwhelmedVerdict,
  hasStrongStaminaRecovery,
  inferEquipmentCombatMode,
  loadSurvivalResources,
  runSurvivalReflex,
  type SurvivalConfig,
  VitalVelocityTracker,
} from "./reflex.js";
import {
  formatHexId,
  isIndoorLandblock,
  landblockBlock,
  rayOriginPunchedOutOfCell,
  toUint32,
  worldDistance,
} from "./spatial.js";
import { extractSkillLevels, filterSpellsBySkill, pickBestSpell } from "./spell-helpers.js";
import { ensureCombatMode, PausedInterruptedError, type TaskContext } from "./task-runtime.js";
import {
  type DamageElement,
  type ResolvedCreatureIntel,
  rankElementsByProfile,
  resolveCreatureIntel,
  spellDamageKind,
  vulnPatternForElement,
} from "./weaknesses.js";

export type { CombatStyle };

/** Movement & positioning posture during combat (`auto` picks `kite`/`pull` for ranged/magic and `stand` for melee). */
export type CombatTactic = "auto" | "kite" | "pull" | "stand";

const FALLBACK_ELEMENT_ORDER: readonly DamageElement[] = [
  "pierce",
  "cold",
  "electric",
  "fire",
  "bludgeon",
  "acid",
  "slash",
];
const KITE_INTERRUPT_COOLDOWN_MS = 2_200;
const RANGED_STRAFE_REFRESH_MS = 260;
const RANGED_STRAFE_PULSE_MS = 450;
/** Minimum entity scan radius so kiting detects nearby unaggroed packs even when `--radius` is small. */
const ADD_AVOID_SCAN_RADIUS_M = 40;
/** Wider scan cap used when an explicit `--target <guid|name>` was just spotted at PVS range. */
const EXPLICIT_TARGET_SCAN_RADIUS_M = 90;
const ORBIT_FLIP_INTERVAL_MS = 12_000;
/** How long after an incoming spell hit or resist a missile fight stays in caster-kite mode. */
export const CASTER_THREAT_MEMORY_MS = 12_000;
/** Consecutive environment-blocked shots before missile combat forces a lateral reposition. */
export const MISSILE_ENV_HIT_REPOSITION_THRESHOLD = 2;
/** Total environment-blocked shots with no target damage before suppressing an obstructed missile target. */
export const MISSILE_ENV_HIT_ABORT_THRESHOLD = 5;
const MISSILE_ENV_HIT_VERTICAL_DZ_M = 3.5;
const OUT_OF_AMMO_RE = /you are out of ammunition/i;
const MISSING_COMPONENTS_RE = /you don't have all the components/i;
const OUT_OF_MANA_RE = /you don'?t have enough mana to cast/i;
/** Consecutive `You dont have enough mana to cast.` notices (while below `OUT_OF_MANA_MAX_FRAC`) before magic combat stalls early. */
export const OUT_OF_MANA_STALL_COUNT = 4;
/** Mana fraction ceiling below which `OUT_OF_MANA_STALL_COUNT` may trigger an early OOM stall. */
export const OUT_OF_MANA_MAX_FRAC = 0.15;
/** Pause between `cast-spell` retries after an OOM notice so passive regen or reflexes can recover mana without spamming. */
export const OUT_OF_MANA_RETRY_BACKOFF_MS = 2_000;
/** Consecutive silent component-burning offensive casts before repositioning even if a pet is chipping target HP. */
export const ZERO_OUTCOME_REPOSITION_STREAK = 3;
/** Default initial missile aim accuracy sent on `begin-combat`. */
export const DEFAULT_MISSILE_ACCURACY = 0.85;
/** Consecutive missile evades against the current target before raising accuracy to `1.0`. */
export const MISSILE_MISS_ACCURACY_STEP_THRESHOLD = 2;
/** Draw/cast time lost when a survival reflex cancels an in-flight attack, refunded to stall watchdog. */
export const REFLEX_CANCEL_RECOVERY_MS = 1_500;
const COVER_HP_THRESHOLD = 0.6;
const HOLLOW_COVER_HP_THRESHOLD = 0.75;
const HOLLOW_HEAL_THRESHOLD = 0.85;
const COMBAT_TICK_MS = 260;
const OBSTRUCTED_COOLDOWN_MS = 8_000;
/** Default consecutive LoS-miss ticks before an already-engaged target may be swapped off. */
export const ENGAGED_LOS_MISS_STREAK_LIMIT = 3;
/** Health fraction at/below which an already-engaged target stays sticky across brief LoS dips. */
export const LOW_HP_STICKY_FRACTION = 0.5;
/** Distance (m) within which an already-engaged target stays sticky across brief LoS dips. */
export const ENGAGED_STICKY_CLOSE_DIST_M = 5.0;
/** Consecutive LoS-miss ticks tolerated for sticky (low-HP or close) already-engaged targets. */
export const LOW_HP_LOS_MISS_STREAK_LIMIT = 6;
/** Per-target cooldown (ms) between LoS re-acquire nudge/approach attempts. */
export const LOS_REACQUIRE_COOLDOWN_MS = 4_000;
const LOS_REACQUIRE_STRAFE_PULSE_MS = 350;
/** Backoff (ms) between lazy `GET /v1/world/cells` refresh retries after an empty or failed fetch. */
const TOPOLOGY_REFRESH_RETRY_MS = 5_000;
/** Cooldown (ms) between consecutive zero-progress / zero-outcome magic reposition nudges. */
export const NO_PROGRESS_REPOSITION_COOLDOWN_MS = 5_000;
/** Short retry backoff (ms) when a reposition attempt found no valid step so retries are not locked out for a full cooldown. */
export const NO_PROGRESS_FAILED_RETRY_MS = 1_500;
/** Minimum no-progress window (ms) before an airborne magic ground-reset nudge may interrupt casts. */
export const AIRBORNE_MAGIC_NO_PROGRESS_MS = 5_000;
/** Kill interval at which combat warns that corpses are accumulating unlooted in an active room. */
export const UNLOOTED_CORPSE_WARN_KILLS = 6;
const ZERO_PROGRESS_NUDGE_PULSE_MS = 600;
/** Default watchdog window with no kills or target HP drops before combat escalates as `"stalled"`. */
export const DEFAULT_NO_PROGRESS_TIMEOUT_MS = 20_000;
/** Consecutive `attack-done: ActionCancelled` events (with zero swings commenced/landed) before melee stalls early. */
export const ACTION_CANCELLED_STALL_COUNT = 6;
/** Lower `ActionCancelled` threshold when `h3d` has already exhausted retries and emitted `outcome: "failed"`. */
export const ACTION_CANCELLED_FAILED_MIN_COUNT = 4;
/** Elapsed no-progress time before a melee loop breaks `alreadyEngagingTarget` to re-seat and re-swing. */
export const MELEE_REENGAGE_STALL_MS = 8_000;
const MELEE_RAMP_DZ_THRESHOLD_M = 0.35;
const MELEE_ARRIVAL_DIST_M = 1.8;
const MELEE_APPROACH_THRESHOLD_M = 2.8;
const MISSILE_ARRIVAL_DIST_M = 20;
const MISSILE_APPROACH_THRESHOLD_M = 24;
const MAGIC_APPROACH_THRESHOLD_M = 24;
const MAGIC_APPROACH_ARRIVAL_DIST_M = 19;
const APPROACH_STALL_MIN_CLOSING_M = 0.5;
/** Elapsed wall-clock time (ms) without closing `APPROACH_STALL_MIN_CLOSING_M` before treating direct `steer(approach)` as stalled. */
export const APPROACH_STALL_TIMEOUT_MS = 3_000;
const PHYSICAL_STEER_THROTTLE_MS = 900;

/** Infer default combat style from the character's current stance and equipped gear. */
export function inferCombatStyle(
  self: LiveApiSchemas["SelfView"],
  equipment: LiveApiSchemas["EquipmentView"],
  explicit?: string,
): CombatStyle {
  if (explicit === "melee" || explicit === "missile" || explicit === "magic") {
    return explicit;
  }
  if (self.combatMode === "melee" || self.combatMode === "missile" || self.combatMode === "magic") {
    return self.combatMode;
  }
  return inferEquipmentCombatMode(equipment);
}

export interface EngageCombatOptions {
  /** Maximum target acquisition radius in meters (default `30`). */
  maxRange?: number;
  /** Stop after killing the first engaged target. */
  singleOnly?: boolean;
  /** Restrict targets to hostiles currently targeting or recently attacking self. */
  defensiveOnly?: boolean;
  /** Optional hard cap on kills before returning (useful for inline blocker clearing). */
  maxKills?: number;
  /** Optional time budget in milliseconds before returning cleanly. */
  maxDurationMs?: number;
  /** Explicit combat mode override (`melee` | `missile` | `magic`). */
  explicitMode?: string;
  /** Explicit offensive spell name override. */
  explicitSpell?: string;
  /** Explicit target entity GUID. */
  targetGuid?: number | null;
  /** Explicit case-insensitive target name substring. */
  targetName?: string | null;
  /** Optional entity GUIDs temporarily excluded from target selection (e.g. stall-suppressed mobs). */
  excludeGuids?: ReadonlySet<number>;
  /** Movement & positioning posture (`auto` | `kite` | `pull` | `stand`, default `"auto"`). */
  tactic?: CombatTactic;
  /** Optional survival reflex config override. */
  survivalConfig?: SurvivalConfig;
  /** Optional prefix shown on HUD progress lines (e.g. `"Clearing blocker"`). */
  hudPrefix?: string;
  /** Disable automatic swapping between user-whitelisted weapons/ammo for this fight. */
  disableLoadoutSwap?: boolean;
  /** Disable automatic summoning of whitelisted / action-bar essences for this fight. */
  disableSummon?: boolean;
  /** Maximum time without any kill or target HP reduction before escalating as stalled (default `20_000` ms). */
  noProgressTimeoutMs?: number;
  /** Exit cleanly with `reason: "flee-needed"` when overwhelmed by attackers or critically low on stamina + HP. */
  fleeOnOverwhelmed?: boolean;
  /** Active attacker count threshold for `fleeOnOverwhelmed` when HP < `OVERWHELMED_HP_THRESHOLD` (default `5`). */
  maxActiveAttackers?: number;
}

export interface EngageCombatResult {
  kills: number;
  style: CombatStyle;
  reason:
    | "cleared"
    | "single-done"
    | "max-kills"
    | "timed-out"
    | "no-spell"
    | "stalled"
    | "obstructed"
    | "flee-needed"
    | "teleported"
    | "died"
    | "aborted";
  lastTargetGuid: number | null;
  /** Present when `style === "missile"` and finite ammo deltas were observed across the encounter. */
  arrowsUsed?: number;
  /** Present when `reason === "flee-needed"` (`"overwhelmed"`, `"exhausted"`, or `"outleveled"`). */
  fleeReason?: CombatFleeReason;
  /** Rich diagnostic snapshot recorded when `reason === "stalled"`. */
  stallDetails?: {
    targetGuid: number;
    targetName: string;
    distanceM: number;
    deltaZ: number | null;
    combatMode: string;
    lastTargetHp: number | null;
    noProgressMs: number;
    /** Consecutive `ActionCancelled` `attack-done` events observed before early stall abort. */
    actionCancelledCount?: number;
    /** Last `WeenieError` name reported by `attack-done` when aborted on combat feedback errors. */
    lastAttackError?: string;
    /** Survival reflex actions executed since the last real kill or target HP drop. */
    reflexInterrupts?: number;
    /** Target switches recorded since the last kill or target HP drop (non-zero indicates thrashing/ping-pong). */
    targetSwitchesSinceProgress?: number;
    /** Configured maximum engagement range (m) for this combat session. */
    maxRangeM?: number;
    /** `You dont have enough mana to cast.` rejections observed before stalling. */
    outOfManaCount?: number;
    /** Current mana when the stall fired. */
    mana?: number;
    /** Maximum mana when the stall fired. */
    manaMax?: number;
  };
}

/** Reason combat exited with `reason: "flee-needed"`. */
export type CombatFleeReason = "overwhelmed" | "exhausted" | "outleveled";

/** Default active attacker threshold that triggers a disengage/flee when HP drops below `OVERWHELMED_HP_THRESHOLD`. */
export const DEFAULT_FLEE_ATTACKER_THRESHOLD = 5;
/** Health fraction below which `maxActiveAttackers` triggers an `"overwhelmed"` disengage. */
export const OVERWHELMED_HP_THRESHOLD = 0.6;
/**
 * Conservative level gap above `selfLevel` that triggers an `"outleveled"` disengage when a
 * target's level is known from appraisal (avoids false bails on normal buffed quests like Lv 52 vs
 * Lv 80–100 Olthoi while catching extreme seasonal/event spawns like Lv 240).
 */
export const OUTLEVELED_LEVEL_GAP = 100;

/** Optional self/target level inputs for `shouldFleeCombat`'s `"outleveled"` check. */
export interface CombatLevelCheck {
  selfLevel?: number | null;
  targetLevel?: number | null;
}

function toPositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * Extract a creature's server-reported level from cached/appraised `EntityDetail`, checking
 * `inspection.level`, raw `properties.ints.Level`, and `creatureProfile.level`.
 */
export function extractEntityLevel(
  detail: LiveApiSchemas["EntityDetail"] | null | undefined,
): number | null {
  if (!detail) return null;
  const fromInspection = toPositiveInt(detail.inspection?.level);
  if (fromInspection !== null) return fromInspection;
  const fromProps = toPositiveInt(detail.properties?.ints?.Level);
  if (fromProps !== null) return fromProps;
  const profile = detail.creatureProfile;
  if (profile && typeof profile === "object") {
    const fromProfile = toPositiveInt((profile as Record<string, unknown>).level);
    if (fromProfile !== null) return fromProfile;
  }
  return null;
}

/**
 * Pure disengage predicate deciding whether combat should flee to break aggro rather than
 * fighting to the death in a dogpile, stamina-starved kite, or extreme level-gap spawn.
 */
export function shouldFleeCombat(
  self: Pick<LiveApiSchemas["SelfView"], "health" | "healthMax" | "stamina" | "staminaMax">,
  activeAttackerCount: number,
  hasStaminaRecovery: boolean,
  maxActiveAttackers = DEFAULT_FLEE_ATTACKER_THRESHOLD,
  levelCheck?: CombatLevelCheck,
): CombatFleeReason | null {
  const selfLevel = toPositiveInt(levelCheck?.selfLevel);
  const targetLevel = toPositiveInt(levelCheck?.targetLevel);
  if (
    selfLevel !== null &&
    targetLevel !== null &&
    targetLevel >= selfLevel + OUTLEVELED_LEVEL_GAP
  ) {
    return "outleveled";
  }
  const hpFrac = self.healthMax > 0 ? self.health / self.healthMax : 1;
  const stamFrac = self.staminaMax > 0 ? self.stamina / self.staminaMax : 1;
  if (activeAttackerCount >= maxActiveAttackers && hpFrac < OVERWHELMED_HP_THRESHOLD) {
    return "overwhelmed";
  }
  // At 0 stamina, AC drops Melee/Missile Defense to 0 and prevents attacking — disengage before
  // running dry even if HP is still healthy, or earlier when pressured by multiple attackers.
  if (
    !hasStaminaRecovery &&
    ((activeAttackerCount >= 1 && stamFrac < 0.12) ||
      (activeAttackerCount >= 2 && stamFrac < 0.2 && hpFrac < 0.7))
  ) {
    return "exhausted";
  }
  return null;
}

const DIRECT_SPELL_FORM_RE = /\b(bolt|wave|streak)\b/i;
const ANY_OFFENSIVE_FORM_RE =
  /\b(arc|blast|bolt|wave|streak|nether|corrupting|destructive|blight|whirling|shock)\b/i;

/**
 * Minimum remaining target HP fraction after the opening nuke to justify casting Elemental
 * Vulnerability (if one nuke already stripped >=35% HP, direct nukes finish the mob faster).
 */
export const VULN_MIN_HP_FRACTION = 0.65;

/**
 * Return true when an already-probed target still has enough HP (`> VULN_MIN_HP_FRACTION`)
 * that casting Elemental Vulnerability will speed up the remaining kill.
 */
export function shouldCastVulnAfterOpeningHit(
  hasProbedTarget: boolean,
  healthFraction: number | null | undefined,
): boolean {
  if (!hasProbedTarget) {
    return false;
  }
  return (
    healthFraction !== null && healthFraction !== undefined && healthFraction > VULN_MIN_HP_FRACTION
  );
}

function selectVulnSpellForAttack(
  knownSpells: LiveApiSchemas["SpellDefinitionView"][],
  attackSpell: LiveApiSchemas["SpellDefinitionView"],
  skillLevels?: ReadonlyMap<string, number>,
): LiveApiSchemas["SpellDefinitionView"] | null {
  const kind = spellDamageKind(attackSpell);
  // Void/Nether spells do not benefit from Elemental Vulnerability.
  if (!kind || kind === "nether") return null;
  return pickBestSpell(
    knownSpells,
    vulnPatternForElement(kind),
    (s) => !s.isBeneficial && s.castingRoute === "selected-target",
    skillLevels,
  );
}

function pickHighestPowerSpellForKinds(
  targetedAttacks: readonly LiveApiSchemas["SpellDefinitionView"][],
  kinds: ReadonlySet<DamageElement | "nether">,
): LiveApiSchemas["SpellDefinitionView"] | null {
  let bestDirect: LiveApiSchemas["SpellDefinitionView"] | null = null;
  let bestAny: LiveApiSchemas["SpellDefinitionView"] | null = null;

  for (const spell of targetedAttacks) {
    const kind = spellDamageKind(spell);
    if (!kind || !kinds.has(kind)) continue;
    if (DIRECT_SPELL_FORM_RE.test(spell.name)) {
      if (!bestDirect || spell.power > bestDirect.power) {
        bestDirect = spell;
      }
    }
    if (ANY_OFFENSIVE_FORM_RE.test(spell.name) || kind === "nether") {
      if (!bestAny || spell.power > bestAny.power) {
        bestAny = spell;
      }
    }
  }
  return bestDirect ?? bestAny;
}

/**
 * Select the best castable offensive spell for `intel`:
 * - Walks `intel.magic.tiers` in order, picking the highest-power castable spell across each tied tier.
 * - Excludes intrinsic `intel.magic.immune` elements and runtime-excluded elements.
 * - Integrates Void (`nether`: `"weak" | "neutral" | "resist" | "immune"`).
 */
export function selectOffensiveSpell(
  knownSpells: LiveApiSchemas["SpellDefinitionView"][],
  skillLevels?: ReadonlyMap<string, number>,
  explicitName?: string,
  intel?: ResolvedCreatureIntel | null,
  excludeKinds?: ReadonlySet<DamageElement | "nether">,
): LiveApiSchemas["SpellDefinitionView"] | null {
  const isTargetedAttack = (s: LiveApiSchemas["SpellDefinitionView"]) =>
    !s.isBeneficial && s.castingRoute === "selected-target";

  if (explicitName) {
    const escaped = explicitName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exact = pickBestSpell(
      knownSpells,
      new RegExp(escaped, "i"),
      (s) => !s.isBeneficial,
      skillLevels,
    );
    if (exact) return exact;
  }

  const castable = (
    skillLevels ? filterSpellsBySkill(knownSpells, skillLevels) : knownSpells
  ).filter(isTargetedAttack);
  if (castable.length === 0) {
    return null;
  }

  const availableElements = new Set<DamageElement>();
  let hasVoidSpells = false;
  for (const spell of castable) {
    const kind = spellDamageKind(spell);
    if (kind === "nether") hasVoidSpells = true;
    else if (kind) availableElements.add(kind);
  }

  const excludedElements = new Set<DamageElement>();
  for (const k of excludeKinds ?? []) {
    if (k !== "nether") excludedElements.add(k);
  }

  const netherUsable = hasVoidSpells && !excludeKinds?.has("nether") && intel?.nether !== "immune";
  const voidSkill = skillLevels?.get("voidmagic") ?? 0;
  const warSkill = skillLevels?.get("warmagic") ?? 0;
  const prefersVoidPrimary = netherUsable && (availableElements.size === 0 || voidSkill > warSkill);

  // 1. Prioritize Void when target is explicitly Nether-weak, or when Void is primary & neutral.
  if (
    netherUsable &&
    (intel?.nether === "weak" || (prefersVoidPrimary && intel?.nether !== "resist"))
  ) {
    const voidSpell = pickHighestPowerSpellForKinds(castable, new Set(["nether"]));
    if (voidSpell) return voidSpell;
  }

  // 2. Walk structured weakness tiers; elements in the same tier deal within ~10%, so pick highest power.
  if (intel) {
    const rankedTiers = rankElementsByProfile(intel.magic, availableElements, excludedElements);
    for (const tier of rankedTiers) {
      const picked = pickHighestPowerSpellForKinds(castable, new Set(tier));
      if (picked) return picked;
    }
  }

  // 3. Try Void if usable (including against elemental-immune targets or when no intel exists).
  if (netherUsable) {
    const voidSpell = pickHighestPowerSpellForKinds(castable, new Set(["nether"]));
    if (voidSpell) return voidSpell;
  }

  // 4. Fallback order across any non-immune, non-excluded canonical element.
  for (const el of FALLBACK_ELEMENT_ORDER) {
    if (intel?.magic.immune.has(el) || excludedElements.has(el)) continue;
    const picked = pickHighestPowerSpellForKinds(castable, new Set([el]));
    if (picked) return picked;
  }

  // 5. Last resort: any non-immune, damage-bearing targeted attack spell (never Life/Void debuffs).
  const nonImmune = castable.filter((s) => {
    const kind = spellDamageKind(s);
    if (!kind) return false;
    if (kind === "nether") return intel?.nether !== "immune" && !excludeKinds?.has("nether");
    return !intel?.magic.immune.has(kind) && !excludedElements.has(kind);
  });
  return pickBestSpell(nonImmune, ANY_OFFENSIVE_FORM_RE) ?? pickBestSpell(nonImmune, /.+/);
}

// ---------------------------------------------------------------------------
// Dynamic combat positioning (concurrent kite, orbit, pull, and LoS cover)
// ---------------------------------------------------------------------------

/** Resolve the active concrete movement tactic (`stand` | `kite` | `pull`) for the current encounter. */
export function resolveCombatTactic(
  style: CombatStyle,
  requested: CombatTactic,
  nearbyHostileCount: number,
  hasIndoorAnchor: boolean,
): "stand" | "kite" | "pull" {
  if (requested !== "auto") return requested;
  if (style === "melee") return "stand";
  if (hasIndoorAnchor && nearbyHostileCount >= 4) return "pull";
  return "kite";
}

function matchHostileKeyByName(
  sortedHostiles: readonly Pick<LiveApiSchemas["EntitySummary"], "wcid" | "name">[],
  message: string,
  mode: "prefix" | "exact-or-includes",
): string | null {
  const lowerMsg = message.trim().toLowerCase();
  if (mode === "exact-or-includes") {
    const exact = sortedHostiles.find((h) => h.name.toLowerCase() === lowerMsg);
    if (exact) return targetIneffectiveKey(exact);
    const contained = sortedHostiles.find((h) => lowerMsg.includes(h.name.toLowerCase()));
    return contained ? targetIneffectiveKey(contained) : null;
  }
  for (const h of sortedHostiles) {
    const lowerName = h.name.toLowerCase();
    if (lowerMsg.startsWith(`${lowerName} `) || lowerMsg.startsWith(`${lowerName}'s `)) {
      return targetIneffectiveKey(h);
    }
  }
  return null;
}

/**
 * Pure reducer over `combat-feedback` envelopes that identifies incoming caster threats
 * (`spell-resisted` with `selfResisted: true`, or incoming `spell-damage` targeting `"you"`).
 */
export function recordObservedCasterThreat(
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  sinceTs: number,
  aliveHostiles: readonly Pick<LiveApiSchemas["EntitySummary"], "wcid" | "name">[],
  lastIncomingSpellAt: number,
): { matchedCasterKeys: string[]; lastIncomingSpellAt: number } {
  const sortedHostiles = [...aliveHostiles].sort((a, b) => b.name.length - a.name.length);
  const matchedCasterKeys: string[] = [];
  let nextLastIncomingSpellAt = lastIncomingSpellAt;

  for (const env of events) {
    if (env.timestampMs < sinceTs || env.event.kind !== "combat-feedback") continue;
    const detail = env.event.detail;
    if (detail.kind === "spell-resisted" && detail.selfResisted) {
      nextLastIncomingSpellAt = Math.max(nextLastIncomingSpellAt, env.timestampMs);
      const resistMatch = SPELL_RESIST_CASTER_RE.exec(detail.message);
      const key =
        (resistMatch?.[1] &&
          matchHostileKeyByName(sortedHostiles, resistMatch[1], "exact-or-includes")) ||
        matchHostileKeyByName(sortedHostiles, detail.message, "exact-or-includes");
      if (key) matchedCasterKeys.push(key);
      continue;
    }
    if (detail.kind === "spell-damage") {
      // Reuse ACE-verified chat classifier so own critical/overpower spell hits ("Critical hit! You...")
      // are never misclassified as incoming hostile casts.
      if (classifyCombatChatMessage("magic", detail.message)?.kind !== "spell-hit-in") {
        continue;
      }
      nextLastIncomingSpellAt = Math.max(nextLastIncomingSpellAt, env.timestampMs);
      const key = matchHostileKeyByName(sortedHostiles, detail.message, "prefix");
      if (key) matchedCasterKeys.push(key);
    }
  }

  return { matchedCasterKeys, lastIncomingSpellAt: nextLastIncomingSpellAt };
}

/**
 * Pure reducer over `chat` envelopes counting `"Your missile attack hit the environment."`
 * system messages since `sinceTs`. Returns the updated streak count.
 */
export function countMissileEnvironmentHits(
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  sinceTs: number,
  streak: number,
): number {
  let next = streak;
  for (const env of events) {
    if (env.timestampMs < sinceTs || env.event.kind !== "chat") continue;
    if (env.event.channel === "system" && MISSILE_ENV_HIT_RE.test(env.event.message)) {
      next++;
    }
  }
  return next;
}

/**
 * Pure reducer over `chat` envelopes returning the latest timestamp of a
 * `"You are out of ammunition!"` system notice at or after `sinceTs`, or `null`.
 */
export function findLatestOutOfAmmoTs(
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  sinceTs: number,
): number | null {
  let latest: number | null = null;
  for (const env of events) {
    if (env.timestampMs < sinceTs || env.event.kind !== "chat") continue;
    if (env.event.channel === "system" && OUT_OF_AMMO_RE.test(env.event.message)) {
      latest = latest === null ? env.timestampMs : Math.max(latest, env.timestampMs);
    }
  }
  return latest;
}

/**
 * Pure reducer over `errors`/`chat` envelopes returning the latest timestamp of a
 * `"You don't have all the components."` notice at or after `sinceTs`, or `null`.
 */
export function findLatestMissingComponentsTs(
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  sinceTs: number,
): number | null {
  let latest: number | null = null;
  for (const env of events) {
    if (env.timestampMs < sinceTs) continue;
    if (
      (env.event.kind === "error-notice" && MISSING_COMPONENTS_RE.test(env.event.message)) ||
      (env.event.kind === "chat" &&
        env.event.channel === "system" &&
        MISSING_COMPONENTS_RE.test(env.event.message))
    ) {
      latest = latest === null ? env.timestampMs : Math.max(latest, env.timestampMs);
    }
  }
  return latest;
}

/**
 * Pure reducer over `errors`/`chat` envelopes counting new `"You dont have enough mana to cast."`
 * notices strictly after `afterTs`.
 */
export function countOutOfManaEvents(
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  afterTs: number,
): { count: number; latestTs: number } {
  let count = 0;
  let latestTs = afterTs;
  for (const env of events) {
    if (env.timestampMs <= afterTs) continue;
    if (
      (env.event.kind === "error-notice" && OUT_OF_MANA_RE.test(env.event.message)) ||
      (env.event.kind === "chat" &&
        env.event.channel === "magic" &&
        OUT_OF_MANA_RE.test(env.event.message))
    ) {
      count += 1;
      latestTs = Math.max(latestTs, env.timestampMs);
    }
  }
  return { count, latestTs };
}

/** Per-session tracker pairing targeted spell casts and component burns against outgoing outcomes. */
export interface MagicOutcomeWatchState {
  lastTargetedCastAt: number | null;
  pendingCasts: number[];
  zeroOutcomeStreak: number;
  /** Last resolution timestamps by outcome kind so paired `chat` + `combat-feedback` events never double-shift `pendingCasts`. */
  lastResolvedAt?: Partial<Record<"hit" | "resist" | "fizzle", number>>;
}

/** Return payload from `updateMagicOutcomeWatch`, distinguishing resolved casts from outgoing resists. */
export interface MagicOutcomeWatchResult {
  didResolve: boolean;
  /** Target names extracted from outgoing resist events in this batch (chat or combat-feedback). */
  resistedTargetNames: string[];
  /** True when an outgoing `spell-resisted` combat-feedback event lacked a parseable target name. */
  hasUnnamedResist: boolean;
}

/**
 * Pure reducer updating `MagicOutcomeWatchState` from live combat/chat/error/magic events.
 * Detects consecutive silent zero-outcome offensive casts even when a summoned pet is chipping
 * target HP and resetting the generic HP-progress watchdog.
 */
export function updateMagicOutcomeWatch(
  watch: MagicOutcomeWatchState,
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  selfGuid: number,
  sinceTs: number,
  nowMs: number,
): MagicOutcomeWatchResult {
  let didResolve = false;
  const resistedTargetNames: string[] = [];
  let hasUnnamedResist = false;
  if (!watch.lastResolvedAt) {
    watch.lastResolvedAt = {};
  }
  const lastResolvedAt = watch.lastResolvedAt;
  const resolveCast = (kind: "hit" | "resist" | "fizzle" | "kill", ts: number): void => {
    if (kind !== "kill") {
      const prev = lastResolvedAt[kind];
      if (prev !== undefined && Math.abs(ts - prev) <= COMBAT_OUTCOME_DEDUPE_MS) {
        return;
      }
      lastResolvedAt[kind] = ts;
    }
    if (watch.pendingCasts.length > 0) {
      watch.pendingCasts.shift();
    }
    watch.zeroOutcomeStreak = 0;
    didResolve = true;
  };

  for (const env of events) {
    if (env.timestampMs < sinceTs) continue;
    const ev = env.event;
    if (ev.kind === "spell-cast-target-updated") {
      if (ev.target != null && ev.target >>> 0 !== selfGuid >>> 0) {
        watch.lastTargetedCastAt = env.timestampMs;
      }
      continue;
    }
    if (ev.kind === "chat") {
      const outcome = classifyCombatChatMessage(ev.channel, ev.message);
      if (!outcome) continue;
      if (outcome.kind === "components-consumed") {
        if (
          watch.lastTargetedCastAt !== null &&
          env.timestampMs - watch.lastTargetedCastAt <= TARGETED_CAST_MATCH_WINDOW_MS
        ) {
          watch.pendingCasts.push(env.timestampMs);
          watch.lastTargetedCastAt = null;
        }
      } else if (outcome.kind === "resist-out") {
        resistedTargetNames.push(outcome.targetName);
        resolveCast("resist", env.timestampMs);
      } else if (outcome.kind === "spell-hit-out") {
        resolveCast("hit", env.timestampMs);
      } else if (outcome.kind === "fizzle") {
        resolveCast("fizzle", env.timestampMs);
      }
      continue;
    }
    if (ev.kind === "error-notice") {
      if (isSpellFizzleErrorNotice(ev.weenieError, ev.message)) {
        resolveCast("fizzle", env.timestampMs);
      }
      continue;
    }
    if (ev.kind === "combat-feedback") {
      const d = ev.detail;
      if (d.kind === "killer-notification") {
        resolveCast("kill", env.timestampMs);
      } else if (d.kind === "spell-resisted" && !d.selfResisted) {
        const classified = classifyCombatChatMessage("magic", d.message);
        if (classified?.kind === "resist-out") {
          resistedTargetNames.push(classified.targetName);
        } else {
          hasUnnamedResist = true;
        }
        resolveCast("resist", env.timestampMs);
      } else if (d.kind === "spell-damage") {
        const classified = classifyCombatChatMessage("magic", d.message);
        if (classified?.kind === "spell-hit-out") {
          resolveCast("hit", env.timestampMs);
        }
      }
    }
  }

  while (watch.pendingCasts.length > 0) {
    const head = watch.pendingCasts[0];
    if (head === undefined || nowMs - head < ZERO_OUTCOME_CAST_WINDOW_MS) break;
    watch.pendingCasts.shift();
    watch.zeroOutcomeStreak += 1;
  }

  return { didResolve, resistedTargetNames, hasUnnamedResist };
}

/**
 * Pure reducer detecting local-player death from `combat-feedback` envelopes (`victim-notification`
 * or `player-killed` targeting `selfGuid`) so combat exits immediately during AC's ~2s death
 * animation instead of consuming another healing potion or reporting a missing target.
 */
export function hasSelfDeathEvent(
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  sinceTs: number,
  selfGuid: number,
): boolean {
  const selfU32 = toUint32(selfGuid);
  for (const env of events) {
    if (env.timestampMs < sinceTs || env.event.kind !== "combat-feedback") continue;
    const d = env.event.detail;
    if (d.kind === "victim-notification") return true;
    if (d.kind === "player-killed" && toUint32(d.victimId) === selfU32) return true;
  }
  return false;
}

/**
 * Pure reducer over `chat` envelopes returning the latest timestamp of an async
 * `"Couldn't spawn"` summon failure notice at or after `sinceTs`, or `null`.
 */
export function findLatestSummonFailTs(
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  sinceTs: number,
): number | null {
  let latest: number | null = null;
  for (const env of events) {
    if (env.timestampMs < sinceTs || env.event.kind !== "chat") continue;
    if (env.event.channel === "system" && SUMMON_TRANSIENT_FAIL_RE.test(env.event.message)) {
      latest = latest === null ? env.timestampMs : Math.max(latest, env.timestampMs);
    }
  }
  return latest;
}

/**
 * Pure reducer over `chat` envelopes returning the latest async summoning rejection notice
 * (e.g. `"You must be a Primalist to use the Lightning Wisp Essence (50)"`) at or after `sinceTs`.
 */
export function findLatestSummonRejectEvent(
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  sinceTs: number,
  itemName?: string,
): { timestampMs: number; message: string } | null {
  let latest: { timestampMs: number; message: string } | null = null;
  for (const env of events) {
    if (env.timestampMs < sinceTs || env.event.kind !== "chat") continue;
    if (env.event.channel === "system" && isSummonRejectNotice(env.event.message, itemName)) {
      if (!latest || env.timestampMs >= latest.timestampMs) {
        latest = { timestampMs: env.timestampMs, message: env.event.message };
      }
    }
  }
  return latest;
}

/**
 * Pure reducer over `combat` envelopes tracking consecutive `evasion-attacker` misses against
 * `targetName` strictly after `afterTs` (resetting to `0` on `attacker-notification` hits).
 */
export function updateMissileMissStreak(
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  afterTs: number,
  targetName: string,
  currentStreak: number,
): { streak: number; latestTs: number } {
  const needle = targetName.toLowerCase();
  let streak = currentStreak;
  let latestTs = afterTs;
  for (const env of events) {
    if (env.timestampMs <= afterTs || env.event.kind !== "combat-feedback") continue;
    const detail = env.event.detail;
    if (detail.kind === "evasion-attacker") {
      if (detail.defenderName.toLowerCase() === needle) {
        streak++;
        latestTs = Math.max(latestTs, env.timestampMs);
      }
    } else if (detail.kind === "attacker-notification") {
      if (detail.defenderName.toLowerCase() === needle) {
        streak = 0;
        latestTs = Math.max(latestTs, env.timestampMs);
      }
    }
  }
  return { streak, latestTs };
}

/**
 * Decide whether a ranged combatant (`missile` or `magic`) should circle-strafe on the current tick.
 * Both styles only strafe when explicitly requested (`kite`) or when facing an observed caster /
 * recent incoming spell; pure melee packs hold position or back into indoor corners.
 */
export function shouldStrafeRangedTarget(
  style: CombatStyle,
  requestedTactic: CombatTactic,
  target: Pick<LiveApiSchemas["EntitySummary"], "wcid" | "name">,
  activeAttackers: readonly Pick<LiveApiSchemas["EntitySummary"], "wcid" | "name">[],
  observedCasterKeys: ReadonlySet<string>,
  lastIncomingSpellAt: number,
  now: number,
): boolean {
  if (requestedTactic === "kite") return true;
  if (requestedTactic === "stand" || style === "melee") return false;
  if (lastIncomingSpellAt > 0 && now - lastIncomingSpellAt < CASTER_THREAT_MEMORY_MS) {
    return true;
  }
  if (observedCasterKeys.has(targetIneffectiveKey(target))) return true;
  return activeAttackers.some((a) => observedCasterKeys.has(targetIneffectiveKey(a)));
}

/** Issue a bounded, raycast-verified `move-to` step on noclip clients instead of blind `drive-pulse`. */
async function issueNoclipCombatStep(
  ctx: TaskContext,
  targetGuid: number | null,
  destination: LiveApiSchemas["WorldPosition"],
): Promise<boolean> {
  if (targetGuid !== null) {
    await ctx.client
      .command(
        {
          kind: "snap-facing",
          target: targetGuid,
          targetPosition: null,
          heading: null,
        },
        { until: "accepted" },
        ctx.signal,
      )
      .catch(() => {});
  }
  const res = await ctx.client
    .command(
      {
        kind: "steer",
        goal: {
          kind: "move-to",
          destination,
          arrivalDistance: 0.6,
          gait: "run",
          finalHeading: null,
        },
        maxDurationMs: 3_000,
        stuckTimeoutMs: 2_000,
      },
      { until: "accepted" },
      ctx.signal,
    )
    .catch(() => null);
  return Boolean(res?.accepted);
}

/** Issue a non-blocking path-checked combat `steer` (`until: "accepted"`) while keeping casts active. */
async function issueCombatSteer(
  ctx: TaskContext,
  destination: LiveApiSchemas["WorldPosition"],
  indoor: boolean,
): Promise<boolean> {
  if (ctx.profile.useDirectNoclipNav) {
    const res = await ctx.client
      .command(
        {
          kind: "steer",
          goal: {
            kind: "move-to",
            destination,
            arrivalDistance: indoor ? 1.5 : 2.0,
            gait: "run",
            finalHeading: null,
          },
          maxDurationMs: 6_000,
          stuckTimeoutMs: 1_800,
        },
        { until: "accepted" },
        ctx.signal,
      )
      .catch(() => null);
    return Boolean(res?.accepted);
  }

  const preview = await ctx.client
    .preview(
      {
        kind: "path",
        from: null,
        to: destination,
        arrivalRadius: indoor ? 1.5 : 2.0,
        allowWindowReach: false,
        corridorCellIds: null,
        avoidCellIds: null,
        avoidPositions: null,
        maxDropHeight: indoor ? 1.5 : 0.0,
        minSlopeNormalZ: indoor ? null : 0.72,
        includeDynamicDoors: true,
        avoidPortals: true,
      },
      ctx.signal,
    )
    .catch(() => null);

  if (indoor) {
    if (preview?.kind !== "path" || !preview.reachable || preview.waypoints.length === 0) {
      return false;
    }
    const res = await ctx.client
      .command(
        {
          kind: "steer",
          goal: makePathGoal(preview.waypoints, 0.75, 1.5, "run"),
          maxDurationMs: 6_000,
          stuckTimeoutMs: 1_800,
        },
        { until: "accepted" },
        ctx.signal,
      )
      .catch(() => null);
    return Boolean(res?.accepted);
  }

  const goal: LiveApiSchemas["LocalSteeringGoal"] =
    preview?.kind === "path" && preview.reachable && preview.waypoints.length > 0
      ? makePathGoal(preview.waypoints, 1.5, 2.0, "run")
      : {
          kind: "move-to",
          destination,
          arrivalDistance: 2.0,
          finalHeading: null,
          gait: "run",
        };
  const res = await ctx.client
    .command(
      { kind: "steer", goal, maxDurationMs: 6_000, stuckTimeoutMs: 1_800 },
      { until: "accepted" },
      ctx.signal,
    )
    .catch(() => null);
  return Boolean(res?.accepted);
}

interface CombatSessionConfig {
  readonly maxRange: number;
  readonly singleOnly: boolean;
  readonly defensiveOnly: boolean;
  readonly maxKills: number;
  readonly deadlineMs: number;
  readonly explicitGuid: number | null;
  readonly explicitName: string | null;
  readonly explicitSpell: string | undefined;
  readonly requestedTactic: CombatTactic;
  readonly survivalConfig: SurvivalConfig;
  readonly hudPrefix: string;
  readonly style: CombatStyle;
  knownSpells: LiveApiSchemas["SpellDefinitionView"][];
  readonly skillLevels: ReadonlyMap<string, number> | undefined;
  topology: LiveApiSchemas["WorldCellsView"] | null;
  readonly anchorPos: LiveApiSchemas["WorldPosition"] | null;
  readonly disableLoadoutSwap: boolean;
  readonly disableSummon: boolean;
  readonly noProgressTimeoutMs: number;
  readonly excludeGuids: ReadonlySet<number> | undefined;
  readonly selfLevel: number | null;
}

interface DamageProbe {
  guid: number;
  kind: DamageElement | "nether";
  healthFraction: number;
  zeroDamageStreak: number;
}

interface CornerBackState {
  cellId: number | null;
  count: number;
  lastAt: number;
  /** Set after a corner-back pulse or re-approach steer so melee re-issues `begin-combat`. */
  needsReengage: boolean;
}

interface CancelWatchState {
  /** Cursor for incremental `GET /v1/events?topics=combat` polling (`null` until lazily initialized). */
  seq: number | null;
  /** Only count `attack-done: ActionCancelled` events at or after this timestamp. */
  sinceTs: number;
  /** Consecutive `attack-done: ActionCancelled` events with zero swings commenced/landed/evaded. */
  streak: number;
  /** True once `h3d` emitted `outcome: "failed"` for `ActionCancelled` in the current streak. */
  failed: boolean;
  /** Last `WeenieError` string observed in the active cancellation streak. */
  lastError: string | null;
}

interface ProgressWatchdogState {
  lastProgressAt: number;
  lastRealProgressAt: number;
  reflexInterrupts: number;
  targetSwitchesSinceProgress: number;
  lastTargetEngagedAt: number;
  lastMeleeReengageAt: number;
  lastObservedTargetHp: { guid: number; hp: number } | null;
}

interface CombatSessionState {
  sessionStartMs: number;
  visitedCellIds: Set<number>;
  obstructedCooldowns: Map<number, number>;
  losMissStreaks: Map<number, number>;
  /** Consecutive rejected `cast-spell` commands per target (kept separate from raycast LoS misses). */
  castRejectStreaks: Map<number, number>;
  losReacquireCooldowns: Map<number, number>;
  lastLosMap: Map<number, boolean>;
  engagedGuids: Set<number>;
  /** Target GUIDs that have already received at least one opening nuke (for empirical vuln gating). */
  probedGuids: Set<number>;
  vulnedGuids: Set<number>;
  ineffectiveKindsByTarget: Map<string, Set<DamageElement | "nether">>;
  observedCasterKeys: Set<string>;
  lastIncomingSpellAt: number;
  missileEnvHitStreak: number;
  missileEnvHitTotal: number;
  missileEnvNudgeCooldownUntil: number;
  lastOutOfAmmoTs: number;
  outOfAmmoPending: boolean;
  lastMissingComponentsTs: number;
  lastOutOfManaTs: number;
  outOfManaCount: number;
  outOfManaBackoffUntil: number;
  magicOutcomeWatch: MagicOutcomeWatchState;
  /** Last finite total carried+equipped ammo snapshot for missile `arrowsUsed` deltas. */
  lastAmmoCount: number | null;
  /** Cumulative finite arrows expended across confirmed kills in this session. */
  totalArrowsUsed: number | null;
  lastSummonFailTs: number;
  lastSummonRejectTs: number;
  missileAccuracy: number;
  missileMissStreak: number;
  lastMissileAccuracyEventTs: number;
  intelByGuid: Map<number, ResolvedCreatureIntel | null>;
  targetLevelByGuid: Map<number, number | null>;
  creatureTypeCache: Map<number, number | null>;
  loadoutSession: LoadoutSwapSession;
  lastDamageProbe: DamageProbe | null;
  currentTargetGuid: number | null;
  currentTargetName: string | null;
  /** Tracks which target GUID most recently emitted an `Engaged` beat (initialized `null` so explicit `--target <guid>` still logs tick 1). */
  announcedTargetGuid: number | null;
  lastTargetGuid: number | null;
  kills: number;
  orbitSign: 1 | -1;
  lastOrbitFlipAt: number;
  lastSteerAt: number;
  /** True on noclip magic after issuing a combat `move-to` step until a spell cast fires, preventing strafe starvation. */
  magicSteerPendingCast: boolean;
  /** Timestamp of the most recent successful corner-escape `steer`, protected from `drive-pulse` clobbering. */
  lastEscapeSteerAt: number;
  /** Timestamp of the most recent zero-progress/airborne reposition nudge. */
  lastZeroProgressNudgeAt: number;
  /** Earliest timestamp to retry lazy indoor topology refresh after an empty/failed response. */
  topologyRetryAfterMs: number;
  cornerBack: CornerBackState;
  pullRetreating: boolean;
  /** Tracks elapsed time without closing distance during direct `steer(approach)` (e.g. target around a corner or across a pit/ledge). */
  approachStall: { guid: number; lastDist: number; lastProgressAt: number } | null;
  watchdog: ProgressWatchdogState;
  cancelWatch: CancelWatchState;
}

function resetCancelWatch(state: CombatSessionState, now: number): void {
  state.cancelWatch.sinceTs = now;
  state.cancelWatch.streak = 0;
  state.cancelWatch.failed = false;
  state.cancelWatch.lastError = null;
  state.missileEnvHitStreak = 0;
  state.missileEnvHitTotal = 0;
}

function recordCombatProgress(
  state: CombatSessionState,
  now: number,
  observedHp: { guid: number; hp: number } | null,
): void {
  state.watchdog.lastProgressAt = now;
  state.watchdog.lastRealProgressAt = now;
  state.watchdog.reflexInterrupts = 0;
  state.watchdog.targetSwitchesSinceProgress = 0;
  state.watchdog.lastMeleeReengageAt = 0;
  state.watchdog.lastObservedTargetHp = observedHp;
  resetCancelWatch(state, now);
}

/**
 * Advance the stall watchdog clock when an outgoing spell reached the current target and was
 * resisted (proving cast tile/LoS are valid). Capped at `lastRealProgressAt + noProgressTimeoutMs`
 * so a 100%-resist or magic-immune target still stalls at `2 * noProgressTimeoutMs`.
 */
function creditMagicResistProgress(
  state: CombatSessionState,
  nowMs: number,
  noProgressTimeoutMs: number,
): void {
  if (noProgressTimeoutMs <= 0) return;
  const maxLastProgressAt = state.watchdog.lastRealProgressAt + noProgressTimeoutMs;
  const next = Math.min(nowMs, maxLastProgressAt);
  if (next > state.watchdog.lastProgressAt) {
    state.watchdog.lastProgressAt = next;
  }
}

/**
 * Pure reducer over `GET /v1/events?topics=combat` envelopes tracking consecutive
 * `attack-done: ActionCancelled` failures since `sinceTs`. Any commenced, landed, or
 * evaded outgoing attack resets the streak so normal combat never false-triggers.
 */
export function reduceCombatActionCancelledStreak(
  events: readonly LiveApiSchemas["ApiEventEnvelope"][],
  sinceTs: number,
  streak: number,
  failed: boolean,
  lastError: string | null = null,
): { streak: number; failed: boolean; lastError: string | null; triggered: boolean } {
  let nextStreak = streak;
  let nextFailed = failed;
  let nextLastError = lastError;
  for (const env of events) {
    if (env.timestampMs < sinceTs) continue;
    if (env.event.kind !== "combat-feedback") continue;
    const detail = env.event.detail;
    if (
      detail.kind === "attack-commenced" ||
      detail.kind === "attacker-notification" ||
      detail.kind === "evasion-attacker"
    ) {
      nextStreak = 0;
      nextFailed = false;
      nextLastError = null;
      continue;
    }
    if (
      detail.kind === "attack-done" &&
      !detail.ok &&
      typeof detail.error === "string" &&
      /action\s*cancelled/i.test(detail.error)
    ) {
      nextStreak++;
      nextLastError = detail.error;
      if (detail.outcome === "failed") {
        nextFailed = true;
      }
    }
  }
  return {
    streak: nextStreak,
    failed: nextFailed,
    lastError: nextLastError,
    triggered:
      nextStreak >= ACTION_CANCELLED_STALL_COUNT ||
      (nextFailed && nextStreak >= ACTION_CANCELLED_FAILED_MIN_COUNT),
  };
}

/** Incrementally fetch `combat` feedback events without mutating streak state yet. */
async function fetchCombatFeedbackPage(
  ctx: TaskContext,
  state: CombatSessionState,
): Promise<LiveApiSchemas["ApiEventEnvelope"][] | null> {
  // Lazily advance to the live event head on first polled tick so pre-fight history is never replayed.
  if (state.cancelWatch.seq === null) {
    const info =
      typeof ctx.client.getInfo === "function"
        ? await ctx.client.getInfo(ctx.signal).catch(() => null)
        : null;
    if (info && typeof info.latestEventSeq === "number" && info.latestEventSeq > 0) {
      state.cancelWatch.seq = info.latestEventSeq;
      return null;
    }
    let cursor = 0;
    for (;;) {
      const page = await ctx.client
        .getEvents({ since: cursor, topics: "combat,chat,errors,magic", limit: 500 }, ctx.signal)
        .catch(() => null);
      if (!page) return null;
      const next = page.nextSeq;
      if (page.events.length < 500 || next === cursor) {
        cursor = next;
        break;
      }
      cursor = next;
    }
    state.cancelWatch.seq = cursor;
    return null;
  }
  const page = await ctx.client
    .getEvents(
      { since: state.cancelWatch.seq, topics: "combat,chat,errors,magic", limit: 100 },
      ctx.signal,
    )
    .catch(() => null);
  if (!page) return null;
  state.cancelWatch.seq = page.nextSeq;
  return page.events;
}

function targetIneffectiveKey(
  target: Pick<LiveApiSchemas["EntitySummary"], "wcid" | "name">,
): string {
  return target.wcid !== undefined && target.wcid !== null
    ? `wcid:${target.wcid >>> 0}`
    : target.name;
}

async function getTargetIntel(
  ctx: TaskContext,
  target: LiveApiSchemas["EntitySummary"],
  state: CombatSessionState,
): Promise<ResolvedCreatureIntel | null> {
  if (state.intelByGuid.has(target.guid)) {
    return state.intelByGuid.get(target.guid) ?? null;
  }
  const intelClient: Pick<typeof ctx.client, "appraiseEntityProperties"> = {
    appraiseEntityProperties: async (guid, signal, opts) => {
      const detail = await ctx.client.appraiseEntityProperties(guid, signal, opts);
      if (guid === target.guid && !state.targetLevelByGuid.has(guid)) {
        state.targetLevelByGuid.set(guid, extractEntityLevel(detail));
      }
      return detail;
    },
  };
  const intel = await resolveCreatureIntel(intelClient, target, {
    sessionCache: state.creatureTypeCache,
    state: ctx.state,
    signal: ctx.signal,
  }).catch(() => null);
  state.intelByGuid.set(target.guid, intel);
  return intel;
}

/**
 * Resolve and cache a target's level once per combat session so RNG-gated appraisals never spam
 * `request-appraisal` every tick. Checks cached `EntityDetail` first, then falls back to one
 * silent `request-appraisal` when the entity has not been appraised yet.
 */
async function resolveTargetLevel(
  ctx: TaskContext,
  target: Pick<LiveApiSchemas["EntitySummary"], "guid">,
  state: CombatSessionState,
): Promise<number | null> {
  if (state.targetLevelByGuid.has(target.guid)) {
    return state.targetLevelByGuid.get(target.guid) ?? null;
  }
  const cachedDetail = await ctx.client
    .getEntityDetail(target.guid, { properties: true }, ctx.signal)
    .catch(() => null);
  let level = extractEntityLevel(cachedDetail);
  const alreadyAppraised =
    cachedDetail?.inspection != null || cachedDetail?.properties?.ints?.CreatureType != null;
  if (
    level === null &&
    !alreadyAppraised &&
    typeof ctx.client.appraiseEntityProperties === "function"
  ) {
    const appraisedDetail = await ctx.client
      .appraiseEntityProperties(target.guid, ctx.signal)
      .catch(() => null);
    level = extractEntityLevel(appraisedDetail);
  }
  state.targetLevelByGuid.set(target.guid, level);
  return level;
}

function effectiveSurvivalConfig(
  base: SurvivalConfig,
  intel: ResolvedCreatureIntel | null,
): SurvivalConfig {
  if (!intel?.bypassesMagicDefense) {
    return base;
  }
  return {
    ...base,
    healThreshold: Math.max(base.healThreshold, HOLLOW_HEAL_THRESHOLD),
  };
}

function formatTargetTacticalBadges(
  style: CombatStyle,
  intel: ResolvedCreatureIntel | null,
): string {
  if (!intel) return "";
  const badges: string[] = [];
  const profile = style === "magic" ? intel.magic : intel.phys;
  const topTier = profile.tiers[0];
  if (topTier && topTier.length > 0) {
    badges.push(`Weak: ${topTier.join("/")}`);
  }
  if (intel.bypassesMagicDefense) badges.push("Hollow");
  if (intel.nonProjectileMagicImmune) badges.push("No-Debuff");
  if (style === "magic" && intel.nether !== "neutral") badges.push(`Nether:${intel.nether}`);
  return badges.length > 0 ? ` [${badges.join(" | ")}]` : "";
}

/** Return the non-negative finite ammo delta (`prev - cur`), or `undefined` if unknown or increased. */
export function computeAmmoDelta(prev: number | null, cur: number | null): number | undefined {
  if (prev === null || cur === null) return undefined;
  if (!Number.isFinite(prev) || !Number.isFinite(cur)) return undefined;
  const delta = prev - cur;
  return delta >= 0 && Number.isFinite(delta) ? delta : undefined;
}

/**
 * Count total carried ammo across player containers (excluding `openWorldContainer`) plus
 * currently equipped ammo slots (absent from container listings). Returns `null` when
 * inventory/equipment cannot be read or an equipped ammo stack lacks a finite `stackCount`,
 * preventing fabricated ammo deltas.
 */
export async function readCarriedAmmoCount(
  ctx: Pick<TaskContext, "client" | "signal">,
): Promise<number | null> {
  if (
    typeof ctx.client.getInventory !== "function" ||
    typeof ctx.client.getEquipment !== "function"
  ) {
    return null;
  }
  const [inventory, equipment] = await Promise.all([
    ctx.client.getInventory(ctx.signal).catch(() => null),
    ctx.client.getEquipment(ctx.signal).catch(() => null),
  ]);
  if (!inventory || !equipment) return null;

  const openWorld =
    inventory.openWorldContainer !== null && inventory.openWorldContainer !== undefined
      ? toUint32(inventory.openWorldContainer)
      : null;
  const seenGuids = new Set<number>();
  let total = 0;

  for (const container of inventory.containers) {
    if (openWorld !== null && toUint32(container.guid) === openWorld) continue;
    for (const item of container.items) {
      const guid = toUint32(item.guid);
      if (seenGuids.has(guid)) continue;
      const isAmmo =
        item.category.toLowerCase() === "ammo" || inferOwnedAmmoFromItem(item) !== null;
      if (!isAmmo) continue;
      seenGuids.add(guid);
      const count =
        typeof item.stackCount === "number" &&
        Number.isFinite(item.stackCount) &&
        item.stackCount >= 0
          ? item.stackCount
          : 1;
      total += count;
    }
  }

  for (const eq of equipment.items) {
    if (!eq.slots.some((s) => /ammo/i.test(s))) continue;
    const guid = toUint32(eq.guid);
    if (seenGuids.has(guid)) continue;
    seenGuids.add(guid);
    if (typeof ctx.client.getEntityDetail !== "function") return null;
    const detail = await ctx.client
      .getEntityDetail(eq.guid, undefined, ctx.signal)
      .catch(() => null);
    const count = detail?.stackCount;
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
      return null;
    }
    total += count;
  }

  return total;
}

/**
 * Confirm whether the previously engaged target died (vs merely walking past `maxRange`).
 * Returns `"single-done" | "max-kills"` when the kill quota has been reached.
 */
async function checkTargetKilled(
  ctx: TaskContext,
  entities: readonly LiveApiSchemas["EntitySummary"][],
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<"single-done" | "max-kills" | null> {
  const prevGuid = state.currentTargetGuid;
  if (prevGuid === null || !state.engagedGuids.has(prevGuid)) {
    return null;
  }
  const prev = entities.find((e) => e.guid === prevGuid);
  if (prev && !prev.isDead) {
    return null;
  }

  // If the target disappeared from the `maxRange` scan, distinguish death/despawn from kiting out of range.
  let detailPos: LiveApiSchemas["WorldPosition"] | null | undefined = null;
  if (!prev) {
    const detail = await ctx.client
      .getEntityDetail(prevGuid, undefined, ctx.signal)
      .catch(() => null);
    if (detail && !detail.isDead) {
      state.currentTargetGuid = null;
      state.pullRetreating = false;
      return null;
    }
    detailPos = detail?.position;
  }

  state.kills++;
  const killedPos = prev?.position ?? detailPos;
  if (killedPos && isIndoorLandblock(killedPos.landblockId)) {
    recordSafeIndoorCell(ctx.state, killedPos.landblockId);
  }
  const killedName = prev?.name ?? state.currentTargetName ?? formatHexId(prevGuid);
  let arrowsUsed: number | undefined;
  if (cfg.style === "missile") {
    const curAmmo = await readCarriedAmmoCount(ctx);
    arrowsUsed = computeAmmoDelta(state.lastAmmoCount, curAmmo);
    if (curAmmo !== null) {
      state.lastAmmoCount = curAmmo;
    }
    if (arrowsUsed !== undefined) {
      state.totalArrowsUsed = (state.totalArrowsUsed ?? 0) + arrowsUsed;
    }
  }
  ctx.beat?.("combat", `Cleared ${killedName} (kill #${state.kills})`, {
    targetGuid: formatHexId(prevGuid),
    targetName: killedName,
    target: killedName,
    kills: state.kills,
    ...(arrowsUsed !== undefined ? { arrowsUsed } : {}),
  });
  if (
    !cfg.singleOnly &&
    cfg.maxKills === Number.POSITIVE_INFINITY &&
    state.kills % UNLOOTED_CORPSE_WARN_KILLS === 0
  ) {
    ctx.beat?.(
      "combat",
      `${state.kills} kills accumulated without an unthreatened loot break — consider --count ${UNLOOTED_CORPSE_WARN_KILLS} or pulling back before corpses despawn`,
      { unlootedKills: state.kills },
    );
  }
  state.engagedGuids.delete(prevGuid);
  state.losMissStreaks.delete(prevGuid);
  state.castRejectStreaks.delete(prevGuid);
  state.losReacquireCooldowns.delete(prevGuid);
  state.currentTargetGuid = null;
  state.currentTargetName = null;
  state.pullRetreating = false;
  await ctx.client.command({ kind: "stop-combat" }, { until: "accepted" }, ctx.signal);
  if (cfg.singleOnly) return "single-done";
  if (state.kills >= cfg.maxKills) return "max-kills";
  return null;
}

/**
 * Approach an obstructed target (explicit target behind a door/corner, or outdoor target across
 * a hillside ridge) without swallowing pause/abort interrupts. Credits a death/despawn cleanly if
 * the target dies during approach (e.g. finished off by a summon pet).
 */
async function tryApproachObstructedTarget(
  ctx: TaskContext,
  primary: LiveApiSchemas["EntitySummary"],
  options: { arrivalDistance: number; ignoreHostileBlockers: boolean; allowPartialClose: boolean },
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<LiveApiSchemas["EntitySummary"] | null> {
  const beforeDist = primary.distanceToSelf ?? Number.POSITIVE_INFINITY;
  let nav = null;
  try {
    nav = await navigateToEntity(ctx, primary.guid, {
      arrivalDistance: options.arrivalDistance,
      maxSteps: 6,
      doorPolicy: "open-only",
      ignoreHostileBlockers: options.ignoreHostileBlockers,
      survivalConfig: cfg.survivalConfig,
    });
  } catch (err) {
    if (err instanceof PausedInterruptedError || ctx.signal.aborted) {
      throw err;
    }
  }
  const closedEnough =
    options.allowPartialClose &&
    nav?.finalDistance !== null &&
    nav?.finalDistance !== undefined &&
    beforeDist - nav.finalDistance >= 4;
  if (nav?.reached || closedEnough) {
    state.losMissStreaks.delete(primary.guid);
    return primary;
  }
  const detail = await ctx.client
    .getEntityDetail(primary.guid, undefined, ctx.signal)
    .catch(() => null);
  if (!detail || detail.isDead) {
    state.engagedGuids.add(primary.guid);
    state.currentTargetGuid = primary.guid;
    state.currentTargetName = primary.name;
    return null;
  }
  return null;
}

/** Return true when an already-engaged target should be kept sticky (low HP or close quarters). */
export function isStickyEngagedTarget(
  target: Pick<LiveApiSchemas["EntitySummary"], "healthFraction" | "distanceToSelf">,
): boolean {
  if (
    target.healthFraction !== null &&
    target.healthFraction !== undefined &&
    target.healthFraction <= LOW_HP_STICKY_FRACTION
  ) {
    return true;
  }
  return (
    target.distanceToSelf !== null &&
    target.distanceToSelf !== undefined &&
    target.distanceToSelf <= ENGAGED_STICKY_CLOSE_DIST_M
  );
}

/**
 * Attempt to re-acquire LoS on an already-engaged target before blacklisting it onto
 * `OBSTRUCTED_COOLDOWN_MS`. Close-range pillar/jamb clips get a quick lateral strafe nudge and
 * empirical LoS re-raycast; mid-range blocks fall back to `tryApproachObstructedTarget`.
 */
async function attemptReacquireEngagedLos(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  primary: LiveApiSchemas["EntitySummary"],
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<{ status: "reacquired" | "dead" | "failed" }> {
  const now = Date.now();
  const cooldownUntil = state.losReacquireCooldowns.get(primary.guid) ?? 0;
  if (!self.position || now < cooldownUntil) {
    return { status: "failed" };
  }
  state.losReacquireCooldowns.set(primary.guid, now + LOS_REACQUIRE_COOLDOWN_MS);
  const dist = primary.distanceToSelf ?? Number.POSITIVE_INFINITY;

  if (dist <= ENGAGED_STICKY_CLOSE_DIST_M && primary.position) {
    let stepped = false;
    if (ctx.profile.movement === "noclip") {
      if (!self.busy && !self.navigation) {
        const safeStep = await chooseSafeNoclipStrafeDestination(
          ctx,
          self.position,
          primary.position,
          state.orbitSign,
          { allowBackpedal: false, requireTargetLos: false },
        );
        state.orbitSign = safeStep.nextSign;
        if (safeStep.destination) {
          stepped = await issueNoclipCombatStep(ctx, primary.guid, safeStep.destination);
          if (stepped) {
            state.lastSteerAt = now;
            if (cfg.style === "magic") {
              state.magicSteerPendingCast = true;
            }
          }
        }
      }
    } else {
      const strafe = await chooseClearStrafeDirection(
        ctx,
        self.position,
        primary.position,
        state.orbitSign,
      );
      state.orbitSign = strafe.nextSign;
      if (strafe.lateral) {
        await ctx.client
          .command(
            {
              kind: "snap-facing",
              target: primary.guid,
              targetPosition: null,
              heading: null,
            },
            { until: "accepted" },
            ctx.signal,
          )
          .catch(() => {});
        await ctx.client
          .command(
            {
              kind: "drive-pulse",
              lateral: strafe.lateral,
              longitudinal: null,
              turning: null,
              durationMs: LOS_REACQUIRE_STRAFE_PULSE_MS,
              gait: "run",
            },
            { until: "accepted" },
            ctx.signal,
          )
          .catch(() => {});
        stepped = true;
      }
    }
    if (stepped) {
      await ctx.sleep(LOS_REACQUIRE_STRAFE_PULSE_MS + 30);
      const freshSelf = await ctx.client.getSelf(ctx.signal).catch(() => self);
      const recheck = await checkTargetsLineOfSight(ctx, [primary], freshSelf.position).catch(
        () => new Map<number, boolean>(),
      );
      if (recheck.get(primary.guid) === true) {
        state.losMissStreaks.delete(primary.guid);
        state.lastLosMap.set(primary.guid, true);
        return { status: "reacquired" };
      }
    }
  }

  const approached = await tryApproachObstructedTarget(
    ctx,
    primary,
    {
      arrivalDistance:
        cfg.style === "melee" ? MELEE_ARRIVAL_DIST_M : Math.min(4.5, Math.max(1.5, dist - 1.5)),
      ignoreHostileBlockers: true,
      allowPartialClose: true,
    },
    cfg,
    state,
  );
  if (approached) {
    return { status: "reacquired" };
  }
  // `tryApproachObstructedTarget` sets `engagedGuids` + `currentTargetGuid` when target died/despawned.
  const detail = await ctx.client
    .getEntityDetail(primary.guid, undefined, ctx.signal)
    .catch(() => null);
  if (!detail || detail.isDead) {
    return { status: "dead" };
  }
  return { status: "failed" };
}

/**
 * Return true when `target` is actively targeting/attacking self at close same-floor range
 * (`<= ENGAGED_STICKY_CLOSE_DIST_M`, `|dz| <= SAME_FLOOR_MAX_DZ`). Such targets must never be
 * bulk-blacklisted into `"No hostiles in range."` by a single clipped chest-height raycast.
 */
function isCloseRangeActiveAttacker(
  target: LiveApiSchemas["EntitySummary"],
  selfPosition: LiveApiSchemas["WorldPosition"] | null | undefined,
  recentAttackers: ReadonlySet<number>,
): boolean {
  const isAttacker = target.isTargetingSelf || recentAttackers.has(target.guid);
  if (!isAttacker) return false;
  if (
    target.distanceToSelf === null ||
    target.distanceToSelf === undefined ||
    target.distanceToSelf > ENGAGED_STICKY_CLOSE_DIST_M
  ) {
    return false;
  }
  if (selfPosition && target.position) {
    if (Math.abs(target.position.coords.z - selfPosition.coords.z) > SAME_FLOOR_MAX_DZ) {
      return false;
    }
  }
  return true;
}

/**
 * Pick the highest-priority target and verify ranged/magic chest-height LoS.
 * Newly acquired targets require clear LoS immediately (zero-tick tolerance) so we never cast into
 * floors/walls at mobs on other dungeon levels; already-engaged targets keep sticky retention
 * (longer tolerance when low-HP or close) and attempt LoS re-acquire before blacklisting.
 */
async function selectCombatTarget(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  selection: LiveApiSchemas["SelectionView"],
  entities: LiveApiSchemas["EntitySummary"][],
  recentAttackers: ReadonlySet<number>,
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<LiveApiSchemas["EntitySummary"] | null> {
  const explicitNameNeedle = cfg.explicitName?.toLowerCase() ?? null;
  const preferredGuid =
    state.currentTargetGuid ??
    cfg.explicitGuid ??
    (cfg.explicitName ? null : (selection.guid ?? null));
  const candidateEntities = explicitNameNeedle
    ? entities.filter((e) => e.name.toLowerCase().includes(explicitNameNeedle))
    : cfg.explicitGuid !== null
      ? entities.filter((e) => e.guid === cfg.explicitGuid)
      : entities;

  // Only expand acquisition range to PVS (90m) when chasing a single explicit GUID.
  // A name filter (`--target "Tusker Redeemer" --range 22`) must honor `cfg.maxRange` so pack
  // clearing never pulls distant mobs across the dungeon into a range/approach ping-pong loop.
  const isExplicitGuid = cfg.explicitGuid !== null;
  const ranked = rankHostileCandidates(candidateEntities, {
    selfGuid: self.guid,
    preferredGuid,
    preferredName: cfg.explicitName,
    maxDistance: isExplicitGuid
      ? Math.max(cfg.maxRange, EXPLICIT_TARGET_SCAN_RADIUS_M)
      : cfg.maxRange,
    obstructedCooldowns: state.obstructedCooldowns,
    ...(cfg.excludeGuids ? { excludeGuids: cfg.excludeGuids } : {}),
    defensiveOnly: cfg.defensiveOnly,
    recentAttackers,
  });

  let primary = ranked[0] ?? null;
  if (!primary) {
    return null;
  }

  // Never stay locked onto a far off-floor target (unless chasing one explicit GUID) while close
  // same-floor matching attackers are actively hitting us in melee range.
  if (
    !isExplicitGuid &&
    self.position &&
    primary.position &&
    (primary.distanceToSelf ?? 0) > ENGAGED_STICKY_CLOSE_DIST_M &&
    Math.abs(primary.position.coords.z - self.position.coords.z) > SAME_FLOOR_MAX_DZ
  ) {
    const closeAttacker = ranked.find((c) =>
      isCloseRangeActiveAttacker(c, self.position, recentAttackers),
    );
    if (closeAttacker) {
      state.currentTargetGuid = null;
      primary = closeAttacker;
    }
  }

  // Verify chest-height LoS (including closed doors) for all combat styles so we never waste
  // time steering into floors/walls/closed doors at mobs on other dungeon levels. For explicit
  // GUID targets behind a door/corner, navigate into range (opening doors) instead of dropping them.
  const batch = ranked.slice(0, 16);
  const losMap = await checkTargetsLineOfSight(ctx, batch, self.position);
  state.lastLosMap = losMap;
  if (losMap.get(primary.guid) !== false) {
    state.losMissStreaks.delete(primary.guid);
    return primary;
  }

  const isAlreadyEngaged = primary.guid === state.currentTargetGuid;
  if (
    !isAlreadyEngaged &&
    !isExplicitGuid &&
    isCloseRangeActiveAttacker(primary, self.position, recentAttackers)
  ) {
    // Engage close same-floor active attackers even if a single chest ray clipped (e.g. airborne
    // landing jitter or ramp lip); real wall blocks still rotate out via LoS/cast miss streaks.
    return primary;
  }
  const stickyEngaged = isAlreadyEngaged && isStickyEngagedTarget(primary);
  if (isAlreadyEngaged) {
    const missLimit =
      stickyEngaged || (isExplicitGuid && recentAttackers.has(primary.guid))
        ? LOW_HP_LOS_MISS_STREAK_LIMIT
        : ENGAGED_LOS_MISS_STREAK_LIMIT;
    const streak = (state.losMissStreaks.get(primary.guid) ?? 0) + 1;
    state.losMissStreaks.set(primary.guid, streak);
    if (streak < missLimit) {
      return primary;
    }
    // Attempt LoS re-acquire (lateral nudge / approach) on explicit, sticky, or actively-attacking
    // targets before blacklisting them onto OBSTRUCTED_COOLDOWN_MS.
    if (self.position && (isExplicitGuid || stickyEngaged || recentAttackers.has(primary.guid))) {
      const reacquire = await attemptReacquireEngagedLos(ctx, self, primary, cfg, state);
      if (reacquire.status === "reacquired") {
        return primary;
      }
      if (reacquire.status === "dead") {
        return null;
      }
    }
  }

  if (isExplicitGuid) {
    if (!isAlreadyEngaged) {
      const approached = await tryApproachObstructedTarget(
        ctx,
        primary,
        {
          arrivalDistance: cfg.style === "melee" ? MELEE_ARRIVAL_DIST_M : 4.5,
          ignoreHostileBlockers: true,
          allowPartialClose: true,
        },
        cfg,
        state,
      );
      if (approached) return approached;
      if (state.currentTargetGuid === primary.guid) {
        return null;
      }
    }
    state.losMissStreaks.delete(primary.guid);
    state.obstructedCooldowns.set(primary.guid, Date.now() + OBSTRUCTED_COOLDOWN_MS);
    state.currentTargetGuid = null;
    return null;
  }

  for (const candidate of batch) {
    if (candidate.guid === primary.guid) continue;
    if (losMap.get(candidate.guid) === true) {
      state.losMissStreaks.delete(candidate.guid);
      state.obstructedCooldowns.set(primary.guid, Date.now() + OBSTRUCTED_COOLDOWN_MS);
      if (isAlreadyEngaged) {
        state.currentTargetGuid = null;
      }
      return candidate;
    }
  }

  // If no candidate has clear chest-height LoS, still engage any close same-floor active attacker
  // (whose ray may have clipped on landing jitter or a ramp lip) before returning null.
  const closeFallback = batch.find(
    (candidate) =>
      candidate.guid !== primary.guid &&
      isCloseRangeActiveAttacker(candidate, self.position, recentAttackers),
  );
  if (closeFallback) {
    state.losMissStreaks.delete(closeFallback.guid);
    state.obstructedCooldowns.set(primary.guid, Date.now() + OBSTRUCTED_COOLDOWN_MS);
    if (isAlreadyEngaged) {
      state.currentTargetGuid = null;
    }
    return closeFallback;
  }

  // Outdoors on rolling hills, a terrain crest can block chest-height LoS to every in-range
  // target even though the pack is trivially reachable on foot. Indoors, an active attacker
  // hitting us around a doorway, pillar, or ramp lip can also fail chest-height LoS even though
  // it is reachable on foot (without engaging sealed unaggroed mobs on another floor).
  const isOutdoor = self.position ? !isIndoorLandblock(self.position.landblockId) : false;
  if (self.position && (isOutdoor || recentAttackers.has(primary.guid))) {
    const approached = await tryApproachObstructedTarget(
      ctx,
      primary,
      {
        arrivalDistance:
          cfg.style === "melee"
            ? MELEE_ARRIVAL_DIST_M
            : isOutdoor
              ? Math.min(18, Math.max(8, cfg.maxRange * 0.6))
              : 4.5,
        ignoreHostileBlockers: true,
        allowPartialClose: true,
      },
      cfg,
      state,
    );
    if (approached) return approached;
    if (state.currentTargetGuid === primary.guid && !isAlreadyEngaged) {
      return null;
    }
  }

  const cooldownUntil = Date.now() + OBSTRUCTED_COOLDOWN_MS;
  state.losMissStreaks.delete(primary.guid);
  state.obstructedCooldowns.set(primary.guid, cooldownUntil);
  if (isAlreadyEngaged) {
    state.currentTargetGuid = null;
  }
  for (const candidate of batch) {
    if (candidate.guid === primary.guid) continue;
    if (!isExplicitGuid && isCloseRangeActiveAttacker(candidate, self.position, recentAttackers)) {
      continue;
    }
    if (losMap.get(candidate.guid) === false) {
      state.obstructedCooldowns.set(candidate.guid, cooldownUntil);
    }
  }
  return null;
}

const MELEE_WALL_BACK_COOLDOWN_MS = 1_500;
const MELEE_WALL_BACK_PULSE_MS = 500;
const MAX_MELEE_WALL_BACK_PULSES = 4;
/** Return true when `combatState` reports an in-flight attack/charge/readiness sequence. */
function isCombatSequenceActive(combatState: LiveApiSchemas["CombatView"] | null): boolean {
  return (
    combatState !== null &&
    combatState.state !== undefined &&
    combatState.state !== "idle" &&
    combatState.state !== "retiring"
  );
}

/** Run concurrent move-while-casting positioning (cover, pull retreat, circle-strafe, or curved orbit). */
async function stepCombatMovement(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  target: LiveApiSchemas["EntitySummary"],
  targetIntel: ResolvedCreatureIntel | null,
  aliveHostiles: readonly LiveApiSchemas["EntitySummary"][],
  activeAttackers: readonly LiveApiSchemas["EntitySummary"][],
  combatState: LiveApiSchemas["CombatView"] | null,
  tactic: "stand" | "kite" | "pull",
  shouldStrafe: boolean,
  forceEnvReposition: boolean,
  indoor: boolean,
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<boolean> {
  const now = Date.now();
  // Only timer-flip orbit outdoors; indoors, hold one continuous direction until the wall feeler bounces.
  if (!indoor && now - state.lastOrbitFlipAt >= ORBIT_FLIP_INTERVAL_MS) {
    state.orbitSign = state.orbitSign === 1 ? -1 : 1;
    state.lastOrbitFlipAt = now;
  }

  // Indoor corner-tanking for melee and non-strafing missile fights: raycast an 8-direction ring
  // to locate a TRUE corner (two orthogonal walls meeting with open room opposite — never mistaking
  // a flat wall for a corner). Back into the corner while facing straight out into the room so rear
  // flanks stay blocked. Skip while actively pulling back to an anchor cell, and require a live
  // non-active `combatState` so a transient `getCombat()` error never cancels an in-flight swing or
  // shot (`Action cancelled.`) or fights `steer(approach)` when closing on a pack.
  // Never back blindly into dungeon corners on noclip clients (no wall collision stops the pulse).
  const allowCornerBack =
    ctx.profile.movement !== "noclip" &&
    (cfg.style === "melee" || !shouldStrafe) &&
    !(tactic === "pull" && state.pullRetreating && cfg.anchorPos !== null);
  if (
    allowCornerBack &&
    indoor &&
    self.position &&
    activeAttackers.length >= 2 &&
    !self.busy &&
    combatState !== null &&
    !isCombatSequenceActive(combatState)
  ) {
    const selfPos = self.position;
    const cellId = toUint32(selfPos.landblockId);
    if (state.cornerBack.cellId !== cellId) {
      state.cornerBack.cellId = cellId;
      state.cornerBack.count = 0;
    }
    if (
      state.cornerBack.count < MAX_MELEE_WALL_BACK_PULSES &&
      now - state.cornerBack.lastAt >= MELEE_WALL_BACK_COOLDOWN_MS
    ) {
      const rayRes = await ctx.client
        .preview(
          {
            kind: "raycast",
            includeDynamicDoors: true,
            rays: buildCornerScanRays(selfPos),
          },
          ctx.signal,
        )
        .catch(() => null);
      if (rayRes?.kind === "raycast" && rayRes.results.length === CORNER_RAY_COUNT) {
        // Always advance cooldown even when no corner exists so open rooms don't spam 8-ray scans every tick.
        state.cornerBack.lastAt = now;
        const hitDistances = rayRes.results.map((r) =>
          r.hit && r.distance != null && !r.uncovered && !rayOriginPunchedOutOfCell(selfPos, r)
            ? r.distance
            : null,
        );
        const centroid = computeAttackerCentroid(selfPos, activeAttackers);
        const preferAwayAngleRad = centroid
          ? Math.atan2(self.position.coords.y - centroid.y, self.position.coords.x - centroid.x)
          : null;
        const corner = evaluateMeleeCornerRays(hitDistances, preferAwayAngleRad);
        if (corner?.pinned) {
          // Secure in a true corner: stop backing/raycasting in this cell and leave facing to
          // `begin-combat` so we never override target orientation or swing at empty air.
          state.cornerBack.count = MAX_MELEE_WALL_BACK_PULSES;
          return false;
        }
        if (corner) {
          const facePos: LiveApiSchemas["WorldPosition"] = {
            landblockId: self.position.landblockId,
            coords: {
              x: self.position.coords.x + Math.cos(corner.faceAngleRad) * 5.0,
              y: self.position.coords.y + Math.sin(corner.faceAngleRad) * 5.0,
              z: self.position.coords.z,
            },
            rotation: self.position.rotation,
          };
          await ctx.client
            .command(
              { kind: "snap-facing", target: null, targetPosition: facePos, heading: null },
              { until: "accepted" },
              ctx.signal,
            )
            .catch(() => {});
          await ctx.client
            .command(
              {
                kind: "drive-pulse",
                lateral: null,
                longitudinal: "backward",
                turning: null,
                durationMs: MELEE_WALL_BACK_PULSE_MS,
                gait: "run",
              },
              { until: "accepted" },
              ctx.signal,
            )
            .catch(() => {});
          state.cornerBack.count++;
          state.cornerBack.needsReengage = true;
        }
      }
    }
    return false;
  }

  if (tactic === "stand" || cfg.style === "melee" || !self.position || !target.position) {
    return false;
  }

  const hpFrac = self.healthMax > 0 ? self.health / self.healthMax : 1;
  const closestThreatDist = aliveHostiles.reduce(
    (min, h) => Math.min(min, h.distanceToSelf ?? 999),
    999,
  );
  const coverHpThreshold = targetIntel?.bypassesMagicDefense
    ? HOLLOW_COVER_HP_THRESHOLD
    : COVER_HP_THRESHOLD;
  const coverMinAttackers = targetIntel?.bypassesMagicDefense ? 1 : 2;
  const needsCover =
    indoor && hpFrac < coverHpThreshold && activeAttackers.length >= coverMinAttackers;
  const isIdleStanding = !self.navigation;
  const canInterruptActiveSteer = now - state.lastSteerAt >= KITE_INTERRUPT_COOLDOWN_MS;
  const shouldPullRetreat = tactic === "pull" && state.pullRetreating && cfg.anchorPos !== null;

  if (needsCover && (isIdleStanding || canInterruptActiveSteer) && cfg.topology) {
    const safeCandidates = collectIndoorSafeCandidates(
      cfg.topology,
      toUint32(self.position.landblockId),
      state.visitedCellIds,
      aliveHostiles,
    );
    if (safeCandidates.length > 0) {
      const coverPos = await findLoSCoverDestination(
        ctx,
        self.position,
        activeAttackers,
        safeCandidates,
      );
      if (coverPos && (await issueCombatSteer(ctx, coverPos, true))) {
        state.lastSteerAt = now;
        return true;
      }
    }
    return false;
  }

  if (shouldPullRetreat && cfg.anchorPos && (isIdleStanding || canInterruptActiveSteer)) {
    const anchorDist = worldDistance(self.position, cfg.anchorPos) ?? 0;
    if (anchorDist > 3.5) {
      if (await issueCombatSteer(ctx, cfg.anchorPos, indoor)) {
        state.lastSteerAt = now;
        return true;
      }
    } else {
      state.pullRetreating = false;
    }
    return false;
  }

  const inActiveEscape =
    !isIdleStanding && now - state.lastEscapeSteerAt < KITE_INTERRUPT_COOLDOWN_MS;
  if (
    shouldStrafe &&
    !inActiveEscape &&
    (cfg.style === "magic" || cfg.style === "missile") &&
    (forceEnvReposition || now - state.lastSteerAt >= RANGED_STRAFE_REFRESH_MS)
  ) {
    // Closed-loop circle-strafing: snap-facing + overlapping lateral/backpedal drive-pulse keeps
    // the nose pointed at the target while steering away from unaggroed adds and bounding drift.
    const activeAttackerGuids = new Set(activeAttackers.map((a) => a.guid));
    const unaggroedHostiles: LiveApiSchemas["WorldPosition"][] = [];
    for (const h of aliveHostiles) {
      if (h.guid === target.guid || activeAttackerGuids.has(h.guid) || !h.position) continue;
      unaggroedHostiles.push(h.position);
    }
    const avoidance = { unaggroedHostiles, anchorPos: cfg.anchorPos };

    if (ctx.profile.movement === "noclip") {
      // Do not launch a noclip `move-to` steer while a cast animation roots the character
      // in place or another steer is still running, or the steer stalls into a false `nav-stuck`
      // timeout. On magic, alternate step -> cast -> step so strafing never starves casts.
      const waitingForPostStepCast =
        cfg.style === "magic" &&
        !forceEnvReposition &&
        state.magicSteerPendingCast &&
        now >= state.outOfManaBackoffUntil;
      if ((cfg.style === "magic" && self.busy) || !isIdleStanding || waitingForPostStepCast) {
        return false;
      }
      const safeStep = await chooseSafeNoclipStrafeDestination(
        ctx,
        self.position,
        target.position,
        state.orbitSign,
        {
          allowBackpedal: closestThreatDist < 6.5 || forceEnvReposition,
          requireTargetLos: true,
          avoidance,
        },
      );
      state.orbitSign = safeStep.nextSign;
      if (safeStep.destination) {
        const moved = await issueNoclipCombatStep(ctx, target.guid, safeStep.destination);
        state.lastSteerAt = now;
        if (moved && cfg.style === "magic") {
          state.magicSteerPendingCast = true;
        }
        return moved;
      }
      if ((closestThreatDist < 6.5 || forceEnvReposition) && indoor) {
        const escapeDest = pickCornerEscapePoint(
          self.position,
          target.position,
          true,
          cfg.topology,
          state.visitedCellIds,
          aliveHostiles,
          state.orbitSign,
        );
        const escaped = Boolean(escapeDest && (await issueCombatSteer(ctx, escapeDest, true)));
        if (escaped) {
          state.lastEscapeSteerAt = now;
          if (cfg.style === "magic") {
            state.magicSteerPendingCast = true;
          }
        }
        state.lastSteerAt = now;
        return escaped;
      }
      state.lastSteerAt = now;
      return false;
    }

    const strafe = await chooseClearStrafeDirection(
      ctx,
      self.position,
      target.position,
      state.orbitSign,
      undefined,
      avoidance,
    );
    state.orbitSign = strafe.nextSign;
    const wantBackpedal =
      (closestThreatDist < 6.5 || (forceEnvReposition && !strafe.lateral)) && strafe.canBackpedal;
    if (strafe.lateral || wantBackpedal) {
      await ctx.client
        .command(
          {
            kind: "snap-facing",
            target: target.guid,
            targetPosition: null,
            heading: null,
          },
          { until: "accepted" },
          ctx.signal,
        )
        .catch(() => {});
      await ctx.client
        .command(
          {
            kind: "drive-pulse",
            lateral: strafe.lateral,
            longitudinal: wantBackpedal ? "backward" : null,
            turning: null,
            durationMs: RANGED_STRAFE_PULSE_MS,
            gait: "run",
          },
          { until: "accepted" },
          ctx.signal,
        )
        .catch(() => {});
      state.lastSteerAt = now;
      return true;
    } else if (closestThreatDist < 6.5 || forceEnvReposition) {
      if (isIdleStanding || canInterruptActiveSteer) {
        const escapeDest = pickCornerEscapePoint(
          self.position,
          target.position,
          indoor,
          cfg.topology,
          state.visitedCellIds,
          aliveHostiles,
          state.orbitSign,
        );
        const escaped = Boolean(escapeDest && (await issueCombatSteer(ctx, escapeDest, indoor)));
        if (escaped) {
          state.lastEscapeSteerAt = now;
        }
        // Advance lastSteerAt even when corner-escape fails so failed previews don't spam at 4 Hz.
        state.lastSteerAt = now;
        return escaped;
      }
      return false;
    } else {
      // Narrow corridor at safe distance with no lateral clearance: stand-cast/shoot cleanly
      // instead of spamming no-op snap-facing / drive-pulse in place.
      state.lastSteerAt = now;
      return false;
    }
  }
  return false;
}

/** Pick the offensive spell for `target`, rotating away from an element after 2 zero-damage casts. */
function resolveMagicSpell(
  target: LiveApiSchemas["EntitySummary"],
  targetIntel: ResolvedCreatureIntel | null,
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): LiveApiSchemas["SpellDefinitionView"] | null {
  const targetKey = targetIneffectiveKey(target);
  const excluded = state.ineffectiveKindsByTarget.get(targetKey);
  let chosen = selectOffensiveSpell(
    cfg.knownSpells,
    cfg.skillLevels,
    cfg.explicitSpell,
    targetIntel,
    excluded,
  );

  if (
    !chosen ||
    cfg.explicitSpell ||
    target.healthFraction === null ||
    target.healthFraction === undefined
  ) {
    return chosen;
  }

  const curKind = spellDamageKind(chosen);
  const probe = state.lastDamageProbe;
  if (curKind && probe?.guid === target.guid && probe.kind === curKind) {
    if (target.healthFraction >= probe.healthFraction - 0.005) {
      probe.zeroDamageStreak++;
      if (probe.zeroDamageStreak >= 2) {
        const candidateBad = new Set(state.ineffectiveKindsByTarget.get(targetKey));
        candidateBad.add(curKind);
        const alt = selectOffensiveSpell(
          cfg.knownSpells,
          cfg.skillLevels,
          cfg.explicitSpell,
          targetIntel,
          candidateBad,
        );
        if (alt) {
          state.ineffectiveKindsByTarget.set(targetKey, candidateBad);
          state.vulnedGuids.delete(target.guid);
          state.lastDamageProbe = null;
          chosen = alt;
        } else {
          // Never poison a WCID when we have no alternate damage kind (e.g. Void-only mage
          // eating two RNG resists in a row); doing so returns null every tick and thrashes
          // across every matching mob. Genuine stalls still escalate via `noProgressTimeoutMs`.
          probe.zeroDamageStreak = 0;
        }
      }
    } else {
      probe.healthFraction = target.healthFraction;
      probe.zeroDamageStreak = 0;
    }
  }
  return chosen;
}

/**
 * Issue a throttled `steer(approach)` when out of attack range and track closing progress by
 * elapsed wall-clock time (never raw tick count, which trips within ~1s before a steer accelerates).
 * For an explicit GUID target whose direct approach stalls, falls back to multi-cell pathing via
 * `tryApproachObstructedTarget` before suppressing it onto `obstructedCooldowns`.
 */
async function stepApproachTarget(
  ctx: TaskContext,
  target: LiveApiSchemas["EntitySummary"],
  dist: number,
  arrivalDistance: number,
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<"ok" | "stalled"> {
  const now = Date.now();
  const prev = state.approachStall;
  if (prev && prev.guid === target.guid && dist >= prev.lastDist - APPROACH_STALL_MIN_CLOSING_M) {
    if (now - prev.lastProgressAt >= APPROACH_STALL_TIMEOUT_MS) {
      state.approachStall = null;
      await ctx.client
        .command({ kind: "stop-movement" }, { until: "accepted" }, ctx.signal)
        .catch(() => {});
      state.currentTargetGuid = null;
      if (cfg.explicitGuid !== null && target.guid === cfg.explicitGuid) {
        const approached = await tryApproachObstructedTarget(
          ctx,
          target,
          {
            arrivalDistance,
            ignoreHostileBlockers: true,
            allowPartialClose: true,
          },
          cfg,
          state,
        );
        if (approached) {
          state.currentTargetGuid = target.guid;
          return "ok";
        }
        // `tryApproachObstructedTarget` restores `currentTargetGuid` when it detects death.
        if (state.currentTargetGuid === target.guid) {
          return "stalled";
        }
      }
      state.obstructedCooldowns.set(target.guid, now + OBSTRUCTED_COOLDOWN_MS);
      return "stalled";
    }
  } else {
    if (prev && prev.guid === target.guid && dist < prev.lastDist - APPROACH_STALL_MIN_CLOSING_M) {
      state.watchdog.lastProgressAt = now;
      state.watchdog.lastRealProgressAt = now;
    }
    state.approachStall = { guid: target.guid, lastDist: dist, lastProgressAt: now };
  }

  if (now - state.lastSteerAt >= PHYSICAL_STEER_THROTTLE_MS) {
    await ctx.client.command(
      {
        kind: "steer",
        goal: {
          kind: "approach",
          target: target.guid,
          arrivalDistance,
          gait: "run",
        },
        maxDurationMs: 4_000,
        stuckTimeoutMs: 2_000,
      },
      { until: "accepted" },
      ctx.signal,
    );
    state.lastSteerAt = now;
  }
  return "ok";
}

/** Dispatch a magic attack (closing if `> 24m`, probing with a direct nuke before optional Elemental Vulnerability). */
async function stepMagicAttack(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  target: LiveApiSchemas["EntitySummary"],
  targetIntel: ResolvedCreatureIntel | null,
  dist: number,
  tactic: "stand" | "kite" | "pull",
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<void> {
  const chosenSpell = resolveMagicSpell(target, targetIntel, cfg, state);
  if (!chosenSpell) {
    // Target is immune to every castable spell we know; rotate away instead of casting into immunity.
    state.obstructedCooldowns.set(target.guid, Date.now() + OBSTRUCTED_COOLDOWN_MS);
    state.currentTargetGuid = null;
    return;
  }

  if (dist > MAGIC_APPROACH_THRESHOLD_M) {
    await stepApproachTarget(ctx, target, dist, MAGIC_APPROACH_ARRIVAL_DIST_M, cfg, state);
    return;
  }
  state.approachStall = null;

  // On noclip clients, `cast-spell` roots the character in place; wait for any in-flight
  // combat `move-to` steer to finish so casting does not stall it into a false `nav-stuck`.
  if (ctx.profile.movement === "noclip" && self.navigation) {
    return;
  }

  await ctx.client.command(
    { kind: "set-selection", guid: target.guid },
    { until: "accepted" },
    ctx.signal,
  );
  if (
    !self.navigation &&
    (!self.position || !target.position || !isFacingTarget(self.position, target.position))
  ) {
    await ctx.client
      .command(
        { kind: "snap-facing", target: target.guid, targetPosition: null, heading: null },
        { until: "accepted" },
        ctx.signal,
      )
      .catch(() => {});
  }

  // Fire an opening nuke first; only cast Elemental Vulnerability on cast #2 if the target is
  // still tanky (>65% HP left) so low-level/1-2 shot mobs never waste a cast cycle on vuln.
  let castSpellToFire = chosenSpell;
  let isVulnCast = false;
  const hasProbedTarget = state.probedGuids.has(target.guid);
  const evaluatingVuln = hasProbedTarget && !state.vulnedGuids.has(target.guid);
  if (
    evaluatingVuln &&
    !targetIntel?.nonProjectileMagicImmune &&
    shouldCastVulnAfterOpeningHit(hasProbedTarget, target.healthFraction)
  ) {
    const vulnSpell = selectVulnSpellForAttack(cfg.knownSpells, chosenSpell, cfg.skillLevels);
    if (vulnSpell && self.mana >= vulnSpell.baseMana) {
      castSpellToFire = vulnSpell;
      isVulnCast = true;
    }
  }

  const castRes = await ctx.client.command(
    {
      kind: "cast-spell",
      spellId: castSpellToFire.id,
      aim: { kind: "normal", selection: target.guid },
    },
    { until: "accepted" },
    ctx.signal,
  );

  if (!castRes.accepted) {
    const missLimit = isStickyEngagedTarget(target)
      ? LOW_HP_LOS_MISS_STREAK_LIMIT
      : ENGAGED_LOS_MISS_STREAK_LIMIT;
    const streak = (state.castRejectStreaks.get(target.guid) ?? 0) + 1;
    state.castRejectStreaks.set(target.guid, streak);
    // Track cast rejections independently from raycast LoS misses so a single tick never
    // double-increments (nor does a clear raycast wipe genuine cast rejections). Leave explicit
    // GUID targets to `selectCombatTarget` obstruction handling instead of silently dropping them.
    if (streak >= missLimit && cfg.explicitGuid === null) {
      state.castRejectStreaks.delete(target.guid);
      state.magicSteerPendingCast = false;
      state.obstructedCooldowns.set(target.guid, Date.now() + OBSTRUCTED_COOLDOWN_MS);
      state.currentTargetGuid = null;
    }
    return;
  }
  state.castRejectStreaks.delete(target.guid);
  state.magicSteerPendingCast = false;

  if (!hasProbedTarget) {
    state.probedGuids.add(target.guid);
  } else if (evaluatingVuln) {
    state.vulnedGuids.add(target.guid);
  }

  if (tactic === "pull" && cfg.anchorPos && self.position) {
    if ((worldDistance(self.position, cfg.anchorPos) ?? 0) > 4.0) {
      state.pullRetreating = true;
    }
  }
  if (
    !isVulnCast &&
    !cfg.explicitSpell &&
    target.healthFraction !== null &&
    target.healthFraction !== undefined
  ) {
    const curKind = spellDamageKind(chosenSpell);
    const probe = state.lastDamageProbe;
    if (curKind && (!probe || probe.guid !== target.guid || probe.kind !== curKind)) {
      state.lastDamageProbe = {
        guid: target.guid,
        kind: curKind,
        healthFraction: target.healthFraction,
        zeroDamageStreak: 0,
      };
    }
  }
}

/** Dispatch a melee or missile attack (closing to attack range when needed). */
async function stepPhysicalAttack(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  target: LiveApiSchemas["EntitySummary"],
  dist: number,
  combatState: LiveApiSchemas["CombatView"] | null,
  cfg: CombatSessionConfig,
  state: CombatSessionState,
  forceReengage = false,
): Promise<void> {
  const arrivalDistance = cfg.style === "melee" ? MELEE_ARRIVAL_DIST_M : MISSILE_ARRIVAL_DIST_M;
  const approachThreshold =
    cfg.style === "melee" ? MELEE_APPROACH_THRESHOLD_M : MISSILE_APPROACH_THRESHOLD_M;
  if (dist > approachThreshold) {
    const approachStatus = await stepApproachTarget(ctx, target, dist, arrivalDistance, cfg, state);
    if (approachStatus === "stalled") {
      return;
    }
  } else {
    state.approachStall = null;
  }

  const alreadyEngagingTarget =
    !forceReengage && combatState?.target === target.guid && isCombatSequenceActive(combatState);
  const needsMissileFace =
    cfg.style === "missile" &&
    !self.navigation &&
    (!self.position || !target.position || !isFacingTarget(self.position, target.position));
  if (needsMissileFace) {
    await ctx.client
      .command(
        { kind: "snap-facing", target: target.guid, targetPosition: null, heading: null },
        { until: "accepted" },
        ctx.signal,
      )
      .catch(() => {});
  }
  if (alreadyEngagingTarget) {
    return;
  }

  const profile: LiveApiSchemas["AttackProfileSpec"] =
    cfg.style === "melee"
      ? { kind: "melee", height: "medium", power: 0.7 }
      : { kind: "missile", height: "medium", accuracy: state.missileAccuracy };

  await ctx.client.command(
    { kind: "begin-combat", target: target.guid, profile },
    { until: "accepted" },
    ctx.signal,
  );
}

/**
 * Reusable real-time combat loop supporting magic (elemental vuln + immunity rotation),
 * melee, and missile stances, with concurrent move-while-casting (`kite`, `pull`, LoS cover).
 */
export async function engageCombat(
  ctx: TaskContext,
  options: EngageCombatOptions = {},
): Promise<EngageCombatResult> {
  const [initialSelf, equipment, survivalResources, knownSpells, sheet, effectiveLoadout] =
    await Promise.all([
      ctx.client.getSelf(ctx.signal),
      ctx.client.getEquipment(ctx.signal),
      loadSurvivalResources(ctx),
      ctx.client.getSpells({ known: true, hasComponents: true }, ctx.signal).catch(() => []),
      ctx.client.getSelfSheet(ctx.signal).catch(() => null),
      resolveEffectiveCombatLoadout(ctx.client, ctx.state, ctx.signal, ctx.profile).catch(
        () => null,
      ),
    ]);

  const skillLevels = sheet ? extractSkillLevels(sheet) : undefined;
  let style = inferCombatStyle(initialSelf, equipment, options.explicitMode);
  if (style === "magic") {
    const hasOffensiveSpell =
      selectOffensiveSpell(knownSpells, skillLevels, options.explicitSpell) !== null;
    if (!hasOffensiveSpell) {
      // Fall back to equipped physical stance when an unenchanted wand or magic stance was active
      // implicitly; only abort with `no-spell` when the caller explicitly requested magic combat.
      if (options.explicitMode === "magic") {
        return { kills: 0, style, reason: "no-spell", lastTargetGuid: null };
      }
      const equipStyle = inferEquipmentCombatMode(equipment);
      style = equipStyle === "missile" ? "missile" : "melee";
    }
  }

  const indoorStart = initialSelf.position
    ? isIndoorLandblock(initialSelf.position.landblockId)
    : false;
  const topology = indoorStart
    ? await ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null)
    : null;

  const singleOnly = options.singleOnly === true;
  const cfg: CombatSessionConfig = {
    maxRange: options.maxRange ?? 30,
    singleOnly,
    defensiveOnly: options.defensiveOnly === true,
    maxKills: options.maxKills ?? (singleOnly ? 1 : Number.POSITIVE_INFINITY),
    deadlineMs:
      options.maxDurationMs !== undefined
        ? Date.now() + options.maxDurationMs
        : Number.POSITIVE_INFINITY,
    explicitGuid: options.targetGuid ?? null,
    explicitName: options.targetName ?? null,
    explicitSpell: options.explicitSpell,
    requestedTactic: options.tactic ?? "auto",
    survivalConfig: options.survivalConfig ?? DEFAULT_SURVIVAL_CONFIG,
    hudPrefix: options.hudPrefix ? `${options.hudPrefix} | ` : "",
    style,
    knownSpells,
    skillLevels,
    topology,
    anchorPos: initialSelf.position ?? null,
    disableLoadoutSwap: options.disableLoadoutSwap === true,
    disableSummon: options.disableSummon === true,
    noProgressTimeoutMs: options.noProgressTimeoutMs ?? DEFAULT_NO_PROGRESS_TIMEOUT_MS,
    excludeGuids: options.excludeGuids,
    selfLevel: toPositiveInt(sheet?.level?.level),
  };

  const sessionStartMs = Date.now();
  const state: CombatSessionState = {
    sessionStartMs,
    visitedCellIds: new Set<number>(
      initialSelf.position && indoorStart ? [toUint32(initialSelf.position.landblockId)] : [],
    ),
    obstructedCooldowns: new Map(),
    losMissStreaks: new Map(),
    castRejectStreaks: new Map(),
    losReacquireCooldowns: new Map(),
    lastLosMap: new Map(),
    engagedGuids: new Set(cfg.explicitGuid !== null ? [cfg.explicitGuid] : []),
    probedGuids: new Set(),
    vulnedGuids: new Set(),
    ineffectiveKindsByTarget: new Map(),
    observedCasterKeys: new Set(),
    lastIncomingSpellAt: 0,
    missileEnvHitStreak: 0,
    missileEnvHitTotal: 0,
    missileEnvNudgeCooldownUntil: 0,
    lastOutOfAmmoTs: 0,
    outOfAmmoPending: false,
    lastMissingComponentsTs: 0,
    lastOutOfManaTs: sessionStartMs - 1,
    outOfManaCount: 0,
    outOfManaBackoffUntil: 0,
    magicOutcomeWatch: {
      lastTargetedCastAt: null,
      pendingCasts: [],
      zeroOutcomeStreak: 0,
    },
    lastAmmoCount: style === "missile" ? await readCarriedAmmoCount(ctx) : null,
    totalArrowsUsed: null,
    lastSummonFailTs: 0,
    lastSummonRejectTs: 0,
    missileAccuracy: DEFAULT_MISSILE_ACCURACY,
    missileMissStreak: 0,
    lastMissileAccuracyEventTs: sessionStartMs,
    intelByGuid: new Map(),
    targetLevelByGuid: new Map(),
    creatureTypeCache: new Map(),
    loadoutSession: createLoadoutSwapSession(effectiveLoadout ?? ctx.state),
    lastDamageProbe: null,
    currentTargetGuid: cfg.explicitGuid,
    currentTargetName: cfg.explicitName,
    announcedTargetGuid: null,
    lastTargetGuid: cfg.explicitGuid,
    kills: 0,
    orbitSign: 1,
    lastOrbitFlipAt: sessionStartMs,
    lastSteerAt: 0,
    magicSteerPendingCast: false,
    lastEscapeSteerAt: 0,
    lastZeroProgressNudgeAt: 0,
    topologyRetryAfterMs:
      !indoorStart || (topology && topology.cells.length > 0)
        ? 0
        : sessionStartMs + TOPOLOGY_REFRESH_RETRY_MS,
    cornerBack: { cellId: null, count: 0, lastAt: 0, needsReengage: false },
    pullRetreating: false,
    approachStall: null,
    watchdog: {
      lastProgressAt: sessionStartMs,
      lastRealProgressAt: sessionStartMs,
      reflexInterrupts: 0,
      targetSwitchesSinceProgress: 0,
      lastTargetEngagedAt: sessionStartMs,
      lastMeleeReengageAt: 0,
      lastObservedTargetHp: null,
    },
    cancelWatch: {
      seq: null,
      sinceTs: sessionStartMs,
      streak: 0,
      failed: false,
      lastError: null,
    },
  };

  let exitReason: EngageCombatResult["reason"] = "cleared";
  let fleeReason: EngageCombatResult["fleeReason"];
  let stallDetails: EngageCombatResult["stallDetails"];
  let sceneSwapRetries = 0;
  const MAX_SCENE_SWAP_RETRIES = 4;
  const SCENE_SWAP_ERROR_RE =
    /absent from the collision scene|not currently resident|not currently in the world/i;
  const fleeOnOverwhelmed = options.fleeOnOverwhelmed === true;
  const maxActiveAttackers = options.maxActiveAttackers ?? DEFAULT_FLEE_ATTACKER_THRESHOLD;
  const velocityTracker = new VitalVelocityTracker();
  ctx.hud.setProgress([`${cfg.hudPrefix}Style: **${style}**`, "Scanning for hostiles..."]);

  const shiftTimersForPause = (pauseStartMs: number): void => {
    const pauseMs = Math.max(0, Date.now() - pauseStartMs);
    if (pauseMs > 0) {
      state.watchdog.lastProgressAt += pauseMs;
      state.watchdog.lastRealProgressAt += pauseMs;
      state.watchdog.lastTargetEngagedAt += pauseMs;
    }
    state.approachStall = null;
    state.magicOutcomeWatch.pendingCasts = [];
    state.magicOutcomeWatch.lastTargetedCastAt = null;
    velocityTracker.reset();
  };

  while (!ctx.signal.aborted) {
    const beforeCheckpointMs = Date.now();
    const cp = await ctx.checkpoint();
    if (cp.resumedFromPause) {
      shiftTimersForPause(beforeCheckpointMs);
    }
    if (Date.now() >= cfg.deadlineMs) {
      exitReason = "timed-out";
      break;
    }

    try {
      const watchMeleeFeedback = style === "melee" && cfg.noProgressTimeoutMs > 0;
      const pollCombatFeedback = watchMeleeFeedback || style === "missile" || style === "magic";
      const [self, selection, combatState, entities, feedbackEvents] = await Promise.all([
        ctx.client.getSelf(ctx.signal),
        ctx.client.getSelection(ctx.signal),
        ctx.client.getCombat(ctx.signal).catch(() => null),
        ctx.client.getEntities(
          {
            category: "monster",
            maxDistance: Math.max(
              cfg.maxRange,
              cfg.explicitGuid !== null ? EXPLICIT_TARGET_SCAN_RADIUS_M : ADD_AVOID_SCAN_RADIUS_M,
            ),
            limit: 100,
            includeFacts: true,
            worldOnly: true,
          },
          ctx.signal,
        ),
        pollCombatFeedback ? fetchCombatFeedbackPage(ctx, state) : Promise.resolve(null),
      ]);
      const recentAttackers = new Set(combatState?.recentAttackers ?? []);
      sceneSwapRetries = 0;
      if (
        self.health <= 0 ||
        (feedbackEvents !== null &&
          hasSelfDeathEvent(feedbackEvents, state.sessionStartMs, self.guid))
      ) {
        exitReason = "died";
        break;
      }
      const indoor = self.position ? isIndoorLandblock(self.position.landblockId) : false;
      if (self.position && indoor) {
        const curBlock = landblockBlock(self.position.landblockId);
        state.visitedCellIds.add(toUint32(self.position.landblockId));
        // Lazily load/refresh indoor cell topology when combat starts outdoors and moves into an
        // overworld cell-based building/tower (e.g. 0xDA740037 -> 0xDA740103) or crosses blocks.
        const topologyBlock =
          cfg.topology?.landblockId != null ? landblockBlock(cfg.topology.landblockId) : null;
        if (topologyBlock !== curBlock && Date.now() >= state.topologyRetryAfterMs) {
          if (topologyBlock !== null) {
            cfg.topology = null;
          }
          const refreshed = await ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null);
          if (
            refreshed &&
            refreshed.cells.length > 0 &&
            landblockBlock(refreshed.landblockId) === curBlock
          ) {
            cfg.topology = refreshed;
            state.topologyRetryAfterMs = 0;
          } else {
            state.topologyRetryAfterMs = Date.now() + TOPOLOGY_REFRESH_RETRY_MS;
          }
        }
      }

      const killsBefore = state.kills;
      const quotaDone = await checkTargetKilled(ctx, entities, cfg, state);
      if (state.kills > killsBefore) {
        recordCombatProgress(state, Date.now(), null);
      }
      if (quotaDone) {
        exitReason = quotaDone;
        break;
      }

      const target = await selectCombatTarget(
        ctx,
        self,
        selection,
        entities,
        recentAttackers,
        cfg,
        state,
      );
      if (!target) {
        const postQuota = await checkTargetKilled(ctx, [], cfg, state);
        if (postQuota) {
          exitReason = postQuota;
          break;
        }
        const explicitNameLower = cfg.explicitName?.toLowerCase() ?? null;
        const aliveExplicit =
          cfg.explicitGuid !== null || explicitNameLower !== null
            ? entities.find(
                (e) =>
                  !e.isDead &&
                  e.isHostile &&
                  e.container === null &&
                  e.wielder === null &&
                  ((cfg.explicitGuid !== null && e.guid === cfg.explicitGuid) ||
                    (cfg.explicitGuid === null &&
                      explicitNameLower !== null &&
                      recentAttackers.has(e.guid) &&
                      (e.distanceToSelf ?? Number.POSITIVE_INFINITY) <= cfg.maxRange &&
                      e.name.toLowerCase().includes(explicitNameLower))),
              )
            : undefined;
        if (aliveExplicit) {
          state.lastTargetGuid = aliveExplicit.guid;
          ctx.beat?.(
            "combat",
            `Explicit target ${aliveExplicit.name} (${formatHexId(aliveExplicit.guid)}) is still alive but obstructed/unreachable`,
            {
              targetGuid: formatHexId(aliveExplicit.guid),
              targetName: aliveExplicit.name,
              distanceM: aliveExplicit.distanceToSelf ?? null,
            },
          );
          exitReason = "obstructed";
          break;
        }
        exitReason = "cleared";
        break;
      }

      const isNewTarget = state.announcedTargetGuid !== target.guid;
      if (isNewTarget) {
        const now = Date.now();
        state.announcedTargetGuid = target.guid;
        state.watchdog.lastTargetEngagedAt = now;
        state.watchdog.lastMeleeReengageAt = 0;
        state.missileMissStreak = 0;
        state.missileAccuracy = DEFAULT_MISSILE_ACCURACY;
        state.magicSteerPendingCast = false;
        state.lastMissileAccuracyEventTs = now;
        resetCancelWatch(state, now);
        // Grant a fresh watchdog window when switching to a brand-new target so elapsed stall
        // time from a prior mob never immediately stalls the new one; ping-ponging back to an
        // already-engaged GUID intentionally keeps the running clock so thrash loops still escalate.
        if (!state.engagedGuids.has(target.guid)) {
          state.watchdog.lastProgressAt = now;
          state.watchdog.lastRealProgressAt = now;
          state.watchdog.reflexInterrupts = 0;
          state.watchdog.targetSwitchesSinceProgress = 0;
          state.outOfManaCount = 0;
          state.outOfManaBackoffUntil = 0;
          state.magicOutcomeWatch.zeroOutcomeStreak = 0;
          state.magicOutcomeWatch.pendingCasts = [];
          state.magicOutcomeWatch.lastTargetedCastAt = null;
        } else {
          state.watchdog.targetSwitchesSinceProgress += 1;
        }
      }
      state.currentTargetGuid = target.guid;
      state.currentTargetName = target.name;
      state.lastTargetGuid = target.guid;
      state.engagedGuids.add(target.guid);
      const dist = target.distanceToSelf ?? 0;

      // No-progress watchdog: reset timer whenever target HP drops, or escalate if stalled.
      const observedHp = target.healthFraction;
      if (observedHp !== null && observedHp !== undefined) {
        const prevObs = state.watchdog.lastObservedTargetHp;
        if (prevObs && prevObs.guid === target.guid && observedHp < prevObs.hp - 0.01) {
          recordCombatProgress(state, Date.now(), { guid: target.guid, hp: observedHp });
        } else if (!prevObs || prevObs.guid !== target.guid) {
          state.watchdog.lastObservedTargetHp = { guid: target.guid, hp: observedHp };
        }
      }
      let actionCancelledStall = false;
      if (watchMeleeFeedback && feedbackEvents && feedbackEvents.length > 0) {
        const reduced = reduceCombatActionCancelledStreak(
          feedbackEvents,
          state.cancelWatch.sinceTs,
          state.cancelWatch.streak,
          state.cancelWatch.failed,
          state.cancelWatch.lastError,
        );
        state.cancelWatch.streak = reduced.streak;
        state.cancelWatch.failed = reduced.failed;
        state.cancelWatch.lastError = reduced.lastError;
        actionCancelledStall = reduced.triggered;
      }
      if (style === "magic") {
        if (self.manaMax > 0 && self.mana / self.manaMax >= OUT_OF_MANA_MAX_FRAC) {
          state.outOfManaCount = 0;
        }
        const magicNowMs = Date.now();
        if (feedbackEvents && feedbackEvents.length > 0) {
          const oomRes = countOutOfManaEvents(feedbackEvents, state.lastOutOfManaTs);
          if (oomRes.count > 0) {
            state.lastOutOfManaTs = oomRes.latestTs;
            state.outOfManaCount += oomRes.count;
            state.outOfManaBackoffUntil = magicNowMs + OUT_OF_MANA_RETRY_BACKOFF_MS;
          }
        }
        const watchRes = updateMagicOutcomeWatch(
          state.magicOutcomeWatch,
          feedbackEvents ?? [],
          self.guid,
          state.sessionStartMs,
          magicNowMs,
        );
        if (watchRes.didResolve) {
          state.outOfManaCount = 0;
        }
        const targetNameLower = target.name.trim().toLowerCase();
        const currentTargetResisted =
          watchRes.hasUnnamedResist ||
          watchRes.resistedTargetNames.some((n) => n.trim().toLowerCase() === targetNameLower);
        if (currentTargetResisted) {
          creditMagicResistProgress(state, magicNowMs, cfg.noProgressTimeoutMs);
        }
      }
      const oomStall =
        style === "magic" &&
        cfg.noProgressTimeoutMs > 0 &&
        state.outOfManaCount >= OUT_OF_MANA_STALL_COUNT &&
        self.manaMax > 0 &&
        self.mana / self.manaMax < OUT_OF_MANA_MAX_FRAC;
      if (
        actionCancelledStall ||
        oomStall ||
        (cfg.noProgressTimeoutMs > 0 &&
          Date.now() - state.watchdog.lastProgressAt >= cfg.noProgressTimeoutMs)
      ) {
        const deltaZ =
          self.position && target.position
            ? Number((target.position.coords.z - self.position.coords.z).toFixed(2))
            : null;
        const noProgressMs = Date.now() - state.watchdog.lastProgressAt;
        const lastAttackError = state.cancelWatch.lastError ?? "ActionCancelled";
        const switches = state.watchdog.targetSwitchesSinceProgress;
        const oomCount = state.outOfManaCount;
        stallDetails = {
          targetGuid: target.guid,
          targetName: target.name,
          distanceM: Number(dist.toFixed(1)),
          deltaZ,
          combatMode: self.combatMode,
          lastTargetHp: target.healthFraction ?? null,
          noProgressMs,
          maxRangeM: cfg.maxRange,
          ...(switches > 0 ? { targetSwitchesSinceProgress: switches } : {}),
          ...(oomCount > 0
            ? {
                outOfManaCount: oomCount,
                mana: self.mana,
                manaMax: self.manaMax,
              }
            : {}),
          ...(actionCancelledStall
            ? {
                actionCancelledCount: state.cancelWatch.streak,
                lastAttackError,
              }
            : {}),
          ...(state.watchdog.reflexInterrupts > 0
            ? { reflexInterrupts: state.watchdog.reflexInterrupts }
            : {}),
        };
        const hpPctLabel =
          target.healthFraction !== null && target.healthFraction !== undefined
            ? Math.round(target.healthFraction * 100)
            : "?";
        const reflexSuffix =
          state.watchdog.reflexInterrupts > 0 ? `, reflex x${state.watchdog.reflexInterrupts}` : "";
        const switchSuffix = switches > 0 ? `, switches=${switches}` : "";
        const oomSuffix =
          oomCount > 0 ? `, OOM x${oomCount} (MP ${self.mana}/${self.manaMax})` : "";
        ctx.beat?.(
          "combat",
          actionCancelledStall
            ? `Combat stalled on ${target.name} (${formatHexId(target.guid)}): ${lastAttackError} x${state.cancelWatch.streak} (0 attacks landed) at ${stallDetails.distanceM}m (dz=${deltaZ ?? "?"}, mode=${self.combatMode}, hp=${hpPctLabel}%${reflexSuffix}${switchSuffix})`
            : `Combat stalled on ${target.name} (${formatHexId(target.guid)}) at ${stallDetails.distanceM}m/${cfg.maxRange}m (dz=${deltaZ ?? "?"}, mode=${self.combatMode}, hp=${hpPctLabel}%${reflexSuffix}${switchSuffix}${oomSuffix})`,
          stallDetails,
        );
        exitReason = "stalled";
        break;
      }

      const targetIntel = await getTargetIntel(ctx, target, state);

      const aliveHostiles = entities.filter(
        (e) => e.guid !== self.guid && e.isHostile && !e.isDead && e.position,
      );
      const threats = await assessNearbyThreats(ctx.client, self.position, aliveHostiles, {
        indoor,
        recentAttackers,
        existingLosMap: state.lastLosMap,
        signal: ctx.signal,
      });
      const activeAttackers = threats.immediateAttackers;
      if (feedbackEvents && feedbackEvents.length > 0) {
        const summonFailTs = findLatestSummonFailTs(feedbackEvents, state.sessionStartMs);
        if (summonFailTs !== null && summonFailTs > state.lastSummonFailTs) {
          state.lastSummonFailTs = summonFailTs;
          state.loadoutSession.summonBlockedPos = self.position ?? null;
          state.loadoutSession.nextSummonReadyAt = Date.now() + SUMMON_NO_ROOM_BACKOFF_MS;
          state.loadoutSession.lastSummonAttempt = null;
          ctx.beat?.(
            "combat",
            `Summon spawn failed (no room) — pausing retries for ${Math.round(SUMMON_NO_ROOM_BACKOFF_MS / 1_000)}s or until moved ${SUMMON_BLOCKED_MOVE_M}m`,
            {
              summonFailTs,
            },
          );
        }
        const attempt = state.loadoutSession.lastSummonAttempt;
        const rejectEv = findLatestSummonRejectEvent(
          feedbackEvents,
          state.sessionStartMs,
          attempt?.name,
        );
        if (
          rejectEv &&
          rejectEv.timestampMs > state.lastSummonRejectTs &&
          attempt &&
          rejectEv.timestampMs >= attempt.atMs - 1_000 &&
          rejectEv.timestampMs - attempt.atMs <= SUMMON_REJECT_WINDOW_MS
        ) {
          state.lastSummonRejectTs = rejectEv.timestampMs;
          state.loadoutSession.failedSummonGuids.add(attempt.guid >>> 0);
          state.loadoutSession.nextSummonReadyAt = 0;
          state.loadoutSession.lastSummonAttempt = null;
          ctx.beat?.("combat", `Rejected ${attempt.name}: ${rejectEv.message}`, {
            essence: attempt.name,
            guid: formatHexId(attempt.guid),
            message: rejectEv.message,
            async: true,
          });
        }
      }
      if (style !== "melee" && feedbackEvents && feedbackEvents.length > 0) {
        const threat = recordObservedCasterThreat(
          feedbackEvents,
          state.sessionStartMs,
          aliveHostiles,
          state.lastIncomingSpellAt,
        );
        for (const key of threat.matchedCasterKeys) {
          state.observedCasterKeys.add(key);
        }
        state.lastIncomingSpellAt = threat.lastIncomingSpellAt;
        if (style === "magic") {
          const missingCompTs = findLatestMissingComponentsTs(feedbackEvents, state.sessionStartMs);
          if (missingCompTs !== null && missingCompTs > state.lastMissingComponentsTs) {
            state.lastMissingComponentsTs = missingCompTs;
            const refreshed = await ctx.client
              .getSpells({ known: true, hasComponents: true }, ctx.signal)
              .catch(() => null);
            if (refreshed !== null) {
              cfg.knownSpells = refreshed;
              ctx.beat?.("combat", "Out of spell components — refreshing castable spells", {
                remainingSpells: refreshed.length,
              });
              if (
                selectOffensiveSpell(cfg.knownSpells, cfg.skillLevels, cfg.explicitSpell) === null
              ) {
                exitReason = "no-spell";
                break;
              }
            }
          }
        }
        if (style === "missile") {
          const prevStreak = state.missileEnvHitStreak;
          state.missileEnvHitStreak = countMissileEnvironmentHits(
            feedbackEvents,
            state.cancelWatch.sinceTs,
            prevStreak,
          );
          if (state.missileEnvHitStreak > prevStreak) {
            state.missileEnvHitTotal += state.missileEnvHitStreak - prevStreak;
          }
          const outOfAmmoTs = findLatestOutOfAmmoTs(feedbackEvents, state.sessionStartMs);
          if (outOfAmmoTs !== null && outOfAmmoTs > state.lastOutOfAmmoTs) {
            state.lastOutOfAmmoTs = outOfAmmoTs;
            state.loadoutSession.lastCheckedTargetKey = null;
            state.loadoutSession.lastCheckedAt = 0;
            state.loadoutSession.lastSwapAt = 0;
            state.outOfAmmoPending = true;
          }
          if (state.currentTargetName && state.missileAccuracy < 1.0) {
            const missRes = updateMissileMissStreak(
              feedbackEvents,
              state.lastMissileAccuracyEventTs,
              state.currentTargetName,
              state.missileMissStreak,
            );
            state.missileMissStreak = missRes.streak;
            state.lastMissileAccuracyEventTs = missRes.latestTs;
            if (state.missileMissStreak >= MISSILE_MISS_ACCURACY_STEP_THRESHOLD) {
              const prevAcc = Math.round(state.missileAccuracy * 100);
              state.missileAccuracy = 1.0;
              state.missileMissStreak = 0;
              await ctx.client
                .command(
                  {
                    kind: "update-combat-profile",
                    profile: { kind: "missile", height: "medium", accuracy: 1.0 },
                  },
                  { until: "accepted" },
                  ctx.signal,
                )
                .catch(() => {});
              ctx.beat?.(
                "combat",
                `Missile evaded x${MISSILE_MISS_ACCURACY_STEP_THRESHOLD} — raising accuracy slider ${prevAcc}% -> 100%`,
                { target: state.currentTargetName, prevAccuracy: prevAcc / 100, accuracy: 1.0 },
              );
            }
          }
        }
      }
      if (fleeOnOverwhelmed) {
        const velocityVerdict = velocityTracker.record(self);
        if (velocityVerdict) {
          fleeReason = velocityVerdict.reason === "stamina-collapse" ? "exhausted" : "overwhelmed";
          exitReason = "flee-needed";
          ctx.beat?.(
            "combat",
            `Overwhelmed (${formatOverwhelmedVerdict(velocityVerdict)}; ${activeAttackers.length} attackers)`,
            {
              trigger: velocityVerdict.reason,
              hpDropPct: velocityVerdict.hpDropPct,
              stamDropPct: velocityVerdict.stamDropPct,
              hpPct: velocityVerdict.hpPct,
              stamPct: velocityVerdict.stamPct,
              windowMs: velocityVerdict.windowMs,
              attackers: activeAttackers.length,
            },
          );
          break;
        }
        const hasStaminaRecovery = hasStrongStaminaRecovery(survivalResources);
        const targetLevel =
          cfg.selfLevel !== null ? await resolveTargetLevel(ctx, target, state) : null;
        const trigger = shouldFleeCombat(
          self,
          activeAttackers.length,
          hasStaminaRecovery,
          maxActiveAttackers,
          { selfLevel: cfg.selfLevel, targetLevel },
        );
        if (trigger) {
          fleeReason = trigger;
          exitReason = "flee-needed";
          if (trigger === "outleveled" && targetLevel !== null && cfg.selfLevel !== null) {
            const levelGap = targetLevel - cfg.selfLevel;
            ctx.beat?.(
              "combat",
              `Disengaging (outleveled: ${target.name} Lv ${targetLevel} vs self Lv ${cfg.selfLevel}, gap +${levelGap})`,
              {
                trigger,
                targetGuid: formatHexId(target.guid),
                targetName: target.name,
                targetLevel,
                selfLevel: cfg.selfLevel,
                levelGap,
                attackers: activeAttackers.length,
              },
            );
          } else {
            ctx.beat?.(
              "combat",
              `Disengaging (${trigger}: ${activeAttackers.length} attackers, HP ${self.health}/${self.healthMax}, Stam ${self.stamina}/${self.staminaMax})`,
              { trigger, attackers: activeAttackers.length },
            );
          }
          break;
        }
      }
      const tactic = resolveCombatTactic(
        style,
        cfg.requestedTactic,
        aliveHostiles.length,
        Boolean(indoor && cfg.anchorPos && cfg.topology),
      );
      const nowMs = Date.now();
      const envBlockedReposition =
        style === "missile" &&
        state.missileEnvHitStreak >= MISSILE_ENV_HIT_REPOSITION_THRESHOLD &&
        nowMs >= state.missileEnvNudgeCooldownUntil;
      const hasCloseAttacker = activeAttackers.some((a) => (a.distanceToSelf ?? 999) < 6.5);
      const approachingLongRangeMagic =
        style === "magic" && dist > MAGIC_APPROACH_THRESHOLD_M && !hasCloseAttacker;
      const shouldStrafe =
        envBlockedReposition ||
        (!approachingLongRangeMagic &&
          shouldStrafeRangedTarget(
            style,
            cfg.requestedTactic,
            target,
            activeAttackers,
            state.observedCasterKeys,
            state.lastIncomingSpellAt,
            nowMs,
          ));
      const isMobile = tactic !== "stand" && style !== "melee" && shouldStrafe;

      const repositioned = await stepCombatMovement(
        ctx,
        self,
        target,
        targetIntel,
        aliveHostiles,
        activeAttackers,
        combatState,
        tactic,
        shouldStrafe,
        envBlockedReposition,
        indoor,
        cfg,
        state,
      );
      if (envBlockedReposition) {
        const deltaZ =
          self.position && target.position
            ? Math.abs(target.position.coords.z - self.position.coords.z)
            : 0;
        const hardVerticalBlock = !repositioned && deltaZ >= MISSILE_ENV_HIT_VERTICAL_DZ_M;
        if (state.missileEnvHitTotal >= MISSILE_ENV_HIT_ABORT_THRESHOLD || hardVerticalBlock) {
          // Stop burning arrows into floors, catwalks, or solid walls when lateral nudges fail.
          ctx.beat?.(
            "combat",
            `Missile blocked by environment x${state.missileEnvHitTotal} (dz=${deltaZ.toFixed(1)}m) — suppressing ${target.name} (${formatHexId(target.guid)})`,
            {
              targetGuid: formatHexId(target.guid),
              targetName: target.name,
              envHits: state.missileEnvHitTotal,
              deltaZ: Number(deltaZ.toFixed(2)),
              repositioned,
            },
          );
          await ctx.client
            .command({ kind: "stop-combat" }, { until: "accepted" }, ctx.signal)
            .catch(() => {});
          state.obstructedCooldowns.set(target.guid, nowMs + OBSTRUCTED_COOLDOWN_MS);
          state.currentTargetGuid = null;
          state.missileEnvHitStreak = 0;
          state.missileEnvHitTotal = 0;
          await ctx.sleep(COMBAT_TICK_MS);
          continue;
        }
        if (repositioned) {
          state.missileEnvHitStreak = 0;
          state.missileEnvNudgeCooldownUntil = nowMs + 2_000;
          ctx.beat?.(
            "combat",
            `Missile hit environment x${MISSILE_ENV_HIT_REPOSITION_THRESHOLD} — nudging sideways for clear LoS`,
            { targetGuid: formatHexId(target.guid), targetName: target.name },
          );
        } else {
          // Keep streak intact when movement was suppressed/blocked, but back off raycast retries.
          state.missileEnvNudgeCooldownUntil = nowMs + 1_000;
        }
      }

      const hpLabel =
        target.healthFraction !== null && target.healthFraction !== undefined
          ? `${Math.round(target.healthFraction * 100)}%`
          : "?%";
      const tacticalBadges = formatTargetTacticalBadges(style, targetIntel);
      if (isNewTarget) {
        ctx.beat?.(
          "combat",
          `Engaged ${target.name} (${style}/${tactic}, ${dist.toFixed(1)}m${tacticalBadges})`,
          {
            targetGuid: formatHexId(target.guid),
            targetName: target.name,
            target: target.name,
            style,
            tactic,
            hostileCount: aliveHostiles.length,
          },
        );
      }
      ctx.hud.setProgress([
        `${cfg.hudPrefix}Style: **${style}** (${tactic}) | Kills: **${state.kills}**`,
        `Target: **${target.name}** (${hpLabel}, ${dist.toFixed(1)}m)${tacticalBadges}`,
        `Vitals: HP ${self.health}/${self.healthMax} | MP ${self.mana}/${self.manaMax}`,
      ]);
      await ctx.hud.markers([
        {
          id: "target",
          namespace: "combat",
          ttlMs: 4_000,
          color: [1.0, 0.25, 0.2, 0.9],
          geometry: {
            shape: "entity",
            beacon: true,
            throughWall: true,
            guid: target.guid,
            label: `Target (${hpLabel})`,
          },
        },
      ]);

      // Keep ticking during windup so movement stays responsive.
      if (self.busy) {
        await ctx.sleep(COMBAT_TICK_MS);
        continue;
      }

      const survivalCfg = effectiveSurvivalConfig(cfg.survivalConfig, targetIntel);
      const reflexStartMs = Date.now();
      const reflex = await runSurvivalReflex(ctx, self, survivalResources, survivalCfg, {
        nonBlocking: isMobile,
      });
      if (reflex.acted) {
        if (/mana/i.test(reflex.action ?? "")) {
          state.outOfManaCount = 0;
          state.outOfManaBackoffUntil = 0;
        }
        // Refund reflex recovery + cancelled draw time against the stall watchdog, bounded by a
        // 2x ceiling from lastRealProgressAt so a genuinely wall-stuck fight still escalates.
        state.watchdog.reflexInterrupts += 1;
        const reflexNow = Date.now();
        const reflexElapsedMs = Math.max(0, reflexNow - reflexStartMs);
        const refundMs = Math.min(reflexElapsedMs + REFLEX_CANCEL_RECOVERY_MS, 5_000);
        if (
          cfg.noProgressTimeoutMs > 0 &&
          reflexNow - state.watchdog.lastRealProgressAt < cfg.noProgressTimeoutMs * 2
        ) {
          state.watchdog.lastProgressAt = Math.min(
            state.watchdog.lastProgressAt + refundMs,
            reflexNow,
          );
        }
        resetCancelWatch(state, reflexNow);
        ctx.hud.setProgress([
          `${cfg.hudPrefix}Style: **${style}** (${tactic}) | Kills: **${state.kills}**`,
          `Reflex: ${reflex.action ?? "recovered"}`,
        ]);
        await ctx.sleep(COMBAT_TICK_MS);
        continue;
      }

      // Ground-reset nudge (runs AFTER flee & survival reflexes so emergency healing/fleeing is
      // never delayed): stepping off an airborne or dead-cast cell clears zero-damage magic casts.
      const nudgeNow = Date.now();
      const noProgressNowMs = nudgeNow - state.watchdog.lastProgressAt;
      const isAirborne = self.airborne === true || self.contact === "airborne";
      const isAirborneMagic =
        style === "magic" &&
        !self.busy &&
        ctx.profile.movement !== "noclip" &&
        dist <= MAGIC_APPROACH_THRESHOLD_M &&
        isAirborne &&
        noProgressNowMs >= AIRBORNE_MAGIC_NO_PROGRESS_MS;
      const isNoclipAirborneVoidCheck =
        style === "magic" &&
        !self.busy &&
        !self.navigation &&
        indoor &&
        ctx.profile.movement === "noclip" &&
        dist <= MAGIC_APPROACH_THRESHOLD_M &&
        isAirborne &&
        noProgressNowMs >= AIRBORNE_MAGIC_NO_PROGRESS_MS;
      const halfWatchdogReached =
        cfg.noProgressTimeoutMs > 0 &&
        !self.busy &&
        dist <= MAGIC_APPROACH_THRESHOLD_M &&
        noProgressNowMs >= Math.min(8_000, Math.floor(cfg.noProgressTimeoutMs / 2));
      const zeroOutcomeStreak = state.magicOutcomeWatch.zeroOutcomeStreak;
      const zeroOutcomeTriggered =
        style === "magic" &&
        !self.busy &&
        dist <= MAGIC_APPROACH_THRESHOLD_M &&
        zeroOutcomeStreak >= ZERO_OUTCOME_REPOSITION_STREAK;
      const generalRepositionTriggered =
        isAirborneMagic || halfWatchdogReached || zeroOutcomeTriggered;
      const noclipBusyBlocked =
        ctx.profile.movement === "noclip" &&
        (self.busy || (self.navigation && !zeroOutcomeTriggered));
      if (
        style === "magic" &&
        self.position &&
        target.position &&
        !noclipBusyBlocked &&
        nudgeNow - state.lastZeroProgressNudgeAt >= NO_PROGRESS_REPOSITION_COOLDOWN_MS &&
        (generalRepositionTriggered || isNoclipAirborneVoidCheck)
      ) {
        let nudged = false;
        let voidRecovered = false;
        if (ctx.profile.movement === "noclip") {
          let stepDest: LiveApiSchemas["WorldPosition"] | null = null;
          if (indoor && (isAirborne || generalRepositionTriggered)) {
            stepDest = await findIndoorVoidFloorRecovery(ctx, self.position, cfg.topology, {
              airborne: isAirborne,
            });
            if (stepDest) voidRecovered = true;
          }
          if (!stepDest && generalRepositionTriggered) {
            const safeStep = await chooseSafeNoclipStrafeDestination(
              ctx,
              self.position,
              target.position,
              state.orbitSign,
              {
                allowBackpedal: true,
                // After repeated silent zero-outcome burns, fall back to a wall-clear step in one RPC.
                losPreference: zeroOutcomeTriggered ? "prefer" : "require",
              },
            );
            state.orbitSign = safeStep.nextSign;
            stepDest = safeStep.destination;
          }
          if (stepDest) {
            nudged = await issueNoclipCombatStep(ctx, voidRecovered ? null : target.guid, stepDest);
            if (nudged) {
              state.magicSteerPendingCast = true;
            }
          }
        } else {
          const strafe = await chooseClearStrafeDirection(
            ctx,
            self.position,
            target.position,
            state.orbitSign,
          );
          state.orbitSign = strafe.nextSign;
          const longitudinal: "forward" | "backward" | null = strafe.lateral
            ? null
            : dist > 2.5
              ? "forward"
              : strafe.canBackpedal
                ? "backward"
                : "forward";
          await ctx.client
            .command(
              {
                kind: "drive-pulse",
                lateral: strafe.lateral,
                longitudinal,
                turning: null,
                durationMs: ZERO_PROGRESS_NUDGE_PULSE_MS,
                gait: "run",
              },
              { until: "accepted" },
              ctx.signal,
            )
            .catch(() => {});
          nudged = true;
        }
        if (nudged) {
          state.lastZeroProgressNudgeAt = nudgeNow;
        } else {
          // Throttle failed probes (including airborne void checks) so noclip never spams 4 Hz raycasts.
          state.lastZeroProgressNudgeAt =
            nudgeNow - (NO_PROGRESS_REPOSITION_COOLDOWN_MS - NO_PROGRESS_FAILED_RETRY_MS);
        }
        if (nudged) {
          state.lastSteerAt = nudgeNow;
          if (zeroOutcomeTriggered) {
            state.magicOutcomeWatch.zeroOutcomeStreak = 0;
          }
          ctx.beat?.(
            "combat",
            voidRecovered
              ? `Clipped over uncovered void near ${target.name} (${formatHexId(target.guid)}) — stepping back to valid cell floor`
              : zeroOutcomeTriggered
                ? `No own-spell outcome x${zeroOutcomeStreak} on ${target.name} (${formatHexId(target.guid)}) — repositioning to clear stuck cast tile`
                : `No HP progress on ${target.name} (${formatHexId(target.guid)}) (${isAirborneMagic ? "airborne" : `${Math.round(noProgressNowMs / 1000)}s`}) — repositioning to clear stuck cast tile`,
            {
              targetGuid: formatHexId(target.guid),
              targetName: target.name,
              airborne: isAirborne,
              noProgressMs: noProgressNowMs,
              ...(voidRecovered ? { voidRecovered: true } : {}),
              ...(zeroOutcomeTriggered ? { zeroOutcomeStreak } : {}),
            },
          );
          await ctx.sleep(ZERO_PROGRESS_NUDGE_PULSE_MS + 30);
          continue;
        }
      }

      if (!cfg.disableLoadoutSwap) {
        const swap = await ensureOptimalCombatLoadout(
          ctx.client,
          style,
          targetIntel,
          state.loadoutSession,
          ctx.signal,
          state.outOfAmmoPending ? { outOfAmmo: true } : undefined,
        ).catch(() => ({ swapped: false as const, description: undefined }));
        if (swap.swapped) {
          state.outOfAmmoPending = false;
          ctx.beat?.("combat", `Loadout swap: ${swap.description ?? "adjusted gear"}`, {
            targetGuid: formatHexId(target.guid),
            targetName: target.name,
            target: target.name,
            style,
          });
          await ctx.sleep(COMBAT_TICK_MS);
          continue;
        }
        if (state.outOfAmmoPending) {
          state.outOfAmmoPending = false;
          ctx.beat?.("combat", "Out of ammunition with no replacement ammo stack found", {
            targetGuid: formatHexId(target.guid),
            targetName: target.name,
            target: target.name,
            style,
          });
        }
      }

      await ensureCombatMode(ctx, self.combatMode, style);

      if (!cfg.disableSummon && !state.pullRetreating) {
        const summonRes = await ensureActiveCombatSummon(
          ctx,
          self,
          entities,
          target,
          aliveHostiles.length,
          targetIntel,
          state.loadoutSession,
          cfg.skillLevels?.get("summoning"),
        ).catch(() => ({ summoned: false as const }));
        if (summonRes.summoned) {
          ctx.beat?.(
            "combat",
            `Summoned ${summonRes.name ?? "pet"}${summonRes.recharged ? " (recharged)" : ""}`,
            { name: summonRes.name ?? null, recharged: Boolean(summonRes.recharged) },
          );
          ctx.hud.setProgress([
            `${cfg.hudPrefix}Style: **${style}** (${tactic}) | Kills: **${state.kills}**`,
            `Summoned: **${summonRes.name ?? "pet"}**${summonRes.recharged ? " (recharged)" : ""}`,
          ]);
          await ctx.sleep(COMBAT_TICK_MS);
          continue;
        }
      }

      if (style === "magic") {
        // Give a freshly issued noclip combat `move-to` step one tick to clear before firing
        // `cast-spell`, which roots the character in place and would stall the steer.
        if (ctx.profile.movement === "noclip" && repositioned) {
          await ctx.sleep(COMBAT_TICK_MS);
          continue;
        }
        if (Date.now() < state.outOfManaBackoffUntil) {
          await ctx.sleep(COMBAT_TICK_MS);
          continue;
        }
        await stepMagicAttack(ctx, self, target, targetIntel, dist, tactic, cfg, state);
        await ctx.sleep(COMBAT_TICK_MS);
      } else {
        const nowMs = Date.now();
        if (
          state.cornerBack.needsReengage &&
          nowMs - state.cornerBack.lastAt < MELEE_WALL_BACK_PULSE_MS + 100
        ) {
          // Let the active backward corner-seating pulse finish before re-engaging target facing.
          await ctx.sleep(COMBAT_TICK_MS);
          continue;
        }
        const cornerReengage = state.cornerBack.needsReengage;
        if (cornerReengage) {
          state.cornerBack.needsReengage = false;
        }
        const meleeStalling =
          style === "melee" &&
          cfg.noProgressTimeoutMs > 0 &&
          nowMs - state.watchdog.lastTargetEngagedAt >= MELEE_REENGAGE_STALL_MS &&
          nowMs - state.watchdog.lastProgressAt >= MELEE_REENGAGE_STALL_MS &&
          nowMs - state.watchdog.lastMeleeReengageAt >= MELEE_REENGAGE_STALL_MS;
        if (meleeStalling) {
          state.watchdog.lastMeleeReengageAt = nowMs;
          const deltaZ =
            self.position && target.position
              ? Math.abs(target.position.coords.z - self.position.coords.z)
              : 0;
          ctx.beat?.(
            "combat",
            `Re-engaging stalled melee target ${target.name} (${formatHexId(target.guid)}) at ${dist.toFixed(1)}m (dz=${deltaZ.toFixed(2)})`,
            {
              targetGuid: formatHexId(target.guid),
              targetName: target.name,
              distanceM: Number(dist.toFixed(1)),
              deltaZ: Number(deltaZ.toFixed(2)),
              noProgressMs: nowMs - state.watchdog.lastProgressAt,
            },
          );
          await ctx.client
            .command({ kind: "stop-combat" }, { until: "accepted" }, ctx.signal)
            .catch(() => {});
          if (deltaZ >= MELEE_RAMP_DZ_THRESHOLD_M || dist >= MELEE_ARRIVAL_DIST_M) {
            await ctx.client
              .command(
                {
                  kind: "steer",
                  goal: {
                    kind: "approach",
                    target: target.guid,
                    arrivalDistance: Math.min(1.0, MELEE_ARRIVAL_DIST_M),
                    gait: "run",
                  },
                  maxDurationMs: 2_500,
                  stuckTimeoutMs: 1_500,
                },
                { until: "accepted" },
                ctx.signal,
              )
              .catch(() => {});
            state.lastSteerAt = nowMs;
            // Let the re-approach steer actually close before issuing `begin-combat` on the next tick.
            state.cornerBack.needsReengage = true;
            await ctx.sleep(COMBAT_TICK_MS);
            continue;
          }
        }
        await stepPhysicalAttack(
          ctx,
          self,
          target,
          dist,
          combatState,
          cfg,
          state,
          meleeStalling || cornerReengage,
        );
        await ctx.sleep(style === "melee" ? 600 : COMBAT_TICK_MS);
      }
    } catch (err) {
      if (err instanceof PausedInterruptedError) {
        shiftTimersForPause(beforeCheckpointMs);
        continue;
      }
      // Transient mid-tick target death/despawn (e.g., pet kill) or busy state:
      // keep currentTargetGuid intact so next tick's kill-tracker records it cleanly.
      if (
        err instanceof LiveApiError &&
        (/busy/i.test(err.message) || /not found in world state/i.test(err.message))
      ) {
        await ctx.sleep(COMBAT_TICK_MS);
        continue;
      }
      // Concurrent teleport / landblock collision-scene swap (e.g. Portal Gem during standby-defense):
      // exit cleanly on `portal-space`, or allow brief retries while the destination cell finishes loading.
      if (err instanceof LiveApiError && SCENE_SWAP_ERROR_RE.test(err.message)) {
        const info = await ctx.client.getInfo(ctx.signal).catch(() => null);
        if (info?.lifecycle === "portal-space") {
          exitReason = "teleported";
          break;
        }
        if (sceneSwapRetries < MAX_SCENE_SWAP_RETRIES) {
          sceneSwapRetries++;
          await ctx.sleep(COMBAT_TICK_MS);
          continue;
        }
      }
      throw err;
    }
  }

  if (exitReason !== "teleported") {
    await ctx.client
      .command({ kind: "stop-combat" }, { until: "accepted" }, ctx.signal)
      .catch(() => {});
    await ctx.client
      .command({ kind: "stop-movement" }, { until: "accepted" }, ctx.signal)
      .catch(() => {});
  }

  if (ctx.signal.aborted) {
    exitReason = "aborted";
  }

  return {
    kills: state.kills,
    style,
    reason: exitReason,
    lastTargetGuid: state.lastTargetGuid,
    ...(state.totalArrowsUsed !== null ? { arrowsUsed: state.totalArrowsUsed } : {}),
    ...(fleeReason ? { fleeReason } : {}),
    ...(stallDetails ? { stallDetails } : {}),
  };
}
