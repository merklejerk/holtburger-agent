import type { LiveApiSchemas } from "../protocol/types.js";
import { LiveApiError } from "./client.js";
import { SAME_FLOOR_MAX_DZ } from "./combat-threats.js";
import {
  type BlockedDoorReason,
  checkWatchInPvs,
  classifyBlockedDoor,
  classifyBlockedDoorFacts,
  computeOutdoorStepTarget,
  computePortalDetourWaypoint,
  DEFAULT_DOOR_POLICY,
  type DoorPolicy,
  escapeEdgeDrop,
  escapeSteepSlopeDownhill,
  findCrowdBlockers,
  findIndoorWalkableWaypoints,
  findReachableOutdoorGoalOffset,
  formatNavigationStallDetail,
  jumpOffDropLip,
  makePathGoal,
  type NavWatchSpec,
  NOCLIP_OUTDOOR_MAX_STEP_M,
  OUTDOOR_GOAL_SNAP_MIN_ARRIVAL_M,
  offsetPosition,
  openNearbyClosedDoors,
  openOrPickDoor,
  recordSafeIndoorCell,
  resolveCellFloorPosition,
  resolveDropLandingIndex,
  runSteer,
  type SteerResult,
  type SteerTickDirective,
  sampleOutdoorTerrainPosition,
  trimLeadingWaypoints,
  unpinchStart,
} from "./nav-primitives.js";
import {
  formatOverwhelmedVerdict,
  loadSurvivalResources,
  type OverwhelmedVerdict,
  runSurvivalReflex,
  SPRINT_SURVIVAL_CONFIG,
  type SurvivalConfig,
  VitalVelocityTracker,
} from "./reflex.js";
import {
  distance3d,
  formatHexId,
  isIndoorLandblock,
  isUnexpectedTeleportTransition,
  landblockBlock,
  outdoorGlobalXY,
  TOWN_NETWORK_BLOCK,
  toUint32,
  worldDistance,
  worldDistance2d,
} from "./spatial.js";
import type { TaskContext } from "./task-runtime.js";

export {
  type BlockedDoorReason,
  computeOutdoorStepTarget,
  computePortalDetourWaypoint,
  DEFAULT_DOOR_POLICY,
  type DoorPolicy,
  escapeEdgeDrop,
  hasInteractionLineOfSight,
  matchPortalEntity,
  type NavWatchSpec,
  NOCLIP_INDOOR_PORTAL_CLEARANCE_M,
  NOCLIP_OUTDOOR_MAX_STEP_M,
  NOCLIP_OUTDOOR_PORTAL_CLEARANCE_M,
  type PortalDetourOptions,
  resolveCellFloorPosition,
  resolveDropLandingIndex,
  resolveOutdoorCoords,
  runSteer,
  sampleOutdoorTerrainPosition,
} from "./nav-primitives.js";

/** Default arrival radius when navigating to a vendor (clears typical shop counters cleanly). */
export const DEFAULT_VENDOR_ARRIVAL_DISTANCE_M = 3.2;
/**
 * Wider fallback arrival radius for indoor vendors standing behind deep shop counters
 * (e.g. Holtburg's shop counter sits ~6.5m from the vendor tile, still within AC counter-use range).
 */
export const MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M = 7.0;

/** Native h3d `follow-path` supports 1..=128 waypoints; send full drop-bounded segments to avoid mid-run halts. */
const MAX_FOLLOW_PATH_WAYPOINTS = 128;
const OUTDOOR_MIN_SLOPE_Z = 0.76;
const OUTDOOR_RELAXED_SLOPE_Z = 0.7;
/**
 * Slope tiers tried on outdoor legs: prefer flatter terrain (`0.76`, then `0.70`) and
 * fall back to `null` (h3d's retail AC slope limit `~0.664`) for steep outdoor ramps.
 */
export const OUTDOOR_SLOPE_TIERS: readonly (number | null)[] = [
  OUTDOOR_MIN_SLOPE_Z,
  OUTDOOR_RELAXED_SLOPE_Z,
  null,
];
/** Proximity threshold for mid-leg `entities_lifecycle` portal detour replans (h3d enforces actual portal clearance via `avoidPortals: true`). */
export const OUTDOOR_PORTAL_AVOID_RADIUS = 7.5;
/** Covers one 24m AC terrain quad while staying within Live API's [0.5, 25] avoidPositions radius limit. */
const OUTDOOR_STEEP_AVOID_RADIUS = 25.0;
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
   * Optional wider arrival radius retried once automatically if `path` reports
   * `goal-unreachable` at `arrivalDistance` (e.g. indoor vendors standing behind deep shop counters).
   */
  fallbackArrivalDistance?: number;
  /**
   * When true, an outdoor caller targeting an indoor entity may stop at an exterior walk-up
   * service window/counter within arrival range if torso-height line of sight is unobstructed
   * and walking to the window is no longer than entering through a walkable doorway.
   */
  allowWindowReach?: boolean;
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
  /** How to handle closed or locked doors encountered along the route (default `"open-and-pick"`). */
  doorPolicy?: DoorPolicy;
  /** Optional carried key item GUID used to unlock locked doors before lockpicking. */
  keyGuid?: number;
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

/** Structured path failure reason surfaced by unified `path` or building threshold bridging. */
export type PathFailureReason = LiveApiSchemas["PathFailureReason"] | "no-building-entrance";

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
    | "overwhelmed"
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
  /** Vital burn-rate verdict when `reason === "overwhelmed"`. */
  overwhelmedVerdict?: OverwhelmedVerdict;
  /** Structured h3d `PathFailureReason` when `reason === "no-path"`. */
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
  readonly keyGuid?: number;
  readonly maxDropHeight: number;
  readonly excludePortalGuid: number | undefined;
  readonly arrivalDistance: number;
  readonly allowWindowReach: boolean;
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
  avoidOutdoorPositions: LiveApiSchemas["PathAvoidZoneSpec"][];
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
  goalSnapUsed: boolean;
  frontierApproached: boolean;
  avoidedDoor: { guid: number; reason: BlockedDoorReason } | undefined;
  lastPreplanAt: number;
  lastWatchCheckAt: number;
  lastDoorCheckAt: number;
  lastPortalCheckAt: number;
  lastKnownPos: LiveApiSchemas["WorldPosition"] | null;
  /** Previous indoor `edge-drop` positions already attempted to break repeated lip-hop loops. */
  attemptedEdgeDropPositions: LiveApiSchemas["WorldPosition"][];
  /** Position-based no-progress watchdog (independent of inner `consecutiveStucks` resets). */
  lastProgressPos: LiveApiSchemas["WorldPosition"];
  lastProgressAt: number;
  stagnantReplans: number;
  /** Sliding-window vital burn-rate tracker to abort lethal pushes before death. */
  velocityTracker: VitalVelocityTracker;
  lastHealth: number | null;
  lastStanceCheckAt: number;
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
 * and indoor vendors/NPCs behind exterior service windows opt into `allowWindowReach`.
 */
export function resolveEntityArrivalPlan(
  target: Pick<LiveApiSchemas["EntitySummary"], "isVendor" | "position"> &
    Partial<Pick<LiveApiSchemas["EntitySummary"], "category">>,
  explicitDistance?: number | null,
): {
  arrivalDistance: number;
  fallbackArrivalDistance?: number;
  maxAcceptableArrival: number;
  allowWindowReach: boolean;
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
  const allowWindowReach = targetIndoor && (target.isVendor || target.category === "npc");
  return {
    arrivalDistance,
    ...(fallbackArrivalDistance !== undefined ? { fallbackArrivalDistance } : {}),
    maxAcceptableArrival: fallbackArrivalDistance ?? arrivalDistance,
    allowWindowReach,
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

// ---------------------------------------------------------------------------
// Stage 2: Unified leg planner (`kind: "path"` -> `PlannedLeg`)
// ---------------------------------------------------------------------------

async function planLeg(
  ctx: TaskContext,
  selfPos: LiveApiSchemas["WorldPosition"],
  destination: LiveApiSchemas["WorldPosition"],
  params: {
    indoor: boolean;
    topology: LiveApiSchemas["WorldCellsView"] | null;
    avoidCells: ReadonlySet<number>;
    avoidOutdoorPositions?: readonly LiveApiSchemas["PathAvoidZoneSpec"][];
    arrivalRadius?: number;
    allowWindowReach?: boolean;
    maxDropHeight: number;
  },
): Promise<PlannedLeg> {
  const avoidCellIds = params.avoidCells.size > 0 ? Array.from(params.avoidCells) : null;
  const avoidPositions = params.avoidOutdoorPositions ?? [];
  const arrivalRadius =
    params.arrivalRadius !== undefined && params.arrivalRadius > 0
      ? Math.min(8, params.arrivalRadius)
      : null;
  const bothOutdoor =
    !isIndoorLandblock(selfPos.landblockId) && !isIndoorLandblock(destination.landblockId);
  const slopeTiers: readonly (number | null)[] = bothOutdoor ? OUTDOOR_SLOPE_TIERS : [null];

  let preview: LiveApiSchemas["ApiPreviewResponse"] | null = null;
  let safeFrontier: LiveApiSchemas["WorldPosition"][] | null = null;

  for (const minSlopeNormalZ of slopeTiers) {
    try {
      preview = await ctx.client.preview(
        {
          kind: "path",
          from: null,
          to: destination,
          arrivalRadius,
          allowWindowReach: params.allowWindowReach === true,
          corridorCellIds: null,
          avoidCellIds,
          avoidPositions: avoidPositions.length > 0 ? [...avoidPositions] : null,
          maxDropHeight: params.maxDropHeight,
          minSlopeNormalZ,
          includeDynamicDoors: true,
          avoidPortals: true,
        },
        ctx.signal,
      );
    } catch (err) {
      if (err instanceof LiveApiError && /exceeds max macro range/i.test(err.message)) {
        return { kind: "unreachable", reason: "no-path" };
      }
      throw err;
    }
    if (
      preview.kind !== "path" ||
      preview.reachable ||
      (preview.blockedByDoor !== null && preview.blockedByDoor !== undefined)
    ) {
      break;
    }
    if (safeFrontier === null && preview.waypoints.length > 0) {
      safeFrontier = preview.waypoints;
    }
  }

  if (preview?.kind !== "path") {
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
    dropLips: new Set(preview.dropWaypointIndices ?? []),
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
    allowWindowReach: state.cfg.allowWindowReach,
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
  state.runtime.lastKnownPos = pos;
}

/**
 * Distance to a navigation goal: 3D when either endpoint is indoors (preventing false arrivals
 * directly beneath an outdoor target across a ceiling/floor), and horizontal XY when both are
 * outdoors (per h3d `follow-path` contract).
 */
function destDistance(
  a: LiveApiSchemas["WorldPosition"],
  b: LiveApiSchemas["WorldPosition"],
  indoor: boolean,
): number | null {
  return indoor || isIndoorLandblock(a.landblockId) || isIndoorLandblock(b.landblockId)
    ? worldDistance(a, b)
    : worldDistance2d(a, b);
}

function teleportedResult(state: NavRunState): NavigateResult {
  const distBeforeTeleport = state.runtime.lastKnownPos
    ? destDistance(state.runtime.lastKnownPos, state.route.destination, state.route.indoor)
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
    (state.cfg.doorPolicy === "open-only" &&
      doorEntity?.facts?.isLocked === true &&
      state.cfg.keyGuid === undefined);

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
      computePathTimeoutMs(leg.approach, selfPos),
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
          detail:
            approach.stuckDetail?.reason ??
            formatNavigationStallDetail(approach.navigationDetail) ??
            "door-approach-failed",
          elapsedMs: Date.now() - approachStart,
        });
        if (++state.runtime.consecutiveStucks >= 2) {
          return finalizeResult(state, {
            reached: false,
            reason: "stuck",
            finalDistance: afterPos
              ? destDistance(afterPos, state.route.destination, state.route.indoor)
              : distNow,
          });
        }
        return "replan";
      }
    }
  }

  const doorStart = Date.now();
  const opened = await openOrPickDoor(ctx, leg.doorGuid, state.cfg.doorPolicy, state.cfg.keyGuid);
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

/** Compute a distance-scaled steering timeout (`20s..180s`) for a waypoint sequence. */
function computePathTimeoutMs(
  points: readonly LiveApiSchemas["WorldPosition"][],
  startPos?: LiveApiSchemas["WorldPosition"],
): number {
  let dist = 0;
  let prev = startPos;
  for (const pt of points) {
    if (prev) dist += worldDistance(prev, pt) ?? 0;
    prev = pt;
  }
  return Math.max(20_000, Math.min(180_000, Math.ceil((dist / 2.5) * 1000) + 15_000));
}

function resolveDropAlternateLandings(
  landing: LiveApiSchemas["WorldPosition"],
  topology: LiveApiSchemas["WorldCellsView"] | null,
): LiveApiSchemas["WorldPosition"][] {
  if (!topology) return [];
  const cellId = toUint32(landing.landblockId);
  const cell = topology.cells.find((c) => toUint32(c.cellId) === cellId);
  if (!cell) return [];
  const floorPos = resolveCellFloorPosition(cell);
  return (worldDistance(landing, floorPos) ?? 0) >= 0.75 ? [floorPos] : [];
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
  // When `path` already terminated `seg`'s final waypoint short of
  // `destination` (e.g. at a shop counter edge via `arrivalRadius`), subtract that offset so
  // `follow-path` doesn't double-count `arrivalDistance` and stop well short of the counter.
  const finalWp = seg[seg.length - 1];
  const endpointOffset =
    isOverallFinal && finalWp
      ? (destDistance(finalWp, state.route.destination, state.route.indoor) ?? 0)
      : 0;
  const segArrival = isOverallFinal
    ? Math.max(0.75, state.cfg.arrivalDistance - endpointOffset)
    : endsAtDrop
      ? 0.6
      : state.route.indoor
        ? 0.8
        : 2.5;

  const burstTimeoutMs = computePathTimeoutMs(seg);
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
    const dToGoal = destDistance(portal.position, state.route.destination, state.route.indoor);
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
  const afterDist = afterPos
    ? destDistance(afterPos, state.route.destination, state.route.indoor)
    : null;
  const moved = afterPos ? (worldDistance(cursor.segStartPos, afterPos) ?? 0) : 0;

  const pushIncident = (kind: NavIncident["kind"], detail: string, elapsedMs: number) => {
    state.runtime.incidents.push({
      cellId: toUint32(afterPos?.landblockId ?? selfPos.landblockId),
      targetCellId: toUint32(
        cursor.leg.waypoints[cursor.window.segEnd]?.landblockId ??
          state.route.destination.landblockId,
      ),
      kind,
      detail,
      elapsedMs,
    });
  };

  const isClosedDoor =
    steer.stuckDetail?.reason === "closed-door" && Boolean(steer.stuckDetail.blockingEntity);
  if (!isClosedDoor) {
    const navDetailText = formatNavigationStallDetail(steer.navigationDetail);
    pushIncident(
      steer.outcome === "timed-out" ? "timed-out" : "stuck",
      steer.outcome === "timed-out"
        ? navDetailText
          ? `burst(${cursor.window.seg.length}): ${navDetailText}`
          : `burst(${cursor.window.seg.length})`
        : (steer.stuckDetail?.reason ?? navDetailText ?? "unknown"),
      Date.now() - legStartMs,
    );
  }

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
      state.cfg.keyGuid,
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
    pushIncident("stuck", doorReason, doorMs);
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
    const nearbyDoors = await openNearbyClosedDoors(
      ctx,
      4.5,
      state.cfg.doorPolicy,
      {
        kind: "along-path",
        from: afterPos ?? selfPos,
        waypoints: cursor.window.seg,
      },
      state.cfg.keyGuid,
    );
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
    const landingPos = cursor.leg.waypoints[landingIdx] as LiveApiSchemas["WorldPosition"];
    const dropOutcome = await jumpOffDropLip(
      ctx,
      landingPos,
      resolveDropAlternateLandings(landingPos, state.cfg.topology),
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
    const repeatedEdgeDrop = state.runtime.attemptedEdgeDropPositions.some(
      (prev) =>
        Math.abs(prev.coords.z - afterPos.coords.z) <= 1.0 &&
        (worldDistance(prev, afterPos) ?? Number.POSITIVE_INFINITY) <= 2.5,
    );
    if (repeatedEdgeDrop) {
      ctx.beat?.(
        "nav",
        `Repeated edge-drop at ${formatHexId(toUint32(afterPos.landblockId))} — escalating stuck`,
        { cellId: formatHexId(toUint32(afterPos.landblockId)), z: afterPos.coords.z },
      );
      return finalizeResult(state, { reached: false, reason: "stuck", finalDistance: afterDist });
    }
    state.runtime.attemptedEdgeDropPositions.push(afterPos);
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

type NavTickSurvivalOutcome =
  | { kind: "continue" }
  | { kind: "in-stride-action" }
  | { kind: "overwhelmed"; verdict: OverwhelmedVerdict }
  | { kind: "spotted"; entity: LiveApiSchemas["EntitySummary"] };

/**
 * Shared in-stride `onTick` survival + PVS watch guard used by both physical `FollowPath`
 * (`executePathLeg`) and TUI direct noclip (`navigateDirectNoclip`) steering loops.
 */
async function runNavTickSurvivalAndWatch(
  ctx: TaskContext,
  state: NavRunState,
  liveSelf: LiveApiSchemas["SelfView"],
  sawEntityEvent: boolean,
): Promise<NavTickSurvivalOutcome> {
  recordPreTeleportPos(state, liveSelf.position);

  // Mid-run peace-mode protection: if taking hits while still in peace mode (e.g., started
  // at a quiet portal drop before encountering hostiles), immediately raise the equipped
  // combat stance non-blocking so we don't eat peace-mode defense penalties or stall onTick.
  const tookHit =
    state.runtime.lastHealth !== null && liveSelf.health < state.runtime.lastHealth - 2;
  state.runtime.lastHealth = liveSelf.health;
  const tickNow = Date.now();
  if (
    liveSelf.combatMode === "peace" &&
    tookHit &&
    tickNow - state.runtime.lastStanceCheckAt >= 2_500
  ) {
    state.runtime.lastStanceCheckAt = tickNow;
    const combatMode = state.cfg.survivalResources.preferredCombatMode ?? "melee";
    await ctx.client
      .command({ kind: "set-combat-mode", mode: combatMode }, { until: "accepted" }, ctx.signal)
      .catch(() => {});
  }

  if (!state.cfg.ignoreHostileBlockers) {
    const verdict = state.runtime.velocityTracker.record(liveSelf, tickNow);
    if (verdict) {
      ctx.beat?.("reflex", `Overwhelmed mid-travel (${formatOverwhelmedVerdict(verdict)})`, {
        reason: verdict.reason,
        hpDropPct: verdict.hpDropPct,
        stamDropPct: verdict.stamDropPct,
        hpPct: verdict.hpPct,
        stamPct: verdict.stamPct,
        windowMs: verdict.windowMs,
      });
      return { kind: "overwhelmed", verdict };
    }
  }

  const survival = await runSurvivalReflex(
    ctx,
    liveSelf,
    state.cfg.survivalResources,
    state.cfg.survivalConfig,
    { nonBlocking: true },
  );
  if (survival.acted) {
    return { kind: "in-stride-action" };
  }

  const now = Date.now();
  if (
    state.cfg.watch &&
    (sawEntityEvent || now - state.runtime.lastWatchCheckAt >= WATCH_SCAN_INTERVAL_MS)
  ) {
    state.runtime.lastWatchCheckAt = now;
    const match = await checkWatchInPvs(
      ctx,
      liveSelf.guid,
      state.cfg.watch,
      liveSelf.position?.coords.z,
    );
    if (match) {
      return { kind: "spotted", entity: match };
    }
  }

  return { kind: "continue" };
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
    let overwhelmedVerdict: OverwhelmedVerdict | null = null;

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
          const tick = await runNavTickSurvivalAndWatch(ctx, state, midSelf, sawEntityEvent);
          if (tick.kind === "overwhelmed") {
            overwhelmedVerdict = tick.verdict;
            return { kind: "stop" };
          }
          if (tick.kind === "spotted") {
            spottedEntity = tick.entity;
            return { kind: "stop" };
          }
          if (tick.kind === "in-stride-action") {
            return { kind: "in-stride-action" };
          }

          const now = Date.now();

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
      ...(steer.navigationDetail ? { navigationDetail: steer.navigationDetail } : {}),
      waypoints: cursor.window.seg.length,
    });

    if (overwhelmedVerdict) {
      return finalizeResult(state, {
        reached: false,
        reason: "overwhelmed",
        overwhelmedVerdict,
        finalDistance: destDistance(
          state.runtime.lastKnownPos ?? selfPos,
          state.route.destination,
          state.route.indoor,
        ),
      });
    }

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
        const landingPos = cursor.leg.waypoints[landingIdx] as LiveApiSchemas["WorldPosition"];
        const dropOutcome = await jumpOffDropLip(
          ctx,
          landingPos,
          resolveDropAlternateLandings(landingPos, state.cfg.topology),
        );
        if (dropOutcome === "teleported") {
          return teleportedResult(state);
        }
        if (dropOutcome === "failed") {
          return finalizeResult(state, {
            reached: false,
            reason: "stuck",
            finalDistance: destDistance(
              state.runtime.lastKnownPos ?? selfPos,
              state.route.destination,
              state.route.indoor,
            ),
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
 * Direct `MoveTo` leg planner for reduced noclip (`Navigation` / TUI) clients.
 * Issues zero `preview path` or `jump-to` calls (avoiding gravity-free `StartOffMesh` breakages),
 * slices long outdoor legs into <=300m terrain-sampled hops, sidesteps stray non-target portals,
 * and reuses shared survival reflexes and PVS watches in stride.
 */
async function navigateDirectNoclip(ctx: TaskContext, state: NavRunState): Promise<NavigateResult> {
  // Lazy per-landblock indoor cell cache so indoor portal detours snap to verified floor points
  // without adding extra RPCs on portal-free dungeon or outdoor runs.
  let cachedTopologyBlock: number | null = null;
  let cachedIndoorCells: LiveApiSchemas["CellTopologyView"][] | undefined;
  let verticalWaypoints: LiveApiSchemas["WorldPosition"][] = [];
  let verticalAttemptedKey: string | null = null;
  const avoidDetourPositions: LiveApiSchemas["WorldPosition"][] = [];
  const markSpentDetour = (pos: LiveApiSchemas["WorldPosition"]): void => {
    if (isIndoorLandblock(pos.landblockId)) {
      state.route.avoidCells.add(toUint32(pos.landblockId));
    }
    avoidDetourPositions.push(pos);
  };

  while (state.runtime.steps < state.cfg.maxSteps && !ctx.signal.aborted) {
    await ctx.checkpoint();
    const self = await ctx.client.getSelf(ctx.signal);
    if (!self.position) {
      return finalizeResult(state, { reached: false, reason: "no-path", finalDistance: null });
    }
    const selfPos = self.position;
    state.runtime.lastKnownPos = selfPos;

    if (state.cfg.watch) {
      const spotted = await checkWatchInPvs(ctx, self.guid, state.cfg.watch, selfPos.coords.z);
      if (spotted) {
        return finalizeResult(state, {
          reached: true,
          reason: "spotted-target",
          spottedEntity: spotted,
          finalDistance: spotted.distanceToSelf ?? null,
        });
      }
    }

    const distNow = destDistance(selfPos, state.route.destination, state.route.indoor);
    const sameIndoorCell =
      !state.route.indoor ||
      toUint32(selfPos.landblockId) === toUint32(state.route.destination.landblockId);
    if (distNow !== null && distNow <= state.cfg.arrivalDistance && sameIndoorCell) {
      if (advanceDestinationQueue(state)) {
        avoidDetourPositions.length = 0;
        verticalWaypoints.length = 0;
        verticalAttemptedKey = null;
        continue;
      }
      state.route.completedDestinations++;
      return finalizeResult(state, { reached: true, reason: "arrived", finalDistance: distNow });
    }

    if (!state.cfg.ignoreHostileBlockers) {
      const verdictNow = state.runtime.velocityTracker.record(self, Date.now());
      if (verdictNow) {
        return finalizeResult(state, {
          reached: false,
          reason: "overwhelmed",
          finalDistance: distNow,
          overwhelmedVerdict: verdictNow,
        });
      }
    }
    await runSurvivalReflex(ctx, self, state.cfg.survivalResources, state.cfg.survivalConfig);

    const { target: rawStepTarget, isIntermediate } = computeOutdoorStepTarget(
      selfPos,
      state.route.destination,
      NOCLIP_OUTDOOR_MAX_STEP_M,
    );
    const stepTarget = isIntermediate
      ? await sampleOutdoorTerrainPosition(ctx, rawStepTarget)
      : rawStepTarget;

    const nearbyPortals = await ctx.client
      .getEntities({ maxDistance: 90, limit: 200, category: "portal", worldOnly: true }, ctx.signal)
      .catch(() => [] as LiveApiSchemas["EntitySummary"][]);

    const indoorLeg =
      isIndoorLandblock(selfPos.landblockId) || isIndoorLandblock(stepTarget.landblockId);
    const sameIndoorBlock =
      indoorLeg &&
      isIndoorLandblock(selfPos.landblockId) &&
      isIndoorLandblock(stepTarget.landblockId) &&
      landblockBlock(selfPos.landblockId) === landblockBlock(stepTarget.landblockId);
    const inTownNetwork =
      sameIndoorBlock && landblockBlock(selfPos.landblockId) === TOWN_NETWORK_BLOCK;
    const isTallVerticalHop =
      sameIndoorBlock && Math.abs(stepTarget.coords.z - selfPos.coords.z) > SAME_FLOOR_MAX_DZ;
    const useCellGraph = isTallVerticalHop || inTownNetwork;
    if (indoorLeg && (nearbyPortals.length > 0 || useCellGraph)) {
      const curBlock = landblockBlock(selfPos.landblockId);
      if (cachedTopologyBlock !== curBlock) {
        cachedTopologyBlock = curBlock;
        const topo = await ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null);
        cachedIndoorCells = topo?.cells;
      }
    }

    const excludePortalU32 =
      state.cfg.excludePortalGuid !== undefined ? toUint32(state.cfg.excludePortalGuid) : null;
    const portalCellIds = new Set<number>();
    if (indoorLeg) {
      const curBlock = landblockBlock(selfPos.landblockId);
      for (const p of nearbyPortals) {
        if (!p.position || !isIndoorLandblock(p.position.landblockId)) continue;
        if (excludePortalU32 !== null && toUint32(p.guid) === excludePortalU32) continue;
        if (landblockBlock(p.position.landblockId) !== curBlock) continue;
        portalCellIds.add(toUint32(p.position.landblockId));
      }
    }

    let unbridgedVerticalHop = false;
    let activeWaypoint: LiveApiSchemas["WorldPosition"] | null = null;
    const stepTargetCellId = toUint32(stepTarget.landblockId);
    if (
      verticalWaypoints.length > 0 &&
      verticalWaypoints.some((wp) => {
        const id = toUint32(wp.landblockId);
        return id !== stepTargetCellId && portalCellIds.has(id);
      })
    ) {
      // Newly discovered portal cell lies on our cached cell-graph route: re-run BFS around it
      // instead of dropping one waypoint and cutting a straight chord across the portal pad.
      verticalWaypoints.length = 0;
      verticalAttemptedKey = null;
    }
    if (verticalWaypoints.length > 0) {
      activeWaypoint = verticalWaypoints[0] ?? null;
    } else if (useCellGraph && cachedIndoorCells && cachedIndoorCells.length > 0) {
      const selfCellId = toUint32(selfPos.landblockId);
      const hopKey = `${selfCellId}->${stepTargetCellId}`;
      const hasPortalTopology = cachedIndoorCells.some((c) => c.portals.length > 0);
      const isDirectWalkableNeighbor = cachedIndoorCells.some(
        (c) =>
          toUint32(c.cellId) === selfCellId &&
          c.portals.some(
            (p) =>
              p.walkable &&
              !p.isOutdoor &&
              p.otherCellId != null &&
              toUint32(p.otherCellId) === stepTargetCellId,
          ),
      );
      if (verticalAttemptedKey !== hopKey) {
        verticalAttemptedKey = hopKey;
        const wps = findIndoorWalkableWaypoints(cachedIndoorCells, selfPos, stepTarget, {
          ...(portalCellIds.size > 0 ? { avoidCellIds: portalCellIds } : {}),
          ...(inTownNetwork ? { simplify: false } : {}),
        });
        if (wps.length > 0) {
          verticalWaypoints = wps;
          activeWaypoint = wps[0] ?? null;
        } else if (
          !isDirectWalkableNeighbor &&
          (isTallVerticalHop || (inTownNetwork && hasPortalTopology))
        ) {
          unbridgedVerticalHop = true;
        }
      } else if (
        !isDirectWalkableNeighbor &&
        (isTallVerticalHop || (inTownNetwork && hasPortalTopology))
      ) {
        unbridgedVerticalHop = true;
      }
    }

    const navStepTarget = activeWaypoint ?? stepTarget;
    const detour = computePortalDetourWaypoint(selfPos, navStepTarget, nearbyPortals, {
      ...(state.cfg.excludePortalGuid !== undefined
        ? { excludePortalGuid: state.cfg.excludePortalGuid }
        : {}),
      ...(indoorLeg && cachedIndoorCells ? { worldCells: cachedIndoorCells } : {}),
      ...(state.route.avoidCells.size > 0 ? { avoidCellIds: state.route.avoidCells } : {}),
      ...(avoidDetourPositions.length > 0 ? { avoidPositions: avoidDetourPositions } : {}),
    });

    const activeTarget = detour ?? navStepTarget;
    if (detour !== null) {
      ctx.beat?.("nav", `Portal detour to ${formatHexId(detour.landblockId)}`, {
        fromCell: formatHexId(selfPos.landblockId),
        detourCell: formatHexId(detour.landblockId),
        detourX: Number(detour.coords.x.toFixed(1)),
        detourY: Number(detour.coords.y.toFixed(1)),
        indoor: indoorLeg,
      });
    }
    const isFinalLeg = !isIntermediate && detour === null && activeWaypoint === null;
    // Use a tighter arrival radius on portal detours so we always clear the portal margin cleanly.
    const activeArrival = isFinalLeg ? state.cfg.arrivalDistance : detour !== null ? 0.6 : 1.5;
    const rawLegDist = worldDistance(selfPos, activeTarget);
    const legDist =
      rawLegDist ??
      (!isIndoorLandblock(activeTarget.landblockId)
        ? Math.hypot(
            outdoorGlobalXY(activeTarget).x - outdoorGlobalXY(selfPos).x,
            outdoorGlobalXY(activeTarget).y - outdoorGlobalXY(selfPos).y,
          )
        : 30);
    // Low-Run/burdened characters move ~4 m/s, and TUI noclip freezes authoritative pose
    // while crossing solid rock/void between indoor rooms. Scale both burstTimeoutMs and
    // indoor stuckTimeoutMs to legDist so long room-to-room hops never false-stuck at 15s.
    const burstTimeoutMs = Math.min(
      60_000,
      Math.max(12_000, Math.ceil((legDist / 4) * 1_000) + 6_000),
    );
    const legStuckTimeoutMs = indoorLeg
      ? Math.max(state.cfg.stuckTimeoutMs, burstTimeoutMs)
      : state.cfg.stuckTimeoutMs;

    let spottedEntity: LiveApiSchemas["EntitySummary"] | null = null;
    let overwhelmedVerdict: OverwhelmedVerdict | null = null;
    let portalInterrupt = false;
    let lastSelfPos: LiveApiSchemas["WorldPosition"] = selfPos;
    const segStartMs = Date.now();
    state.runtime.steps++;

    const steer = await runSteer(
      ctx,
      {
        kind: "move-to",
        destination: activeTarget,
        arrivalDistance: activeArrival,
        gait: state.cfg.gait,
        finalHeading: null,
      },
      legStuckTimeoutMs,
      burstTimeoutMs,
      {
        watchEntities: true,
        onTick: async (liveSelf, info): Promise<SteerTickDirective> => {
          if (liveSelf.position) {
            lastSelfPos = liveSelf.position;
          }
          const tick = await runNavTickSurvivalAndWatch(ctx, state, liveSelf, info.sawEntityEvent);
          if (tick.kind === "overwhelmed") {
            overwhelmedVerdict = tick.verdict;
            return { kind: "stop" };
          }
          if (tick.kind === "spotted") {
            spottedEntity = tick.entity;
            return { kind: "stop" };
          }
          if (tick.kind === "in-stride-action") {
            return { kind: "in-stride-action" };
          }
          // Guard against stray walk-in portals entering PVS mid-leg (e.g. during 300m outdoor
          // runs, Town Network wing sweeps, or after crossing indoor dungeon rooms).
          const tickNow = Date.now();
          const indoorPollIntervalMs = inTownNetwork ? 250 : 500;
          const shouldPollPortals =
            liveSelf.position &&
            ((info.sawEntityEvent && tickNow - state.runtime.lastPortalCheckAt >= 250) ||
              (indoorLeg && tickNow - state.runtime.lastPortalCheckAt >= indoorPollIntervalMs));
          if (shouldPollPortals && liveSelf.position) {
            state.runtime.lastPortalCheckAt = tickNow;
            const livePortals = await ctx.client
              .getEntities(
                { maxDistance: 90, limit: 200, category: "portal", worldOnly: true },
                ctx.signal,
              )
              .catch(() => [] as LiveApiSchemas["EntitySummary"][]);
            const midDetour = computePortalDetourWaypoint(
              liveSelf.position,
              activeTarget,
              livePortals,
              {
                ...(state.cfg.excludePortalGuid !== undefined
                  ? { excludePortalGuid: state.cfg.excludePortalGuid }
                  : {}),
                ...(indoorLeg && cachedIndoorCells ? { worldCells: cachedIndoorCells } : {}),
                ...(state.route.avoidCells.size > 0
                  ? { avoidCellIds: state.route.avoidCells }
                  : {}),
                ...(avoidDetourPositions.length > 0
                  ? { avoidPositions: avoidDetourPositions }
                  : {}),
              },
            );
            if (midDetour) {
              portalInterrupt = true;
              return { kind: "stop" };
            }
          }
          return { kind: "continue" };
        },
      },
    );
    state.runtime.timing.steerMs += Date.now() - segStartMs;

    if (overwhelmedVerdict) {
      return finalizeResult(state, {
        reached: false,
        reason: "overwhelmed",
        finalDistance: destDistance(lastSelfPos, state.route.destination, state.route.indoor),
        overwhelmedVerdict,
      });
    }
    if (spottedEntity) {
      const hit: LiveApiSchemas["EntitySummary"] = spottedEntity;
      return finalizeResult(state, {
        reached: true,
        reason: "spotted-target",
        spottedEntity: hit,
        finalDistance: hit.distanceToSelf ?? null,
      });
    }
    if (portalInterrupt) {
      state.runtime.consecutiveStucks = 0;
      if (inTownNetwork) {
        // Force a fresh cell-graph route around newly replicated Town Network portals.
        verticalWaypoints.length = 0;
        verticalAttemptedKey = null;
      }
      continue;
    }
    const steerElapsed = Date.now() - segStartMs;
    ctx.trace?.("steer-end", {
      durationMs: steerElapsed,
      outcome: steer.outcome,
      ...(steer.stuckDetail?.reason ? { stuckReason: steer.stuckDetail.reason } : {}),
      ...(steer.navigationDetail ? { navigationDetail: steer.navigationDetail } : {}),
      waypoints: 1,
    });
    if (steer.outcome === "teleported") {
      return teleportedResult(state);
    }
    if (steer.outcome === "arrived") {
      state.runtime.consecutiveStucks = 0;
      if (detour !== null) {
        // Retire arrived detours so a slightly-shy arrival can never spin or ping-pong.
        markSpentDetour(detour);
      } else if (activeWaypoint !== null) {
        verticalWaypoints.shift();
      }
      if (!isFinalLeg) continue;
      const endSelf = await ctx.client.getSelf(ctx.signal);
      const finalDist = endSelf.position
        ? destDistance(endSelf.position, state.route.destination, state.route.indoor)
        : null;
      const endSameIndoorCell =
        !state.route.indoor ||
        (endSelf.position !== null &&
          endSelf.position !== undefined &&
          toUint32(endSelf.position.landblockId) === toUint32(state.route.destination.landblockId));
      if (
        endSameIndoorCell &&
        (finalDist === null
          ? !endSelf.position
          : finalDist <= Math.max(state.cfg.arrivalDistance + 1.0, 2.5))
      ) {
        if (advanceDestinationQueue(state)) {
          avoidDetourPositions.length = 0;
          verticalWaypoints.length = 0;
          verticalAttemptedKey = null;
          continue;
        }
        state.route.completedDestinations++;
        // Brake residual momentum on arrival so indoor runs never coast into adjacent exit portals.
        await ctx.client
          .command({ kind: "stop-movement" }, { until: "accepted" }, ctx.signal)
          .catch(() => {});
        return finalizeResult(state, {
          reached: true,
          reason: "arrived",
          finalDistance: finalDist,
        });
      }
      continue;
    }

    // Never retry the same failed portal detour waypoint on the next iteration.
    if (detour !== null) {
      markSpentDetour(detour);
    } else if (activeWaypoint !== null) {
      // Drop stalled ramp waypoint so the next iteration re-evaluates cleanly.
      verticalWaypoints.length = 0;
    }

    const afterSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
    const afterPos = afterSelf?.position ?? lastSelfPos;
    const afterDist = destDistance(afterPos, state.route.destination, state.route.indoor);
    state.runtime.incidents.push({
      cellId: toUint32(afterPos.landblockId),
      targetCellId: toUint32(activeTarget.landblockId),
      kind: steer.outcome === "timed-out" ? "timed-out" : "stuck",
      detail:
        steer.stuckDetail?.reason ??
        formatNavigationStallDetail(steer.navigationDetail) ??
        steer.outcome,
      elapsedMs: Date.now() - segStartMs,
    });
    if (unbridgedVerticalHop || ++state.runtime.consecutiveStucks >= 2) {
      return finalizeResult(state, { reached: false, reason: "stuck", finalDistance: afterDist });
    }
  }

  const endSelf = await ctx.client.getSelf(ctx.signal);
  const finalDist = endSelf.position
    ? destDistance(endSelf.position, state.route.destination, state.route.indoor)
    : null;
  return finalizeResult(state, { reached: false, reason: "max-steps", finalDistance: finalDist });
}

/**
 * Navigate to any `WorldPosition` (indoor, outdoor, or across a building/cave doorway)
 * using `h3d`'s unified `path` preview + continuous streaming `follow-path` (or direct `MoveTo`
 * noclip steering on TUI clients) with survival reflexes and optional PVS entity watching.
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
    const spotted = await checkWatchInPvs(
      ctx,
      initialSelf.guid,
      options.watch,
      initialSelf.position?.coords.z,
    );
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

  const indoor = isIndoorLandblock(destination.landblockId);
  const needsTopology =
    !ctx.profile.useDirectNoclipNav &&
    (indoor || isIndoorLandblock(initialSelf.position.landblockId));
  const state: NavRunState = {
    cfg: {
      topology: needsTopology
        ? await ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null)
        : null,
      survivalConfig: options.survivalConfig ?? SPRINT_SURVIVAL_CONFIG,
      survivalResources,
      watch: options.watch,
      doorPolicy: options.doorPolicy ?? DEFAULT_DOOR_POLICY,
      ...(options.keyGuid !== undefined ? { keyGuid: options.keyGuid } : {}),
      maxDropHeight,
      excludePortalGuid: options.excludePortalGuid,
      arrivalDistance,
      allowWindowReach: options.allowWindowReach === true,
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
      goalSnapUsed: false,
      frontierApproached: false,
      avoidedDoor: undefined,
      lastPreplanAt: 0,
      lastWatchCheckAt: Date.now(),
      lastDoorCheckAt: 0,
      lastPortalCheckAt: 0,
      attemptedEdgeDropPositions: [],
      lastKnownPos: initialSelf.position,
      lastProgressPos: initialSelf.position,
      lastProgressAt: Date.now(),
      stagnantReplans: 0,
      velocityTracker: new VitalVelocityTracker(),
      lastHealth: initialSelf.health,
      lastStanceCheckAt: 0,
    },
  };

  if (ctx.profile.useDirectNoclipNav) {
    return navigateDirectNoclip(ctx, state);
  }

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
      const spotted = await checkWatchInPvs(
        ctx,
        self.guid,
        state.cfg.watch,
        self.position?.coords.z,
      );
      if (spotted) {
        return spottedResult(state, spotted);
      }
    }

    // Only treat as unexpected teleport if the player actually jumped across non-adjacent
    // landblocks from `lastKnownPos` (not merely because `self.position` is indoor in one
    // landblock while `destination` is outdoor in an adjacent landblock, e.g. 0xB687 -> 0xB686).
    const prevPos = state.runtime.lastKnownPos;
    if (prevPos !== null && isUnexpectedTeleportTransition(prevPos, self.position)) {
      return teleportedResult(state);
    }
    if (
      !state.cfg.ignoreHostileBlockers &&
      prevPos !== null &&
      isIndoorLandblock(prevPos.landblockId) &&
      toUint32(prevPos.landblockId) !== toUint32(self.position.landblockId)
    ) {
      recordSafeIndoorCell(ctx.state, prevPos.landblockId);
    }
    state.runtime.lastKnownPos = self.position;
    const distNow = destDistance(self.position, state.route.destination, state.route.indoor);
    const sameIndoorCell =
      !state.route.indoor ||
      toUint32(self.position.landblockId) === toUint32(state.route.destination.landblockId);
    if (distNow !== null && distNow <= state.cfg.arrivalDistance && sameIndoorCell) {
      if (advanceDestinationQueue(state)) continue;
      if (!state.cfg.ignoreHostileBlockers && isIndoorLandblock(self.position.landblockId)) {
        recordSafeIndoorCell(ctx.state, self.position.landblockId);
      }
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
      const selfOutdoor = !isIndoorLandblock(self.position.landblockId);
      const curCell = !selfOutdoor
        ? state.cfg.topology?.cells.find(
            (c) => toUint32(c.cellId) === toUint32(self.position?.landblockId ?? 0),
          )
        : undefined;
      const isGoalUnreachableWithoutFrontier =
        leg.engineFailureReason === "goal-unreachable" && !leg.frontierApproach?.length;

      // One-shot recovery when starting off-mesh (indoor ledge/edge-drop lip, outdoor steep slope,
      // pinched pocket) or trapped on/inside a prop collider (`goal-unreachable` with no frontier).
      // Key off `self.position` (not `state.route.indoor`) so indoor->outdoor and outdoor->indoor
      // routes both recover cleanly, and require a reachable probe on `goal-unreachable`.
      if (!state.runtime.offMeshRecoveryUsed) {
        if (!selfOutdoor && leg.engineFailureReason === "start-off-mesh" && curCell) {
          let recoveryCell = curCell;
          if (!curCell.floorPoint && state.cfg.topology) {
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
          const recovery = await runSteer(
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
          if (recovery.outcome === "teleported") {
            return teleportedResult(state);
          }
          continue;
        }
        if (
          (selfOutdoor && leg.engineFailureReason === "start-off-mesh") ||
          isGoalUnreachableWithoutFrontier
        ) {
          state.runtime.offMeshRecoveryUsed = true;
          if (
            selfOutdoor &&
            leg.engineFailureReason === "start-off-mesh" &&
            (await escapeSteepSlopeDownhill(ctx, self.position))
          ) {
            continue;
          }
          const unpinchOutcome = await unpinchStart(
            ctx,
            self.position,
            state.route.destination,
            state.cfg.gait,
            state.cfg.stuckTimeoutMs,
            {
              requireReachable: isGoalUnreachableWithoutFrontier,
              arrivalRadius: state.cfg.arrivalDistance,
              allowWindowReach: state.cfg.allowWindowReach,
              ...(!selfOutdoor
                ? {
                    indoor: true,
                    ...(curCell?.floorPoint != null
                      ? {
                          indoorGroundZ: curCell.floorPoint.z,
                          priorityCandidates: [resolveCellFloorPosition(curCell)],
                        }
                      : {}),
                  }
                : {}),
            },
          );
          if (unpinchOutcome === "teleported") {
            return teleportedResult(state);
          }
          if (unpinchOutcome === "moved") {
            continue;
          }
        }
      }
      // When `path` returns a closest-frontier approach prefix for an unreachable target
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
        !state.route.indoor &&
        !state.runtime.goalSnapUsed &&
        leg.engineFailureReason === "goal-off-mesh" &&
        state.cfg.arrivalDistance >= OUTDOOR_GOAL_SNAP_MIN_ARRIVAL_M
      ) {
        state.runtime.goalSnapUsed = true;
        const snapped = await findReachableOutdoorGoalOffset(
          ctx,
          self.position,
          state.route.destination,
          {
            arrivalRadius: Math.min(8, state.cfg.arrivalDistance),
            avoidCellIds: Array.from(state.route.avoidCells),
            avoidPositions: state.route.avoidOutdoorPositions,
            maxDropHeight: state.cfg.maxDropHeight,
          },
        );
        if (snapped) {
          state.route.destination = snapped.position;
          ctx.beat?.(
            "nav",
            `Outdoor goal was off-mesh; snapped destination ${snapped.offsetM}m to nearest walkable point`,
            { offsetM: snapped.offsetM, snappedLandblockId: snapped.position.landblockId },
          );
          continue;
        }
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
      const doorOutcome = await handleDoorLeg(
        ctx,
        leg,
        self.position,
        distNow ?? Number.POSITIVE_INFINITY,
        state,
      );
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
        ? destDistance(endSelf.position, state.route.destination, state.route.indoor)
        : null;
      const finalZDelta = endSelf.position
        ? Math.abs(endSelf.position.coords.z - state.route.destination.coords.z)
        : 0;
      if (
        state.route.indoor &&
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
    ? destDistance(endSelf.position, state.route.destination, state.route.indoor)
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

  const { arrivalDistance, fallbackArrivalDistance, maxAcceptableArrival, allowWindowReach } =
    resolveEntityArrivalPlan(target, options.arrivalDistance);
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
    !ctx.profile.useDirectNoclipNav &&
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
    allowWindowReach: options.allowWindowReach ?? allowWindowReach,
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
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  // `alreadyTeleported` arrives before lifecycle flips to `portal-space`, so track actual
  // portal-space separately from the server's accept signal to avoid returning pre-warp.
  let sawPortalSpace = false;

  while (Date.now() < deadline && !ctx.signal.aborted) {
    await ctx.checkpoint();
    const [info, self] = await Promise.all([
      ctx.client.getInfo(ctx.signal),
      ctx.client.getSelf(ctx.signal).catch(() => null),
    ]);

    if (info.lifecycle === "portal-space") {
      sawPortalSpace = true;
    } else if (info.lifecycle === "in-world" && self?.position) {
      const movedLandblock = landblockBlock(self.position.landblockId) !== previousLandblockBlock;
      if (sawPortalSpace || movedLandblock) {
        return true;
      }
    }
    await ctx.sleep(350);
  }
  return false;
}

/**
 * Try a high-arc `jump-to` onto a nearby elevated portal pedestal (e.g. Hunter's Leap raised stone
 * platform where `path` hits `node-budget-exceeded`). If blocked against the vertical wall,
 * steps back ~2.5m away from the portal and retries once.
 */
async function tryJumpOntoElevatedPortal(
  ctx: TaskContext,
  portalGuid: number,
): Promise<"teleported" | "landed" | "failed"> {
  if (!ctx.profile.canJump) return "failed";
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
        {
          kind: "jump-to",
          target: portalPos,
          normal: null,
          power: null,
          horizontalSpeedOverride: null,
        },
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
  const backPos = offsetPosition(
    selfPos,
    (-dx / horizDist) * stepBack,
    (-dy / horizDist) * stepBack,
  );
  const backRes = await runSteer(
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
  if (backRes.outcome === "teleported") return "teleported";
  const retry = await attemptJump();
  return retry === "teleported" || retry === "landed" ? retry : "failed";
}

/** Wait briefly for `info.lifecycle === "in-world"` so back-to-back portal hops do not dispatch `steer` in portal-space. */
async function waitForInWorld(ctx: TaskContext, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await ctx.checkpoint();
    const info = await ctx.client.getInfo(ctx.signal);
    if (info.lifecycle === "in-world") return true;
    await ctx.sleep(250);
  }
  return false;
}

/** Navigate to a portal entity, use it if walking near it didn't auto-portal, and wait for `in-world`. */
export async function enterPortal(
  ctx: TaskContext,
  portalGuid: number,
  options: NavigateOptions = {},
): Promise<EnterPortalResult> {
  if (!(await waitForInWorld(ctx))) {
    return { entered: false, reason: "portal-timeout" };
  }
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

  const settled = await waitForPortalTransition(ctx, beforeBlock, 18_000);
  return { entered: settled, reason: settled ? "used-portal" : "portal-timeout" };
}
