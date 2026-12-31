import type { LiveApiSchemas } from "../protocol/types.js";
import { type LiveApiClient, LiveApiError } from "./client.js";
import {
  type CombatStyle,
  createLoadoutSwapSession,
  ensureActiveCombatSummon,
  ensureOptimalCombatLoadout,
  inferOwnedAmmoFromItem,
  isSummonRejectNotice,
  type LoadoutSwapSession,
  resolveEffectiveCombatLoadout,
  SUMMON_NO_ROOM_BACKOFF_MS,
  SUMMON_REJECT_WINDOW_MS,
  SUMMON_TRANSIENT_FAIL_RE,
} from "./loadout.js";
import { navigateToEntity } from "./nav.js";
import {
  IDENTITY_ROTATION,
  makePathGoal,
  offsetOutdoorPosition,
  offsetPosition,
  recordSafeIndoorCell,
  resolveCellFloorPosition,
} from "./nav-primitives.js";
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
  distance2d,
  formatHexId,
  forwardUnit2d,
  isIndoorLandblock,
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
/** Standard vertical delta (m) for same-floor indoor hostiles without requiring a raycast. */
export const SAME_FLOOR_MAX_DZ = 3.5;
/** Maximum vertical delta (m) for open-air dungeon ramp/ledge hostiles verified by clear LoS. */
export const OPEN_AIR_LOS_MAX_DZ = 12;
const KITE_INTERRUPT_COOLDOWN_MS = 2_200;
const RANGED_STRAFE_REFRESH_MS = 260;
const RANGED_STRAFE_PULSE_MS = 450;
/** Minimum raycast clearance required before firing a `run` strafe pulse (~4.5m travel at max Run). */
const MIN_STRAFE_CLEARANCE_M = 4.0;
const MIN_BACKPEDAL_CLEARANCE_M = 3.5;
const STRAFE_PROBE_DIST_M = 5.5;
/** Minimum entity scan radius so kiting detects nearby unaggroed packs even when `--radius` is small. */
const ADD_AVOID_SCAN_RADIUS_M = 40;
/** Wider scan cap used when an explicit `--target <guid|name>` was just spotted at PVS range. */
const EXPLICIT_TARGET_SCAN_RADIUS_M = 90;
/** Aggro buffer around unaggroed hostiles that kiting avoids stepping closer into. */
export const UNAGGROED_ADD_BUFFER_M = 22;
/** Distance from fight anchor beyond which kiting bends back toward cleared ground instead of drifting further out. */
export const KITE_ANCHOR_SOFT_LEASH_M = 18;
const ORBIT_FLIP_INTERVAL_MS = 12_000;
/** How long after an incoming spell hit or resist a missile fight stays in caster-kite mode. */
export const CASTER_THREAT_MEMORY_MS = 12_000;
/** Consecutive environment-blocked shots before missile combat forces a lateral reposition. */
export const MISSILE_ENV_HIT_REPOSITION_THRESHOLD = 2;
/** Total environment-blocked shots with no target damage before suppressing an obstructed missile target. */
export const MISSILE_ENV_HIT_ABORT_THRESHOLD = 5;
const MISSILE_ENV_HIT_VERTICAL_DZ_M = 3.5;
const MISSILE_ENV_HIT_RE = /your missile attack hit the environment/i;
const OUT_OF_AMMO_RE = /you are out of ammunition/i;
/** Default initial missile aim accuracy sent on `begin-combat`. */
export const DEFAULT_MISSILE_ACCURACY = 0.85;
/** Consecutive missile evades against the current target before raising accuracy to `1.0`. */
export const MISSILE_MISS_ACCURACY_STEP_THRESHOLD = 2;
/** Draw/cast time lost when a survival reflex cancels an in-flight attack, refunded to stall watchdog. */
export const REFLEX_CANCEL_RECOVERY_MS = 1_500;
const SPELL_RESIST_CASTER_RE = /\bcast by\s+(.+?)\.?$/i;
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
/** Minimum dot product (`cos(20°)`) between forward vector and target bearing before missile snaps facing. */
export const MISSILE_FACING_MIN_COS = 0.94;
const APPROACH_STALL_MIN_CLOSING_M = 0.5;
const APPROACH_STALL_MAX_TICKS = 4;
const PHYSICAL_STEER_THROTTLE_MS = 900;

/**
 * Return true if any alive hostile monster is vertically reachable on the same floor
 * (`|dz| <= SAME_FLOOR_MAX_DZ`) or on an open-air ramp/ledge (`|dz| <= OPEN_AIR_LOS_MAX_DZ`)
 * verified by clear line-of-sight (`losMap`), optionally restricted to active attackers.
 */
export function hasSameFloorHostile(
  monsters: readonly LiveApiSchemas["EntitySummary"][],
  selfZ: number,
  options?: {
    targetingOnly?: boolean;
    recentAttackers?: ReadonlySet<number>;
    losMap?: ReadonlyMap<number, boolean>;
  },
): boolean {
  return monsters.some((m) => {
    if (m.isDead || !m.isHostile) return false;
    if (options?.targetingOnly && !m.isTargetingSelf && !options.recentAttackers?.has(m.guid)) {
      return false;
    }
    const mZ = m.position?.coords.z;
    if (mZ === undefined) return true;
    const dz = Math.abs(mZ - selfZ);
    if (dz <= SAME_FLOOR_MAX_DZ) {
      return options?.losMap?.get(m.guid) !== false;
    }
    return dz <= OPEN_AIR_LOS_MAX_DZ && options?.losMap?.get(m.guid) === true;
  });
}

export interface ThreatAssessmentOptions {
  indoor: boolean;
  recentAttackers?: ReadonlySet<number>;
  losMap?: ReadonlyMap<number, boolean>;
  maxDistance?: number;
  /** Include `recentAttackers` lacking LoS (default `true`; covers non-LoS drains and recent hits). */
  includeRecentWithoutLos?: boolean;
  /** True when self HP fell since the last observation (catches unseen non-LoS drains/DOTs). */
  hpDropping?: boolean;
  /** Distance filter for `visibleHostiles` (defaults to `maxDistance` when omitted). */
  visibleRangeM?: number;
}

export interface ThreatAssessment {
  /** Alive floor-eligible hostiles targeting self or in `recentAttackers`. */
  trackedAttackers: LiveApiSchemas["EntitySummary"][];
  /** Alive floor-eligible hostiles actively threatening self (LoS, or recent attacker when enabled). */
  immediateAttackers: LiveApiSchemas["EntitySummary"][];
  /** Alive floor-eligible hostiles with clear LoS within `visibleRangeM`. */
  visibleHostiles: LiveApiSchemas["EntitySummary"][];
  /** True when immediate attackers are present or self HP is actively dropping. */
  isThreatened: boolean;
}

function isFloorEligibleHostile(
  m: LiveApiSchemas["EntitySummary"],
  selfZ: number,
  indoor: boolean,
  hasLos: boolean,
): boolean {
  if (!indoor) return true;
  const mZ = m.position?.coords.z;
  if (mZ === undefined) return true;
  const dz = Math.abs(mZ - selfZ);
  if (dz <= SAME_FLOOR_MAX_DZ) return true;
  return dz <= OPEN_AIR_LOS_MAX_DZ && hasLos;
}

/**
 * Pure threat classifier combining line-of-sight, server `recentAttackers`, and active HP-drop
 * signals into one shared contract for combat, traversal, fleeing, resting, and looting.
 */
export function classifyThreatHostiles(
  monsters: readonly LiveApiSchemas["EntitySummary"][],
  selfZ: number,
  options: ThreatAssessmentOptions,
): ThreatAssessment {
  const includeRecentWithoutLos = options.includeRecentWithoutLos !== false;
  const visibleLimit = options.visibleRangeM ?? options.maxDistance;
  const trackedAttackers: LiveApiSchemas["EntitySummary"][] = [];
  const immediateAttackers: LiveApiSchemas["EntitySummary"][] = [];
  const visibleHostiles: LiveApiSchemas["EntitySummary"][] = [];

  for (const m of monsters) {
    if (m.isDead || !m.isHostile) continue;
    const dist = m.distanceToSelf ?? Number.POSITIVE_INFINITY;
    if (options.maxDistance !== undefined && dist > options.maxDistance) continue;

    const hasLos = options.losMap ? options.losMap.get(m.guid) !== false : true;
    if (!isFloorEligibleHostile(m, selfZ, options.indoor, hasLos)) continue;

    if (hasLos && (visibleLimit === undefined || dist <= visibleLimit)) {
      visibleHostiles.push(m);
    }

    const isRecent = Boolean(options.recentAttackers?.has(m.guid));
    if (m.isTargetingSelf || isRecent) {
      trackedAttackers.push(m);
      if (hasLos || (includeRecentWithoutLos && isRecent)) {
        immediateAttackers.push(m);
      }
    }
  }

  return {
    trackedAttackers,
    immediateAttackers,
    visibleHostiles,
    isThreatened: immediateAttackers.length > 0 || Boolean(options.hpDropping),
  };
}

/**
 * Batch-verify line-of-sight (static geometry + closed dynamic doors, with ramp-lip fallback)
 * for eligible hostiles not already in `existingLosMap`, then classify threats via
 * `classifyThreatHostiles`. Makes zero preview RPCs when no uncached candidates exist.
 */
export async function assessNearbyThreats(
  client: Pick<LiveApiClient, "preview">,
  selfPosition: LiveApiSchemas["WorldPosition"] | null | undefined,
  monsters: readonly LiveApiSchemas["EntitySummary"][],
  options?: Omit<ThreatAssessmentOptions, "indoor" | "losMap"> & {
    indoor?: boolean;
    existingLosMap?: ReadonlyMap<number, boolean>;
    signal?: AbortSignal;
  },
): Promise<ThreatAssessment> {
  const indoor =
    options?.indoor ?? (selfPosition ? isIndoorLandblock(selfPosition.landblockId) : false);
  const selfZ = selfPosition?.coords.z ?? 0;
  const losMap = new Map<number, boolean>(options?.existingLosMap);

  if (selfPosition) {
    const visibleLimit = options?.visibleRangeM ?? options?.maxDistance;
    const candidates = monsters.filter((m) => {
      if (m.isDead || !m.isHostile || m.position == null) return false;
      if (losMap.has(m.guid)) return false;
      const dist = m.distanceToSelf ?? Number.POSITIVE_INFINITY;
      if (options?.maxDistance !== undefined && dist > options.maxDistance) return false;
      if (indoor) {
        const dz = Math.abs(m.position.coords.z - selfZ);
        if (dz > OPEN_AIR_LOS_MAX_DZ) return false;
      }
      const isAttacker = m.isTargetingSelf || Boolean(options?.recentAttackers?.has(m.guid));
      if (isAttacker) return true;
      return visibleLimit === undefined || dist <= visibleLimit;
    });
    if (candidates.length > 0) {
      const freshLos = await checkTargetsLineOfSightWithClient(
        client,
        candidates,
        selfPosition,
        options?.signal,
      ).catch(() => new Map<number, boolean>());
      for (const [guid, clear] of freshLos) {
        losMap.set(guid, clear);
      }
    }
  }

  return classifyThreatHostiles(monsters, selfZ, {
    indoor,
    losMap,
    ...(options?.recentAttackers ? { recentAttackers: options.recentAttackers } : {}),
    ...(options?.maxDistance !== undefined ? { maxDistance: options.maxDistance } : {}),
    ...(options?.includeRecentWithoutLos !== undefined
      ? { includeRecentWithoutLos: options.includeRecentWithoutLos }
      : {}),
    ...(options?.hpDropping !== undefined ? { hpDropping: options.hpDropping } : {}),
    ...(options?.visibleRangeM !== undefined ? { visibleRangeM: options.visibleRangeM } : {}),
  });
}

interface HostileSelectionOptions {
  selfGuid: number;
  preferredGuid?: number | null;
  preferredName?: string | null;
  maxDistance: number;
  obstructedCooldowns?: Map<number, number>;
  excludeGuids?: ReadonlySet<number>;
  defensiveOnly?: boolean;
  recentAttackers?: ReadonlySet<number>;
}

/** Return alive hostile candidates filtered and ordered from highest to lowest priority. */
export function rankHostileCandidates(
  entities: LiveApiSchemas["EntitySummary"][],
  options: HostileSelectionOptions,
): LiveApiSchemas["EntitySummary"][] {
  const now = Date.now();
  const isAttacker = (e: LiveApiSchemas["EntitySummary"]): boolean =>
    e.isTargetingSelf || Boolean(options.recentAttackers?.has(e.guid));
  const preferredNameLower = options.preferredName?.toLowerCase() ?? null;
  const isExplicitTarget = (e: LiveApiSchemas["EntitySummary"]): boolean =>
    (options.preferredGuid !== undefined &&
      options.preferredGuid !== null &&
      e.guid === options.preferredGuid) ||
    (preferredNameLower !== null && e.name.toLowerCase().includes(preferredNameLower));

  const candidates = entities.filter((e) => {
    if (e.guid === options.selfGuid || e.container !== null || e.wielder !== null) {
      return false;
    }
    if (e.isDead || !e.isHostile) {
      return false;
    }
    if (options.excludeGuids?.has(e.guid)) {
      return false;
    }
    if (options.defensiveOnly && !isAttacker(e) && !isExplicitTarget(e)) {
      return false;
    }
    if (
      e.distanceToSelf === null ||
      e.distanceToSelf === undefined ||
      e.distanceToSelf > options.maxDistance
    ) {
      return false;
    }
    const cooldownUntil = options.obstructedCooldowns?.get(e.guid);
    if (cooldownUntil !== undefined && cooldownUntil > now) {
      return false;
    }
    return true;
  });

  if (candidates.length <= 1) {
    return candidates;
  }

  candidates.sort((a, b) => {
    const aAggro = isAttacker(a) ? 0 : 1;
    const bAggro = isAttacker(b) ? 0 : 1;
    if (aAggro !== bAggro) {
      return aAggro - bAggro;
    }
    // Focus-fire: finish already-damaged targets before opening on a fresh 100% mob.
    const aHp = a.healthFraction ?? 1;
    const bHp = b.healthFraction ?? 1;
    const aDamaged = aHp < 0.99 ? 0 : 1;
    const bDamaged = bHp < 0.99 ? 0 : 1;
    if (aDamaged !== bDamaged) {
      return aDamaged - bDamaged;
    }
    if (aDamaged === 0 && Math.abs(aHp - bHp) > 0.05) {
      return aHp - bHp;
    }
    return (a.distanceToSelf ?? 999) - (b.distanceToSelf ?? 999);
  });

  // Promote preferred target (by GUID or name) to index 0 while preserving fallback order.
  if (options.preferredGuid !== undefined && options.preferredGuid !== null) {
    const idx = candidates.findIndex((c) => c.guid === options.preferredGuid);
    if (idx > 0) {
      const [exact] = candidates.splice(idx, 1);
      if (exact) candidates.unshift(exact);
    }
  } else if (options.preferredName) {
    const needle = options.preferredName.toLowerCase();
    const idx = candidates.findIndex((c) => c.name.toLowerCase().includes(needle));
    if (idx > 0) {
      const [byName] = candidates.splice(idx, 1);
      if (byName) candidates.unshift(byName);
    }
  }

  return candidates;
}

/** Select the highest-priority alive hostile from nearby entities. */
export function pickHostileTarget(
  entities: LiveApiSchemas["EntitySummary"][],
  options: HostileSelectionOptions,
): LiveApiSchemas["EntitySummary"] | null {
  return rankHostileCandidates(entities, options)[0] ?? null;
}

/** Minimum vertical delta (m) before a blocked chest ray triggers an angled head-to-upper-torso ramp fallback. */
export const RAMP_LOS_MIN_DZ = 0.75;
const CHEST_RAY_Z_OFFSET_M = 1.2;
const HEAD_RAY_FROM_Z_OFFSET_M = 1.55;
const HEAD_RAY_TO_Z_OFFSET_M = 1.45;

/**
 * Batch-verify line-of-sight to candidate targets via `POST /v1/preview` `raycast`.
 * Pass 1 casts chest-height rays (`z + 1.2m`). For any blocked target with a ramp/ledge elevation
 * offset (`RAMP_LOS_MIN_DZ < |dz| <= OPEN_AIR_LOS_MAX_DZ`), Pass 2 retries an angled head-to-upper-
 * torso ray (`self.z + 1.55m -> target.z + 1.45m`) so dungeon ramp lips do not cause false-negative
 * `"no targets"` drops. Returns a map of `guid -> hasClearLos`.
 */
export async function checkTargetsLineOfSightWithClient(
  client: Pick<LiveApiClient, "preview">,
  targets: readonly LiveApiSchemas["EntitySummary"][],
  selfPosition?: LiveApiSchemas["WorldPosition"] | null,
  signal?: AbortSignal,
): Promise<Map<number, boolean>> {
  const result = new Map<number, boolean>();
  const batch = targets.slice(0, 64);
  if (batch.length === 0) {
    return result;
  }

  const rays: LiveApiSchemas["RaycastSpec"][] = batch.map((target) => {
    const pose = target.bodyPosition ?? target.position;
    return {
      from: null,
      to: {
        landblockId: pose.landblockId >>> 0,
        coords: {
          x: pose.coords.x,
          y: pose.coords.y,
          z: pose.coords.z + CHEST_RAY_Z_OFFSET_M,
        },
        rotation: pose.rotation,
      },
    };
  });

  const preview = await client.preview(
    {
      kind: "raycast",
      includeDynamicDoors: true,
      rays,
    },
    signal,
  );

  const rampFallbackTargets: LiveApiSchemas["EntitySummary"][] = [];
  if (preview.kind === "raycast") {
    const selfZ = selfPosition?.coords.z;
    for (let i = 0; i < batch.length; i++) {
      const target = batch[i];
      const hit = preview.results[i];
      if (!target) continue;
      const clear = hit ? !hit.hit : true;
      result.set(target.guid, clear);
      if (!clear && selfPosition && selfZ !== undefined) {
        const pose = target.bodyPosition ?? target.position;
        const dz = Math.abs(pose.coords.z - selfZ);
        if (dz > RAMP_LOS_MIN_DZ && dz <= OPEN_AIR_LOS_MAX_DZ) {
          rampFallbackTargets.push(target);
        }
      }
    }
  }

  if (rampFallbackTargets.length > 0 && selfPosition) {
    const headFrom: LiveApiSchemas["WorldPosition"] = {
      landblockId: selfPosition.landblockId >>> 0,
      coords: {
        x: selfPosition.coords.x,
        y: selfPosition.coords.y,
        z: selfPosition.coords.z + HEAD_RAY_FROM_Z_OFFSET_M,
      },
      rotation: selfPosition.rotation,
    };
    const angledRays: LiveApiSchemas["RaycastSpec"][] = rampFallbackTargets.map((target) => {
      const pose = target.bodyPosition ?? target.position;
      return {
        from: headFrom,
        to: {
          landblockId: pose.landblockId >>> 0,
          coords: {
            x: pose.coords.x,
            y: pose.coords.y,
            z: pose.coords.z + HEAD_RAY_TO_Z_OFFSET_M,
          },
          rotation: pose.rotation,
        },
      };
    });
    const angledPreview = await client
      .preview(
        {
          kind: "raycast",
          includeDynamicDoors: true,
          rays: angledRays,
        },
        signal,
      )
      .catch(() => null);
    if (angledPreview?.kind === "raycast") {
      for (let i = 0; i < rampFallbackTargets.length; i++) {
        const target = rampFallbackTargets[i];
        const hit = angledPreview.results[i];
        if (target && hit && !hit.hit) {
          result.set(target.guid, true);
        }
      }
    }
  }

  return result;
}

export function checkTargetsLineOfSight(
  ctx: TaskContext,
  targets: LiveApiSchemas["EntitySummary"][],
  selfPosition?: LiveApiSchemas["WorldPosition"] | null,
): Promise<Map<number, boolean>> {
  return checkTargetsLineOfSightWithClient(ctx.client, targets, selfPosition, ctx.signal);
}

/**
 * Filter indoor hostiles sitting on open-air ramps/ledges (`SAME_FLOOR_MAX_DZ < |dz| <=
 * OPEN_AIR_LOS_MAX_DZ`) and batch-verify their 2-pass line-of-sight. Returns `undefined` when no
 * ramp candidates exist so callers avoid redundant preview RPCs.
 */
export async function resolveRampHostileLos(
  client: Pick<LiveApiClient, "preview">,
  monsters: readonly LiveApiSchemas["EntitySummary"][],
  selfPosition: LiveApiSchemas["WorldPosition"] | null | undefined,
  options?: {
    maxDistance?: number;
    targetingOnly?: boolean;
    recentAttackers?: ReadonlySet<number>;
    limit?: number;
    signal?: AbortSignal;
  },
): Promise<Map<number, boolean> | undefined> {
  if (!selfPosition) return undefined;
  const selfZ = selfPosition.coords.z;
  const maxDist = options?.maxDistance;
  const candidates = monsters.filter((m) => {
    if (m.isDead || !m.isHostile || m.position == null) return false;
    if (maxDist !== undefined && (m.distanceToSelf ?? Number.POSITIVE_INFINITY) > maxDist) {
      return false;
    }
    if (options?.targetingOnly && !m.isTargetingSelf && !options.recentAttackers?.has(m.guid)) {
      return false;
    }
    const dz = Math.abs(m.position.coords.z - selfZ);
    return dz > SAME_FLOOR_MAX_DZ && dz <= OPEN_AIR_LOS_MAX_DZ;
  });
  if (candidates.length === 0) return undefined;
  const limited = options?.limit ? candidates.slice(0, options.limit) : candidates;
  return checkTargetsLineOfSightWithClient(client, limited, selfPosition, options?.signal).catch(
    () => new Map<number, boolean>(),
  );
}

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
      // Ignore outgoing spell messages (e.g. "You burn...", "Your spell...").
      if (/^\s*you(?:r)?\b/i.test(detail.message) || !/\byou\b/i.test(detail.message)) {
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

/**
 * Collect walkable indoor floor points strictly inside already-visited cells plus empty
 * 1-hop walkable neighbors of `currentCellId`, preventing blind kiting into unexplored rooms.
 */
export function collectIndoorSafeCandidates(
  topology: LiveApiSchemas["WorldCellsView"],
  currentCellId: number,
  visitedCellIds: ReadonlySet<number>,
  hostiles: readonly LiveApiSchemas["EntitySummary"][],
): LiveApiSchemas["WorldPosition"][] {
  const occupiedCells = new Set<number>();
  for (const h of hostiles) {
    if (!h.isDead && h.position) {
      occupiedCells.add(toUint32(h.position.landblockId));
    }
  }

  const byId = new Map<number, LiveApiSchemas["CellTopologyView"]>();
  for (const cell of topology.cells) {
    byId.set(toUint32(cell.cellId), cell);
  }

  const allowedCellIds = new Set<number>(visitedCellIds);
  const curCell = byId.get(toUint32(currentCellId));
  if (curCell) {
    allowedCellIds.add(toUint32(curCell.cellId));
    for (const p of curCell.portals) {
      if (p.isOutdoor || p.traversal !== "walk" || p.otherCellId == null) continue;
      const neighborId = toUint32(p.otherCellId);
      if (!occupiedCells.has(neighborId)) {
        allowedCellIds.add(neighborId);
      }
    }
  }

  const rawPoints: LiveApiSchemas["WorldPosition"][] = [];
  for (const id of allowedCellIds) {
    const cell = byId.get(id);
    if (!cell) continue;
    const floorPos = resolveCellFloorPosition(cell);
    // Include floor-grounded cell center when origin lies near floor Z (avoids mid-air pit origins).
    if (Math.abs(cell.origin.z - floorPos.coords.z) <= 1.5) {
      rawPoints.push({
        landblockId: id,
        coords: { x: cell.origin.x, y: cell.origin.y, z: floorPos.coords.z },
        rotation: IDENTITY_ROTATION,
      });
    }
    rawPoints.push(floorPos);
    for (const p of cell.portals) {
      if (p.isOutdoor || p.traversal !== "walk") continue;
      rawPoints.push({
        landblockId: id,
        coords: p.floorCenter,
        rotation: IDENTITY_ROTATION,
      });
    }
  }

  const deduped: LiveApiSchemas["WorldPosition"][] = [];
  for (const pt of rawPoints) {
    const dup = deduped.some((existing) => (worldDistance(existing, pt) ?? 99) < 2.0);
    if (!dup) deduped.push(pt);
  }
  return deduped;
}

/** Pick an escape point when circle-strafing is boxed into a dead-end corner. */
function pickCornerEscapePoint(
  selfPos: LiveApiSchemas["WorldPosition"],
  targetPos: LiveApiSchemas["WorldPosition"],
  indoor: boolean,
  topology: LiveApiSchemas["WorldCellsView"] | null,
  visitedCellIds: ReadonlySet<number>,
  aliveHostiles: readonly LiveApiSchemas["EntitySummary"][],
  orbitSign: 1 | -1,
): LiveApiSchemas["WorldPosition"] | null {
  if (!indoor || !topology) {
    return buildCurvedOrbitArc(selfPos, targetPos, orbitSign, 13.0, 2)[0] ?? null;
  }
  const candidates = collectIndoorSafeCandidates(
    topology,
    toUint32(selfPos.landblockId),
    visitedCellIds,
    aliveHostiles,
  );
  let best: LiveApiSchemas["WorldPosition"] | null = null;
  let bestMinThreat = -1;
  for (const cand of candidates) {
    const distSelf = worldDistance(selfPos, cand);
    if (distSelf === null || distSelf < 4.5 || distSelf > 22.0) continue;
    let minThreat = Number.POSITIVE_INFINITY;
    for (const hostile of aliveHostiles) {
      if (!hostile.position) continue;
      minThreat = Math.min(minThreat, distance2d(cand.coords, hostile.position.coords));
    }
    if (minThreat > bestMinThreat) {
      bestMinThreat = minThreat;
      best = cand;
    }
  }
  return best;
}

/**
 * Batch-raycast up to 5 nearby safe indoor points against active attackers to find a zero-LoS
 * corner/doorway cover spot for safe healing.
 */
export async function findLoSCoverDestination(
  ctx: TaskContext,
  selfPos: LiveApiSchemas["WorldPosition"],
  attackers: readonly LiveApiSchemas["EntitySummary"][],
  candidates: readonly LiveApiSchemas["WorldPosition"][],
): Promise<LiveApiSchemas["WorldPosition"] | null> {
  const nearCandidates = candidates
    .map((c) => ({ pos: c, dist: worldDistance(selfPos, c) ?? 999 }))
    .filter((c) => c.dist >= 3.5 && c.dist <= 18.0)
    .sort((a, b) => a.dist - b.dist)
    .slice(0, 5);
  const topAttackers = attackers.filter((a) => a.position).slice(0, 4);
  if (nearCandidates.length === 0 || topAttackers.length === 0) return null;

  const rays: LiveApiSchemas["RaycastSpec"][] = [];
  for (const cand of nearCandidates) {
    for (const attacker of topAttackers) {
      const aPose = attacker.bodyPosition ?? attacker.position;
      rays.push({
        from: {
          landblockId: toUint32(cand.pos.landblockId),
          coords: { x: cand.pos.coords.x, y: cand.pos.coords.y, z: cand.pos.coords.z + 1.2 },
          rotation: cand.pos.rotation,
        },
        to: {
          landblockId: toUint32(aPose.landblockId),
          coords: { x: aPose.coords.x, y: aPose.coords.y, z: aPose.coords.z + 1.2 },
          rotation: aPose.rotation,
        },
      });
    }
  }

  const preview = await ctx.client
    .preview({ kind: "raycast", includeDynamicDoors: true, rays }, ctx.signal)
    .catch(() => null);
  if (preview?.kind !== "raycast") return null;

  const stride = topAttackers.length;
  for (let i = 0; i < nearCandidates.length; i++) {
    let allBlocked = true;
    for (let j = 0; j < stride; j++) {
      if (!preview.results[i * stride + j]?.hit) {
        allBlocked = false;
        break;
      }
    }
    if (allBlocked) {
      return nearCandidates[i]?.pos ?? null;
    }
  }
  return null;
}

/**
 * Build a smooth `<= 25 deg`-per-step curved orbit polyline around `targetPos` so `h3d`'s
 * `follow-path` (`<= 35 deg` continuous-turn threshold) runs tight circles without pivoting.
 */
export function buildCurvedOrbitArc(
  selfPos: LiveApiSchemas["WorldPosition"],
  targetPos: LiveApiSchemas["WorldPosition"],
  orbitSign: 1 | -1,
  desiredRadius = 13.0,
  steps = 5,
): LiveApiSchemas["WorldPosition"][] {
  const dx = selfPos.coords.x - targetPos.coords.x;
  const dy = selfPos.coords.y - targetPos.coords.y;
  const startRadius = Math.max(3.0, Math.hypot(dx, dy));
  const startAngle = Math.atan2(dy, dx);
  const stepAngle = 0.38 * orbitSign; // ~21.8 deg per segment (well within h3d's 35 deg curve limit)
  const outdoor = !isIndoorLandblock(selfPos.landblockId);

  const waypoints: LiveApiSchemas["WorldPosition"][] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const r = startRadius + (desiredRadius - startRadius) * t;
    const angle = startAngle + stepAngle * i;
    const wx = targetPos.coords.x + Math.cos(angle) * r;
    const wy = targetPos.coords.y + Math.sin(angle) * r;
    if (outdoor) {
      waypoints.push(
        offsetOutdoorPosition(
          selfPos,
          wx - selfPos.coords.x,
          wy - selfPos.coords.y,
          selfPos.coords.z,
        ),
      );
    } else {
      waypoints.push({
        landblockId: toUint32(selfPos.landblockId),
        coords: { x: wx, y: wy, z: selfPos.coords.z },
        rotation: IDENTITY_ROTATION,
      });
    }
  }
  return waypoints;
}

/**
 * Cast a 3-ray lateral/backward wall feeler (`4.5m`) perpendicular to `self -> target` so
 * circle-strafing cleanly bounces off dungeon walls/pillars instead of grinding into them.
 */
/** Optional spatial hazard inputs so circle-strafing steers away from unaggroed adds and bounds drift. */
export interface StrafeAvoidanceContext {
  /** Positions of nearby living hostiles that are NOT currently attacking us. */
  unaggroedHostiles: readonly LiveApiSchemas["WorldPosition"][];
  /** Initial fight anchor position used as a soft leash against drifting into unpulled spawns. */
  anchorPos?: LiveApiSchemas["WorldPosition"] | null;
}

function evaluateStrafeStepSafety(
  selfPos: LiveApiSchemas["WorldPosition"],
  stepPos: LiveApiSchemas["WorldPosition"],
  avoidance?: StrafeAvoidanceContext,
): { entersAddBubble: boolean; anchorDriftDelta: number; pastAnchorLeash: boolean } {
  if (!avoidance) {
    return { entersAddBubble: false, anchorDriftDelta: 0, pastAnchorLeash: false };
  }
  let entersAddBubble = false;
  for (const addPos of avoidance.unaggroedHostiles) {
    const curDist = worldDistance(selfPos, addPos);
    const nextDist = worldDistance(stepPos, addPos);
    if (
      curDist !== null &&
      nextDist !== null &&
      nextDist < curDist - 0.1 &&
      nextDist < UNAGGROED_ADD_BUFFER_M
    ) {
      entersAddBubble = true;
      break;
    }
  }
  let anchorDriftDelta = 0;
  let pastAnchorLeash = false;
  if (avoidance.anchorPos) {
    const curAnchorDist = worldDistance(selfPos, avoidance.anchorPos);
    const nextAnchorDist = worldDistance(stepPos, avoidance.anchorPos);
    if (curAnchorDist !== null && nextAnchorDist !== null) {
      pastAnchorLeash = curAnchorDist > KITE_ANCHOR_SOFT_LEASH_M;
      anchorDriftDelta = nextAnchorDist - curAnchorDist;
    }
  }
  return { entersAddBubble, anchorDriftDelta, pastAnchorLeash };
}

/**
 * Probe lateral & backpedal clearance around `selfPos` via 5 horizontal raycasts, then choose
 * a safe circle-strafe direction that avoids walls, unaggroed add bubbles, and unbounded drift.
 */
export async function chooseClearStrafeDirection(
  ctx: TaskContext,
  selfPos: LiveApiSchemas["WorldPosition"],
  targetPos: LiveApiSchemas["WorldPosition"],
  preferredSign: 1 | -1,
  probeDist = STRAFE_PROBE_DIST_M,
  avoidance?: StrafeAvoidanceContext,
): Promise<{ lateral: "right" | "left" | null; canBackpedal: boolean; nextSign: 1 | -1 }> {
  let fx = targetPos.coords.x - selfPos.coords.x;
  let fy = targetPos.coords.y - selfPos.coords.y;
  const len = Math.hypot(fx, fy);
  if (len < 0.05) {
    fx = 1;
    fy = 0;
  } else {
    fx /= len;
    fy /= len;
  }

  // Right-handed Z-up: right = (fy, -fx), left = (-fy, fx), back = (-fx, -fy), plus back diagonals.
  const invSqrt2 = Math.SQRT1_2;
  const dirRight = { x: fy, y: -fx };
  const dirLeft = { x: -fy, y: fx };
  const dirBack = { x: -fx, y: -fy };
  const dirBackRight = { x: (fy - fx) * invSqrt2, y: (-fx - fy) * invSqrt2 };
  const dirBackLeft = { x: (-fy - fx) * invSqrt2, y: (fx - fy) * invSqrt2 };
  const dirs = [dirRight, dirLeft, dirBack, dirBackRight, dirBackLeft] as const;
  const makeStepPos = (dx: number, dy: number, zOffset: number): LiveApiSchemas["WorldPosition"] =>
    offsetPosition(selfPos, dx * probeDist, dy * probeDist, selfPos.coords.z + zOffset);

  const rays: LiveApiSchemas["RaycastSpec"][] = dirs.map((d) => ({
    from: {
      landblockId: toUint32(selfPos.landblockId),
      coords: { x: selfPos.coords.x, y: selfPos.coords.y, z: selfPos.coords.z + 1.2 },
      rotation: selfPos.rotation,
    },
    to: makeStepPos(d.x, d.y, 1.2),
  }));

  const preview = await ctx.client
    .preview({ kind: "raycast", includeDynamicDoors: true, rays }, ctx.signal)
    .catch(() => null);

  if (preview?.kind !== "raycast" || preview.results.length < 3) {
    return {
      lateral: null,
      canBackpedal: false,
      nextSign: preferredSign,
    };
  }

  const clearance = (hit: { hit?: boolean; distance?: number | null } | undefined): number =>
    hit?.hit ? (hit.distance ?? 0) : probeDist;

  const rightClear = clearance(preview.results[0]);
  const leftClear = clearance(preview.results[1]);
  const backClear = clearance(preview.results[2]);
  const backRightClear = preview.results[3] ? clearance(preview.results[3]) : backClear;
  const backLeftClear = preview.results[4] ? clearance(preview.results[4]) : backClear;

  const rightSafety = evaluateStrafeStepSafety(
    selfPos,
    makeStepPos(dirRight.x, dirRight.y, 0),
    avoidance,
  );
  const leftSafety = evaluateStrafeStepSafety(
    selfPos,
    makeStepPos(dirLeft.x, dirLeft.y, 0),
    avoidance,
  );
  const backSafety = evaluateStrafeStepSafety(
    selfPos,
    makeStepPos(dirBack.x, dirBack.y, 0),
    avoidance,
  );
  const backRightSafety = evaluateStrafeStepSafety(
    selfPos,
    makeStepPos(dirBackRight.x, dirBackRight.y, 0),
    avoidance,
  );
  const backLeftSafety = evaluateStrafeStepSafety(
    selfPos,
    makeStepPos(dirBackLeft.x, dirBackLeft.y, 0),
    avoidance,
  );

  const rightOk = rightClear >= MIN_STRAFE_CLEARANCE_M && !rightSafety.entersAddBubble;
  const leftOk = leftClear >= MIN_STRAFE_CLEARANCE_M && !leftSafety.entersAddBubble;
  const backBaseOk =
    backClear >= MIN_BACKPEDAL_CLEARANCE_M &&
    !backSafety.entersAddBubble &&
    !(backSafety.pastAnchorLeash && backSafety.anchorDriftDelta > 0.5);

  const prefOk = preferredSign === 1 ? rightOk : leftOk;
  const altOk = preferredSign === 1 ? leftOk : rightOk;
  const prefSafety = preferredSign === 1 ? rightSafety : leftSafety;
  const altSafety = preferredSign === 1 ? leftSafety : rightSafety;

  let chosenSign: 1 | -1 | null = null;
  if (prefOk && altOk) {
    // Once drifted past the soft leash, bend orbit back toward cleared anchor ground.
    if (
      prefSafety.pastAnchorLeash &&
      altSafety.anchorDriftDelta + 1.0 < prefSafety.anchorDriftDelta
    ) {
      chosenSign = preferredSign === 1 ? -1 : 1;
    } else {
      chosenSign = preferredSign;
    }
  } else if (prefOk) {
    chosenSign = preferredSign;
  } else if (altOk) {
    chosenSign = preferredSign === 1 ? -1 : 1;
  }

  if (chosenSign !== null) {
    const diagClear = chosenSign === 1 ? backRightClear : backLeftClear;
    const diagSafety = chosenSign === 1 ? backRightSafety : backLeftSafety;
    return {
      lateral: chosenSign === 1 ? "right" : "left",
      canBackpedal:
        backBaseOk &&
        diagClear >= MIN_STRAFE_CLEARANCE_M &&
        !diagSafety.entersAddBubble &&
        !(diagSafety.pastAnchorLeash && diagSafety.anchorDriftDelta > 0.5),
      nextSign: chosenSign,
    };
  }
  return {
    lateral: null,
    canBackpedal: backBaseOk,
    nextSign: preferredSign,
  };
}

/** Issue a non-blocking path-checked combat `steer` (`until: "accepted"`) while keeping casts active. */
async function issueCombatSteer(
  ctx: TaskContext,
  destination: LiveApiSchemas["WorldPosition"],
  indoor: boolean,
): Promise<boolean> {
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
  readonly knownSpells: LiveApiSchemas["SpellDefinitionView"][];
  readonly skillLevels: ReadonlyMap<string, number> | undefined;
  readonly topology: LiveApiSchemas["WorldCellsView"] | null;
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
  lastTargetEngagedAt: number;
  lastMeleeReengageAt: number;
  lastObservedTargetHp: { guid: number; hp: number } | null;
}

interface CombatSessionState {
  sessionStartMs: number;
  visitedCellIds: Set<number>;
  obstructedCooldowns: Map<number, number>;
  losMissStreaks: Map<number, number>;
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
  /** Timestamp of the most recent successful corner-escape `steer`, protected from `drive-pulse` clobbering. */
  lastEscapeSteerAt: number;
  cornerBack: CornerBackState;
  pullRetreating: boolean;
  /** Tracks consecutive physical-approach ticks without closing distance (e.g. target across a pit/ledge). */
  approachStall: { guid: number; lastDist: number; ticks: number } | null;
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
  state.watchdog.lastMeleeReengageAt = 0;
  state.watchdog.lastObservedTargetHp = observedHp;
  resetCancelWatch(state, now);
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
    let cursor = 0;
    for (;;) {
      const page = await ctx.client
        .getEvents({ since: cursor, topics: "combat,chat", limit: 500 }, ctx.signal)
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
    .getEvents({ since: state.cancelWatch.seq, topics: "combat,chat", limit: 100 }, ctx.signal)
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
  state.engagedGuids.delete(prevGuid);
  state.losMissStreaks.delete(prevGuid);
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

  const isExplicit = cfg.explicitGuid !== null || Boolean(cfg.explicitName);
  const ranked = rankHostileCandidates(candidateEntities, {
    selfGuid: self.guid,
    preferredGuid,
    preferredName: cfg.explicitName,
    maxDistance: isExplicit ? Math.max(cfg.maxRange, EXPLICIT_TARGET_SCAN_RADIUS_M) : cfg.maxRange,
    obstructedCooldowns: state.obstructedCooldowns,
    ...(cfg.excludeGuids ? { excludeGuids: cfg.excludeGuids } : {}),
    defensiveOnly: cfg.defensiveOnly,
    recentAttackers,
  });

  const primary = ranked[0] ?? null;
  if (!primary) {
    return null;
  }

  // Verify chest-height LoS (including closed doors) for all combat styles so we never waste
  // time steering into floors/walls/closed doors at mobs on other dungeon levels. For explicit
  // targets behind a door/corner, navigate into range (opening doors) instead of dropping them.
  const batch = ranked.slice(0, 16);
  const losMap = await checkTargetsLineOfSight(ctx, batch, self.position);
  state.lastLosMap = losMap;
  if (losMap.get(primary.guid) !== false) {
    state.losMissStreaks.delete(primary.guid);
    return primary;
  }

  const isAlreadyEngaged = primary.guid === state.currentTargetGuid;
  const stickyEngaged = isAlreadyEngaged && isStickyEngagedTarget(primary);
  if (isAlreadyEngaged) {
    const missLimit =
      stickyEngaged || (isExplicit && recentAttackers.has(primary.guid))
        ? LOW_HP_LOS_MISS_STREAK_LIMIT
        : ENGAGED_LOS_MISS_STREAK_LIMIT;
    const streak = (state.losMissStreaks.get(primary.guid) ?? 0) + 1;
    state.losMissStreaks.set(primary.guid, streak);
    if (streak < missLimit) {
      return primary;
    }
    // Attempt LoS re-acquire (lateral nudge / approach) on explicit, sticky, or actively-attacking
    // targets before blacklisting them onto OBSTRUCTED_COOLDOWN_MS.
    if (self.position && (isExplicit || stickyEngaged || recentAttackers.has(primary.guid))) {
      const reacquire = await attemptReacquireEngagedLos(ctx, self, primary, cfg, state);
      if (reacquire.status === "reacquired") {
        return primary;
      }
      if (reacquire.status === "dead") {
        return null;
      }
    }
  }

  if (isExplicit) {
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
    if (losMap.get(candidate.guid) === false) {
      state.obstructedCooldowns.set(candidate.guid, cooldownUntil);
    }
  }
  return null;
}

const MELEE_WALL_BACK_COOLDOWN_MS = 1_500;
const MELEE_WALL_BACK_PULSE_MS = 500;
const MAX_MELEE_WALL_BACK_PULSES = 4;
const MELEE_CORNER_SCAN_DIST_M = 12.0;
/** Maximum wall distance (m) on both orthogonal rays to qualify as a reachable nearby corner. */
export const MELEE_CORNER_MAX_WALL_DIST_M = 8.0;
const MELEE_CORNER_PINNED_DIST_M = 1.8;
const MELEE_CORNER_OPEN_DIST_M = 2.5;
const CORNER_RAY_COUNT = 8;

export interface MeleeCornerEvaluation {
  /** `true` only when two orthogonal walls hug the fighter (`<= 1.8m`) with open room opposite. */
  pinned: boolean;
  /** World-space XY direction (`atan2(dy, dx)`) pointing straight out of the corner into open room. */
  faceAngleRad: number;
  /** World-space XY direction (`atan2(dy, dx)`) pointing into the corner (for `backward` pulses). */
  backAngleRad: number;
}

/**
 * Evaluate an 8-ray horizontal ring (`angle = i * PI / 4`, `0 = +X East`, CCW) around a melee
 * fighter to distinguish **true corners** (two orthogonal walls meeting) from flat walls or
 * narrow doorways, and pick the best corner direction to back into away from the attacker pack.
 */
export function evaluateMeleeCornerRays(
  hitDistances: readonly (number | null)[],
  preferAwayAngleRad?: number | null,
): MeleeCornerEvaluation | null {
  if (hitDistances.length !== CORNER_RAY_COUNT) return null;

  const isOpen = (idx: number): boolean => {
    const d = hitDistances[idx % CORNER_RAY_COUNT];
    return d === null || d === undefined || d >= MELEE_CORNER_OPEN_DIST_M;
  };

  let best: (MeleeCornerEvaluation & { score: number }) | null = null;
  for (let i = 0; i < CORNER_RAY_COUNT; i++) {
    const d1 = hitDistances[i];
    const d2 = hitDistances[(i + 2) % CORNER_RAY_COUNT];
    if (
      d1 === null ||
      d1 === undefined ||
      d2 === null ||
      d2 === undefined ||
      d1 > MELEE_CORNER_MAX_WALL_DIST_M ||
      d2 > MELEE_CORNER_MAX_WALL_DIST_M
    ) {
      continue;
    }
    // Require open room on the opposite arc so narrow corridors/doorways never count as corners.
    const oppositeOpen = isOpen(i + 4) || isOpen(i + 5) || isOpen(i + 6);
    if (!oppositeOpen) continue;

    const pinned = d1 <= MELEE_CORNER_PINNED_DIST_M && d2 <= MELEE_CORNER_PINNED_DIST_M;
    const backAngleRad = (((i + 1) % CORNER_RAY_COUNT) * Math.PI) / 4;
    const faceAngleRad = (((i + 5) % CORNER_RAY_COUNT) * Math.PI) / 4;

    // Penalize corners that lie behind the attacker centroid so we don't try to walk through mobs.
    let score = Math.hypot(d1, d2);
    if (preferAwayAngleRad !== null && preferAwayAngleRad !== undefined) {
      const alignment = Math.cos(backAngleRad - preferAwayAngleRad);
      if (alignment < -0.2) {
        score += 10;
      } else {
        score -= alignment * 2;
      }
    }

    if (!best || (pinned && !best.pinned) || (pinned === best.pinned && score < best.score)) {
      best = { pinned, faceAngleRad, backAngleRad, score };
    }
  }

  if (!best) return null;
  return {
    pinned: best.pinned,
    faceAngleRad: best.faceAngleRad,
    backAngleRad: best.backAngleRad,
  };
}

/** Build the 8 horizontal chest-height rays used by `evaluateMeleeCornerRays`. */
function buildCornerScanRays(
  selfPos: LiveApiSchemas["WorldPosition"],
): LiveApiSchemas["RaycastSpec"][] {
  const fromZ = selfPos.coords.z + CHEST_RAY_Z_OFFSET_M;
  const rays: LiveApiSchemas["RaycastSpec"][] = [];
  for (let i = 0; i < CORNER_RAY_COUNT; i++) {
    const angle = (i * Math.PI) / 4;
    rays.push({
      from: {
        landblockId: selfPos.landblockId,
        coords: { x: selfPos.coords.x, y: selfPos.coords.y, z: fromZ },
      },
      to: {
        landblockId: selfPos.landblockId,
        coords: {
          x: selfPos.coords.x + Math.cos(angle) * MELEE_CORNER_SCAN_DIST_M,
          y: selfPos.coords.y + Math.sin(angle) * MELEE_CORNER_SCAN_DIST_M,
          z: fromZ,
        },
      },
    });
  }
  return rays;
}

/**
 * Compute the 2D XY centroid of same-cell `attackers` so corner selection prefers backing away
 * from the active pack rather than walking through it.
 */
export function computeAttackerCentroid(
  selfPos: LiveApiSchemas["WorldPosition"],
  attackers: readonly LiveApiSchemas["EntitySummary"][],
): { x: number; y: number } | null {
  let sumX = 0;
  let sumY = 0;
  let count = 0;
  const selfCell = toUint32(selfPos.landblockId);
  for (const attacker of attackers) {
    if (!attacker.position) continue;
    if (toUint32(attacker.position.landblockId) !== selfCell) continue;
    sumX += attacker.position.coords.x;
    sumY += attacker.position.coords.y;
    count++;
  }
  if (count === 0) return null;
  return { x: sumX / count, y: sumY / count };
}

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
  const allowCornerBack =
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
    const cellId = toUint32(self.position.landblockId);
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
            rays: buildCornerScanRays(self.position),
          },
          ctx.signal,
        )
        .catch(() => null);
      if (rayRes?.kind === "raycast" && rayRes.results.length === CORNER_RAY_COUNT) {
        // Always advance cooldown even when no corner exists so open rooms don't spam 8-ray scans every tick.
        state.cornerBack.lastAt = now;
        const hitDistances = rayRes.results.map((r) =>
          r.hit && r.distance != null ? r.distance : null,
        );
        const centroid = computeAttackerCentroid(self.position, activeAttackers);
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
    const strafe = await chooseClearStrafeDirection(
      ctx,
      self.position,
      target.position,
      state.orbitSign,
      undefined,
      {
        unaggroedHostiles,
        anchorPos: cfg.anchorPos,
      },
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
        let bad = state.ineffectiveKindsByTarget.get(targetKey);
        if (!bad) {
          bad = new Set<DamageElement | "nether">();
          state.ineffectiveKindsByTarget.set(targetKey, bad);
        }
        bad.add(curKind);
        state.vulnedGuids.delete(target.guid);
        state.lastDamageProbe = null;
        chosen = selectOffensiveSpell(
          cfg.knownSpells,
          cfg.skillLevels,
          cfg.explicitSpell,
          targetIntel,
          bad,
        );
      }
    } else {
      probe.healthFraction = target.healthFraction;
      probe.zeroDamageStreak = 0;
    }
  }
  return chosen;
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

  if (dist > 24) {
    await ctx.client.command(
      {
        kind: "steer",
        goal: { kind: "approach", target: target.guid, arrivalDistance: 19, gait: "run" },
        maxDurationMs: 4_000,
        stuckTimeoutMs: 2_000,
      },
      { until: "accepted" },
      ctx.signal,
    );
    state.lastSteerAt = Date.now();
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
    const streak = (state.losMissStreaks.get(target.guid) ?? 0) + 1;
    state.losMissStreaks.set(target.guid, streak);
    if (streak >= 3) {
      state.losMissStreaks.delete(target.guid);
      state.obstructedCooldowns.set(target.guid, Date.now() + OBSTRUCTED_COOLDOWN_MS);
      state.currentTargetGuid = null;
    }
    return;
  }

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

/** Return true when `selfPos` is horizontally facing `targetPos` within `MISSILE_FACING_MIN_COS` (~20°). */
export function isFacingTarget(
  selfPos: LiveApiSchemas["WorldPosition"],
  targetPos: LiveApiSchemas["WorldPosition"],
): boolean {
  if (
    !isIndoorLandblock(selfPos.landblockId) &&
    !isIndoorLandblock(targetPos.landblockId) &&
    toUint32(selfPos.landblockId) !== toUint32(targetPos.landblockId)
  ) {
    return false;
  }
  const dx = targetPos.coords.x - selfPos.coords.x;
  const dy = targetPos.coords.y - selfPos.coords.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-3) return true;
  const fwd = forwardUnit2d(selfPos.rotation);
  return (fwd.x * dx + fwd.y * dy) / len >= MISSILE_FACING_MIN_COS;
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
  const now = Date.now();
  if (dist > approachThreshold) {
    const prev = state.approachStall;
    if (prev && prev.guid === target.guid && dist >= prev.lastDist - APPROACH_STALL_MIN_CLOSING_M) {
      prev.ticks += 1;
      if (prev.ticks >= APPROACH_STALL_MAX_TICKS) {
        state.approachStall = null;
        state.obstructedCooldowns.set(target.guid, now + OBSTRUCTED_COOLDOWN_MS);
        state.currentTargetGuid = null;
        await ctx.client
          .command({ kind: "stop-movement" }, { until: "accepted" }, ctx.signal)
          .catch(() => {});
        return;
      }
    } else {
      state.approachStall = { guid: target.guid, lastDist: dist, ticks: 1 };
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
      resolveEffectiveCombatLoadout(ctx.client, ctx.state, ctx.signal).catch(() => null),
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
    lastEscapeSteerAt: 0,
    cornerBack: { cellId: null, count: 0, lastAt: 0, needsReengage: false },
    pullRetreating: false,
    approachStall: null,
    watchdog: {
      lastProgressAt: sessionStartMs,
      lastRealProgressAt: sessionStartMs,
      reflexInterrupts: 0,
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
  const fleeOnOverwhelmed = options.fleeOnOverwhelmed === true;
  const maxActiveAttackers = options.maxActiveAttackers ?? DEFAULT_FLEE_ATTACKER_THRESHOLD;
  const velocityTracker = new VitalVelocityTracker();
  ctx.hud.setProgress([`${cfg.hudPrefix}Style: **${style}**`, "Scanning for hostiles..."]);

  while (!ctx.signal.aborted) {
    await ctx.checkpoint();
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
              cfg.explicitGuid !== null || cfg.explicitName !== null
                ? EXPLICIT_TARGET_SCAN_RADIUS_M
                : ADD_AVOID_SCAN_RADIUS_M,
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
        state.visitedCellIds.add(toUint32(self.position.landblockId));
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
        state.lastMissileAccuracyEventTs = now;
        resetCancelWatch(state, now);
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
      if (
        actionCancelledStall ||
        (cfg.noProgressTimeoutMs > 0 &&
          Date.now() - state.watchdog.lastProgressAt >= cfg.noProgressTimeoutMs)
      ) {
        const deltaZ =
          self.position && target.position
            ? Number((target.position.coords.z - self.position.coords.z).toFixed(2))
            : null;
        const noProgressMs = Date.now() - state.watchdog.lastProgressAt;
        const lastAttackError = state.cancelWatch.lastError ?? "ActionCancelled";
        stallDetails = {
          targetGuid: target.guid,
          targetName: target.name,
          distanceM: Number(dist.toFixed(1)),
          deltaZ,
          combatMode: self.combatMode,
          lastTargetHp: target.healthFraction ?? null,
          noProgressMs,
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
        ctx.beat?.(
          "combat",
          actionCancelledStall
            ? `Combat stalled on ${target.name} (${formatHexId(target.guid)}): ${lastAttackError} x${state.cancelWatch.streak} (0 attacks landed) at ${stallDetails.distanceM}m (dz=${deltaZ ?? "?"}, mode=${self.combatMode}, hp=${hpPctLabel}%${reflexSuffix})`
            : `Combat stalled on ${target.name} (${formatHexId(target.guid)}) at ${stallDetails.distanceM}m (dz=${deltaZ ?? "?"}, mode=${self.combatMode}, hp=${hpPctLabel}%${reflexSuffix})`,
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
          ctx.beat?.("combat", "Summon spawn failed (no room) — pausing retries until moved 5m", {
            summonFailTs,
          });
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
      const shouldStrafe =
        envBlockedReposition ||
        shouldStrafeRangedTarget(
          style,
          cfg.requestedTactic,
          target,
          activeAttackers,
          state.observedCasterKeys,
          state.lastIncomingSpellAt,
          nowMs,
        );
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
        velocityTracker.reset();
        continue;
      }
      if (err instanceof LiveApiError && /busy/i.test(err.message)) {
        await ctx.sleep(COMBAT_TICK_MS);
        continue;
      }
      throw err;
    }
  }

  await ctx.client
    .command({ kind: "stop-combat" }, { until: "accepted" }, ctx.signal)
    .catch(() => {});
  await ctx.client
    .command({ kind: "stop-movement" }, { until: "accepted" }, ctx.signal)
    .catch(() => {});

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
