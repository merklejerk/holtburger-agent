import type { LiveApiSchemas } from "../protocol/types.js";
import type { LiveApiClient } from "./client.js";
import { isIndoorLandblock } from "./spatial.js";
import type { TaskContext } from "./task-runtime.js";

/** Standard vertical delta (m) for same-floor indoor hostiles without requiring a raycast. */
export const SAME_FLOOR_MAX_DZ = 3.5;
/** Maximum vertical delta (m) for open-air dungeon ramp/ledge hostiles verified by clear LoS. */
export const OPEN_AIR_LOS_MAX_DZ = 12;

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

export interface HostileSelectionOptions {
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
/** Chest-height vertical raycast offset (m) above entity feet for combat LoS and wall probes. */
export const CHEST_RAY_Z_OFFSET_M = 1.2;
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
