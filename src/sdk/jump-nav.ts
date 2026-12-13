import type { LiveApiSchemas } from "../protocol/types.js";
import { navigateToPosition, resolveCellFloorPosition, runSteer } from "./nav.js";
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
const MAX_HOP_RISE_M = 10.5;
const MAX_HOP_DROP_M = 20.0;
const MAX_HOP_PLANAR_M = 28.0;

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

function isPositionAtGoal(pos: LiveApiSchemas["WorldPosition"], goal: JumpGoal): boolean {
  if (goal.kind === "cells") {
    return goal.cellIds.has(toUint32(pos.landblockId));
  }
  const dist = worldDistance(pos, goal.position);
  return dist !== null && dist <= goal.radius;
}

/** Return true if `pad` satisfies `goal`. */
export function isGoalSurface(pad: LiveApiSchemas["WalkableSurfaceView"], goal: JumpGoal): boolean {
  return isPositionAtGoal(pad.position, goal);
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
  const floorCells = topology ? collectSameFloorCells(topology.cells, startPos) : [];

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
        checkJumpReachable: false,
        from: null,
      },
      ctx.signal,
    )
    .catch(() => null);

  if (surfaceRes?.kind !== "walkable-surfaces" || surfaceRes.surfaces.length === 0) {
    return null;
  }

  // Filter out the starting floor plane itself when climbing upward so BFS focuses on ledges.
  const climbingUp = dzGoal > 2.0;
  const pads = surfaceRes.surfaces.filter((pad) => {
    if (isGoalSurface(pad, goal)) return true;
    const dzFromStart = pad.position.coords.z - startPos.coords.z;
    if (climbingUp) {
      return dzFromStart >= 0.6;
    }
    return Math.abs(dzFromStart) >= 0.6 || distance2d(pad.position.coords, startPos.coords) >= 3.0;
  });
  if (pads.length === 0) {
    return null;
  }

  // BFS over pads starting at sentinel node `-1` (ground/startPos).
  interface ParentEdge {
    prev: number;
    hop: JumpHop;
  }
  const parents = new Map<number, ParentEdge>();
  const queue: Array<{ node: number; depth: number }> = [{ node: -1, depth: 0 }];
  let previewsEvaluated = 0;
  let goalIdx: number | null = null;

  while (queue.length > 0 && previewsEvaluated < maxPreviews) {
    const item = queue.shift();
    if (!item || item.depth >= maxHops) continue;
    const u = item.node;
    const padU = u === -1 ? null : (pads[u] ?? null);
    if (u !== -1 && !padU) continue;
    const uCoords = padU ? padU.position.coords : startPos.coords;

    // Order unvisited candidate pads so goal pads and upward/goal-directed pads are probed first.
    const candidateIndices: number[] = [];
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
      const aGoal = isGoalSurface(pa, goal) ? 0 : 1;
      const bGoal = isGoalSurface(pb, goal) ? 0 : 1;
      if (aGoal !== bGoal) return aGoal - bGoal;
      return (
        distance3d(pa.position.coords, targetPos.coords) -
        distance3d(pb.position.coords, targetPos.coords)
      );
    });

    for (const v of candidateIndices) {
      if (previewsEvaluated >= maxPreviews) break;
      const padV = pads[v];
      if (!padV) continue;

      const takeoffs = padU
        ? buildPadPositionCandidates(padU, padV.position.coords)
        : buildGroundTakeoffCandidates(startPos, padV, floorCells);

      let matchedHop: JumpHop | null = null;
      for (const takeoff of takeoffs) {
        if (previewsEvaluated >= maxPreviews || matchedHop) break;
        const landings = buildPadPositionCandidates(padV, takeoff.coords);
        for (const landing of landings) {
          if (previewsEvaluated >= maxPreviews) break;
          if (!passesBallisticPrecheck(takeoff.coords, landing.coords)) continue;
          previewsEvaluated++;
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
            matchedHop = {
              takeoff,
              takeoffOnGround: !padU,
              target: landing,
              normal: padV.normal,
              power: preview.power ?? 1.0,
              apexZ: preview.apexZ ?? null,
            };
            break;
          }
        }
      }

      if (!matchedHop) continue;
      parents.set(v, { prev: u, hop: matchedHop });
      if (isGoalSurface(padV, goal)) {
        goalIdx = v;
        break;
      }
      queue.push({ node: v, depth: item.depth + 1 });
    }
    if (goalIdx !== null) break;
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
        power: null,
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

  let hopsExecuted = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await ctx.checkpoint();
    const self = await ctx.client.getSelf(ctx.signal);
    if (!self.position) {
      return { reached: false, hopsExecuted, attempts: attempt, reason: "failed-execution" };
    }
    if (isPositionAtGoal(self.position, goal)) {
      return { reached: true, hopsExecuted, attempts: attempt, reason: "reached" };
    }

    ctx.hud.setProgress([`- [ ] Planning jump route to **${goalLabel}** (attempt ${attempt})...`]);
    const plan = await planJumpChain(ctx, self.position, goal, {
      ...options,
      topology,
    });
    if (!plan || plan.hops.length === 0) {
      return { reached: false, hopsExecuted, attempts: attempt, reason: "no-path" };
    }

    let needReplan = false;
    for (let i = 0; i < plan.hops.length; i++) {
      await ctx.checkpoint();
      const hop = plan.hops[i];
      if (!hop) continue;

      let curSelf = await ctx.client.getSelf(ctx.signal);
      if (curSelf.position && isPositionAtGoal(curSelf.position, goal)) {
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
      if (finalSelf.position && isPositionAtGoal(finalSelf.position, goal)) {
        return { reached: true, hopsExecuted, attempts: attempt, reason: "reached" };
      }
    }
  }

  return { reached: false, hopsExecuted, attempts: maxAttempts, reason: "failed-execution" };
}
