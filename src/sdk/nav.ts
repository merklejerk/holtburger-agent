import type { LiveApiSchemas } from "../protocol/types.js";
import {
  type BlockedDoorReason,
  checkWatchInPvs,
  classifyBlockedDoor,
  classifyBlockedDoorFacts,
  DEFAULT_DOOR_POLICY,
  type DoorPolicy,
  escapeEdgeDrop,
  escapeSteepSlopeDownhill,
  findCrowdBlockers,
  findIndoorCellCorridor,
  hasInteractionLineOfSight,
  IDENTITY_ROTATION,
  jumpOffDropLip,
  MAX_OUTDOOR_WINDOW_DZ_M,
  makePathGoal,
  type NavWatchSpec,
  offsetOutdoorPosition,
  openNearbyClosedDoors,
  openOrPickDoor,
  resolveCellFloorPosition,
  resolveDropLandingIndex,
  runSteer,
  type SteerResult,
  type SteerTickDirective,
  trimLeadingWaypoints,
  unpinchOutdoorStart,
} from "./nav-primitives.js";
import {
  loadSurvivalResources,
  runSurvivalReflex,
  SPRINT_SURVIVAL_CONFIG,
  type SurvivalConfig,
} from "./reflex.js";
import {
  distance2d,
  distance3d,
  isIndoorLandblock,
  landblockBlock,
  outdoorGlobalXY,
  toUint32,
  worldDistance,
} from "./spatial.js";
import type { TaskContext } from "./task-runtime.js";

export {
  type BlockedDoorReason,
  DEFAULT_DOOR_POLICY,
  type DoorPolicy,
  escapeEdgeDrop,
  hasInteractionLineOfSight,
  matchPortalEntity,
  type NavWatchSpec,
  resolveCellFloorPosition,
  resolveDropLandingIndex,
  resolveOutdoorCoords,
  runSteer,
} from "./nav-primitives.js";

/** Default arrival radius when navigating to a vendor (clears typical shop counters cleanly). */
export const DEFAULT_VENDOR_ARRIVAL_DISTANCE_M = 3.2;
/**
 * Wider fallback arrival radius for indoor vendors standing behind deep shop counters
 * (e.g. Holtburg's shop counter sits ~6.5m from the vendor tile, still within AC counter-use range).
 */
export const MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M = 7.0;

const INDOOR_CORRIDOR_CHUNK = 40;
/** Native h3d `follow-path` supports 1..=128 waypoints; send full drop-bounded segments to avoid mid-run halts. */
const MAX_FOLLOW_PATH_WAYPOINTS = 128;
const OUTDOOR_MIN_SLOPE_Z = 0.76;
const OUTDOOR_RELAXED_SLOPE_Z = 0.7;
/**
 * Slope tiers tried by `outdoor-path`: prefer flatter terrain (`0.76`, then `0.70`) and
 * fall back to `null` (h3d's retail AC slope limit `~0.664`) for steep outdoor ramps.
 */
export const OUTDOOR_SLOPE_TIERS: readonly (number | null)[] = [
  OUTDOOR_MIN_SLOPE_Z,
  OUTDOOR_RELAXED_SLOPE_Z,
  null,
];
/** Finer outdoor grid spacing retried when default 2.0m spacing fails on narrow fort/town staircases. */
export const OUTDOOR_FINE_SPACING_M = 1.0;
/** Maximum straight-line distance for the `OUTDOOR_FINE_SPACING_M` fallback (keeps overland runs fast). */
const OUTDOOR_FINE_SPACING_MAX_DIST_M = 160;
/** Minimum vertical delta between outdoor start and goal before probing building-transit shortcuts. */
const BUILDING_TRANSIT_MIN_DZ_M = 2.0;
/** Maximum vertical / horizontal offset between a rooftop/balcony exit portal and an outdoor destination. */
const BUILDING_TRANSIT_MAX_EXIT_DZ_M = 3.5;
const BUILDING_TRANSIT_MAX_EXIT_DIST_M = 32.0;
/** Vertical separation penalty when ranking outdoor entrances (favors ground doors over rooftop turrets). */
const DOORWAY_VERTICAL_PENALTY = 5.0;
/** Maximum distinct outdoor entrance cells attempted before giving up on doorway bridging. */
const MAX_ENTRANCE_CANDIDATES = 4;
/** Outward offset from doorway `floorCenter` onto the exterior threshold (fits narrow ~2m tower ledges). */
const DOORWAY_EXTERIOR_OFFSET_M = 1.8;
/** Minimum portal height (meters) for an outdoor-facing walk-up service window/counter aperture. */
const MIN_OUTDOOR_WINDOW_HEIGHT_M = 0.8;
/** Preferred and minimum exterior stand-off distances (meters) in front of an outdoor service window. */
const WINDOW_EXTERIOR_OFFSET_M = 1.2;
const MIN_WINDOW_EXTERIOR_OFFSET_M = 0.6;
const MAX_OUTDOOR_ARRIVAL_RADIUS_M = 16.0;
/** Proximity threshold for mid-leg `entities_lifecycle` portal detour replans (h3d enforces actual portal clearance via `avoidPortals: true`). */
export const OUTDOOR_PORTAL_AVOID_RADIUS = 7.5;
/** Slightly wider than one 24m AC terrain quad so replans route around the entire steep face. */
const OUTDOOR_STEEP_AVOID_RADIUS = 26.0;
const MAX_AVOID_OUTDOOR_POSITIONS = 16;
const HORIZON_PREPLAN_DISTANCE_M = 14;
const OUTDOOR_HORIZON_PREPLAN_DISTANCE_M = 30;
const HORIZON_PREPLAN_COOLDOWN_MS = 2_500;
const WATCH_SCAN_INTERVAL_MS = 1_200;
const PROACTIVE_DOOR_CHECK_INTERVAL_MS = 1_800;
const PROACTIVE_PORTAL_CHECK_INTERVAL_MS = 600;
const OUTDOOR_PORTAL_PROACTIVE_SCAN_DISTANCE_M = 60;
const OUTDOOR_PORTAL_MAX_ALTITUDE_DIFF_M = 8.0;
const NO_PROGRESS_DISTANCE_M = 2.5;
const NO_PROGRESS_MIN_REPLANS = 4;
const NO_PROGRESS_WINDOW_MS = 20_000;
/**
 * Maximum distance from the target portal at the last pre-teleport position tick for a
 * mid-navigation teleport to count as entering the intended portal rather than grazing a stray one.
 */
export const TARGET_PORTAL_TELEPORT_RADIUS_M = 8.0;

/** Options for `navigateToPosition`, `navigateToEntity`, and `enterPortal`. */
export interface NavigateOptions {
  /** Final arrival distance in meters (default `2.0`). */
  arrivalDistance?: number;
  /**
   * Optional wider arrival radius retried once automatically if `indoor-path` reports
   * `goal-unreachable` at `arrivalDistance` (e.g. indoor vendors standing behind deep shop counters).
   */
  fallbackArrivalDistance?: number;
  /**
   * When true, an outdoor caller targeting an indoor entity may stop at an exterior walk-up
   * service window/counter within arrival range if torso-height line of sight is unobstructed
   * and walking to the window is no longer than entering through a walkable doorway.
   */
  allowOutdoorWindowReach?: boolean;
  /**
   * When true (`--combat flee`), never bail out with `blocked-by-hostiles`; treat crowding
   * hostiles as temporary avoid zones outdoors and keep replanning past them.
   */
  ignoreHostileBlockers?: boolean;
  /** Movement gait (default `"run"`). */
  gait?: LiveApiSchemas["Gait"];
  /** Maximum planning/steering legs before giving up (default `60`). */
  maxSteps?: number;
  /** Stuck timeout per steering leg in milliseconds (default `2_500`). */
  stuckTimeoutMs?: number;
  /** Maximum downward drop height allowed indoors (default `1.5`m, matching retail EdgeProtection). */
  maxDropHeight?: number;
  /** How to handle closed or locked doors encountered along the route (default `"open-only"`). */
  doorPolicy?: DoorPolicy;
  /** Optional portal GUID to exclude from outdoor portal avoidance (also marks teleport as arrival). */
  excludePortalGuid?: number;
  /** Survival reflex thresholds during navigation (defaults to `SPRINT_SURVIVAL_CONFIG`). */
  survivalConfig?: SurvivalConfig;
  /**
   * Optional ordered follow-on destinations chained seamlessly via lookahead `hot-swap`
   * (zero halt between waypoints when moving across multi-cell indoor routes).
   */
  nextDestinations?: readonly LiveApiSchemas["WorldPosition"][];
  /**
   * Optional PVS entity watch evaluated in stride; returns early with `reason: "spotted-target"`
   * the instant a matching world entity enters detection range.
   */
  watch?: NavWatchSpec;
}

/** Diagnostic record of a steering struggle so callers and the Brain can diagnose issues fast. */
export interface NavIncident {
  cellId: number;
  targetCellId: number;
  kind: "stuck" | "timed-out";
  detail: string;
  elapsedMs: number;
}

/** Structured path failure reason surfaced by `indoor-path`, `outdoor-path`, or building threshold bridging. */
export type PathFailureReason =
  | LiveApiSchemas["IndoorPathFailureReason"]
  | LiveApiSchemas["OutdoorPathFailureReason"]
  | "no-building-entrance";

/** Phase-level timing breakdown for diagnosing navigation bottlenecks and stalls. */
export interface NavTiming {
  totalMs: number;
  steerMs: number;
  planMs: number;
  doorMs: number;
  replans: number;
  hotSwaps: number;
}

/** Terminal result returned by `navigateToPosition` and `navigateToEntity`. */
export interface NavigateResult {
  reached: boolean;
  reason:
    | "arrived"
    | "spotted-target"
    | "teleported"
    | "no-path"
    | BlockedDoorReason
    | "blocked-by-hostiles"
    | "stuck"
    | "max-steps"
    | "missing-target";
  steps: number;
  /** Number of leading destinations completed (primary + chained `nextDestinations`) before returning. */
  completedDestinations: number;
  finalDistance: number | null;
  /** Matched world entity when `reason === "spotted-target"`. */
  spottedEntity?: LiveApiSchemas["EntitySummary"];
  /** Structured h3d `IndoorPathFailureReason` or `OutdoorPathFailureReason` when `reason === "no-path"`. */
  engineFailureReason?: PathFailureReason;
  /** Living hostile GUIDs crowding the player when `reason === "blocked-by-hostiles"`. */
  blockingGuids?: number[];
  /** Closed/locked door GUID when `reason === "locked-door"` or `"lever-locked-door"`. */
  blockingDoorGuid?: number;
  /** Non-fatal or terminal steering incidents recorded during navigation. */
  incidents?: NavIncident[];
  /** Phase-level timing breakdown (total, steering, planning, doors, replans, hot-swaps). */
  timing?: NavTiming;
}

type PathLeg = {
  kind: "path";
  waypoints: LiveApiSchemas["WorldPosition"][];
  dropLips: ReadonlySet<number>;
  isFinal: boolean;
};

type PlannedLeg =
  | PathLeg
  | { kind: "door"; doorGuid: number; approach: LiveApiSchemas["WorldPosition"][] }
  | {
      kind: "unreachable";
      reason: "no-path" | BlockedDoorReason;
      doorGuid?: number;
      engineFailureReason?: PathFailureReason;
      frontierApproach?: LiveApiSchemas["WorldPosition"][];
    };

interface SegmentWindow {
  seg: LiveApiSchemas["WorldPosition"][];
  segEnd: number;
  endsAtDrop: boolean;
  segArrival: number;
  burstTimeoutMs: number;
}

interface NavRunConfig {
  readonly topology: LiveApiSchemas["WorldCellsView"] | null;
  readonly survivalConfig: SurvivalConfig;
  readonly survivalResources: Awaited<ReturnType<typeof loadSurvivalResources>>;
  readonly watch: NavWatchSpec | undefined;
  readonly doorPolicy: DoorPolicy;
  readonly maxDropHeight: number;
  readonly excludePortalGuid: number | undefined;
  readonly arrivalDistance: number;
  readonly gait: LiveApiSchemas["Gait"];
  readonly maxSteps: number;
  readonly stuckTimeoutMs: number;
  readonly teleportedIsSuccess: boolean;
  readonly ignoreHostileBlockers: boolean;
}

interface NavRouteState {
  indoor: boolean;
  destination: LiveApiSchemas["WorldPosition"];
  remainingDestinations: LiveApiSchemas["WorldPosition"][];
  completedDestinations: number;
  avoidCells: Set<number>;
  avoidOutdoorPositions: LiveApiSchemas["OutdoorAvoidZoneSpec"][];
  seenClosedDoorGuids: Set<number>;
  seenOutdoorPortalGuids: Set<number>;
}

interface NavRuntimeState {
  startedAt: number;
  steps: number;
  timing: Omit<NavTiming, "totalMs">;
  incidents: NavIncident[];
  consecutiveStucks: number;
  entityPushRetries: number;
  offMeshRecoveryUsed: boolean;
  frontierApproached: boolean;
  buildingTransitAttempted: boolean;
  avoidedDoor: { guid: number; reason: BlockedDoorReason } | undefined;
  lastPreplanAt: number;
  lastWatchCheckAt: number;
  lastDoorCheckAt: number;
  lastPortalCheckAt: number;
  lastKnownPos: LiveApiSchemas["WorldPosition"] | null;
  /** Position-based no-progress watchdog (independent of inner `consecutiveStucks` resets). */
  lastProgressPos: LiveApiSchemas["WorldPosition"];
  lastProgressAt: number;
  stagnantReplans: number;
}

interface NavRunState {
  readonly cfg: NavRunConfig;
  readonly route: NavRouteState;
  readonly runtime: NavRuntimeState;
}

interface ActiveLegCursor {
  leg: PathLeg;
  idx: number;
  window: SegmentWindow;
  preplannedThisSeg: boolean;
  segStartPos: LiveApiSchemas["WorldPosition"];
}

// ---------------------------------------------------------------------------
// Stage 1: Outdoor <-> Indoor doorway threshold bridge
// ---------------------------------------------------------------------------

/**
 * Single source of truth for entity arrival tolerances across `navigateToEntity` and `travel --entity`:
 * indoor vendors try `DEFAULT_VENDOR_ARRIVAL_DISTANCE_M` first and fall back to
 * `MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M` behind deep shop counters when no explicit override is set,
 * and indoor vendors/NPCs behind exterior service windows opt into `allowOutdoorWindowReach`.
 */
export function resolveEntityArrivalPlan(
  target: Pick<LiveApiSchemas["EntitySummary"], "isVendor" | "position"> &
    Partial<Pick<LiveApiSchemas["EntitySummary"], "category">>,
  explicitDistance?: number | null,
): {
  arrivalDistance: number;
  fallbackArrivalDistance?: number;
  maxAcceptableArrival: number;
  allowOutdoorWindowReach: boolean;
} {
  const hasExplicit = explicitDistance !== undefined && explicitDistance !== null;
  const arrivalDistance = hasExplicit
    ? explicitDistance
    : target.isVendor
      ? DEFAULT_VENDOR_ARRIVAL_DISTANCE_M
      : 2.0;
  const targetIndoor = target.position != null && isIndoorLandblock(target.position.landblockId);
  const fallbackArrivalDistance =
    !hasExplicit &&
    target.isVendor &&
    targetIndoor &&
    MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M > arrivalDistance
      ? MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M
      : undefined;
  const allowOutdoorWindowReach = targetIndoor && (target.isVendor || target.category === "npc");
  return {
    arrivalDistance,
    ...(fallbackArrivalDistance !== undefined ? { fallbackArrivalDistance } : {}),
    maxAcceptableArrival: fallbackArrivalDistance ?? arrivalDistance,
    allowOutdoorWindowReach,
  };
}

/**
 * Check whether an outdoor point (e.g. a newly replicated non-target portal) lies within `radiusM`
 * of any segment of an outdoor waypoint polyline (crossing landblock boundaries continuously).
 */
export function isOutdoorPointNearPath(
  point: LiveApiSchemas["WorldPosition"],
  waypoints: readonly LiveApiSchemas["WorldPosition"][],
  radiusM: number,
): boolean {
  if (waypoints.length === 0 || isIndoorLandblock(point.landblockId)) return false;
  const p = outdoorGlobalXY(point);
  const radiusSq = radiusM * radiusM;

  for (let i = 0; i < waypoints.length; i++) {
    const aPos = waypoints[i];
    if (!aPos || isIndoorLandblock(aPos.landblockId)) continue;
    const bPos = waypoints[i + 1];
    if (!bPos || isIndoorLandblock(bPos.landblockId)) {
      if (Math.abs(point.coords.z - aPos.coords.z) > OUTDOOR_PORTAL_MAX_ALTITUDE_DIFF_M) continue;
      const a = outdoorGlobalXY(aPos);
      const dx = p.x - a.x;
      const dy = p.y - a.y;
      if (dx * dx + dy * dy <= radiusSq) return true;
      continue;
    }

    const a = outdoorGlobalXY(aPos);
    const b = outdoorGlobalXY(bPos);
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const lenSq = abx * abx + aby * aby;
    const t =
      lenSq > 1e-6 ? Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq)) : 0;
    const cx = a.x + abx * t;
    const cy = a.y + aby * t;
    const cz = aPos.coords.z + (bPos.coords.z - aPos.coords.z) * t;
    if (Math.abs(point.coords.z - cz) > OUTDOOR_PORTAL_MAX_ALTITUDE_DIFF_M) continue;
    const dx = p.x - cx;
    const dy = p.y - cy;
    if (dx * dx + dy * dy <= radiusSq) return true;
  }
  return false;
}

/** Build an outdoor `WorldPosition` anchored in `landblockId`'s block offset by `(dx, dy)` at altitude `z`. */
function makeOutdoorBlockPos(
  landblockId: number,
  dx: number,
  dy: number,
  z: number,
): LiveApiSchemas["WorldPosition"] {
  return offsetOutdoorPosition(
    {
      landblockId: landblockBlock(landblockId) | 1,
      coords: { x: 0, y: 0, z },
      rotation: IDENTITY_ROTATION,
    },
    dx,
    dy,
    z,
  );
}

/** Check whether `h3d`'s `indoor-path` can reach within `arrivalRadius` of `destination` (e.g. behind a shop counter). */
async function canReachIndoorWithArrivalRadius(
  ctx: TaskContext,
  from: LiveApiSchemas["WorldPosition"],
  destination: LiveApiSchemas["WorldPosition"],
  arrivalRadius: number,
  maxDropHeight: number,
): Promise<boolean> {
  const preview = await ctx.client
    .preview(
      {
        kind: "indoor-path",
        from,
        to: destination,
        arrivalRadius: Math.min(16, arrivalRadius),
        corridorCellIds: null,
        avoidCellIds: null,
        maxDropHeight,
        spacing: null,
        clearanceRadius: null,
        includeDynamicDoors: true,
        avoidPortals: true,
      },
      ctx.signal,
    )
    .catch(() => null);
  return (
    preview?.kind === "indoor-path" &&
    (preview.reachable || (preview.blockedByDoor !== null && preview.blockedByDoor !== undefined))
  );
}

/** Enumerate all walkable outdoor-facing doorway portals in `topology`. */
function collectOutdoorDoorways(
  topology: LiveApiSchemas["WorldCellsView"],
): Array<{ cell: LiveApiSchemas["CellTopologyView"]; portal: LiveApiSchemas["CellPortalView"] }> {
  const doorways: Array<{
    cell: LiveApiSchemas["CellTopologyView"];
    portal: LiveApiSchemas["CellPortalView"];
  }> = [];
  for (const cell of topology.cells) {
    for (const portal of cell.portals) {
      if (portal.isOutdoor && portal.traversal === "walk") {
        doorways.push({ cell, portal });
      }
    }
  }
  return doorways;
}

interface OutdoorWindowCandidate {
  exteriorPos: LiveApiSchemas["WorldPosition"];
  distFromTarget: number;
}

/**
 * Find exterior stand-points right outside walk-up service windows/stalls connected to
 * `destination`'s indoor cell (directly or via a 1-hop counter/window cell) within `maxReachRadius`.
 */
function collectOutdoorWindowCandidates(
  topology: LiveApiSchemas["WorldCellsView"],
  destination: LiveApiSchemas["WorldPosition"],
  maxReachRadius: number,
): OutdoorWindowCandidate[] {
  if (maxReachRadius <= MIN_WINDOW_EXTERIOR_OFFSET_M) return [];
  const cellById = new Map<number, LiveApiSchemas["CellTopologyView"]>();
  for (const cell of topology.cells) {
    cellById.set(toUint32(cell.cellId), cell);
  }
  const destCell = cellById.get(toUint32(destination.landblockId));
  if (!destCell) return [];

  const adjacentCells: LiveApiSchemas["CellTopologyView"][] = [destCell];
  const seenCellIds = new Set<number>([toUint32(destCell.cellId)]);
  for (const portal of destCell.portals) {
    if (portal.otherCellId == null) continue;
    const neighborId = toUint32(portal.otherCellId);
    if (seenCellIds.has(neighborId)) continue;
    const neighbor = cellById.get(neighborId);
    if (neighbor) {
      seenCellIds.add(neighborId);
      adjacentCells.push(neighbor);
    }
  }

  const candidates: OutdoorWindowCandidate[] = [];
  for (const cell of adjacentCells) {
    for (const portal of cell.portals) {
      if (!portal.isOutdoor || portal.height < MIN_OUTDOOR_WINDOW_HEIGHT_M) continue;
      if (Math.abs(portal.floorCenter.z - destination.coords.z) > MAX_OUTDOOR_WINDOW_DZ_M) continue;
      const distToPortal = distance2d(destination.coords, portal.floorCenter);
      const maxOffset = maxReachRadius - distToPortal - 0.25;
      if (maxOffset < MIN_WINDOW_EXTERIOR_OFFSET_M) continue;

      let ox = 0;
      let oy = 0;
      if (portal.inwardNormal) {
        const nLen = Math.hypot(portal.inwardNormal.x, portal.inwardNormal.y);
        if (nLen > 0.05) {
          ox = -portal.inwardNormal.x / nLen;
          oy = -portal.inwardNormal.y / nLen;
        }
      }
      if (ox === 0 && oy === 0) {
        const dx = portal.floorCenter.x - destination.coords.x;
        const dy = portal.floorCenter.y - destination.coords.y;
        const len = Math.hypot(dx, dy);
        if (len <= 0.05) continue;
        ox = dx / len;
        oy = dy / len;
      }

      const offset = Math.min(WINDOW_EXTERIOR_OFFSET_M, maxOffset);
      const standX = portal.floorCenter.x + ox * offset;
      const standY = portal.floorCenter.y + oy * offset;
      // Measure distance in `destination`'s block frame before `makeOutdoorBlockPos` wraps across landblock edges.
      const distFromTarget = Math.hypot(
        standX - destination.coords.x,
        standY - destination.coords.y,
      );
      if (distFromTarget > maxReachRadius) continue;
      const exteriorPos = makeOutdoorBlockPos(
        destination.landblockId,
        standX,
        standY,
        destination.coords.z,
      );
      candidates.push({ exteriorPos, distFromTarget });
    }
  }
  return candidates;
}

/**
 * Attempt to reach an indoor interactable entity from outdoors via an exterior walk-up service
 * window/counter when torso-height line of sight is unobstructed and no longer than entering
 * through the nearest walkable doorway. Returns `null` to fall back to normal doorway entry.
 */
async function tryReachOutdoorWindow(
  ctx: TaskContext,
  topology: LiveApiSchemas["WorldCellsView"],
  startPos: LiveApiSchemas["WorldPosition"],
  destination: LiveApiSchemas["WorldPosition"],
  entrances: readonly OutdoorDoorway[],
  options: Omit<NavigateOptions, "nextDestinations">,
): Promise<NavigateResult | null> {
  const arrivalRadius = options.arrivalDistance ?? 0;
  const primaryReach = arrivalRadius > 0 ? arrivalRadius : DEFAULT_VENDOR_ARRIVAL_DISTANCE_M;
  const maxReach = Math.max(primaryReach, options.fallbackArrivalDistance ?? 0);

  const directDist = worldDistance(startPos, destination);
  if (
    directDist !== null &&
    directDist <= primaryReach &&
    (await hasInteractionLineOfSight(ctx.client, startPos, destination, ctx.signal))
  ) {
    return {
      reached: true,
      reason: "arrived",
      steps: 0,
      completedDestinations: 1,
      finalDistance: directDist,
    };
  }

  const bestDoorway = entrances[0];
  const bestDoorwayCost = bestDoorway
    ? doorwayOutdoorDistance(startPos, destination.landblockId, bestDoorway.portal) +
      distance3d(bestDoorway.portal.floorCenter, destination.coords)
    : Number.POSITIVE_INFINITY;
  const windowCandidates = collectOutdoorWindowCandidates(topology, destination, maxReach)
    .map((c) => ({
      ...c,
      walkDist: worldDistance(startPos, c.exteriorPos) ?? Number.POSITIVE_INFINITY,
    }))
    .filter((c) => c.walkDist <= bestDoorwayCost)
    .sort((a, b) => a.walkDist - b.walkDist);

  for (const candidate of windowCandidates) {
    if (
      !(await hasInteractionLineOfSight(ctx.client, candidate.exteriorPos, destination, ctx.signal))
    ) {
      continue;
    }
    const approachArrival = Math.max(0.25, Math.min(0.8, maxReach - candidate.distFromTarget));
    const approach = await navigateToPosition(ctx, candidate.exteriorPos, {
      ...options,
      allowOutdoorWindowReach: false,
      arrivalDistance: approachArrival,
    });
    if (!approach.reached) {
      if (
        approach.reason === "spotted-target" ||
        approach.reason === "teleported" ||
        approach.reason === "blocked-by-hostiles"
      ) {
        return approach;
      }
      continue;
    }
    const afterSelf = await ctx.client.getSelf(ctx.signal);
    const finalDist = afterSelf.position ? worldDistance(afterSelf.position, destination) : null;
    if (
      afterSelf.position &&
      finalDist !== null &&
      finalDist <= maxReach &&
      (await hasInteractionLineOfSight(ctx.client, afterSelf.position, destination, ctx.signal))
    ) {
      ctx.beat?.(
        "nav",
        `Reached indoor target across exterior walk-up window (${finalDist.toFixed(1)}m)`,
        { distance: Number(finalDist.toFixed(1)) },
      );
      return {
        reached: true,
        reason: "arrived",
        steps: approach.steps,
        completedDestinations: 1,
        finalDistance: finalDist,
        ...(approach.incidents ? { incidents: approach.incidents } : {}),
        ...(approach.timing ? { timing: approach.timing } : {}),
      };
    }
  }
  return null;
}

interface OutdoorDoorway {
  cell: LiveApiSchemas["CellTopologyView"];
  portal: LiveApiSchemas["CellPortalView"];
}

/**
 * Compute outdoor ranking cost from `startPos` to an outdoor-facing doorway portal in `destination`'s block.
 * Penalizes vertical separation so ground-level courtyard entrances outrank closer-XY rooftop turrets.
 */
function doorwayOutdoorDistance(
  startPos: LiveApiSchemas["WorldPosition"],
  destinationBlockId: number,
  portal: LiveApiSchemas["CellPortalView"],
): number {
  const portalWorldPos: LiveApiSchemas["WorldPosition"] = {
    landblockId: landblockBlock(destinationBlockId) | 1,
    coords: portal.floorCenter,
    rotation: IDENTITY_ROTATION,
  };
  const dist = worldDistance(startPos, portalWorldPos);
  if (dist === null) return Number.POSITIVE_INFINITY;
  return dist + Math.abs(portal.floorCenter.z - startPos.coords.z) * DOORWAY_VERTICAL_PENALTY;
}

/** Rank walkable outdoor-facing doorway portals in `topology` by ascending `score`, deduplicated per cell. */
function rankDoorwayPortals(
  topology: LiveApiSchemas["WorldCellsView"],
  score: (
    cell: LiveApiSchemas["CellTopologyView"],
    portal: LiveApiSchemas["CellPortalView"],
  ) => number | null,
): OutdoorDoorway[] {
  const bestByCell = new Map<number, OutdoorDoorway & { cost: number }>();
  for (const { cell, portal } of collectOutdoorDoorways(topology)) {
    const cost = score(cell, portal);
    if (cost === null) continue;
    const cellKey = toUint32(cell.cellId);
    const prev = bestByCell.get(cellKey);
    if (!prev || cost < prev.cost) {
      bestByCell.set(cellKey, { cell, portal, cost });
    }
  }
  return [...bestByCell.values()]
    .sort((a, b) => a.cost - b.cost)
    .map(({ cell, portal }) => ({ cell, portal }));
}

/**
 * Fallback doorway lookup for behind-counter NPCs/vendors whose cells are separated by
 * `traversal: "none"` counter portals: rank outdoor doorways by 3D-penalized proximity and ask `h3d`'s
 * `indoor-path` preview with `arrivalRadius` so `h3d` remains the single source of truth.
 */
async function findDoorwaysByArrivalRadius(
  ctx: TaskContext,
  topology: LiveApiSchemas["WorldCellsView"],
  startPos: LiveApiSchemas["WorldPosition"],
  destination: LiveApiSchemas["WorldPosition"],
  arrivalRadius: number,
  maxDropHeight: number,
): Promise<OutdoorDoorway[]> {
  const candidates = rankDoorwayPortals(topology, (_cell, portal) =>
    doorwayOutdoorDistance(startPos, destination.landblockId, portal),
  );
  const reachable: OutdoorDoorway[] = [];
  for (const candidate of candidates) {
    if (
      await canReachIndoorWithArrivalRadius(
        ctx,
        resolveCellFloorPosition(candidate.cell),
        destination,
        arrivalRadius,
        maxDropHeight,
      )
    ) {
      reachable.push(candidate);
      if (reachable.length >= MAX_ENTRANCE_CANDIDATES) break;
    }
  }
  return reachable;
}

async function bridgeThresholdIfNeeded(
  ctx: TaskContext,
  startPos: LiveApiSchemas["WorldPosition"],
  destination: LiveApiSchemas["WorldPosition"],
  options: NavigateOptions,
  gait: LiveApiSchemas["Gait"],
  stuckTimeoutMs: number,
  maxDropHeight: number,
): Promise<NavigateResult | null> {
  const { nextDestinations: _omitted, ...bridgeOptions } = options;
  const startIndoor = isIndoorLandblock(startPos.landblockId);
  const goalIndoor = isIndoorLandblock(destination.landblockId);
  if (!startIndoor && !goalIndoor) return null;

  // Query topology for the indoor side so we find resident cave/building mouths across landblock borders.
  const indoorBlockId = !startIndoor && goalIndoor ? destination.landblockId : startPos.landblockId;
  const topology = await ctx.client
    .getWorldCells({ landblock: indoorBlockId }, ctx.signal)
    .catch(() => null);

  // Indoor -> Indoor across two separate town buildings (same or different landblocks):
  // if no indoor corridor connects start to destination, exit the current building first so
  // outdoor-path can bridge across the street and re-enter the target building.
  let crossBuildingExit = false;
  if (startIndoor && goalIndoor) {
    if (!topology) return null;
    const sameBlock =
      landblockBlock(startPos.landblockId) === landblockBlock(destination.landblockId);
    let connected =
      sameBlock &&
      findIndoorCellCorridor(
        topology.cells,
        startPos.landblockId,
        destination.landblockId,
        maxDropHeight,
      ) !== null;
    const arrivalRadius = options.arrivalDistance ?? 0;
    if (!connected && sameBlock && arrivalRadius > 0) {
      connected = await canReachIndoorWithArrivalRadius(
        ctx,
        startPos,
        destination,
        arrivalRadius,
        maxDropHeight,
      );
    }
    if (connected) return null;
    crossBuildingExit = true;
  }

  if (!startIndoor && goalIndoor && (!topology || topology.cells.length === 0)) {
    const blockTarget = makeOutdoorBlockPos(
      destination.landblockId,
      destination.coords.x,
      destination.coords.y,
      destination.coords.z,
    );
    const approach = await navigateToPosition(ctx, blockTarget, {
      ...bridgeOptions,
      arrivalDistance: 12,
    });
    const afterSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
    if (
      afterSelf?.position &&
      landblockBlock(afterSelf.position.landblockId) === landblockBlock(destination.landblockId)
    ) {
      return navigateToPosition(ctx, destination, options);
    }
    return approach;
  }

  if (!topology) return null;

  if (!startIndoor && goalIndoor) {
    let entrances = rankDoorwayPortals(topology, (cell, portal) => {
      if (
        !findIndoorCellCorridor(topology.cells, cell.cellId, destination.landblockId, maxDropHeight)
      ) {
        return null;
      }
      return doorwayOutdoorDistance(startPos, destination.landblockId, portal);
    });
    const arrivalRadius = options.arrivalDistance ?? 0;
    if (entrances.length === 0 && arrivalRadius > 0) {
      entrances = await findDoorwaysByArrivalRadius(
        ctx,
        topology,
        startPos,
        destination,
        arrivalRadius,
        maxDropHeight,
      );
    }

    // For interactable indoor vendors/NPCs with an exterior walk-up service window, prefer
    // standing directly outside the window over detouring around the building through a doorway.
    if (options.allowOutdoorWindowReach) {
      const windowResult = await tryReachOutdoorWindow(
        ctx,
        topology,
        startPos,
        destination,
        entrances,
        bridgeOptions,
      );
      if (windowResult) return windowResult;
    }

    if (entrances.length === 0) return null;

    const doorPolicy = options.doorPolicy ?? DEFAULT_DOOR_POLICY;
    let lastFailure: NavigateResult | null = null;
    for (const entrance of entrances.slice(0, MAX_ENTRANCE_CANDIDATES)) {
      const normal = entrance.portal.inwardNormal ?? null;
      const exteriorPos = makeOutdoorBlockPos(
        destination.landblockId,
        entrance.portal.floorCenter.x + (normal ? -normal.x * DOORWAY_EXTERIOR_OFFSET_M : 0),
        entrance.portal.floorCenter.y + (normal ? -normal.y * DOORWAY_EXTERIOR_OFFSET_M : 0),
        entrance.portal.floorCenter.z,
      );
      const approach = await navigateToPosition(ctx, exteriorPos, {
        ...bridgeOptions,
        arrivalDistance: 1.0,
      });
      if (!approach.reached) {
        if (
          approach.reason === "spotted-target" ||
          approach.reason === "teleported" ||
          approach.reason === "blocked-by-hostiles"
        ) {
          return approach;
        }
        if (!lastFailure || approach.reason !== "no-path") {
          lastFailure = approach;
        }
        continue;
      }

      const entrancePortalPos: LiveApiSchemas["WorldPosition"] = {
        landblockId: entrance.cell.cellId,
        coords: entrance.portal.floorCenter,
        rotation: IDENTITY_ROTATION,
      };
      await openNearbyClosedDoors(ctx, 4.5, doorPolicy, {
        kind: "near-point",
        pos: entrancePortalPos,
        maxDistance: 2.2,
      });
      const insideCoords = normal
        ? {
            x: entrance.portal.floorCenter.x + normal.x * 2.5,
            y: entrance.portal.floorCenter.y + normal.y * 2.5,
            z: entrance.portal.floorCenter.z,
          }
        : resolveCellFloorPosition(entrance.cell).coords;
      const stepInsideGoal = {
        kind: "move-to" as const,
        destination: {
          landblockId: entrance.cell.cellId,
          coords: insideCoords,
          rotation: IDENTITY_ROTATION,
        },
        arrivalDistance: 1.0,
        finalHeading: null,
        gait,
      };
      const stepRes = await runSteer(ctx, stepInsideGoal, stuckTimeoutMs, 10_000);
      if (
        stepRes.outcome !== "arrived" &&
        stepRes.stuckDetail?.reason === "closed-door" &&
        stepRes.stuckDetail.blockingEntity
      ) {
        const opened = await openOrPickDoor(ctx, stepRes.stuckDetail.blockingEntity, doorPolicy);
        if (opened) {
          await runSteer(ctx, stepInsideGoal, stuckTimeoutMs, 10_000);
        }
      }
      const afterSelf = await ctx.client.getSelf(ctx.signal);
      if (afterSelf.position && isIndoorLandblock(afterSelf.position.landblockId)) {
        return navigateToPosition(ctx, destination, options);
      }
      lastFailure = {
        reached: false,
        reason: "stuck",
        steps: approach.steps + 1,
        completedDestinations: 0,
        finalDistance: null,
      };
    }
    return lastFailure;
  }

  // Indoor -> Outdoor: navigate indoors to nearest walkable exit portal, then step outside.
  let bestExit: {
    cell: LiveApiSchemas["CellTopologyView"];
    portal: LiveApiSchemas["CellPortalView"];
    corridor: number[];
  } | null = null;
  for (const candidate of collectOutdoorDoorways(topology)) {
    const corridor = findIndoorCellCorridor(
      topology.cells,
      startPos.landblockId,
      candidate.cell.cellId,
      maxDropHeight,
    );
    if (!corridor) continue;
    if (!bestExit || corridor.length < bestExit.corridor.length) {
      bestExit = { ...candidate, corridor };
    }
  }
  if (!bestExit) return null;
  const exit = bestExit;

  if (toUint32(exit.cell.cellId) !== toUint32(startPos.landblockId)) {
    // Target the cell's interior floor point rather than `exit.portal.floorCenter` (which sits on
    // the exterior boundary plane and can fail `indoor-path` with `goal-off-mesh` on thin vestibules).
    const prevCellId =
      exit.corridor.length >= 2 ? exit.corridor[exit.corridor.length - 2] : undefined;
    const toExit = await navigateToPosition(ctx, resolveCellFloorPosition(exit.cell, prevCellId), {
      ...bridgeOptions,
      arrivalDistance: 1.2,
    });
    if (!toExit.reached) return toExit;
  }

  const exitPortalPos: LiveApiSchemas["WorldPosition"] = {
    landblockId: exit.cell.cellId,
    coords: exit.portal.floorCenter,
    rotation: IDENTITY_ROTATION,
  };
  await openNearbyClosedDoors(ctx, 4.5, options.doorPolicy ?? DEFAULT_DOOR_POLICY, {
    kind: "near-point",
    pos: exitPortalPos,
    maxDistance: 2.2,
  });
  const normal = exit.portal.inwardNormal ?? null;
  let outDx = normal ? -normal.x * 4.0 : 0;
  let outDy = normal ? -normal.y * 4.0 : 0;
  if (!normal) {
    const ox = exit.portal.floorCenter.x - exit.cell.origin.x;
    const oy = exit.portal.floorCenter.y - exit.cell.origin.y;
    const len = Math.hypot(ox, oy);
    if (len > 0.05) {
      outDx = (ox / len) * 4.0;
      outDy = (oy / len) * 4.0;
    }
  }
  const outsidePos = makeOutdoorBlockPos(
    startPos.landblockId,
    exit.portal.floorCenter.x + outDx,
    exit.portal.floorCenter.y + outDy,
    exit.portal.floorCenter.z,
  );
  await runSteer(
    ctx,
    { kind: "move-to", destination: outsidePos, arrivalDistance: 0.8, finalHeading: null, gait },
    stuckTimeoutMs,
    8_000,
  );
  if (crossBuildingExit) {
    const afterSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
    if (afterSelf?.position && !isIndoorLandblock(afterSelf.position.landblockId)) {
      return navigateToPosition(ctx, destination, options);
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Stage 2: Unified leg planner (`indoor-path` | `outdoor-path` -> `PlannedLeg`)
// ---------------------------------------------------------------------------

async function planLeg(
  ctx: TaskContext,
  selfPos: LiveApiSchemas["WorldPosition"],
  destination: LiveApiSchemas["WorldPosition"],
  params: {
    indoor: boolean;
    topology: LiveApiSchemas["WorldCellsView"] | null;
    avoidCells: ReadonlySet<number>;
    avoidOutdoorPositions?: readonly LiveApiSchemas["OutdoorAvoidZoneSpec"][];
    arrivalRadius?: number;
    maxDropHeight: number;
  },
): Promise<PlannedLeg> {
  // Never pass an indoor WorldPosition to outdoor-path (h3d rejects it with 400) or vice versa.
  if (params.indoor && !isIndoorLandblock(selfPos.landblockId)) {
    return { kind: "unreachable", reason: "no-path", engineFailureReason: "no-building-entrance" };
  }
  if (!params.indoor && isIndoorLandblock(selfPos.landblockId)) {
    return { kind: "unreachable", reason: "no-path" };
  }
  if (params.indoor && isIndoorLandblock(selfPos.landblockId)) {
    const fullCorridor = params.topology
      ? findIndoorCellCorridor(
          params.topology.cells,
          selfPos.landblockId,
          destination.landblockId,
          params.maxDropHeight,
          params.avoidCells.size > 0 ? params.avoidCells : undefined,
        )
      : null;

    const isChunked = Boolean(fullCorridor && fullCorridor.length > INDOOR_CORRIDOR_CHUNK);
    const chunkCorridor =
      isChunked && fullCorridor ? fullCorridor.slice(0, INDOOR_CORRIDOR_CHUNK) : null;

    let planDest = destination;
    if (chunkCorridor && params.topology) {
      const targetId = chunkCorridor[chunkCorridor.length - 1];
      const prevId = chunkCorridor[chunkCorridor.length - 2];
      const targetCell = params.topology.cells.find((c) => toUint32(c.cellId) === targetId);
      if (targetCell) {
        planDest = resolveCellFloorPosition(targetCell, prevId);
      }
    }

    // Leave corridorCellIds unset by default so h3d's two-pass door-aware indoor-path
    // can route around closed doors instead of being pinned to static BFS cells.
    const avoidCellIds = params.avoidCells.size > 0 ? Array.from(params.avoidCells) : null;
    const indoorArrivalRadius =
      !isChunked && params.arrivalRadius !== undefined && params.arrivalRadius > 0
        ? Math.min(16, params.arrivalRadius)
        : null;
    let preview = await ctx.client.preview(
      {
        kind: "indoor-path",
        from: null,
        to: planDest,
        arrivalRadius: indoorArrivalRadius,
        corridorCellIds: null,
        avoidCellIds,
        maxDropHeight: params.maxDropHeight,
        spacing: null,
        clearanceRadius: null,
        includeDynamicDoors: true,
        avoidPortals: true,
      },
      ctx.signal,
    );
    if (
      preview.kind === "indoor-path" &&
      !preview.reachable &&
      preview.blockedByDoor == null &&
      chunkCorridor
    ) {
      preview = await ctx.client.preview(
        {
          kind: "indoor-path",
          from: null,
          to: planDest,
          arrivalRadius: indoorArrivalRadius,
          corridorCellIds: chunkCorridor,
          avoidCellIds,
          maxDropHeight: params.maxDropHeight,
          spacing: null,
          clearanceRadius: null,
          includeDynamicDoors: true,
          avoidPortals: true,
        },
        ctx.signal,
      );
    }
    if (preview.kind !== "indoor-path") {
      return { kind: "unreachable", reason: "no-path" };
    }
    if (!preview.reachable) {
      if (preview.blockedByDoor !== null && preview.blockedByDoor !== undefined) {
        return { kind: "door", doorGuid: preview.blockedByDoor, approach: preview.waypoints };
      }
      return {
        kind: "unreachable",
        reason: "no-path",
        ...(preview.failureReason ? { engineFailureReason: preview.failureReason } : {}),
      };
    }
    return {
      kind: "path",
      waypoints: preview.waypoints,
      dropLips: new Set(preview.dropWaypointIndices ?? []),
      isFinal: !isChunked,
    };
  }

  // Outdoor: rely on h3d's native `avoidPortals: true` (auto-exempts portals covering `to`)
  // alongside any dynamic obstacle/steep-slope `avoidOutdoorPositions`.
  const avoidPositions = params.avoidOutdoorPositions ?? [];
  const arrivalRadius =
    params.arrivalRadius !== undefined && params.arrivalRadius > 0
      ? Math.min(MAX_OUTDOOR_ARRIVAL_RADIUS_M, params.arrivalRadius)
      : null;

  const queryOutdoorPath = (minSlopeNormalZ: number | null, spacing: number | null = null) =>
    ctx.client.preview(
      {
        kind: "outdoor-path",
        from: null,
        to: destination,
        arrivalRadius,
        avoidPortals: true,
        avoidPositions: avoidPositions.length > 0 ? [...avoidPositions] : null,
        clearanceRadius: null,
        spacing,
        minSlopeNormalZ,
        includeDynamicDoors: true,
      },
      ctx.signal,
    );

  let preview: Awaited<ReturnType<typeof queryOutdoorPath>> | null = null;
  let safeFrontier: LiveApiSchemas["WorldPosition"][] | null = null;
  for (const slopeZ of OUTDOOR_SLOPE_TIERS) {
    preview = await queryOutdoorPath(slopeZ, null);
    if (
      preview.kind !== "outdoor-path" ||
      preview.reachable ||
      (preview.blockedByDoor !== null && preview.blockedByDoor !== undefined)
    ) {
      break;
    }
    // Preserve the strictest tier's closest-frontier prefix so unreachable goals don't
    // march into steeper terrain on a relaxed fallback.
    if (safeFrontier === null && preview.waypoints.length > 0) {
      safeFrontier = preview.waypoints;
    }
  }
  // Retry short/elevated outdoor legs with finer 1.0m grid spacing when 2.0m steps over narrow stairs.
  if (
    preview?.kind === "outdoor-path" &&
    !preview.reachable &&
    (preview.blockedByDoor === null || preview.blockedByDoor === undefined)
  ) {
    const directDist = worldDistance(selfPos, destination);
    if (directDist !== null && directDist <= OUTDOOR_FINE_SPACING_MAX_DIST_M) {
      const finePreview = await queryOutdoorPath(null, OUTDOOR_FINE_SPACING_M);
      if (
        finePreview.kind === "outdoor-path" &&
        (finePreview.reachable ||
          (finePreview.blockedByDoor !== null && finePreview.blockedByDoor !== undefined))
      ) {
        preview = finePreview;
      }
    }
  }
  if (preview?.kind !== "outdoor-path") {
    return { kind: "unreachable", reason: "no-path" };
  }
  if (!preview.reachable) {
    if (preview.blockedByDoor !== null && preview.blockedByDoor !== undefined) {
      return { kind: "door", doorGuid: preview.blockedByDoor, approach: preview.waypoints };
    }
    const frontierApproach =
      safeFrontier ?? (preview.waypoints.length > 0 ? preview.waypoints : null);
    return {
      kind: "unreachable",
      reason: "no-path",
      ...(preview.failureReason ? { engineFailureReason: preview.failureReason } : {}),
      ...(frontierApproach ? { frontierApproach } : {}),
    };
  }
  return {
    kind: "path",
    waypoints: preview.waypoints,
    dropLips: new Set<number>(),
    isFinal: preview.reachedGoal,
  };
}

function tryAvoidLeverDoorCell(
  doorEntity: LiveApiSchemas["EntitySummary"],
  selfCellId: number,
  topology: LiveApiSchemas["WorldCellsView"] | null,
  avoidCells: Set<number>,
): boolean {
  const doorCell = doorEntity.position ? toUint32(doorEntity.position.landblockId) : null;
  if (doorCell !== null && doorCell !== selfCellId && !avoidCells.has(doorCell)) {
    avoidCells.add(doorCell);
    return true;
  }
  if (!doorEntity.position || !topology) return false;
  const curTopo = topology.cells.find((c) => toUint32(c.cellId) === selfCellId);
  let nearestOther: number | null = null;
  let nearestDist = Number.POSITIVE_INFINITY;
  for (const p of curTopo?.portals ?? []) {
    if (p.otherCellId === null || p.otherCellId === undefined) continue;
    const d = distance3d(doorEntity.position.coords, p.floorCenter);
    if (d < nearestDist) {
      nearestDist = d;
      nearestOther = toUint32(p.otherCellId);
    }
  }
  if (nearestOther !== null && !avoidCells.has(nearestOther)) {
    avoidCells.add(nearestOther);
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Stage 3: Unified streaming navigation executor
// ---------------------------------------------------------------------------

function buildNavTiming(state: NavRunState): NavTiming {
  return {
    totalMs: Math.max(0, Date.now() - state.runtime.startedAt),
    ...state.runtime.timing,
  };
}

/** Run `planLeg` through one timing/tracing boundary so every replan and preplan is accounted for. */
async function planLegTracked(
  ctx: TaskContext,
  phase: "plan-leg" | "horizon-preplan" | "door-detour-plan" | "portal-detour-plan",
  fromPos: LiveApiSchemas["WorldPosition"],
  destination: LiveApiSchemas["WorldPosition"],
  state: NavRunState,
  indoor = state.route.indoor,
): Promise<PlannedLeg> {
  const planStart = Date.now();
  const leg = await planLeg(ctx, fromPos, destination, {
    indoor,
    topology: state.cfg.topology,
    avoidCells: state.route.avoidCells,
    avoidOutdoorPositions: state.route.avoidOutdoorPositions,
    arrivalRadius: state.cfg.arrivalDistance,
    maxDropHeight: state.cfg.maxDropHeight,
  });
  const durationMs = Date.now() - planStart;
  state.runtime.timing.planMs += durationMs;
  ctx.trace?.(phase, {
    durationMs,
    kind: leg.kind,
    waypoints: leg.kind === "path" ? leg.waypoints.length : 0,
    ...(leg.kind === "unreachable" && leg.engineFailureReason
      ? { failureReason: leg.engineFailureReason }
      : {}),
    cellId: toUint32(fromPos.landblockId),
  });
  return leg;
}

function finalizeResult(
  state: NavRunState,
  res: Omit<NavigateResult, "steps" | "completedDestinations" | "incidents" | "timing">,
): NavigateResult {
  return {
    ...res,
    steps: state.runtime.steps,
    completedDestinations: state.route.completedDestinations,
    ...(state.runtime.incidents.length > 0 ? { incidents: state.runtime.incidents } : {}),
    timing: buildNavTiming(state),
  };
}

function spottedResult(
  state: NavRunState,
  entity: LiveApiSchemas["EntitySummary"],
): NavigateResult {
  return finalizeResult(state, {
    reached: true,
    reason: "spotted-target",
    spottedEntity: entity,
    finalDistance: entity.distanceToSelf ?? null,
  });
}

function recordPreTeleportPos(
  state: NavRunState,
  pos: LiveApiSchemas["WorldPosition"] | null | undefined,
): void {
  if (!pos) return;
  if (worldDistance(pos, state.route.destination) !== null) {
    state.runtime.lastKnownPos = pos;
  }
}

function teleportedResult(state: NavRunState): NavigateResult {
  const distBeforeTeleport = state.runtime.lastKnownPos
    ? worldDistance(state.runtime.lastKnownPos, state.route.destination)
    : null;
  const enteredTargetPortal =
    state.cfg.teleportedIsSuccess &&
    state.route.remainingDestinations.length === 0 &&
    distBeforeTeleport !== null &&
    distBeforeTeleport <= TARGET_PORTAL_TELEPORT_RADIUS_M;
  return finalizeResult(state, {
    reached: enteredTargetPortal,
    reason: "teleported",
    finalDistance: enteredTargetPortal ? 0 : distBeforeTeleport,
  });
}

function advanceDestinationQueue(state: NavRunState): boolean {
  if (state.route.remainingDestinations.length === 0) return false;
  state.route.completedDestinations++;
  state.route.destination =
    state.route.remainingDestinations.shift() as LiveApiSchemas["WorldPosition"];
  state.route.indoor = isIndoorLandblock(state.route.destination.landblockId);
  state.runtime.avoidedDoor = undefined;
  state.runtime.stagnantReplans = 0;
  return true;
}

async function handleDoorLeg(
  ctx: TaskContext,
  leg: Extract<PlannedLeg, { kind: "door" }>,
  selfPos: LiveApiSchemas["WorldPosition"],
  distNow: number,
  state: NavRunState,
): Promise<NavigateResult | "replan"> {
  const doorEntity = (
    await ctx.client
      .getEntities(
        { category: "door", maxDistance: 60, limit: 40, includeFacts: true, worldOnly: true },
        ctx.signal,
      )
      .catch(() => [] as LiveApiSchemas["EntitySummary"][])
  ).find((d) => toUint32(d.guid) === toUint32(leg.doorGuid));

  const doorReason = classifyBlockedDoorFacts(doorEntity?.facts);
  const cannotOpenUnderPolicy =
    state.cfg.doorPolicy === "avoid" ||
    doorReason === "lever-locked-door" ||
    (state.cfg.doorPolicy === "open-only" && doorEntity?.facts?.isLocked === true);

  if (cannotOpenUnderPolicy) {
    if (
      doorEntity &&
      state.route.indoor &&
      tryAvoidLeverDoorCell(
        doorEntity,
        toUint32(selfPos.landblockId),
        state.cfg.topology,
        state.route.avoidCells,
      )
    ) {
      state.runtime.avoidedDoor = { guid: leg.doorGuid, reason: doorReason };
      return "replan";
    }
    return finalizeResult(state, {
      reached: false,
      reason: doorReason,
      finalDistance: distNow,
      blockingDoorGuid: leg.doorGuid,
    });
  }

  if (leg.approach.length > 0) {
    state.runtime.steps++;
    const approachStart = Date.now();
    const approach = await runSteer(
      ctx,
      makePathGoal(leg.approach, state.route.indoor ? 0.75 : 1.5, 1.0, state.cfg.gait),
      state.cfg.stuckTimeoutMs,
      25_000,
    );
    state.runtime.timing.steerMs += Date.now() - approachStart;
    if (approach.outcome === "teleported") {
      return teleportedResult(state);
    }
    if (approach.outcome !== "arrived" && approach.stuckDetail?.reason !== "closed-door") {
      const afterPos = (await ctx.client.getSelf(ctx.signal).catch(() => null))?.position;
      const distToDoor =
        afterPos && doorEntity?.position
          ? (worldDistance(afterPos, doorEntity.position) ?? Number.POSITIVE_INFINITY)
          : Number.POSITIVE_INFINITY;
      if (distToDoor > 5.0) {
        state.runtime.incidents.push({
          cellId: toUint32(afterPos?.landblockId ?? selfPos.landblockId),
          targetCellId: toUint32(doorEntity?.position?.landblockId ?? selfPos.landblockId),
          kind: approach.outcome === "timed-out" ? "timed-out" : "stuck",
          detail: approach.stuckDetail?.reason ?? "door-approach-failed",
          elapsedMs: Date.now() - approachStart,
        });
        if (++state.runtime.consecutiveStucks >= 2) {
          return finalizeResult(state, {
            reached: false,
            reason: "stuck",
            finalDistance: afterPos ? worldDistance(afterPos, state.route.destination) : distNow,
          });
        }
        return "replan";
      }
    }
  }

  const doorStart = Date.now();
  const opened = await openOrPickDoor(ctx, leg.doorGuid, state.cfg.doorPolicy);
  const doorMs = Date.now() - doorStart;
  state.runtime.timing.doorMs += doorMs;
  ctx.trace?.("door-leg", { durationMs: doorMs, doorGuid: leg.doorGuid, opened });
  if (opened) {
    state.runtime.consecutiveStucks = 0;
    return "replan";
  }
  return finalizeResult(state, {
    reached: false,
    reason: doorReason,
    finalDistance: distNow,
    blockingDoorGuid: leg.doorGuid,
  });
}

function computeSegmentWindow(leg: PathLeg, startIdx: number, state: NavRunState): SegmentWindow {
  let segEnd = startIdx;
  const maxEnd = Math.min(leg.waypoints.length - 1, startIdx + MAX_FOLLOW_PATH_WAYPOINTS - 1);
  while (segEnd < maxEnd && !leg.dropLips.has(segEnd)) {
    segEnd++;
  }
  const seg = leg.waypoints.slice(startIdx, segEnd + 1);
  const isLastSeg = segEnd === leg.waypoints.length - 1;
  const endsAtDrop = leg.dropLips.has(segEnd);
  const isOverallFinal = isLastSeg && leg.isFinal && state.route.remainingDestinations.length === 0;
  // When `indoor-path` / `outdoor-path` already terminated `seg`'s final waypoint short of
  // `destination` (e.g. at a shop counter edge via `arrivalRadius`), subtract that offset so
  // `follow-path` doesn't double-count `arrivalDistance` and stop well short of the counter.
  const finalWp = seg[seg.length - 1];
  const endpointOffset =
    isOverallFinal && finalWp ? (worldDistance(finalWp, state.route.destination) ?? 0) : 0;
  const segArrival = isOverallFinal
    ? Math.max(0.75, state.cfg.arrivalDistance - endpointOffset)
    : endsAtDrop
      ? 0.6
      : state.route.indoor
        ? 0.8
        : 2.5;

  let segDist = 0;
  for (let i = 1; i < seg.length; i++) {
    const a = seg[i - 1];
    const b = seg[i];
    if (a && b) segDist += worldDistance(a, b) ?? 0;
  }
  const burstTimeoutMs = Math.max(
    20_000,
    Math.min(180_000, Math.ceil((segDist / 2.5) * 1000) + 15_000),
  );
  return { seg, segEnd, endsAtDrop, segArrival, burstTimeoutMs };
}

/** Trim a freshly planned leg against `selfPos`, replace `cursor`, and build a `hot-swap` directive. */
function applyHotSwapLeg(
  nextLeg: PathLeg,
  selfPos: LiveApiSchemas["WorldPosition"],
  cursor: ActiveLegCursor,
  state: NavRunState,
  countStep: boolean,
): SteerTickDirective | null {
  if (nextLeg.waypoints.length === 0) return null;
  const trimmed = trimLeadingWaypoints(nextLeg.waypoints, selfPos, nextLeg.dropLips);
  if (trimmed.waypoints.length === 0) return null;
  cursor.leg = { ...nextLeg, waypoints: trimmed.waypoints, dropLips: trimmed.dropLips };
  cursor.idx = 0;
  cursor.window = computeSegmentWindow(cursor.leg, 0, state);
  cursor.preplannedThisSeg = false;
  cursor.segStartPos = selfPos;
  if (countStep) state.runtime.steps++;
  state.runtime.timing.hotSwaps++;
  return {
    kind: "hot-swap",
    goal: makePathGoal(
      cursor.window.seg,
      state.route.indoor ? 0.75 : 1.5,
      cursor.window.segArrival,
      state.cfg.gait,
    ),
    maxDurationMs: cursor.window.burstTimeoutMs,
  };
}

/** Proactively replan an indoor detour when a newly replicated closed door enters PVS ahead. */
async function tryProactiveDoorDetour(
  ctx: TaskContext,
  selfPos: LiveApiSchemas["WorldPosition"],
  cursor: ActiveLegCursor,
  state: NavRunState,
): Promise<SteerTickDirective | null> {
  const doors = await ctx.client
    .getEntities(
      { category: "door", maxDistance: 22, limit: 20, includeFacts: true, worldOnly: true },
      ctx.signal,
    )
    .catch(() => [] as LiveApiSchemas["EntitySummary"][]);
  const newClosed = doors.filter(
    (d) => d.facts?.isOpen === false && !state.route.seenClosedDoorGuids.has(toUint32(d.guid)),
  );
  if (newClosed.length === 0) return null;
  for (const d of newClosed) state.route.seenClosedDoorGuids.add(toUint32(d.guid));

  const replan = await planLegTracked(
    ctx,
    "door-detour-plan",
    selfPos,
    state.route.destination,
    state,
    true,
  );
  return replan.kind === "path" ? applyHotSwapLeg(replan, selfPos, cursor, state, false) : null;
}

/**
 * Proactively replan an outdoor detour when a newly replicated non-target portal enters range
 * along our active steering polyline (preventing mid-leg accidental portal grazing).
 */
async function tryProactivePortalDetour(
  ctx: TaskContext,
  selfPos: LiveApiSchemas["WorldPosition"],
  cursor: ActiveLegCursor,
  state: NavRunState,
): Promise<SteerTickDirective | null> {
  const portals = await ctx.client
    .getEntities(
      {
        category: "portal",
        maxDistance: OUTDOOR_PORTAL_PROACTIVE_SCAN_DISTANCE_M,
        limit: 32,
        worldOnly: true,
      },
      ctx.signal,
    )
    .catch(() => [] as LiveApiSchemas["EntitySummary"][]);

  const activePolyline = [selfPos, ...cursor.window.seg];
  let hazardDetected = false;
  for (const portal of portals) {
    const guid = toUint32(portal.guid);
    if (state.route.seenOutdoorPortalGuids.has(guid)) continue;
    state.route.seenOutdoorPortalGuids.add(guid);
    if (!portal.position || isIndoorLandblock(portal.position.landblockId)) continue;
    if (
      state.cfg.excludePortalGuid !== undefined &&
      guid === toUint32(state.cfg.excludePortalGuid)
    ) {
      continue;
    }
    const dToGoal = worldDistance(portal.position, state.route.destination);
    if (dToGoal !== null && dToGoal <= 5.0) continue;
    if (!isOutdoorPointNearPath(portal.position, activePolyline, OUTDOOR_PORTAL_AVOID_RADIUS)) {
      continue;
    }
    hazardDetected = true;
  }
  if (!hazardDetected) return null;

  // Replan through h3d's native `avoidPortals: true` solver now that the portal is resident.
  const replan = await planLegTracked(
    ctx,
    "portal-detour-plan",
    selfPos,
    state.route.destination,
    state,
    false,
  );
  return replan.kind === "path" ? applyHotSwapLeg(replan, selfPos, cursor, state, false) : null;
}

/** Pre-plan the next segment, receding horizon, or chained destination in flight to avoid stops. */
async function tryHorizonPreplan(
  ctx: TaskContext,
  midSelf: LiveApiSchemas["SelfView"],
  cursor: ActiveLegCursor,
  state: NavRunState,
): Promise<SteerTickDirective | null> {
  const hasMoreInLeg = cursor.window.segEnd < cursor.leg.waypoints.length - 1;
  const needsHorizonNext = !hasMoreInLeg && !cursor.leg.isFinal;
  const needsNextDest =
    !hasMoreInLeg && cursor.leg.isFinal && state.route.remainingDestinations.length > 0;

  if (
    cursor.window.endsAtDrop ||
    cursor.preplannedThisSeg ||
    (!hasMoreInLeg && !needsHorizonNext && !needsNextDest) ||
    !midSelf.position ||
    !midSelf.navigation ||
    state.runtime.steps >= state.cfg.maxSteps ||
    Date.now() - state.runtime.lastPreplanAt < HORIZON_PREPLAN_COOLDOWN_MS
  ) {
    return null;
  }

  const wpCount = midSelf.navigation.waypointCount ?? 1;
  const wpIdx = midSelf.navigation.waypointIndex ?? 0;
  const remainingWps = Math.max(0, wpCount - 1 - wpIdx);
  if (remainingWps > 2) return null;
  const segLast = cursor.window.seg[cursor.window.seg.length - 1];
  const distToSegEnd = segLast ? worldDistance(midSelf.position, segLast) : null;
  const preplanDist = state.route.indoor
    ? HORIZON_PREPLAN_DISTANCE_M
    : OUTDOOR_HORIZON_PREPLAN_DISTANCE_M;
  const nearEnd = distToSegEnd !== null ? distToSegEnd <= preplanDist : remainingWps <= 1;
  if (!nearEnd) return null;

  cursor.preplannedThisSeg = true;
  state.runtime.lastPreplanAt = Date.now();
  if (hasMoreInLeg) {
    const nextStart = cursor.window.segEnd + 1;
    cursor.idx = nextStart;
    cursor.window = computeSegmentWindow(cursor.leg, nextStart, state);
    cursor.preplannedThisSeg = false;
    cursor.segStartPos = midSelf.position;
    state.runtime.steps++;
    return {
      kind: "hot-swap",
      goal: makePathGoal(
        cursor.window.seg,
        state.route.indoor ? 0.75 : 1.5,
        cursor.window.segArrival,
        state.cfg.gait,
      ),
      maxDurationMs: cursor.window.burstTimeoutMs,
    };
  }

  const nextDest = needsNextDest
    ? (state.route.remainingDestinations[0] as LiveApiSchemas["WorldPosition"])
    : state.route.destination;
  const nextIndoor = isIndoorLandblock(nextDest.landblockId);
  if (
    nextIndoor !== state.route.indoor ||
    isIndoorLandblock(midSelf.position.landblockId) !== nextIndoor
  ) {
    return null;
  }

  const nextLeg = await planLegTracked(
    ctx,
    "horizon-preplan",
    midSelf.position,
    nextDest,
    state,
    nextIndoor,
  );
  if (nextLeg.kind !== "path") return null;

  if (needsNextDest) {
    advanceDestinationQueue(state);
  }
  return applyHotSwapLeg(nextLeg, midSelf.position, cursor, state, true);
}

/** Classify and attempt local recovery for a non-arrived steering outcome (`stuck` / `timed-out`). */
async function handleSteerFailure(
  ctx: TaskContext,
  steer: SteerResult,
  cursor: ActiveLegCursor,
  selfPos: LiveApiSchemas["WorldPosition"],
  legStartMs: number,
  state: NavRunState,
): Promise<NavigateResult | "replan"> {
  const afterPos = (await ctx.client.getSelf(ctx.signal).catch(() => null))?.position;
  const afterDist = afterPos ? worldDistance(afterPos, state.route.destination) : null;
  const moved = afterPos ? (worldDistance(cursor.segStartPos, afterPos) ?? 0) : 0;

  state.runtime.incidents.push({
    cellId: toUint32(afterPos?.landblockId ?? selfPos.landblockId),
    targetCellId: toUint32(
      cursor.leg.waypoints[cursor.window.segEnd]?.landblockId ??
        state.route.destination.landblockId,
    ),
    kind: steer.outcome === "timed-out" ? "timed-out" : "stuck",
    detail:
      steer.outcome === "timed-out"
        ? `burst(${cursor.window.seg.length})`
        : (steer.stuckDetail?.reason ?? "unknown"),
    elapsedMs: Date.now() - legStartMs,
  });

  if (steer.outcome === "timed-out") {
    const crowd = await findCrowdBlockers(ctx);
    if (crowd.length > 0) {
      return finalizeResult(state, {
        reached: false,
        reason: "blocked-by-hostiles",
        finalDistance: afterDist,
        blockingGuids: crowd,
      });
    }
    if (moved >= 5.0) {
      state.runtime.consecutiveStucks = 0;
      return "replan";
    }
    if (++state.runtime.consecutiveStucks >= 2) {
      return finalizeResult(state, { reached: false, reason: "stuck", finalDistance: afterDist });
    }
    return "replan";
  }

  if (steer.stuckDetail?.reason === "closed-door" && steer.stuckDetail.blockingEntity) {
    const doorStart = Date.now();
    const opened = await openOrPickDoor(
      ctx,
      steer.stuckDetail.blockingEntity,
      state.cfg.doorPolicy,
    );
    const doorMs = Date.now() - doorStart;
    state.runtime.timing.doorMs += doorMs;
    ctx.trace?.("door-stuck", {
      durationMs: doorMs,
      doorGuid: steer.stuckDetail.blockingEntity,
      opened,
    });
    if (opened) {
      state.runtime.consecutiveStucks = 0;
      return "replan";
    }
    const doorReason = await classifyBlockedDoor(ctx, steer.stuckDetail.blockingEntity);
    return finalizeResult(state, {
      reached: false,
      reason: doorReason,
      finalDistance: afterDist,
      blockingDoorGuid: steer.stuckDetail.blockingEntity,
    });
  }

  const stuckReason = steer.stuckDetail?.reason;
  const isTerrainStuck = stuckReason === "steep-slope" || stuckReason === "edge-drop";

  if (!isTerrainStuck) {
    const nearbyDoorStart = Date.now();
    const nearbyDoors = await openNearbyClosedDoors(ctx, 4.5, state.cfg.doorPolicy, {
      kind: "along-path",
      from: afterPos ?? selfPos,
      waypoints: cursor.window.seg,
    });
    if (nearbyDoors.status !== "none") {
      const nearbyDoorMs = Date.now() - nearbyDoorStart;
      state.runtime.timing.doorMs += nearbyDoorMs;
      ctx.trace?.("door-nearby", { durationMs: nearbyDoorMs, status: nearbyDoors.status });
    }
    if (nearbyDoors.status === "opened") {
      state.runtime.consecutiveStucks = 0;
      state.runtime.entityPushRetries = 0;
      return "replan";
    }
    if (nearbyDoors.status === "locked") {
      return finalizeResult(state, {
        reached: false,
        reason: nearbyDoors.reason,
        finalDistance: afterDist,
        blockingDoorGuid: nearbyDoors.lockedDoorGuid,
      });
    }
  }

  if (
    stuckReason === "edge-drop" &&
    cursor.window.endsAtDrop &&
    cursor.window.segEnd + 1 < cursor.leg.waypoints.length
  ) {
    const landingIdx = resolveDropLandingIndex(
      cursor.leg.waypoints,
      cursor.leg.dropLips,
      cursor.window.segEnd,
    );
    const dropOutcome = await jumpOffDropLip(
      ctx,
      cursor.leg.waypoints[landingIdx] as LiveApiSchemas["WorldPosition"],
    );
    if (dropOutcome === "teleported") {
      return teleportedResult(state);
    }
    if (dropOutcome === "cleared" || dropOutcome === "descended") {
      state.runtime.consecutiveStucks = 0;
      return "replan";
    }
  }

  if (stuckReason === "edge-drop" && afterPos) {
    const edgeOutcome = await escapeEdgeDrop(
      ctx,
      afterPos,
      cursor.leg.waypoints.slice(cursor.idx),
      state.cfg.maxDropHeight,
    );
    if (edgeOutcome === "teleported") {
      return teleportedResult(state);
    }
    if (edgeOutcome === "escaped") {
      state.runtime.consecutiveStucks = 0;
      return "replan";
    }
  }

  const blockingGuid =
    stuckReason === "entity" && steer.stuckDetail?.blockingEntity
      ? steer.stuckDetail.blockingEntity
      : null;
  const crowd = isTerrainStuck ? [] : await findCrowdBlockers(ctx);

  // Distinguish hostile blockers from non-hostile solid props/NPCs so we detour around signs/NPCs
  // instead of misreporting them as `blocked-by-hostiles`.
  let hostileEntityStuck = false;
  if (blockingGuid !== null) {
    const blockingDetail = await ctx.client
      .getEntityDetail(blockingGuid, undefined, ctx.signal)
      .catch(() => null);
    if (blockingDetail && !blockingDetail.isHostile) {
      const obstaclePos = blockingDetail.position;
      const alreadyAvoided =
        obstaclePos != null &&
        state.route.avoidOutdoorPositions.some(
          (a) =>
            (worldDistance(a.position, obstaclePos) ?? Number.POSITIVE_INFINITY) <=
            (a.radius ?? 3.0),
        );
      if (
        !state.route.indoor &&
        obstaclePos &&
        !alreadyAvoided &&
        state.route.avoidOutdoorPositions.length < MAX_AVOID_OUTDOOR_POSITIONS
      ) {
        state.route.avoidOutdoorPositions.push({
          position: obstaclePos,
          radius: 3.0,
        });
      }
    } else {
      hostileEntityStuck = true;
    }
  }

  if (hostileEntityStuck || crowd.length > 0) {
    if (state.cfg.ignoreHostileBlockers) {
      if (
        !state.route.indoor &&
        afterPos &&
        state.route.avoidOutdoorPositions.length < MAX_AVOID_OUTDOOR_POSITIONS
      ) {
        state.route.avoidOutdoorPositions.push({ position: afterPos, radius: 3.5 });
      }
      if (++state.runtime.consecutiveStucks >= 3) {
        return finalizeResult(state, { reached: false, reason: "stuck", finalDistance: afterDist });
      }
      return "replan";
    }
    if (hostileEntityStuck && state.runtime.entityPushRetries === 0) {
      state.runtime.entityPushRetries++;
      return "replan";
    }
    const blockingGuids = crowd.length > 0 ? crowd : blockingGuid !== null ? [blockingGuid] : [];
    return finalizeResult(state, {
      reached: false,
      reason: "blocked-by-hostiles",
      finalDistance: afterDist,
      blockingGuids,
    });
  }

  const repeatedTerrainSpot =
    !state.route.indoor &&
    isTerrainStuck &&
    afterPos != null &&
    state.route.avoidOutdoorPositions.some(
      (a) =>
        (worldDistance(a.position, afterPos) ?? Number.POSITIVE_INFINITY) <=
        (a.radius ?? OUTDOOR_STEEP_AVOID_RADIUS),
    );
  if (moved >= 10.0 && !repeatedTerrainSpot) {
    state.runtime.consecutiveStucks = 0;
  }
  if (!state.route.indoor && isTerrainStuck && afterPos) {
    if (
      !repeatedTerrainSpot &&
      state.route.avoidOutdoorPositions.length < MAX_AVOID_OUTDOOR_POSITIONS
    ) {
      state.route.avoidOutdoorPositions.push({
        position: afterPos,
        radius: OUTDOOR_STEEP_AVOID_RADIUS,
      });
    }
    if (
      stuckReason === "steep-slope" &&
      steer.stuckDetail?.normal &&
      state.runtime.consecutiveStucks === 0
    ) {
      await escapeSteepSlopeDownhill(ctx, afterPos, steer.stuckDetail.normal);
    }
  }
  if (++state.runtime.consecutiveStucks >= 2) {
    return finalizeResult(state, { reached: false, reason: "stuck", finalDistance: afterDist });
  }
  return "replan";
}

async function executePathLeg(
  ctx: TaskContext,
  initialLeg: PathLeg,
  selfPos: LiveApiSchemas["WorldPosition"],
  state: NavRunState,
): Promise<NavigateResult | "replan" | "completed"> {
  const trimmedInit = trimLeadingWaypoints(initialLeg.waypoints, selfPos, initialLeg.dropLips);
  const startLeg: PathLeg =
    trimmedInit.waypoints.length > 0
      ? { ...initialLeg, waypoints: trimmedInit.waypoints, dropLips: trimmedInit.dropLips }
      : initialLeg;
  const cursor: ActiveLegCursor = {
    leg: startLeg,
    idx: 0,
    window: computeSegmentWindow(startLeg, 0, state),
    preplannedThisSeg: false,
    segStartPos: selfPos,
  };

  while (cursor.idx < cursor.leg.waypoints.length && state.runtime.steps < state.cfg.maxSteps) {
    await ctx.checkpoint();
    cursor.window = computeSegmentWindow(cursor.leg, cursor.idx, state);
    cursor.preplannedThisSeg = false;
    let spottedEntity: LiveApiSchemas["EntitySummary"] | null = null;

    state.runtime.steps++;
    const legStartMs = Date.now();
    const steer = await runSteer(
      ctx,
      makePathGoal(
        cursor.window.seg,
        state.route.indoor ? 0.75 : 1.5,
        cursor.window.segArrival,
        state.cfg.gait,
      ),
      state.cfg.stuckTimeoutMs,
      cursor.window.burstTimeoutMs,
      {
        watchEntities: true,
        onTick: async (midSelf, { sawEntityEvent }): Promise<SteerTickDirective> => {
          recordPreTeleportPos(state, midSelf.position);
          const survival = await runSurvivalReflex(
            ctx,
            midSelf,
            state.cfg.survivalResources,
            state.cfg.survivalConfig,
            { nonBlocking: true },
          );
          if (survival.acted) return { kind: "in-stride-action" };

          const now = Date.now();
          if (
            state.cfg.watch &&
            (sawEntityEvent || now - state.runtime.lastWatchCheckAt >= WATCH_SCAN_INTERVAL_MS)
          ) {
            state.runtime.lastWatchCheckAt = now;
            const match = await checkWatchInPvs(ctx, midSelf.guid, state.cfg.watch);
            if (match) {
              spottedEntity = match;
              return { kind: "stop" };
            }
          }

          if (
            state.route.indoor &&
            sawEntityEvent &&
            midSelf.position &&
            now - state.runtime.lastDoorCheckAt >= PROACTIVE_DOOR_CHECK_INTERVAL_MS
          ) {
            state.runtime.lastDoorCheckAt = now;
            const detour = await tryProactiveDoorDetour(ctx, midSelf.position, cursor, state);
            if (detour) return detour;
          }

          if (
            !state.route.indoor &&
            sawEntityEvent &&
            midSelf.position &&
            now - state.runtime.lastPortalCheckAt >= PROACTIVE_PORTAL_CHECK_INTERVAL_MS
          ) {
            state.runtime.lastPortalCheckAt = now;
            const detour = await tryProactivePortalDetour(ctx, midSelf.position, cursor, state);
            if (detour) return detour;
          }

          const horizon = await tryHorizonPreplan(ctx, midSelf, cursor, state);
          return horizon ?? { kind: "continue" };
        },
      },
    );
    const steerElapsed = Date.now() - legStartMs;
    state.runtime.timing.steerMs += steerElapsed;
    ctx.trace?.("steer-end", {
      durationMs: steerElapsed,
      outcome: steer.outcome,
      ...(steer.stuckDetail?.reason ? { stuckReason: steer.stuckDetail.reason } : {}),
      waypoints: cursor.window.seg.length,
    });

    if (spottedEntity) {
      return spottedResult(state, spottedEntity);
    }

    if (steer.outcome === "teleported") {
      return teleportedResult(state);
    }

    if (steer.outcome === "arrived") {
      state.runtime.consecutiveStucks = 0;
      state.runtime.entityPushRetries = 0;
      cursor.segStartPos = cursor.window.seg[cursor.window.seg.length - 1] ?? cursor.segStartPos;
      if (cursor.window.endsAtDrop && cursor.window.segEnd + 1 < cursor.leg.waypoints.length) {
        const landingIdx = resolveDropLandingIndex(
          cursor.leg.waypoints,
          cursor.leg.dropLips,
          cursor.window.segEnd,
        );
        const dropOutcome = await jumpOffDropLip(
          ctx,
          cursor.leg.waypoints[landingIdx] as LiveApiSchemas["WorldPosition"],
        );
        if (dropOutcome === "teleported") {
          return teleportedResult(state);
        }
        if (dropOutcome === "failed") {
          return finalizeResult(state, {
            reached: false,
            reason: "stuck",
            finalDistance: worldDistance(selfPos, state.route.destination),
          });
        }
        if (dropOutcome === "descended") {
          // Landed on an intermediate tier of a multi-tier drop — replan from the new Z.
          return "replan";
        }
        cursor.idx = landingIdx + 1;
      } else {
        cursor.idx = cursor.window.segEnd + 1;
      }
      if (cursor.idx < cursor.leg.waypoints.length) {
        const midSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
        if (midSelf?.position) cursor.segStartPos = midSelf.position;
        if (
          midSelf &&
          (
            await runSurvivalReflex(
              ctx,
              midSelf,
              state.cfg.survivalResources,
              state.cfg.survivalConfig,
            )
          ).acted
        ) {
          return "replan";
        }
      }
      continue;
    }

    return handleSteerFailure(ctx, steer, cursor, selfPos, legStartMs, state);
  }

  return "completed";
}

/**
 * Resolve the outdoor landing position outside a building exit portal. For vertical doors, steps
 * outward along `-inwardNormal`; for horizontal rooftop hatches (`inwardNormal === null`), picks
 * the closest flat outdoor surface at deck elevation (`±0.5m`) to avoid parapet walls and stairwell holes.
 */
async function resolveRoofExitPosition(
  ctx: TaskContext,
  destinationBlockId: number,
  exit: OutdoorDoorway,
  floorCenterOutdoor: LiveApiSchemas["WorldPosition"],
): Promise<LiveApiSchemas["WorldPosition"]> {
  const normal = exit.portal.inwardNormal ?? null;
  if (normal) {
    return makeOutdoorBlockPos(
      destinationBlockId,
      exit.portal.floorCenter.x - normal.x * DOORWAY_EXTERIOR_OFFSET_M,
      exit.portal.floorCenter.y - normal.y * DOORWAY_EXTERIOR_OFFSET_M,
      exit.portal.floorCenter.z,
    );
  }
  const deckSurfaces = await ctx.client
    .preview(
      {
        kind: "walkable-surfaces",
        center: floorCenterOutdoor,
        cellIds: null,
        radius: 6,
        minZOffset: -0.5,
        maxZOffset: 0.5,
        clearanceRadius: 0.35,
        limit: 10,
        checkJumpReachable: false,
        from: null,
      },
      ctx.signal,
    )
    .catch(() => null);
  if (deckSurfaces?.kind === "walkable-surfaces") {
    const bestDeck = deckSurfaces.surfaces
      .filter((s) => !isIndoorLandblock(s.position.landblockId))
      .sort(
        (a, b) =>
          distance3d(a.position.coords, exit.portal.floorCenter) -
          distance3d(b.position.coords, exit.portal.floorCenter),
      )[0];
    if (bestDeck) {
      return bestDeck.position;
    }
  }
  return floorCenterOutdoor;
}

/**
 * Outdoor -> Indoor -> Outdoor building-transit fallback for rooftop/balcony destinations
 * unreachable by outdoor terrain alone (e.g. a vendor on a watchtower roof accessed via an
 * interior spiral staircase and rooftop hatch).
 */
async function tryOutdoorBuildingTransit(
  ctx: TaskContext,
  selfPos: LiveApiSchemas["WorldPosition"],
  destination: LiveApiSchemas["WorldPosition"],
  options: NavigateOptions,
  cfg: NavRunConfig,
): Promise<
  | { kind: "no-cells" }
  | { kind: "no-route" }
  | { kind: "transited" }
  | { kind: "terminal"; result: NavigateResult }
> {
  const topology = await ctx.client
    .getWorldCells({ landblock: destination.landblockId }, ctx.signal)
    .catch(() => null);
  if (!topology || topology.cells.length === 0) {
    return { kind: "no-cells" };
  }

  const allDoorways = collectOutdoorDoorways(topology);
  const exitCandidates = rankDoorwayPortals(topology, (cell, portal) => {
    if (Math.abs(portal.floorCenter.z - destination.coords.z) > BUILDING_TRANSIT_MAX_EXIT_DZ_M) {
      return null;
    }
    const exitWorldPos = makeOutdoorBlockPos(
      destination.landblockId,
      portal.floorCenter.x,
      portal.floorCenter.y,
      portal.floorCenter.z,
    );
    const dist = worldDistance(exitWorldPos, destination);
    if (dist === null || dist > BUILDING_TRANSIT_MAX_EXIT_DIST_M) return null;
    const exitCellId = toUint32(cell.cellId);
    const exitDzFromSelf = Math.abs(portal.floorCenter.z - selfPos.coords.z);
    // Require a distinct entrance portal closer to our current elevation connected indoors to `cell`.
    const hasLowerEntrance = allDoorways.some(
      (entry) =>
        toUint32(entry.cell.cellId) !== exitCellId &&
        Math.abs(entry.portal.floorCenter.z - selfPos.coords.z) < exitDzFromSelf - 1.5 &&
        findIndoorCellCorridor(topology.cells, entry.cell.cellId, exitCellId, cfg.maxDropHeight) !==
          null,
    );
    return hasLowerEntrance ? dist : null;
  });

  if (exitCandidates.length === 0) {
    return { kind: "no-route" };
  }

  const arrivalRadius =
    cfg.arrivalDistance > 0 ? Math.min(MAX_OUTDOOR_ARRIVAL_RADIUS_M, cfg.arrivalDistance) : null;
  const {
    nextDestinations: _omittedNext,
    fallbackArrivalDistance: _omittedFallback,
    ...transitOptions
  } = options;

  for (const exit of exitCandidates.slice(0, 3)) {
    const normal = exit.portal.inwardNormal ?? null;
    const floorCenterOutdoor = makeOutdoorBlockPos(
      destination.landblockId,
      exit.portal.floorCenter.x,
      exit.portal.floorCenter.y,
      exit.portal.floorCenter.z,
    );
    const exitOutdoorPos = await resolveRoofExitPosition(
      ctx,
      destination.landblockId,
      exit,
      floorCenterOutdoor,
    );

    const previewRoof = async (spacing: number | null) =>
      ctx.client
        .preview(
          {
            kind: "outdoor-path",
            from: exitOutdoorPos,
            to: destination,
            arrivalRadius,
            avoidPortals: true,
            avoidPositions: null,
            clearanceRadius: null,
            spacing,
            minSlopeNormalZ: null,
            includeDynamicDoors: true,
          },
          ctx.signal,
        )
        .catch(() => null);

    let roofPreview = await previewRoof(null);
    if (roofPreview?.kind === "outdoor-path" && !roofPreview.reachable) {
      roofPreview = await previewRoof(OUTDOOR_FINE_SPACING_M);
    }
    if (roofPreview?.kind !== "outdoor-path" || !roofPreview.reachable) {
      continue;
    }

    // Reuse `navigateToPosition` to the indoor exit cell: `bridgeThresholdIfNeeded` automatically
    // picks the closest ground-level entrance, enters, and climbs the interior corridor to `exit`.
    const indoorClimb = await navigateToPosition(ctx, resolveCellFloorPosition(exit.cell), {
      ...transitOptions,
      arrivalDistance: 1.5,
    });
    if (!indoorClimb.reached) {
      if (
        indoorClimb.reason === "spotted-target" ||
        indoorClimb.reason === "teleported" ||
        indoorClimb.reason === "blocked-by-hostiles"
      ) {
        return { kind: "terminal", result: indoorClimb };
      }
      continue;
    }

    const exitPortalPos: LiveApiSchemas["WorldPosition"] = {
      landblockId: exit.cell.cellId,
      coords: exit.portal.floorCenter,
      rotation: IDENTITY_ROTATION,
    };
    await openNearbyClosedDoors(ctx, 4.5, cfg.doorPolicy, {
      kind: "near-point",
      pos: exitPortalPos,
      maxDistance: 2.2,
    });

    // Step through the rooftop door or horizontal stairwell hatch onto the flat outdoor deck.
    const stepTargets: LiveApiSchemas["WorldPosition"][] = normal
      ? [
          makeOutdoorBlockPos(
            destination.landblockId,
            exit.portal.floorCenter.x - normal.x * 3.0,
            exit.portal.floorCenter.y - normal.y * 3.0,
            exit.portal.floorCenter.z,
          ),
        ]
      : [floorCenterOutdoor, exitOutdoorPos];
    for (const stepTarget of stepTargets) {
      await runSteer(
        ctx,
        {
          kind: "move-to",
          destination: stepTarget,
          arrivalDistance: 0.9,
          finalHeading: null,
          gait: cfg.gait,
        },
        cfg.stuckTimeoutMs,
        8_000,
      );
      const afterStep = await ctx.client.getSelf(ctx.signal).catch(() => null);
      if (
        afterStep?.position &&
        !isIndoorLandblock(afterStep.position.landblockId) &&
        Math.abs(afterStep.position.coords.z - exit.portal.floorCenter.z) <= 2.5
      ) {
        // For horizontal hatches, finish stepping onto `exitOutdoorPos` (flat roof deck) if we
        // only crossed the hatch rim so rooftop `outdoor-path` doesn't snap onto a perimeter parapet.
        if (
          !normal &&
          stepTarget === floorCenterOutdoor &&
          distance3d(afterStep.position.coords, exitOutdoorPos.coords) > 1.0
        ) {
          continue;
        }
        return { kind: "transited" };
      }
    }
  }

  return { kind: "no-route" };
}

/**
 * Navigate to any `WorldPosition` (indoor, outdoor, or across a building/cave doorway)
 * using `h3d`'s native `indoor-path` / `outdoor-path` + continuous streaming `follow-path`
 * steering with lookahead horizon `hot-swap` and optional PVS entity watching.
 */
export async function navigateToPosition(
  ctx: TaskContext,
  destination: LiveApiSchemas["WorldPosition"],
  options: NavigateOptions = {},
): Promise<NavigateResult> {
  const arrivalDistance = options.arrivalDistance ?? 2.0;
  const gait = options.gait ?? "run";
  const maxSteps = options.maxSteps ?? 60;
  const stuckTimeoutMs = options.stuckTimeoutMs ?? 2_500;
  const maxDropHeight = options.maxDropHeight ?? 1.5;

  const [initialSelf, survivalResources] = await Promise.all([
    ctx.client.getSelf(ctx.signal),
    loadSurvivalResources(ctx),
  ]);
  if (!initialSelf.position) {
    return {
      reached: false,
      reason: "no-path",
      steps: 0,
      completedDestinations: 0,
      finalDistance: null,
    };
  }

  if (options.watch) {
    const spotted = await checkWatchInPvs(ctx, initialSelf.guid, options.watch);
    if (spotted) {
      return {
        reached: true,
        reason: "spotted-target",
        spottedEntity: spotted,
        steps: 0,
        completedDestinations: 0,
        finalDistance: spotted.distanceToSelf ?? null,
      };
    }
  }

  const bridged = await bridgeThresholdIfNeeded(
    ctx,
    initialSelf.position,
    destination,
    options,
    gait,
    stuckTimeoutMs,
    maxDropHeight,
  );
  if (bridged) return bridged;

  const indoor = isIndoorLandblock(destination.landblockId);
  const state: NavRunState = {
    cfg: {
      topology: indoor
        ? await ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null)
        : null,
      survivalConfig: options.survivalConfig ?? SPRINT_SURVIVAL_CONFIG,
      survivalResources,
      watch: options.watch,
      doorPolicy: options.doorPolicy ?? DEFAULT_DOOR_POLICY,
      maxDropHeight,
      excludePortalGuid: options.excludePortalGuid,
      arrivalDistance,
      gait,
      maxSteps,
      stuckTimeoutMs,
      teleportedIsSuccess: options.excludePortalGuid !== undefined,
      ignoreHostileBlockers: options.ignoreHostileBlockers === true,
    },
    route: {
      indoor,
      destination,
      remainingDestinations: [...(options.nextDestinations ?? [])],
      completedDestinations: 0,
      avoidCells: new Set<number>(),
      avoidOutdoorPositions: [],
      seenClosedDoorGuids: new Set<number>(),
      seenOutdoorPortalGuids: new Set<number>(),
    },
    runtime: {
      startedAt: Date.now(),
      steps: 0,
      timing: { steerMs: 0, planMs: 0, doorMs: 0, replans: 0, hotSwaps: 0 },
      incidents: [],
      consecutiveStucks: 0,
      entityPushRetries: 0,
      offMeshRecoveryUsed: false,
      frontierApproached: false,
      buildingTransitAttempted: false,
      avoidedDoor: undefined,
      lastPreplanAt: 0,
      lastWatchCheckAt: Date.now(),
      lastDoorCheckAt: 0,
      lastPortalCheckAt: 0,
      lastKnownPos: initialSelf.position,
      lastProgressPos: initialSelf.position,
      lastProgressAt: Date.now(),
      stagnantReplans: 0,
    },
  };

  while (state.runtime.steps < state.cfg.maxSteps && !ctx.signal.aborted) {
    await ctx.checkpoint();
    const self = await ctx.client.getSelf(ctx.signal);
    if (!self.position) {
      return finalizeResult(state, { reached: false, reason: "no-path", finalDistance: null });
    }
    if (
      (await runSurvivalReflex(ctx, self, state.cfg.survivalResources, state.cfg.survivalConfig))
        .acted
    ) {
      continue;
    }

    if (state.cfg.watch) {
      const spotted = await checkWatchInPvs(ctx, self.guid, state.cfg.watch);
      if (spotted) {
        return spottedResult(state, spotted);
      }
    }

    const distNow = worldDistance(self.position, state.route.destination);
    if (distNow === null) {
      return teleportedResult(state);
    }
    state.runtime.lastKnownPos = self.position;
    const sameIndoorCell =
      !state.route.indoor ||
      toUint32(self.position.landblockId) === toUint32(state.route.destination.landblockId);
    if (distNow <= state.cfg.arrivalDistance && sameIndoorCell) {
      if (advanceDestinationQueue(state)) continue;
      state.route.completedDestinations++;
      return finalizeResult(state, { reached: true, reason: "arrived", finalDistance: distNow });
    }

    // Global no-progress watchdog: bail out if multiple replans pass with negligible net
    // movement, even when inner recovery branches reset `consecutiveStucks`.
    const netProgress = worldDistance(state.runtime.lastProgressPos, self.position);
    const nowMs = Date.now();
    if (netProgress === null || netProgress >= NO_PROGRESS_DISTANCE_M) {
      state.runtime.lastProgressPos = self.position;
      state.runtime.lastProgressAt = nowMs;
      state.runtime.stagnantReplans = 0;
    } else if (state.runtime.timing.replans > 0) {
      state.runtime.stagnantReplans++;
      if (
        state.runtime.stagnantReplans >= NO_PROGRESS_MIN_REPLANS &&
        nowMs - state.runtime.lastProgressAt >= NO_PROGRESS_WINDOW_MS
      ) {
        state.runtime.incidents.push({
          cellId: toUint32(self.position.landblockId),
          targetCellId: toUint32(state.route.destination.landblockId),
          kind: "stuck",
          detail: "no-progress-watchdog",
          elapsedMs: nowMs - state.runtime.lastProgressAt,
        });
        return finalizeResult(state, { reached: false, reason: "stuck", finalDistance: distNow });
      }
    }

    state.runtime.timing.replans++;
    const leg = await planLegTracked(
      ctx,
      "plan-leg",
      self.position,
      state.route.destination,
      state,
    );

    if (leg.kind === "unreachable") {
      // One-shot indoor recovery when standing on a ledge/edge-drop lip (`start-off-mesh`):
      // nudge toward the current cell's walkable floor and retry planning once.
      if (
        state.route.indoor &&
        leg.engineFailureReason === "start-off-mesh" &&
        !state.runtime.offMeshRecoveryUsed &&
        state.cfg.topology
      ) {
        const curCell = state.cfg.topology.cells.find(
          (c) => toUint32(c.cellId) === toUint32(self.position?.landblockId ?? 0),
        );
        if (curCell) {
          // If the current cell itself has no walkable floorPoint (e.g. strafed onto a
          // floorless edge/ledge cell), nudge toward an adjacent cell that has a valid floor.
          let recoveryCell = curCell;
          if (!curCell.floorPoint) {
            for (const portal of curCell.portals) {
              if (portal.otherCellId == null) continue;
              const targetId = toUint32(portal.otherCellId);
              const neighbor = state.cfg.topology.cells.find(
                (c) => toUint32(c.cellId) === targetId && c.floorPoint != null,
              );
              if (neighbor) {
                recoveryCell = neighbor;
                break;
              }
            }
          }
          state.runtime.offMeshRecoveryUsed = true;
          await runSteer(
            ctx,
            {
              kind: "move-to",
              destination: resolveCellFloorPosition(recoveryCell),
              arrivalDistance: 1.0,
              finalHeading: null,
              gait: state.cfg.gait,
            },
            state.cfg.stuckTimeoutMs,
            6_000,
          );
          continue;
        }
      }
      // One-shot outdoor recovery when starting on an unwalkable steep slope or flat
      // pinched pocket (`start-unwalkable`): hop downhill first, then try a short radial step.
      if (
        !state.route.indoor &&
        leg.engineFailureReason === "start-unwalkable" &&
        !state.runtime.offMeshRecoveryUsed
      ) {
        state.runtime.offMeshRecoveryUsed = true;
        if (await escapeSteepSlopeDownhill(ctx, self.position)) {
          continue;
        }
        if (
          await unpinchOutdoorStart(
            ctx,
            self.position,
            state.route.destination,
            state.cfg.gait,
            state.cfg.stuckTimeoutMs,
          )
        ) {
          continue;
        }
      }
      // Outdoor -> Indoor -> Outdoor building transit (e.g. rooftop/balcony NPCs reachable only
      // by entering a ground-floor doorway, climbing interior stairs, and stepping onto the roof).
      if (
        !state.route.indoor &&
        !state.runtime.buildingTransitAttempted &&
        Math.abs(state.route.destination.coords.z - self.position.coords.z) >=
          BUILDING_TRANSIT_MIN_DZ_M
      ) {
        const transit = await tryOutdoorBuildingTransit(
          ctx,
          self.position,
          state.route.destination,
          options,
          state.cfg,
        );
        if (transit.kind !== "no-cells") {
          state.runtime.buildingTransitAttempted = true;
        }
        if (transit.kind === "transited") {
          state.runtime.frontierApproached = false;
          continue;
        }
        if (transit.kind === "terminal") {
          return transit.result;
        }
      }
      // When outdoor-path returns a closest-frontier approach prefix for an unreachable target
      // (e.g. peak lip or pinch), walk to the frontier once before escalating so the Brain is
      // positioned right at the boundary.
      if (
        !state.route.indoor &&
        leg.frontierApproach &&
        leg.frontierApproach.length > 0 &&
        !state.runtime.frontierApproached
      ) {
        state.runtime.frontierApproached = true;
        const frontierOutcome = await executePathLeg(
          ctx,
          {
            kind: "path",
            waypoints: leg.frontierApproach,
            dropLips: new Set<number>(),
            isFinal: false,
          },
          self.position,
          state,
        );
        if (frontierOutcome === "replan" || frontierOutcome === "completed") {
          continue;
        }
        return frontierOutcome;
      }
      if (state.runtime.avoidedDoor !== undefined && leg.doorGuid === undefined) {
        return finalizeResult(state, {
          reached: false,
          reason: state.runtime.avoidedDoor.reason,
          finalDistance: distNow,
          blockingDoorGuid: state.runtime.avoidedDoor.guid,
        });
      }
      if (
        leg.reason === "no-path" &&
        (leg.engineFailureReason === "goal-unreachable" ||
          leg.engineFailureReason === "no-building-entrance") &&
        options.fallbackArrivalDistance !== undefined &&
        options.fallbackArrivalDistance > arrivalDistance
      ) {
        const { fallbackArrivalDistance: _omitted, ...retryOpts } = options;
        return navigateToPosition(ctx, destination, {
          ...retryOpts,
          arrivalDistance: options.fallbackArrivalDistance,
        });
      }
      return finalizeResult(state, {
        reached: false,
        reason: leg.reason,
        finalDistance: distNow,
        ...(leg.doorGuid !== undefined ? { blockingDoorGuid: leg.doorGuid } : {}),
        ...(leg.engineFailureReason !== undefined
          ? { engineFailureReason: leg.engineFailureReason }
          : {}),
      });
    }
    if (leg.kind === "door") {
      const doorOutcome = await handleDoorLeg(ctx, leg, self.position, distNow, state);
      if (doorOutcome !== "replan") return doorOutcome;
      continue;
    }
    if (leg.waypoints.length === 0) {
      if (advanceDestinationQueue(state)) continue;
      state.route.completedDestinations++;
      return finalizeResult(state, { reached: true, reason: "arrived", finalDistance: distNow });
    }

    state.runtime.avoidedDoor = undefined;
    const pathOutcome = await executePathLeg(ctx, leg, self.position, state);
    if (pathOutcome === "replan") continue;
    if (pathOutcome !== "completed") return pathOutcome;
    if (leg.isFinal) {
      const endSelf = await ctx.client.getSelf(ctx.signal);
      const finalDist = endSelf.position
        ? worldDistance(endSelf.position, state.route.destination)
        : null;
      const finalZDelta = endSelf.position
        ? Math.abs(endSelf.position.coords.z - state.route.destination.coords.z)
        : 0;
      if (
        finalDist !== null &&
        finalDist > Math.max(state.cfg.arrivalDistance + 2.0, 4.0) &&
        finalZDelta > 2.0
      ) {
        // Slipped off an elevated walkway/roof mid-leg; replan instead of falsely reporting arrival.
        continue;
      }
      if (advanceDestinationQueue(state)) continue;
      state.route.completedDestinations++;
      return finalizeResult(state, { reached: true, reason: "arrived", finalDistance: finalDist });
    }
  }

  const endSelf = await ctx.client.getSelf(ctx.signal);
  const finalDist = endSelf.position
    ? worldDistance(endSelf.position, state.route.destination)
    : null;
  return finalizeResult(state, { reached: false, reason: "max-steps", finalDistance: finalDist });
}

// ---------------------------------------------------------------------------
// Public entity & portal helpers
// ---------------------------------------------------------------------------

/** Navigate to a world entity via `navigateToPosition`, then settle with `approach`. */
export async function navigateToEntity(
  ctx: TaskContext,
  targetGuid: number,
  options: NavigateOptions = {},
): Promise<NavigateResult> {
  const entities = await ctx.client.getEntities(
    { maxDistance: 200, limit: 200, worldOnly: true },
    ctx.signal,
  );
  const target = entities.find((e) => toUint32(e.guid) === toUint32(targetGuid));
  if (!target?.position) {
    return {
      reached: false,
      reason: "missing-target",
      steps: 0,
      completedDestinations: 0,
      finalDistance: null,
    };
  }

  const {
    arrivalDistance,
    fallbackArrivalDistance,
    maxAcceptableArrival,
    allowOutdoorWindowReach,
  } = resolveEntityArrivalPlan(target, options.arrivalDistance);
  const gait = options.gait ?? "run";
  const stuckTimeoutMs = options.stuckTimeoutMs ?? 2_500;

  const initialSelf = await ctx.client.getSelf(ctx.signal);
  const directDist =
    initialSelf.position &&
    !isIndoorLandblock(initialSelf.position.landblockId) &&
    !isIndoorLandblock(target.position.landblockId)
      ? worldDistance(initialSelf.position, target.position)
      : null;

  if (
    directDist !== null &&
    directDist <= 18 &&
    initialSelf.position &&
    Math.abs(initialSelf.position.coords.z - target.position.coords.z) <= 2.5
  ) {
    const directSteer = await runSteer(
      ctx,
      { kind: "approach", target: target.guid, arrivalDistance, gait },
      stuckTimeoutMs,
      10_000,
    );
    if (directSteer.outcome === "teleported") {
      const enteredIntended =
        options.excludePortalGuid !== undefined && directDist <= TARGET_PORTAL_TELEPORT_RADIUS_M;
      return {
        reached: enteredIntended,
        reason: "teleported",
        steps: 1,
        completedDestinations: enteredIntended ? 1 : 0,
        finalDistance: enteredIntended ? 0 : directDist,
      };
    }
    if (directSteer.outcome === "arrived") {
      const endSelf = await ctx.client.getSelf(ctx.signal);
      return {
        reached: true,
        reason: "arrived",
        steps: 1,
        completedDestinations: 1,
        finalDistance: endSelf.position ? worldDistance(endSelf.position, target.position) : null,
      };
    }
  }

  const navResult = await navigateToPosition(ctx, target.position, {
    ...options,
    arrivalDistance: Math.max(arrivalDistance, 2.5),
    ...(fallbackArrivalDistance !== undefined ? { fallbackArrivalDistance } : {}),
    allowOutdoorWindowReach: options.allowOutdoorWindowReach ?? allowOutdoorWindowReach,
  });
  if (navResult.reason === "teleported" || !navResult.reached) {
    return navResult;
  }

  // Skip the trailing `approach` steer if we are already within arrival range (e.g. standing
  // across a shop counter from a vendor, where `approach` would walk straight into the counter).
  const afterNavSelf = await ctx.client.getSelf(ctx.signal);
  const afterNavDist = afterNavSelf.position
    ? worldDistance(afterNavSelf.position, target.position)
    : null;
  if (afterNavDist !== null && afterNavDist <= maxAcceptableArrival) {
    return {
      reached: true,
      reason: "arrived",
      steps: navResult.steps,
      completedDestinations: 1,
      finalDistance: afterNavDist,
      ...(navResult.incidents ? { incidents: navResult.incidents } : {}),
    };
  }

  const steer = await runSteer(
    ctx,
    { kind: "approach", target: target.guid, arrivalDistance, gait },
    stuckTimeoutMs,
    12_000,
  );
  if (steer.outcome === "teleported") {
    const enteredIntended = options.excludePortalGuid !== undefined;
    return {
      reached: enteredIntended,
      reason: "teleported",
      steps: navResult.steps + 1,
      completedDestinations: enteredIntended ? 1 : 0,
      finalDistance: enteredIntended ? 0 : afterNavDist,
    };
  }

  const endSelf = await ctx.client.getSelf(ctx.signal);
  const finalDist = endSelf.position ? worldDistance(endSelf.position, target.position) : null;
  const reached =
    steer.outcome === "arrived" || (finalDist !== null && finalDist <= arrivalDistance + 1.0);
  return {
    reached,
    reason: steer.outcome === "stuck" ? "stuck" : "arrived",
    steps: navResult.steps + 1,
    completedDestinations: reached ? 1 : 0,
    finalDistance: finalDist,
    ...(navResult.incidents ? { incidents: navResult.incidents } : {}),
  };
}

/** Terminal result returned by `enterPortal`. */
export interface EnterPortalResult {
  entered: boolean;
  reason: string;
  /** Structured refusal message or engine failure reason when `entered === false`. */
  detail?: string;
  /** Protocol `WeenieError` variant name (e.g. `"YouMustCompleteQuestToUsePortal"`) when rejected. */
  weenieError?: string;
}

/** Wait until the player exits portal-space and settles back to `in-world`. */
async function waitForPortalTransition(
  ctx: TaskContext,
  previousLandblockBlock: number,
  timeoutMs = 18_000,
  alreadyTeleported = false,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let sawTransition = alreadyTeleported;

  while (Date.now() < deadline && !ctx.signal.aborted) {
    await ctx.checkpoint();
    const [info, self] = await Promise.all([
      ctx.client.getInfo(ctx.signal),
      ctx.client.getSelf(ctx.signal).catch(() => null),
    ]);

    if (info.lifecycle === "portal-space") {
      sawTransition = true;
    } else if (info.lifecycle === "in-world" && self?.position) {
      if (sawTransition || landblockBlock(self.position.landblockId) !== previousLandblockBlock) {
        return true;
      }
    }
    await ctx.sleep(350);
  }
  return false;
}

/**
 * Try a high-arc `jump-to` onto a nearby elevated portal pedestal (e.g. Hunter's Leap raised stone
 * platform where `outdoor-path` hits `node-budget-exceeded`). If blocked against the vertical wall,
 * steps back ~2.5m away from the portal and retries once.
 */
async function tryJumpOntoElevatedPortal(
  ctx: TaskContext,
  portalGuid: number,
): Promise<"teleported" | "landed" | "failed"> {
  const [self, portal] = await Promise.all([
    ctx.client.getSelf(ctx.signal).catch(() => null),
    ctx.client.getEntityDetail(portalGuid, undefined, ctx.signal).catch(() => null),
  ]);
  const selfPos = self?.position;
  const portalPos = portal?.position;
  if (!selfPos || !portalPos) return "failed";

  const dx = portalPos.coords.x - selfPos.coords.x;
  const dy = portalPos.coords.y - selfPos.coords.y;
  const dz = portalPos.coords.z - selfPos.coords.z;
  const horizDist = Math.hypot(dx, dy);
  if (
    landblockBlock(selfPos.landblockId) !== landblockBlock(portalPos.landblockId) ||
    horizDist > 15 ||
    dz < 0.3 ||
    dz > 4.5
  ) {
    return "failed";
  }

  const attemptJump = async (): Promise<"teleported" | "landed" | "blocked" | "failed"> => {
    const res = await ctx.client
      .command(
        { kind: "jump-to", target: portalPos, normal: null, power: null },
        { until: "settled", timeoutMs: 8_000 },
        ctx.signal,
      )
      .catch(() => null);
    if (res?.outcome?.kind !== "jump") return "failed";
    if (res.outcome.outcome === "teleported" || res.outcome.outcome === "landed") {
      return res.outcome.outcome;
    }
    if (
      res.outcome.outcome === "rejected-unreachable" &&
      res.outcome.unreachableReason === "blocked"
    ) {
      return "blocked";
    }
    return "failed";
  };

  const first = await attemptJump();
  if (first === "teleported" || first === "landed") return first;
  if (first !== "blocked" || horizDist <= 0.25) return "failed";

  // Pressed against the vertical pedestal face: step back ~2.5m and retry once.
  const stepBack = 2.5;
  const stepDx = (-dx / horizDist) * stepBack;
  const stepDy = (-dy / horizDist) * stepBack;
  const backPos = isIndoorLandblock(selfPos.landblockId)
    ? {
        landblockId: selfPos.landblockId,
        coords: {
          x: selfPos.coords.x + stepDx,
          y: selfPos.coords.y + stepDy,
          z: selfPos.coords.z,
        },
        rotation: selfPos.rotation,
      }
    : offsetOutdoorPosition(selfPos, stepDx, stepDy, selfPos.coords.z);
  await runSteer(
    ctx,
    {
      kind: "move-to",
      destination: backPos,
      arrivalDistance: 0.8,
      gait: "run",
      finalHeading: null,
    },
    1_500,
    3_000,
  );
  const retry = await attemptJump();
  return retry === "teleported" || retry === "landed" ? retry : "failed";
}

/** Navigate to a portal entity, use it if walking near it didn't auto-portal, and wait for `in-world`. */
export async function enterPortal(
  ctx: TaskContext,
  portalGuid: number,
  options: NavigateOptions = {},
): Promise<EnterPortalResult> {
  const beforeSelf = await ctx.client.getSelf(ctx.signal);
  if (!beforeSelf.position) {
    return { entered: false, reason: "Player position unavailable" };
  }
  const beforeBlock = landblockBlock(beforeSelf.position.landblockId);

  const nav = await navigateToEntity(ctx, portalGuid, {
    ...options,
    arrivalDistance: 1.2,
    excludePortalGuid: portalGuid,
  });

  if (nav.reason === "teleported") {
    const settled = await waitForPortalTransition(ctx, beforeBlock);
    if (!nav.reached) {
      return { entered: false, reason: "unexpected-teleport" };
    }
    return { entered: settled, reason: settled ? "teleported" : "portal-timeout" };
  }
  if (!nav.reached) {
    const jumpResult = await tryJumpOntoElevatedPortal(ctx, portalGuid);
    if (jumpResult === "teleported") {
      const settled = await waitForPortalTransition(ctx, beforeBlock);
      return { entered: settled, reason: settled ? "teleported" : "portal-timeout" };
    }
    if (jumpResult !== "landed") {
      return {
        entered: false,
        reason: nav.reason,
        ...(nav.engineFailureReason ? { detail: nav.engineFailureReason } : {}),
      };
    }
  }

  const midSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
  if (midSelf?.position && landblockBlock(midSelf.position.landblockId) !== beforeBlock) {
    const settled = await waitForPortalTransition(ctx, beforeBlock);
    return { entered: settled, reason: settled ? "auto-portaled" : "portal-timeout" };
  }

  const useRes = await ctx.client
    .command(
      { kind: "use-entity", guid: portalGuid, unrestricted: false },
      { until: "settled", timeoutMs: 8_000 },
      ctx.signal,
    )
    .catch(() => null);

  if (useRes?.outcome?.kind === "busy" && !useRes.outcome.succeeded && !useRes.outcome.teleported) {
    const firstMessage = useRes.outcome.messages?.map((m) => m.trim()).find(Boolean);
    const weenieError = useRes.outcome.weenieError ?? undefined;
    const detail = firstMessage ?? useRes.outcome.error ?? weenieError;
    if (detail || !useRes.outcome.timedOut) {
      return {
        entered: false,
        reason: "portal-rejected",
        ...(detail ? { detail } : {}),
        ...(weenieError ? { weenieError } : {}),
      };
    }
  }

  const alreadyTeleported = useRes?.outcome?.kind === "busy" && useRes.outcome.teleported === true;
  const settled = await waitForPortalTransition(ctx, beforeBlock, 18_000, alreadyTeleported);
  return { entered: settled, reason: settled ? "used-portal" : "portal-timeout" };
}
