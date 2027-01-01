import type { LiveApiSchemas } from "../protocol/types.js";
import {
  buildIndoorCeilingProbeRay,
  CHEST_RAY_Z_OFFSET_M,
  computeCeilingOriginCapZ,
  FEET_RAY_Z_OFFSET_M,
} from "./combat-threats.js";
import {
  IDENTITY_ROTATION,
  offsetOutdoorPosition,
  offsetPosition,
  resolveCellFloorPosition,
} from "./nav-primitives.js";
import {
  distance2d,
  forwardUnit2d,
  isIndoorLandblock,
  landblockBlock,
  outdoorGlobalXY,
  toUint32,
  worldDistance,
} from "./spatial.js";
import type { TaskContext } from "./task-runtime.js";

/** Minimum raycast clearance required before firing a `run` strafe pulse (~4.5m travel at max Run). */
const MIN_STRAFE_CLEARANCE_M = 4.0;
const MIN_BACKPEDAL_CLEARANCE_M = 3.5;
const STRAFE_PROBE_DIST_M = 5.5;
/** Wall standoff margin (m) kept inside a raycast hit when computing a noclip-safe step point. */
export const NOCLIP_WALL_MARGIN_M = 1.5;
/** Maximum single step distance (m) for noclip combat repositioning. */
export const NOCLIP_MAX_STEP_M = 4.0;
/** Minimum useful step distance (m) before a noclip strafe/backpedal is treated as blocked. */
export const NOCLIP_MIN_STEP_M = 1.0;
/** Aggro buffer around unaggroed hostiles that kiting avoids stepping closer into. */
export const UNAGGROED_ADD_BUFFER_M = 22;
/** Distance from fight anchor beyond which kiting bends back toward cleared ground instead of drifting further out. */
export const KITE_ANCHOR_SOFT_LEASH_M = 18;
/** Minimum dot product (`cos(20°)`) between forward vector and target bearing before missile snaps facing. */
export const MISSILE_FACING_MIN_COS = 0.94;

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
export function pickCornerEscapePoint(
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
          coords: {
            x: cand.pos.coords.x,
            y: cand.pos.coords.y,
            z: cand.pos.coords.z + CHEST_RAY_Z_OFFSET_M,
          },
          rotation: cand.pos.rotation,
        },
        to: {
          landblockId: toUint32(aPose.landblockId),
          coords: {
            x: aPose.coords.x,
            y: aPose.coords.y,
            z: aPose.coords.z + CHEST_RAY_Z_OFFSET_M,
          },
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

/** Horizontal delta `(to - from)` handling outdoor sub-cells and 192m landblock borders cleanly. */
function relativeDelta2d(
  from: LiveApiSchemas["WorldPosition"],
  to: LiveApiSchemas["WorldPosition"],
): { dx: number; dy: number } | null {
  const fromIndoor = isIndoorLandblock(from.landblockId);
  const toIndoor = isIndoorLandblock(to.landblockId);
  if (!fromIndoor && !toIndoor) {
    const a = outdoorGlobalXY(from);
    const b = outdoorGlobalXY(to);
    return { dx: b.x - a.x, dy: b.y - a.y };
  }
  if (
    fromIndoor &&
    toIndoor &&
    landblockBlock(from.landblockId) !== landblockBlock(to.landblockId)
  ) {
    return null;
  }
  return { dx: to.coords.x - from.coords.x, dy: to.coords.y - from.coords.y };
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
  const rel = relativeDelta2d(targetPos, selfPos);
  const dx = rel ? rel.dx : selfPos.coords.x - targetPos.coords.x;
  const dy = rel ? rel.dy : selfPos.coords.y - targetPos.coords.y;
  const startRadius = Math.max(3.0, Math.hypot(dx, dy));
  const startAngle = Math.atan2(dy, dx);
  const stepAngle = 0.38 * orbitSign; // ~21.8 deg per segment (well within h3d's 35 deg curve limit)
  const outdoor = !isIndoorLandblock(selfPos.landblockId);

  const waypoints: LiveApiSchemas["WorldPosition"][] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const r = startRadius + (desiredRadius - startRadius) * t;
    const angle = startAngle + stepAngle * i;
    const stepDx = Math.cos(angle) * r - dx;
    const stepDy = Math.sin(angle) * r - dy;
    if (outdoor) {
      waypoints.push(offsetOutdoorPosition(selfPos, stepDx, stepDy, selfPos.coords.z));
    } else {
      waypoints.push({
        landblockId: toUint32(selfPos.landblockId),
        coords: {
          x: selfPos.coords.x + stepDx,
          y: selfPos.coords.y + stepDy,
          z: selfPos.coords.z,
        },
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

/** Build right-handed Z-up strafe basis vectors relative to `selfPos -> targetPos`. */
function buildStrafeBasis(
  selfPos: LiveApiSchemas["WorldPosition"],
  targetPos: LiveApiSchemas["WorldPosition"],
) {
  const rel = relativeDelta2d(selfPos, targetPos);
  let fx = rel ? rel.dx : targetPos.coords.x - selfPos.coords.x;
  let fy = rel ? rel.dy : targetPos.coords.y - selfPos.coords.y;
  const len = Math.hypot(fx, fy);
  if (len < 0.05) {
    fx = 1;
    fy = 0;
  } else {
    fx /= len;
    fy /= len;
  }
  const invSqrt2 = Math.SQRT1_2;
  return {
    right: { x: fy, y: -fx },
    left: { x: -fy, y: fx },
    back: { x: -fx, y: -fy },
    backRight: { x: (fy - fx) * invSqrt2, y: (-fx - fy) * invSqrt2 },
    backLeft: { x: (-fy - fx) * invSqrt2, y: (fx - fy) * invSqrt2 },
  };
}

function raycastClearance(
  hit: { hit?: boolean; distance?: number | null; uncovered?: boolean } | undefined,
  probeDist: number,
): number {
  if (hit?.uncovered) return 0;
  return hit?.hit ? (hit.distance ?? 0) : probeDist;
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
  const basis = buildStrafeBasis(selfPos, targetPos);
  const dirs = [basis.right, basis.left, basis.back, basis.backRight, basis.backLeft] as const;
  const makeStepPos = (dx: number, dy: number, zOffset: number): LiveApiSchemas["WorldPosition"] =>
    offsetPosition(selfPos, dx * probeDist, dy * probeDist, selfPos.coords.z + zOffset);

  const rays: LiveApiSchemas["RaycastSpec"][] = dirs.map((d) => ({
    from: {
      landblockId: toUint32(selfPos.landblockId),
      coords: {
        x: selfPos.coords.x,
        y: selfPos.coords.y,
        z: selfPos.coords.z + CHEST_RAY_Z_OFFSET_M,
      },
      rotation: selfPos.rotation,
    },
    to: makeStepPos(d.x, d.y, CHEST_RAY_Z_OFFSET_M),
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

  const rightClear = raycastClearance(preview.results[0], probeDist);
  const leftClear = raycastClearance(preview.results[1], probeDist);
  const backClear = raycastClearance(preview.results[2], probeDist);
  const backRightClear = preview.results[3]
    ? raycastClearance(preview.results[3], probeDist)
    : backClear;
  const backLeftClear = preview.results[4]
    ? raycastClearance(preview.results[4], probeDist)
    : backClear;

  const rightSafety = evaluateStrafeStepSafety(
    selfPos,
    makeStepPos(basis.right.x, basis.right.y, 0),
    avoidance,
  );
  const leftSafety = evaluateStrafeStepSafety(
    selfPos,
    makeStepPos(basis.left.x, basis.left.y, 0),
    avoidance,
  );
  const backSafety = evaluateStrafeStepSafety(
    selfPos,
    makeStepPos(basis.back.x, basis.back.y, 0),
    avoidance,
  );
  const backRightSafety = evaluateStrafeStepSafety(
    selfPos,
    makeStepPos(basis.backRight.x, basis.backRight.y, 0),
    avoidance,
  );
  const backLeftSafety = evaluateStrafeStepSafety(
    selfPos,
    makeStepPos(basis.backLeft.x, basis.backLeft.y, 0),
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

export interface SafeNoclipStrafeOptions {
  probeDist?: number;
  allowBackpedal?: boolean;
  requireTargetLos?: boolean;
  /** Target-LoS policy: `"require"` rejects blocked steps, `"prefer"` falls back to best wall-clear step without a second wall probe, `"ignore"` skips target-LoS rays. */
  losPreference?: "require" | "prefer" | "ignore";
  avoidance?: StrafeAvoidanceContext;
}

export interface SafeNoclipStrafeResult {
  /** Bounded, raycast-clear `move-to` destination preserving target LoS, or `null` if blocked. */
  destination: LiveApiSchemas["WorldPosition"] | null;
  nextSign: 1 | -1;
  direction: "right" | "left" | "back" | null;
}

/**
 * Compute a wall-bounded, LoS-preserving `move-to` destination for noclip clients (`movement === "noclip"`).
 * Only ever walks along an explicitly raycasted cardinal ray stopped `NOCLIP_WALL_MARGIN_M` short
 * of any hit, and rejects destinations that break chest-height LoS to `targetPos`.
 */
export async function chooseSafeNoclipStrafeDestination(
  ctx: TaskContext,
  selfPos: LiveApiSchemas["WorldPosition"],
  targetPos: LiveApiSchemas["WorldPosition"],
  preferredSign: 1 | -1,
  options?: SafeNoclipStrafeOptions,
): Promise<SafeNoclipStrafeResult> {
  const probeDist = options?.probeDist ?? STRAFE_PROBE_DIST_M;
  const allowBackpedal = options?.allowBackpedal !== false;
  const losPreference =
    options?.losPreference ?? (options?.requireTargetLos === false ? "ignore" : "require");
  const avoidance = options?.avoidance;
  const basis = buildStrafeBasis(selfPos, targetPos);

  const specs = [
    { direction: "right" as const, sign: 1 as 1 | -1, vec: basis.right },
    { direction: "left" as const, sign: -1 as 1 | -1, vec: basis.left },
    ...(allowBackpedal
      ? [{ direction: "back" as const, sign: preferredSign, vec: basis.back }]
      : []),
  ];

  const wallRays: LiveApiSchemas["RaycastSpec"][] = specs.map((s) => ({
    from: {
      landblockId: toUint32(selfPos.landblockId),
      coords: {
        x: selfPos.coords.x,
        y: selfPos.coords.y,
        z: selfPos.coords.z + CHEST_RAY_Z_OFFSET_M,
      },
      rotation: selfPos.rotation,
    },
    to: offsetPosition(
      selfPos,
      s.vec.x * probeDist,
      s.vec.y * probeDist,
      selfPos.coords.z + CHEST_RAY_Z_OFFSET_M,
    ),
  }));

  const checkCeiling = isIndoorLandblock(selfPos.landblockId);
  if (checkCeiling) {
    wallRays.push(buildIndoorCeilingProbeRay(selfPos));
  }

  const wallPreview = await ctx.client
    .preview({ kind: "raycast", includeDynamicDoors: true, rays: wallRays }, ctx.signal)
    .catch(() => null);
  if (wallPreview?.kind !== "raycast" || wallPreview.results.length < specs.length) {
    return { destination: null, nextSign: preferredSign, direction: null };
  }
  if (checkCeiling) {
    const ceilingCapZ = computeCeilingOriginCapZ(selfPos, wallPreview.results[specs.length]);
    if (ceilingCapZ !== null && ceilingCapZ < selfPos.coords.z + CHEST_RAY_Z_OFFSET_M) {
      return { destination: null, nextSign: preferredSign, direction: null };
    }
  }

  const surviving = specs
    .map((spec, idx) => {
      const clearance = raycastClearance(wallPreview.results[idx], probeDist);
      const stepDist = Math.min(NOCLIP_MAX_STEP_M, clearance - NOCLIP_WALL_MARGIN_M);
      if (stepDist < NOCLIP_MIN_STEP_M) return null;
      const destination = offsetPosition(
        selfPos,
        spec.vec.x * stepDist,
        spec.vec.y * stepDist,
        selfPos.coords.z,
      );
      const safety = evaluateStrafeStepSafety(selfPos, destination, avoidance);
      if (safety.entersAddBubble) return null;
      if (spec.direction === "back" && safety.pastAnchorLeash && safety.anchorDriftDelta > 0.5) {
        return null;
      }
      return { ...spec, destination, safety };
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  if (surviving.length === 0) {
    return { destination: null, nextSign: preferredSign, direction: null };
  }

  const pref = surviving.find((s) => s.direction === (preferredSign === 1 ? "right" : "left"));
  const alt = surviving.find((s) => s.direction === (preferredSign === 1 ? "left" : "right"));
  const back = surviving.find((s) => s.direction === "back");
  const ordered: typeof surviving = [];
  if (
    pref &&
    alt &&
    pref.safety.pastAnchorLeash &&
    alt.safety.anchorDriftDelta + 1.0 < pref.safety.anchorDriftDelta
  ) {
    ordered.push(alt, pref);
  } else {
    if (pref) ordered.push(pref);
    if (alt) ordered.push(alt);
  }
  if (back) ordered.push(back);

  if (losPreference === "ignore") {
    const pick = ordered[0];
    return pick
      ? { destination: pick.destination, nextSign: pick.sign, direction: pick.direction }
      : { destination: null, nextSign: preferredSign, direction: null };
  }

  const losRays: LiveApiSchemas["RaycastSpec"][] = ordered.map((cand) => ({
    from: {
      landblockId: toUint32(cand.destination.landblockId),
      coords: {
        x: cand.destination.coords.x,
        y: cand.destination.coords.y,
        z: cand.destination.coords.z + CHEST_RAY_Z_OFFSET_M,
      },
      rotation: cand.destination.rotation,
    },
    to: {
      landblockId: toUint32(targetPos.landblockId),
      coords: {
        x: targetPos.coords.x,
        y: targetPos.coords.y,
        z: targetPos.coords.z + CHEST_RAY_Z_OFFSET_M,
      },
      rotation: targetPos.rotation,
    },
  }));
  const losPreview = await ctx.client
    .preview({ kind: "raycast", includeDynamicDoors: true, rays: losRays }, ctx.signal)
    .catch(() => null);
  if (losPreview?.kind === "raycast" && losPreview.results.length >= ordered.length) {
    for (let i = 0; i < ordered.length; i++) {
      const losHit = losPreview.results[i];
      if (losHit && !losHit.hit && !losHit.uncovered) {
        const pick = ordered[i];
        if (pick) {
          return { destination: pick.destination, nextSign: pick.sign, direction: pick.direction };
        }
      }
    }
  }
  if (losPreference === "prefer") {
    const fallback = ordered[0];
    if (fallback) {
      return {
        destination: fallback.destination,
        nextSign: fallback.sign,
        direction: fallback.direction,
      };
    }
  }
  return { destination: null, nextSign: preferredSign, direction: null };
}

/** Minimum distance (m) from the valid floor center before void-floor recovery issues a step. */
const VOID_FLOOR_RECOVERY_MIN_DIST_M = 0.5;
/** Maximum distance (m) to a fallback indoor floor point so void recovery stays local. */
const VOID_FLOOR_RECOVERY_MAX_DIST_M = 15.0;
/** Maximum vertical band (m) when picking a fallback walkable indoor floor cell. */
const VOID_FLOOR_RECOVERY_MAX_DZ_M = 3.5;
/** Feet height (m) above an upward-normal indoor floor treated as floating even when `airborne: false`. */
export const FLOAT_FLOOR_RECOVERY_MIN_HEIGHT_M = 1.0;
/** Minimum 2D XY offset (m) required when escaping a floating pose so `move-to` does not arrive in place. */
export const FLOAT_RECOVERY_MIN_XY_DIST_M = 1.0;

export interface VoidFloorRecoveryOptions {
  /** When true, also recover when perched airborne inside a non-walkable cell (`floorPoint == null`, no walkable portals). */
  airborne?: boolean;
}

function pickNearestFloorPoint(
  candidates: readonly LiveApiSchemas["CellTopologyView"][],
  selfPos: LiveApiSchemas["WorldPosition"],
  options?: { minXyDist?: number; maxFloorZ?: number },
): LiveApiSchemas["WorldPosition"] | null {
  let best: { pos: LiveApiSchemas["WorldPosition"]; dist: number } | null = null;
  for (const cell of candidates) {
    if (!cell.floorPoint) continue;
    if (Math.abs(cell.floorPoint.z - selfPos.coords.z) > VOID_FLOOR_RECOVERY_MAX_DZ_M) continue;
    if (options?.maxFloorZ !== undefined && cell.floorPoint.z > options.maxFloorZ) continue;
    const floorPos = resolveCellFloorPosition(cell);
    const dist = worldDistance(selfPos, floorPos);
    if (
      dist === null ||
      dist < VOID_FLOOR_RECOVERY_MIN_DIST_M ||
      dist > VOID_FLOOR_RECOVERY_MAX_DIST_M
    ) {
      continue;
    }
    if (
      options?.minXyDist !== undefined &&
      distance2d(selfPos.coords, floorPos.coords) < options.minXyDist
    ) {
      continue;
    }
    if (!best || dist < best.dist) {
      best = { pos: floorPos, dist };
    }
  }
  return best?.pos ?? null;
}

function pickConnectedNeighborFloor(
  curCell: LiveApiSchemas["CellTopologyView"] | undefined,
  topology: LiveApiSchemas["WorldCellsView"],
  selfPos: LiveApiSchemas["WorldPosition"],
  options?: { walkableOnly?: boolean; minXyDist?: number; maxFloorZ?: number },
): LiveApiSchemas["WorldPosition"] | null {
  if (!curCell || curCell.portals.length === 0) return null;
  const neighborIds = new Set<number>();
  for (const p of curCell.portals) {
    if (p.isOutdoor || p.otherCellId == null) continue;
    if (options?.walkableOnly && p.traversal !== "walk") continue;
    neighborIds.add(toUint32(p.otherCellId));
  }
  if (neighborIds.size === 0) return null;
  const connected = topology.cells.filter((c) => neighborIds.has(toUint32(c.cellId)));
  return pickNearestFloorPoint(connected, selfPos, options);
}

/**
 * Probe straight down from `selfPos` to detect when a noclip body has clipped past an indoor
 * wall/corner into solid rock/void (`floor-down` ray returns `uncovered: true`), is floating
 * well above an upward-normal floor (`feetHeight >= FLOAT_FLOOR_RECOVERY_MIN_HEIGHT_M`, even
 * when the client reports `airborne: false`), or when `options.airborne` is true inside a
 * non-walkable EnvCell (e.g. an outdoor-building window sill with `floorPoint == null`).
 * Returns the current cell's verified `floorPoint` (or a connected walkable neighbor when
 * floating directly over `floorPoint`), falling back to nearby same-floor cells within 15m.
 */
export async function findIndoorVoidFloorRecovery(
  ctx: TaskContext,
  selfPos: LiveApiSchemas["WorldPosition"],
  topology: LiveApiSchemas["WorldCellsView"] | null,
  options?: VoidFloorRecoveryOptions,
): Promise<LiveApiSchemas["WorldPosition"] | null> {
  if (!isIndoorLandblock(selfPos.landblockId) || !topology) return null;
  const selfCellId = toUint32(selfPos.landblockId);
  const curCell = topology.cells.find((c) => toUint32(c.cellId) === selfCellId);

  // Check for airborne placement inside a non-walkable window/alcove cell before raycasting
  // (covered window cells return `uncovered: false` even while floating above the sill).
  const isAirborneNonWalkableCell = Boolean(
    options?.airborne &&
      curCell &&
      curCell.floorPoint == null &&
      curCell.portals.length > 0 &&
      curCell.portals.every((p) => !p.walkable),
  );

  let isFloatingAboveFloor = false;
  if (!isAirborneNonWalkableCell) {
    // Start just above feet (`+0.1m`, not `+1.0m`) so low 1.5m window lintels/door frames never
    // place the ray origin above the cell ceiling and miss the floor/sill below.
    const preview = await ctx.client
      .preview(
        {
          kind: "raycast",
          includeDynamicDoors: true,
          rays: [
            {
              from: {
                landblockId: selfCellId,
                coords: {
                  x: selfPos.coords.x,
                  y: selfPos.coords.y,
                  z: selfPos.coords.z + FEET_RAY_Z_OFFSET_M,
                },
                rotation: selfPos.rotation,
              },
              to: {
                landblockId: selfCellId,
                coords: { x: selfPos.coords.x, y: selfPos.coords.y, z: selfPos.coords.z - 2.0 },
                rotation: selfPos.rotation,
              },
            },
          ],
        },
        ctx.signal,
      )
      .catch(() => null);
    const hit = preview?.kind === "raycast" ? preview.results[0] : undefined;
    const hitDist = hit?.hit && typeof hit.distance === "number" ? hit.distance : null;
    isFloatingAboveFloor = Boolean(
      hitDist !== null &&
        hitDist - FEET_RAY_Z_OFFSET_M >= FLOAT_FLOOR_RECOVERY_MIN_HEIGHT_M &&
        (hit?.normal == null || hit.normal.z > 0.5) &&
        !hit?.uncovered,
    );
    if (!hit?.uncovered && !isFloatingAboveFloor) {
      return null;
    }
  }

  const curFloorPos = curCell?.floorPoint ? resolveCellFloorPosition(curCell) : null;
  const curFloorDist = curFloorPos ? worldDistance(selfPos, curFloorPos) : null;
  const curFloorValid =
    curFloorPos !== null &&
    curFloorDist !== null &&
    curFloorDist >= VOID_FLOOR_RECOVERY_MIN_DIST_M &&
    curFloorDist <= VOID_FLOOR_RECOVERY_MAX_DIST_M;

  // When floating directly above `curCell.floorPoint` (e.g. `0.31m` XY inside `arrivalDistance`),
  // prefer a connected walkable same/lower-floor neighbor so `move-to` leaves the floating pose.
  if (
    isFloatingAboveFloor &&
    curFloorPos !== null &&
    distance2d(selfPos.coords, curFloorPos.coords) < FLOAT_RECOVERY_MIN_XY_DIST_M
  ) {
    const neighborFloor = pickConnectedNeighborFloor(curCell, topology, selfPos, {
      walkableOnly: true,
      minXyDist: FLOAT_RECOVERY_MIN_XY_DIST_M,
      maxFloorZ: selfPos.coords.z + 0.5,
    });
    if (neighborFloor) return neighborFloor;
  }

  if (curFloorValid && curFloorPos) {
    return curFloorPos;
  }

  // Prefer directly connected indoor portal neighbors (avoids stepping across window jambs/walls)
  // before falling back to any nearby same-floor topology cell.
  const neighborFloor = pickConnectedNeighborFloor(curCell, topology, selfPos);
  if (neighborFloor) return neighborFloor;

  return pickNearestFloorPoint(topology.cells, selfPos);
}

const MELEE_CORNER_SCAN_DIST_M = 12.0;
/** Maximum wall distance (m) on both orthogonal rays to qualify as a reachable nearby corner. */
export const MELEE_CORNER_MAX_WALL_DIST_M = 8.0;
const MELEE_CORNER_PINNED_DIST_M = 1.8;
const MELEE_CORNER_OPEN_DIST_M = 2.5;
export const CORNER_RAY_COUNT = 8;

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
export function buildCornerScanRays(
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

/** Return true when `selfPos` is horizontally facing `targetPos` within `MISSILE_FACING_MIN_COS` (~20°). */
export function isFacingTarget(
  selfPos: LiveApiSchemas["WorldPosition"],
  targetPos: LiveApiSchemas["WorldPosition"],
): boolean {
  const rel = relativeDelta2d(selfPos, targetPos);
  if (!rel) return false;
  const len = Math.hypot(rel.dx, rel.dy);
  if (len < 1e-3) return true;
  const fwd = forwardUnit2d(selfPos.rotation);
  return (fwd.x * rel.dx + fwd.y * rel.dy) / len >= MISSILE_FACING_MIN_COS;
}
