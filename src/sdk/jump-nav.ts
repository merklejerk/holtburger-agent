import type { LiveApiSchemas } from "../protocol/types.js";
import { type DoorPolicy, navigateToPosition, resolveCellFloorPosition, runSteer } from "./nav.js";
import { IDENTITY_ROTATION } from "./nav-primitives.js";
import {
  DEFAULT_SURVIVAL_CONFIG,
  loadSurvivalResources,
  runSurvivalReflex,
  type SurvivalConfig,
} from "./reflex.js";
import {
  distance2d,
  distance3d,
  formatHexId,
  isIndoorLandblock,
  landblockBlock,
  toUint32,
  worldDistance,
} from "./spatial.js";
import type { TaskContext } from "./task-runtime.js";

type WorldCell = LiveApiSchemas["WorldCellsView"]["cells"][number];

/** Goal specification for multi-hop vertical/gap jump planning. */
export type JumpGoal =
  | {
      kind: "cells";
      /** Walkable cells in the target component (landing on any of them reaches the goal region). */
      cellIds: ReadonlySet<number>;
      /** Representative goal position used for search windowing and neighbor ordering. */
      targetPos: LiveApiSchemas["WorldPosition"];
      /**
       * Optional per-cell floor elevations (`cellId -> floorPoint.z`). Surfaces outside
       * `MAX_GOAL_FLOOR_Z_DELTA_M` of their cell's floor (e.g., narrow railings above a bridge deck)
       * are rejected as terminal goal surfaces while remaining usable as stepping stones.
       */
      cellFloorZ?: ReadonlyMap<number, number>;
      /**
       * When the player starts trapped in an enclosed pocket inside a goal-component cell (e.g.
       * behind a tavern bar counter), landing in this cell only satisfies the goal once `path`
       * confirms a walkable route from the landing surface to `targetPos`.
       */
      escapeFromCellId?: number;
    }
  | {
      kind: "position";
      position: LiveApiSchemas["WorldPosition"];
      /** 3D arrival radius around `position` considered reached. */
      radius: number;
    };

/** One collision-verified jump hop produced by `planJumpChain`. */
export interface JumpHop {
  takeoff: LiveApiSchemas["WorldPosition"];
  takeoffOnGround: boolean;
  target: LiveApiSchemas["WorldPosition"];
  normal: LiveApiSchemas["Vector3"];
  power: number;
  apexZ: number | null;
}

/** Complete multi-hop jump route from start position to `JumpGoal`. */
export interface JumpChainPlan {
  hops: JumpHop[];
  padsDiscovered: number;
  previewsEvaluated: number;
}

export interface PlanJumpChainOptions {
  /** Resident cell topology for indoor ground-takeoff selection (fetched automatically if omitted). */
  topology?: LiveApiSchemas["WorldCellsView"] | null;
  /** Maximum hops allowed in a single chain (default 12). */
  maxHops?: number;
  /** Maximum `jump-to` preview calls budgeted for BFS planning (default 120). */
  maxPreviews?: number;
  /** Minimum standing clearance radius in meters passed to `walkable-surfaces` (default 0.35). */
  clearanceRadius?: number;
}

export interface ExecuteJumpChainOptions extends PlanJumpChainOptions {
  /** Maximum full plan/execute retries if the character slips or drifts off a ledge (default 3). */
  maxAttempts?: number;
  /** Optional survival reflex config checked between hops. */
  survivalConfig?: SurvivalConfig;
  /** Human-readable label shown in HUD progress lines. */
  goalLabel?: string;
  /** Door handling policy when walking to an indoor jump gap (default `"open-only"`). */
  doorPolicy?: DoorPolicy;
  /** Optional key item GUID used to unlock doors along the jump-gap approach. */
  keyGuid?: number;
}

export interface JumpClimbResult {
  reached: boolean;
  hopsExecuted: number;
  attempts: number;
  reason: "reached" | "no-path" | "failed-execution";
}

const PAD_EDGE_INSET_M = 0.35;
/** Default standing clearance radius passed to `walkable-surfaces` (matches h3d's 0.35m default). */
export const DEFAULT_SURFACE_CLEARANCE_M = 0.35;
/** Maximum Z offset from a cell's `floorPoint.z` for a surface to qualify as a cell goal (excludes railings/ledges). */
export const MAX_GOAL_FLOOR_Z_DELTA_M = 1.25;
/** Max vertical rise prefilter for ballistic hop checks (maxed Jump clears ~12m+ vertically). */
const MAX_HOP_RISE_M = 13.5;
const MAX_HOP_DROP_M = 20.0;
const MAX_HOP_PLANAR_M = 28.0;
/** Walk to `approachCell` via normal NavMesh first when farther than this from the jump gap. */
const JUMP_GAP_APPROACH_WALK_MIN_DIST_M = 10.0;
const CELL_GRAPH_WALK_COST = 1;
const CELL_GRAPH_DROP_COST = 2;
const CELL_GRAPH_GAP_COST = 50;
/** Goal pads within this planar distance are prioritized ahead of stepping stones; farther goal pads use balanced scoring. */
const DIRECT_GOAL_PRIORITY_DIST_M = 16.0;
/** Surface area threshold (m²) favored when choosing between multiple reachable goal surfaces. */
const PREFERRED_GOAL_PAD_AREA_M2 = 4.0;
/** Minimum 3D displacement from `startPos` when escaping an enclosed pocket within `escapeFromCellId`. */
const MIN_ESCAPE_DISPLACEMENT_M = 1.5;
/** Cap on additional ground-walk takeoff previews when `checkJumpReachable` already seeded depth-1 stepping stones. */
const MAX_GROUND_PROBES_WITH_SEEDS = 24;
/**
 * Per-turn preview slice per BFS node: once a node has queued children and consumed this slice,
 * it yields to the back of the queue so deeper stepping stones aren't starved by distant unreachable pads.
 */
const MAX_PREVIEWS_PER_NODE_SLICE = 12;

/**
 * Collect every indoor EnvCell from which a character can walk to `goalCellId` using `walk`
 * portals (so landing on a corridor lip immediately connects to deeper cells in that corridor).
 */
export function collectWalkableComponentToCell(
  cells: readonly WorldCell[],
  goalCellId: number,
  maxCells = 64,
): Set<number> {
  const goal = toUint32(goalCellId);
  const reverseWalk = new Map<number, number[]>();
  for (const cell of cells) {
    const u = toUint32(cell.cellId);
    for (const portal of cell.portals) {
      if (portal.traversal !== "walk" || portal.otherCellId == null) continue;
      const v = toUint32(portal.otherCellId);
      let incoming = reverseWalk.get(v);
      if (!incoming) {
        incoming = [];
        reverseWalk.set(v, incoming);
      }
      incoming.push(u);
    }
  }

  const component = new Set<number>([goal]);
  const queue: number[] = [goal];
  while (queue.length > 0 && component.size < maxCells) {
    const cur = queue.shift();
    if (cur === undefined) break;
    for (const prev of reverseWalk.get(cur) ?? []) {
      if (!component.has(prev)) {
        component.add(prev);
        queue.push(prev);
        if (component.size >= maxCells) break;
      }
    }
  }
  return component;
}

/** Localized non-walkable indoor gap (vertical shaft or chasm) found along the cell-portal graph. */
export interface IndoorJumpGap {
  /** Last walkable floor cell before entering the gap. */
  approachCell: WorldCell;
  /** First walkable floor cell on the far side of the gap where walking resumes (or goal). */
  exitCell: WorldCell;
}

/**
 * Localize the first non-walkable gap (`ledge`/`none` portal sequence) between `startCellId` and
 * `goalCellId` in an indoor cell-portal graph using weighted Dijkstra (`walk` = 1, `drop` = 2,
 * `ledge`/`none` = 50). Returns `null` when a purely walkable route exists or no cell route exists.
 */
export function findIndoorJumpGap(
  cells: readonly WorldCell[],
  startCellId: number,
  goalCellId: number,
): IndoorJumpGap | null {
  const start = toUint32(startCellId);
  const goal = toUint32(goalCellId);
  if (start === goal || cells.length === 0) return null;

  const byId = new Map<number, WorldCell>();
  for (const cell of cells) {
    byId.set(toUint32(cell.cellId), cell);
  }
  if (!byId.has(start) || !byId.has(goal)) return null;

  const dist = new Map<number, number>([[start, 0]]);
  const prev = new Map<number, { cellId: number; traversal: string }>();
  const settled = new Set<number>();
  const open: Array<{ cellId: number; cost: number }> = [{ cellId: start, cost: 0 }];

  while (open.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < open.length; i++) {
      const candidate = open[i];
      const current = open[bestIdx];
      if (candidate && current && candidate.cost < current.cost) {
        bestIdx = i;
      }
    }
    const popped = open.splice(bestIdx, 1)[0];
    if (!popped || settled.has(popped.cellId)) continue;
    settled.add(popped.cellId);
    if (popped.cellId === goal) break;

    const cell = byId.get(popped.cellId);
    if (!cell) continue;
    for (const portal of cell.portals) {
      if (portal.otherCellId == null) continue;
      const nextId = toUint32(portal.otherCellId);
      if (settled.has(nextId) || !byId.has(nextId)) continue;
      const edgeCost =
        portal.traversal === "walk"
          ? CELL_GRAPH_WALK_COST
          : portal.traversal === "drop"
            ? CELL_GRAPH_DROP_COST
            : CELL_GRAPH_GAP_COST;
      const nextCost = popped.cost + edgeCost;
      if (nextCost < (dist.get(nextId) ?? Number.POSITIVE_INFINITY)) {
        dist.set(nextId, nextCost);
        prev.set(nextId, { cellId: popped.cellId, traversal: portal.traversal });
        open.push({ cellId: nextId, cost: nextCost });
      }
    }
  }

  if (!prev.has(goal)) return null;

  const pathIds: number[] = [];
  const edgeTraversals: string[] = [];
  let cursor = goal;
  while (cursor !== start) {
    pathIds.push(cursor);
    const link = prev.get(cursor);
    if (!link) return null;
    edgeTraversals.push(link.traversal);
    cursor = link.cellId;
  }
  pathIds.push(start);
  pathIds.reverse();
  edgeTraversals.reverse();

  const isGapTraversal = (t: string | undefined): boolean => t !== "walk" && t !== "drop";
  const firstGapIdx = edgeTraversals.findIndex((t) => isGapTraversal(t));
  if (firstGapIdx < 0) return null;

  let approachCell: WorldCell | undefined;
  for (let i = firstGapIdx; i >= 0; i--) {
    const cellId = pathIds[i];
    const cell = cellId !== undefined ? byId.get(cellId) : undefined;
    if (cell?.floorPoint) {
      approachCell = cell;
      break;
    }
  }
  if (!approachCell) return null;

  let exitCell: WorldCell | undefined;
  for (let j = firstGapIdx + 1; j < pathIds.length; j++) {
    const cellId = pathIds[j];
    const cell = cellId !== undefined ? byId.get(cellId) : undefined;
    const outgoing = edgeTraversals[j];
    const walkingResumes = j === pathIds.length - 1 || !isGapTraversal(outgoing);
    if (cell?.floorPoint && walkingResumes) {
      exitCell = cell;
      break;
    }
  }
  if (!exitCell) return null;

  return { approachCell, exitCell };
}

/**
 * Compute an edge takeoff point on `pad` closest to `targetCoords` (inset by `inset` meters
 * from `boundsMin`/`boundsMax` so wide ledges jump from their near edge without clipping off).
 */
export function clampPointIntoPad(
  pad: LiveApiSchemas["WalkableSurfaceView"],
  targetCoords: LiveApiSchemas["Vector3"],
  inset = PAD_EDGE_INSET_M,
): LiveApiSchemas["WorldPosition"] {
  const spanX = pad.boundsMax.x - pad.boundsMin.x;
  const spanY = pad.boundsMax.y - pad.boundsMin.y;
  const x =
    spanX > inset * 2 + 0.2
      ? Math.max(pad.boundsMin.x + inset, Math.min(pad.boundsMax.x - inset, targetCoords.x))
      : pad.position.coords.x;
  const y =
    spanY > inset * 2 + 0.2
      ? Math.max(pad.boundsMin.y + inset, Math.min(pad.boundsMax.y - inset, targetCoords.y))
      : pad.position.coords.y;
  return {
    landblockId: toUint32(pad.position.landblockId),
    coords: { x, y, z: pad.position.coords.z },
    rotation: IDENTITY_ROTATION,
  };
}

function buildCellFloorZMap(
  topology: LiveApiSchemas["WorldCellsView"] | null,
): Map<number, number> | undefined {
  if (!topology || topology.cells.length === 0) return undefined;
  const map = new Map<number, number>();
  for (const cell of topology.cells) {
    if (cell.floorPoint) {
      map.set(toUint32(cell.cellId), cell.floorPoint.z);
    }
  }
  return map.size > 0 ? map : undefined;
}

function isWithinCellFloorZ(
  cellId: number,
  z: number,
  goal: JumpGoal,
  fallbackFloorZ?: ReadonlyMap<number, number>,
): boolean {
  const floorZ =
    (goal.kind === "cells" ? goal.cellFloorZ?.get(cellId) : undefined) ??
    fallbackFloorZ?.get(cellId);
  return floorZ === undefined || Math.abs(z - floorZ) <= MAX_GOAL_FLOOR_Z_DELTA_M;
}

function isPositionAtGoal(
  pos: LiveApiSchemas["WorldPosition"],
  goal: JumpGoal,
  fallbackFloorZ?: ReadonlyMap<number, number>,
): boolean {
  if (goal.kind === "cells") {
    const cellId = toUint32(pos.landblockId);
    if (goal.escapeFromCellId !== undefined && cellId === toUint32(goal.escapeFromCellId)) {
      return false;
    }
    if (!goal.cellIds.has(cellId)) return false;
    return isWithinCellFloorZ(cellId, pos.coords.z, goal, fallbackFloorZ);
  }
  const dist = worldDistance(pos, goal.position);
  return dist !== null && dist <= goal.radius;
}

/** Return true if `pad` satisfies `goal` (enforcing floor-Z consistency for cell goals when known). */
export function isGoalSurface(
  pad: LiveApiSchemas["WalkableSurfaceView"],
  goal: JumpGoal,
  fallbackFloorZ?: ReadonlyMap<number, number>,
): boolean {
  return isPositionAtGoal(pad.position, goal, fallbackFloorZ);
}

/** Check via unified `path` whether a landing position has escaped an enclosed pocket toward `targetPos`. */
async function canWalkToGoalTarget(
  ctx: TaskContext,
  from: LiveApiSchemas["WorldPosition"],
  targetPos: LiveApiSchemas["WorldPosition"],
): Promise<boolean> {
  const preview = await ctx.client
    .preview(
      {
        kind: "path",
        from,
        to: targetPos,
        arrivalRadius: 1.5,
        allowWindowReach: false,
        corridorCellIds: null,
        avoidCellIds: null,
        avoidPositions: null,
        maxDropHeight: null,
        minSlopeNormalZ: null,
        includeDynamicDoors: true,
        avoidPortals: true,
      },
      ctx.signal,
    )
    .catch(() => null);
  return preview?.kind === "path" && preview.reachable;
}

function goalTargetPosition(goal: JumpGoal): LiveApiSchemas["WorldPosition"] {
  return goal.kind === "cells" ? goal.targetPos : goal.position;
}

/**
 * Collect walkable same-floor indoor cells reachable from `startPos` via `walk` portals so
 * Hop 1 can walk across the room floor to the closest takeoff point beneath an elevated ledge.
 */
function collectSameFloorCells(
  cells: readonly WorldCell[],
  startPos: LiveApiSchemas["WorldPosition"],
  maxCells = 48,
): WorldCell[] {
  const byId = new Map<number, WorldCell>();
  for (const c of cells) {
    byId.set(toUint32(c.cellId), c);
  }
  const startId = toUint32(startPos.landblockId);
  const startCell = byId.get(startId);
  if (!startCell) return [];

  const result: WorldCell[] = [];
  const visited = new Set<number>([startId]);
  const queue: WorldCell[] = [startCell];
  while (queue.length > 0 && result.length < maxCells) {
    const cur = queue.shift();
    if (!cur) break;
    if (cur.floorPoint && Math.abs(cur.floorPoint.z - startPos.coords.z) <= 1.25) {
      result.push(cur);
    }
    for (const portal of cur.portals) {
      if (portal.traversal !== "walk" || portal.otherCellId == null) continue;
      const nextId = toUint32(portal.otherCellId);
      if (visited.has(nextId)) continue;
      const next = byId.get(nextId);
      if (!next) continue;
      if (next.floorPoint && Math.abs(next.floorPoint.z - startPos.coords.z) > 1.25) continue;
      visited.add(nextId);
      queue.push(next);
    }
  }
  return result;
}

function buildGroundTakeoffCandidates(
  startPos: LiveApiSchemas["WorldPosition"],
  targetPad: LiveApiSchemas["WalkableSurfaceView"],
  floorCells: readonly WorldCell[],
): LiveApiSchemas["WorldPosition"][] {
  const candidates: LiveApiSchemas["WorldPosition"][] = [];
  const pushUnique = (pos: LiveApiSchemas["WorldPosition"]): void => {
    if (candidates.some((existing) => distance2d(existing.coords, pos.coords) <= 0.4)) {
      return;
    }
    candidates.push(pos);
  };

  const ranked = floorCells
    .filter((cell): cell is WorldCell & { floorPoint: LiveApiSchemas["Vector3"] } =>
      Boolean(cell.floorPoint),
    )
    .map((cell) => ({
      cell,
      dist: distance2d(cell.floorPoint, targetPad.position.coords),
    }))
    .sort((a, b) => a.dist - b.dist);

  // Try a standoff floor cell (~4-9.5m away) before closer cells so wall overhangs don't block jumps.
  const standoff = ranked.find((entry) => entry.dist >= 4.0 && entry.dist <= 9.5);
  if (standoff) {
    pushUnique(resolveCellFloorPosition(standoff.cell));
  }
  for (const entry of ranked.slice(0, 3)) {
    pushUnique(resolveCellFloorPosition(entry.cell));
  }
  const nearest = ranked[0];
  if (nearest && nearest.dist > 1.5) {
    const floorPos = resolveCellFloorPosition(nearest.cell);
    const dx = targetPad.position.coords.x - floorPos.coords.x;
    const dy = targetPad.position.coords.y - floorPos.coords.y;
    const step = Math.min(2.5, nearest.dist - 0.8);
    pushUnique({
      landblockId: floorPos.landblockId,
      coords: {
        x: floorPos.coords.x + (dx / nearest.dist) * step,
        y: floorPos.coords.y + (dy / nearest.dist) * step,
        z: floorPos.coords.z,
      },
      rotation: IDENTITY_ROTATION,
    });
  }
  pushUnique(startPos);
  return candidates;
}

function buildPadPositionCandidates(
  pad: LiveApiSchemas["WalkableSurfaceView"],
  refCoords: LiveApiSchemas["Vector3"],
): LiveApiSchemas["WorldPosition"][] {
  const center = pad.position;
  const edge = clampPointIntoPad(pad, refCoords);
  if (distance2d(center.coords, edge.coords) <= 0.4) {
    return [center];
  }
  return [center, edge];
}

function passesBallisticPrecheck(
  fromCoords: LiveApiSchemas["Vector3"],
  toCoords: LiveApiSchemas["Vector3"],
): boolean {
  const dz = toCoords.z - fromCoords.z;
  if (dz > MAX_HOP_RISE_M || dz < -MAX_HOP_DROP_M) return false;
  return distance2d(fromCoords, toCoords) <= MAX_HOP_PLANAR_M;
}

/** Filter discovered surfaces to remove starting-floor noise while keeping ledges, stepping stones, and pocket exits. */
function filterCandidatePads(
  surfaces: readonly LiveApiSchemas["WalkableSurfaceView"][],
  startPos: LiveApiSchemas["WorldPosition"],
  goal: JumpGoal,
  dzGoal: number,
  floorZByCell: ReadonlyMap<number, number> | undefined,
  floorCellIds: ReadonlySet<number>,
  trappedInStartCell: boolean,
): LiveApiSchemas["WalkableSurfaceView"][] {
  const climbingUp = dzGoal > 2.0;
  return surfaces.filter((pad) => {
    if (isGoalSurface(pad, goal, floorZByCell)) return true;
    const dzFromStart = pad.position.coords.z - startPos.coords.z;
    if (trappedInStartCell) {
      return (
        Math.abs(dzFromStart) >= 0.4 ||
        distance3d(pad.position.coords, startPos.coords) >= MIN_ESCAPE_DISPLACEMENT_M
      );
    }
    const dist2d = distance2d(pad.position.coords, startPos.coords);
    if (climbingUp) {
      const padCellId = toUint32(pad.position.landblockId);
      const onStartFloorPlane =
        Math.abs(dzFromStart) < 0.6 &&
        (floorCellIds.size > 0 ? floorCellIds.has(padCellId) : dist2d < 3.0);
      return !onStartFloorPlane && dzFromStart >= -1.5;
    }
    return Math.abs(dzFromStart) >= 0.6 || dist2d >= 3.0;
  });
}

/** Score a candidate pad for BFS ordering: prioritize plausibly reachable goal decks, then balance hop and goal distance. */
function scoreJumpCandidate(
  uCoords: LiveApiSchemas["Vector3"],
  pad: LiveApiSchemas["WalkableSurfaceView"],
  targetPos: LiveApiSchemas["WorldPosition"],
  goal: JumpGoal,
  floorZByCell: ReadonlyMap<number, number> | undefined,
): number {
  const hopDist = distance2d(uCoords, pad.position.coords);
  const goalDist = distance3d(pad.position.coords, targetPos.coords);
  if (isGoalSurface(pad, goal, floorZByCell) && hopDist <= DIRECT_GOAL_PRIORITY_DIST_M) {
    const areaBonus = pad.area >= PREFERRED_GOAL_PAD_AREA_M2 ? -4.0 : 0;
    return -1_000 + hopDist + areaBonus;
  }
  return hopDist * 1.25 + goalDist;
}

/** Probe takeoff/landing candidates from `padU` (or ground) to `padV` within `remainingBudget` previews. */
async function probeJumpBetween(
  ctx: TaskContext,
  padU: LiveApiSchemas["WalkableSurfaceView"] | null,
  padV: LiveApiSchemas["WalkableSurfaceView"],
  startPos: LiveApiSchemas["WorldPosition"],
  floorCells: readonly WorldCell[],
  remainingBudget: number,
): Promise<{ hop: JumpHop | null; previewsUsed: number }> {
  const rawTakeoffs = padU
    ? buildPadPositionCandidates(padU, padV.position.coords)
    : buildGroundTakeoffCandidates(startPos, padV, floorCells);
  const alreadyFailedFromStart = !padU && padV.jump?.reachable === false;
  let previewsUsed = 0;

  for (const takeoff of rawTakeoffs) {
    if (previewsUsed >= remainingBudget) break;
    const landings = buildPadPositionCandidates(padV, takeoff.coords);
    const isStartTakeoff =
      !padU &&
      distance2d(takeoff.coords, startPos.coords) <= 0.1 &&
      Math.abs(takeoff.coords.z - startPos.coords.z) <= 0.1;
    for (const landing of landings) {
      if (previewsUsed >= remainingBudget) break;
      // Skip re-testing `startPos -> padV.position` when batch `checkJumpReachable` already rejected it.
      if (
        alreadyFailedFromStart &&
        isStartTakeoff &&
        distance2d(landing.coords, padV.position.coords) <= 0.1
      ) {
        continue;
      }
      if (!passesBallisticPrecheck(takeoff.coords, landing.coords)) continue;
      previewsUsed++;
      const preview = await ctx.client
        .preview(
          {
            kind: "jump-to",
            from: takeoff,
            target: landing,
            normal: padV.normal,
            power: null,
            includeTrajectory: false,
          },
          ctx.signal,
        )
        .catch(() => null);
      if (preview?.kind === "jump-to" && preview.reachable) {
        return {
          hop: {
            takeoff,
            takeoffOnGround: !padU,
            target: landing,
            normal: padV.normal,
            power: preview.power ?? 1.0,
            apexZ: preview.apexZ ?? null,
          },
          previewsUsed,
        };
      }
    }
  }
  return { hop: null, previewsUsed };
}

/**
 * Plan a collision-verified multi-hop jump chain from `startPos` to `goal` using
 * `POST /v1/preview` (`walkable-surfaces` + `jump-to` with hypothetical `from` poses).
 * Returns `null` when no verified chain exists within the search budget.
 */
export async function planJumpChain(
  ctx: TaskContext,
  startPos: LiveApiSchemas["WorldPosition"],
  goal: JumpGoal,
  options: PlanJumpChainOptions = {},
): Promise<JumpChainPlan | null> {
  if (!ctx.profile.canJump) {
    return null;
  }
  const maxHops = options.maxHops ?? 12;
  const maxPreviews = options.maxPreviews ?? 120;
  const clearanceRadius = options.clearanceRadius ?? DEFAULT_SURFACE_CLEARANCE_M;
  const targetPos = goalTargetPosition(goal);
  const indoor = isIndoorLandblock(startPos.landblockId);

  const topology =
    options.topology !== undefined
      ? options.topology
      : indoor
        ? await ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null)
        : null;
  const floorZByCell = buildCellFloorZMap(topology);
  const escapeCellId =
    goal.kind === "cells" && goal.escapeFromCellId !== undefined
      ? toUint32(goal.escapeFromCellId)
      : null;
  const trappedInStartCell =
    escapeCellId !== null && escapeCellId === toUint32(startPos.landblockId);
  // When trapped in an enclosed pocket (e.g. behind a bar), Hop 1 must launch from `startPos`
  // rather than assuming we can walk across the room to another floor cell.
  const floorCells =
    topology && !trappedInStartCell ? collectSameFloorCells(topology.cells, startPos) : [];
  const floorCellIds = new Set(floorCells.map((c) => toUint32(c.cellId)));

  const planarSpan =
    landblockBlock(startPos.landblockId) === landblockBlock(targetPos.landblockId)
      ? distance2d(startPos.coords, targetPos.coords)
      : (worldDistance(startPos, targetPos) ?? 16);
  const dzGoal = targetPos.coords.z - startPos.coords.z;
  const searchRadius = Math.min(48, Math.max(28, planarSpan + 16, Math.abs(dzGoal) + 12));
  const minZOffset = Math.min(0, dzGoal) - 2.5;
  const maxZOffset = Math.max(0, dzGoal) + 6.0;

  const surfaceRes = await ctx.client
    .preview(
      {
        kind: "walkable-surfaces",
        center: startPos,
        cellIds: null,
        radius: searchRadius,
        minZOffset,
        maxZOffset,
        clearanceRadius,
        limit: 128,
        checkJumpReachable: true,
        from: startPos,
      },
      ctx.signal,
    )
    .catch(() => null);

  if (surfaceRes?.kind !== "walkable-surfaces" || surfaceRes.surfaces.length === 0) {
    return null;
  }

  const pads = filterCandidatePads(
    surfaceRes.surfaces,
    startPos,
    goal,
    dzGoal,
    floorZByCell,
    floorCellIds,
    trappedInStartCell,
  );
  if (pads.length === 0) {
    return null;
  }

  const escapeCheckCache = new Map<number, boolean>();
  const isReachedGoalPad = async (padIdx: number): Promise<boolean> => {
    const pad = pads[padIdx];
    if (!pad) return false;
    if (isGoalSurface(pad, goal, floorZByCell)) return true;
    if (escapeCellId === null || toUint32(pad.position.landblockId) !== escapeCellId) {
      return false;
    }
    if (
      distance3d(pad.position.coords, startPos.coords) < MIN_ESCAPE_DISPLACEMENT_M ||
      !isWithinCellFloorZ(escapeCellId, pad.position.coords.z, goal, floorZByCell)
    ) {
      return false;
    }
    const cached = escapeCheckCache.get(padIdx);
    if (cached !== undefined) return cached;
    const escaped = await canWalkToGoalTarget(ctx, pad.position, targetPos);
    escapeCheckCache.set(padIdx, escaped);
    return escaped;
  };

  interface ParentEdge {
    prev: number;
    hop: JumpHop;
  }
  interface BfsQueueItem {
    node: number;
    depth: number;
    candidates?: number[];
    cursor?: number;
  }
  const parents = new Map<number, ParentEdge>();
  const queue: BfsQueueItem[] = [];
  let previewsEvaluated = 0;
  let goalIdx: number | null = null;

  // Seed depth-1 hops from `walkable-surfaces`'s batch `checkJumpReachable` result (0 extra previews).
  const directlyReachable = pads
    .map((pad, idx) => (pad.jump?.reachable === true ? idx : -1))
    .filter((idx) => idx >= 0)
    .sort((a, b) => {
      const pa = pads[a];
      const pb = pads[b];
      if (!pa || !pb) return 0;
      const aGoal = isGoalSurface(pa, goal, floorZByCell) ? 0 : 1;
      const bGoal = isGoalSurface(pb, goal, floorZByCell) ? 0 : 1;
      if (aGoal !== bGoal) return aGoal - bGoal;
      if (aGoal === 0) {
        const aWide = pa.area >= PREFERRED_GOAL_PAD_AREA_M2 ? 0 : 1;
        const bWide = pb.area >= PREFERRED_GOAL_PAD_AREA_M2 ? 0 : 1;
        if (aWide !== bWide) return aWide - bWide;
      }
      return (
        distance3d(pa.position.coords, targetPos.coords) -
        distance3d(pb.position.coords, targetPos.coords)
      );
    });

  for (const v of directlyReachable) {
    const padV = pads[v];
    if (!padV?.jump?.reachable) continue;
    parents.set(v, {
      prev: -1,
      hop: {
        takeoff: startPos,
        takeoffOnGround: true,
        target: padV.position,
        normal: padV.normal,
        power: padV.jump.power ?? 1.0,
        apexZ: padV.jump.apexZ ?? null,
      },
    });
    if (await isReachedGoalPad(v)) {
      goalIdx = v;
      break;
    }
    queue.push({ node: v, depth: 1 });
  }

  // Expand already-verified depth-1 stepping stones before spending budget on alternate floor-cell takeoffs.
  const hasBatchSeeds = queue.length > 0;
  const hasAnyBatchJump = pads.some((pad) => pad.jump !== null && pad.jump !== undefined);
  if (goalIdx === null && (!hasAnyBatchJump || floorCells.length > 1 || !hasBatchSeeds)) {
    queue.push({ node: -1, depth: 0 });
  }

  while (goalIdx === null && queue.length > 0 && previewsEvaluated < maxPreviews) {
    const item = queue.shift();
    if (!item || item.depth >= maxHops) continue;
    const u = item.node;
    const padU = u === -1 ? null : (pads[u] ?? null);
    if (u !== -1 && !padU) continue;
    const uCoords = padU ? padU.position.coords : startPos.coords;
    const nodeMaxBudget =
      u === -1 && hasBatchSeeds
        ? Math.min(maxPreviews, previewsEvaluated + MAX_GROUND_PROBES_WITH_SEEDS)
        : maxPreviews;
    const sliceStartPreviews = previewsEvaluated;

    let candidateIndices = item.candidates;
    if (!candidateIndices) {
      candidateIndices = [];
      for (let v = 0; v < pads.length; v++) {
        if (parents.has(v)) continue;
        const padV = pads[v];
        if (!padV) continue;
        if (padU && !passesBallisticPrecheck(uCoords, padV.position.coords)) continue;
        if (!padU) {
          const dz = padV.position.coords.z - startPos.coords.z;
          if (dz > MAX_HOP_RISE_M || dz < -MAX_HOP_DROP_M) continue;
        }
        candidateIndices.push(v);
      }
      candidateIndices.sort((a, b) => {
        const pa = pads[a];
        const pb = pads[b];
        if (!pa || !pb) return 0;
        return (
          scoreJumpCandidate(uCoords, pa, targetPos, goal, floorZByCell) -
          scoreJumpCandidate(uCoords, pb, targetPos, goal, floorZByCell)
        );
      });
    }

    for (let nextCursor = item.cursor ?? 0; nextCursor < candidateIndices.length; nextCursor++) {
      if (previewsEvaluated >= nodeMaxBudget) break;
      if (
        queue.length > 0 &&
        previewsEvaluated - sliceStartPreviews >= MAX_PREVIEWS_PER_NODE_SLICE
      ) {
        queue.push({
          node: u,
          depth: item.depth,
          candidates: candidateIndices,
          cursor: nextCursor,
        });
        break;
      }
      const v = candidateIndices[nextCursor];
      if (v === undefined || parents.has(v)) continue;
      const padV = pads[v];
      if (!padV) continue;

      const probe = await probeJumpBetween(
        ctx,
        padU,
        padV,
        startPos,
        floorCells,
        nodeMaxBudget - previewsEvaluated,
      );
      previewsEvaluated += probe.previewsUsed;
      if (!probe.hop) continue;

      parents.set(v, { prev: u, hop: probe.hop });
      if (await isReachedGoalPad(v)) {
        goalIdx = v;
        break;
      }
      queue.push({ node: v, depth: item.depth + 1 });
    }
  }

  if (goalIdx === null) {
    return null;
  }

  const hops: JumpHop[] = [];
  let cur: number = goalIdx;
  while (cur !== -1) {
    const edge = parents.get(cur);
    if (!edge) break;
    hops.push(edge.hop);
    cur = edge.prev;
  }
  hops.reverse();

  return {
    hops,
    padsDiscovered: pads.length,
    previewsEvaluated,
  };
}

/** Position at `hop.takeoff`, re-verify live jump feasibility, execute `jump-to`, and verify landing. */
async function executeSingleHop(
  ctx: TaskContext,
  hop: JumpHop,
  livePos: LiveApiSchemas["WorldPosition"],
  survivalConfig: SurvivalConfig,
): Promise<{ landed: boolean; jumped: boolean }> {
  const distToTakeoff = worldDistance(livePos, hop.takeoff) ?? Number.POSITIVE_INFINITY;
  if (hop.takeoffOnGround && distToTakeoff > 1.0) {
    const nav = await navigateToPosition(ctx, hop.takeoff, {
      arrivalDistance: 0.9,
      maxSteps: 12,
      doorPolicy: "open-only",
      gait: "run",
      survivalConfig,
    });
    if (!nav.reached) {
      return { landed: false, jumped: false };
    }
  } else if (!hop.takeoffOnGround && distToTakeoff > 0.75) {
    // Gentle walk on elevated ledges so momentum never slides us off the opposite lip.
    await runSteer(
      ctx,
      {
        kind: "move-to",
        destination: hop.takeoff,
        arrivalDistance: 0.45,
        finalHeading: null,
        gait: "walk",
      },
      2_000,
      4_000,
    );
  }

  // Re-verify live jump feasibility before committing (avoids blind jumps after slight drift).
  const liveCheck = await ctx.client
    .preview(
      {
        kind: "jump-to",
        from: null,
        target: hop.target,
        normal: hop.normal,
        power: null,
        includeTrajectory: false,
      },
      ctx.signal,
    )
    .catch(() => null);
  if (liveCheck?.kind !== "jump-to" || !liveCheck.reachable) {
    return { landed: false, jumped: false };
  }

  await ctx.client
    .command(
      {
        kind: "jump-to",
        target: hop.target,
        normal: hop.normal,
        power: liveCheck.power ?? null,
        horizontalSpeedOverride:
          liveCheck.power != null ? (liveCheck.horizontalSpeedOverride ?? null) : null,
      },
      { until: "settled", timeoutMs: 8_000 },
      ctx.signal,
    )
    .catch(() => null);

  const afterSelf = await ctx.client.getSelf(ctx.signal);
  const afterPos = afterSelf.position;
  const landed =
    afterPos !== null &&
    afterPos !== undefined &&
    Math.abs(afterPos.coords.z - hop.target.coords.z) <= 1.25 &&
    distance2d(afterPos.coords, hop.target.coords) <= 3.0;
  return { landed, jumped: true };
}

/**
 * Plan and execute a verified multi-hop jump chain to `goal`, automatically recovering and
 * re-planning from live position if any hop slips or drifts.
 */
export async function executeJumpChain(
  ctx: TaskContext,
  goal: JumpGoal,
  options: ExecuteJumpChainOptions = {},
): Promise<JumpClimbResult> {
  if (!ctx.profile.canJump) {
    return { reached: false, hopsExecuted: 0, attempts: 0, reason: "no-path" };
  }
  const maxAttempts = options.maxAttempts ?? 3;
  const survivalConfig = options.survivalConfig ?? DEFAULT_SURVIVAL_CONFIG;
  const goalLabel =
    options.goalLabel ??
    (goal.kind === "cells"
      ? `cell ${formatHexId(goal.targetPos.landblockId)}`
      : `target ${formatHexId(goal.position.landblockId)}`);

  const [initialSelf, survivalResources] = await Promise.all([
    ctx.client.getSelf(ctx.signal),
    loadSurvivalResources(ctx),
  ]);
  const topology =
    options.topology !== undefined
      ? options.topology
      : initialSelf.position && isIndoorLandblock(initialSelf.position.landblockId)
        ? await ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null)
        : null;
  const floorZByCell = buildCellFloorZMap(topology);
  const escapeCellId =
    goal.kind === "cells" && goal.escapeFromCellId !== undefined
      ? toUint32(goal.escapeFromCellId)
      : null;

  let hopsExecuted = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await ctx.checkpoint();
    const self = await ctx.client.getSelf(ctx.signal);
    if (!self.position) {
      return { reached: false, hopsExecuted, attempts: attempt, reason: "failed-execution" };
    }
    if (isPositionAtGoal(self.position, goal, floorZByCell)) {
      return { reached: true, hopsExecuted, attempts: attempt, reason: "reached" };
    }

    // Localize remote indoor shafts/chasms via the cell-portal graph: walk to the gap approach
    // cell first when far away, and anchor the jump goal onto the gap's exit rim.
    let activeGoal: JumpGoal = goal;
    let activeStartPos = self.position;
    if (
      goal.kind === "cells" &&
      topology &&
      escapeCellId === null &&
      isIndoorLandblock(self.position.landblockId)
    ) {
      const gap = findIndoorJumpGap(
        topology.cells,
        self.position.landblockId,
        goal.targetPos.landblockId,
      );
      if (gap) {
        const approachPos = resolveCellFloorPosition(gap.approachCell);
        const distToApproach = worldDistance(self.position, approachPos) ?? 0;
        if (distToApproach > JUMP_GAP_APPROACH_WALK_MIN_DIST_M) {
          ctx.hud.setProgress([
            `- [ ] Walking to jump shaft (${formatHexId(gap.approachCell.cellId)}) for **${goalLabel}**...`,
          ]);
          const walk = await navigateToPosition(ctx, approachPos, {
            arrivalDistance: 3.0,
            maxSteps: 25,
            doorPolicy: options.doorPolicy ?? "open-only",
            ...(options.keyGuid !== undefined ? { keyGuid: options.keyGuid } : {}),
            gait: "run",
            survivalConfig,
          });
          if (!walk.reached) {
            ctx.beat?.(
              "jump",
              `Jump-chain approach walk to ${formatHexId(gap.approachCell.cellId)} failed (${walk.reason})`,
              { approachCell: formatHexId(gap.approachCell.cellId), reason: walk.reason, attempt },
            );
            return { reached: false, hopsExecuted, attempts: attempt, reason: "no-path" };
          }
          const refreshed = await ctx.client.getSelf(ctx.signal);
          if (!refreshed.position) {
            return { reached: false, hopsExecuted, attempts: attempt, reason: "failed-execution" };
          }
          activeStartPos = refreshed.position;
        }
        const exitComponent = collectWalkableComponentToCell(topology.cells, gap.exitCell.cellId);
        const mergedCells = new Set<number>(goal.cellIds);
        for (const id of exitComponent) {
          mergedCells.add(id);
        }
        activeGoal = {
          ...goal,
          cellIds: mergedCells,
          targetPos: resolveCellFloorPosition(gap.exitCell),
        };
      }
    }

    ctx.hud.setProgress([`- [ ] Planning jump route to **${goalLabel}** (attempt ${attempt})...`]);
    const plan = await planJumpChain(ctx, activeStartPos, activeGoal, {
      ...options,
      topology,
    });
    if (!plan || plan.hops.length === 0) {
      ctx.beat?.(
        "jump",
        `No jump chain found to ${goalLabel} from ${formatHexId(activeStartPos.landblockId)} (attempt ${attempt})`,
        { fromCell: formatHexId(activeStartPos.landblockId), attempt, goalLabel },
      );
      return { reached: false, hopsExecuted, attempts: attempt, reason: "no-path" };
    }
    ctx.beat?.(
      "jump",
      `Planned ${plan.hops.length}-hop jump chain to ${goalLabel} (attempt ${attempt})`,
      { hops: plan.hops.length, attempt, goalLabel },
    );

    let needReplan = false;
    for (let i = 0; i < plan.hops.length; i++) {
      await ctx.checkpoint();
      const hop = plan.hops[i];
      if (!hop) continue;

      let curSelf = await ctx.client.getSelf(ctx.signal);
      if (curSelf.position && isPositionAtGoal(curSelf.position, activeGoal, floorZByCell)) {
        return { reached: true, hopsExecuted, attempts: attempt, reason: "reached" };
      }
      const reflex = await runSurvivalReflex(ctx, curSelf, survivalResources, survivalConfig);
      if (reflex.acted) {
        curSelf = await ctx.client.getSelf(ctx.signal);
      }
      if (!curSelf.position) {
        needReplan = true;
        break;
      }

      ctx.hud.setProgress([
        `- [ ] Jump **${i + 1}/${plan.hops.length}** -> ${formatHexId(hop.target.landblockId)} (z=${hop.target.coords.z.toFixed(1)}m)`,
      ]);

      const step = await executeSingleHop(ctx, hop, curSelf.position, survivalConfig);
      if (step.jumped) hopsExecuted++;
      if (!step.landed) {
        needReplan = true;
        break;
      }
    }

    if (!needReplan) {
      const finalSelf = await ctx.client.getSelf(ctx.signal);
      if (finalSelf.position) {
        if (isPositionAtGoal(finalSelf.position, activeGoal, floorZByCell)) {
          return { reached: true, hopsExecuted, attempts: attempt, reason: "reached" };
        }
        if (
          escapeCellId !== null &&
          toUint32(finalSelf.position.landblockId) === escapeCellId &&
          goal.kind === "cells" &&
          (await canWalkToGoalTarget(ctx, finalSelf.position, goal.targetPos))
        ) {
          return { reached: true, hopsExecuted, attempts: attempt, reason: "reached" };
        }
      }
    }
  }

  return { reached: false, hopsExecuted, attempts: maxAttempts, reason: "failed-execution" };
}
