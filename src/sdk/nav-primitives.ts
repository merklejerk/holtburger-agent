import type { LiveApiSchemas } from "../protocol/types.js";
import { type LiveApiClient, LiveApiError } from "./client.js";
import {
  formatHexId,
  isIndoorLandblock,
  landblockBlock,
  outdoorGlobalXY,
  parseUint32Id,
  rayOriginPunchedOutOfCell,
  toUint32,
  worldDistance,
} from "./spatial.js";
import { getOwnedInventoryItems } from "./spell-helpers.js";
import type { StateStore } from "./state.js";
import { ensureCombatMode, type TaskContext } from "./task-runtime.js";

export const IDENTITY_ROTATION: LiveApiSchemas["Quaternion"] = { w: 1, x: 0, y: 0, z: 0 };
const LANDBLOCK_SIZE = 192;
const LANDCELL_SIZE = 24;

const STEER_EVENT_POLL_MS = 250;
const STEER_TICK_INTERVAL_MS = 400;
const IN_STRIDE_RESUME_WINDOW_MS = 1_500;
const IN_STRIDE_RESUME_DELAY_MS = 200;
const MAX_IN_STRIDE_RESUMES = 3;

/** How navigation responds to closed or locked doors along a route. */
export type DoorPolicy = "open-and-pick" | "open-only" | "avoid";

/** Default door policy: open unlocked doors and pick pickable locked doors (pre-appraised >= 10% chance) when carrying lockpicks. */
export const DEFAULT_DOOR_POLICY: DoorPolicy = "open-and-pick";

/** Distinguishes lever/NPC-controlled doors (`useCapability === "unsupported"`) from key/pickable locked doors. */
export type BlockedDoorReason = "locked-door" | "lever-locked-door";

/** Maximum lateral offset (meters) for a door to count as blocking an active path segment. */
export const DOOR_PATH_CORRIDOR_RADIUS_M = 1.6;

/** Maximum altitude delta (meters) between a door and the active path segment. */
const DOOR_PATH_MAX_ALTITUDE_DIFF_M = 2.5;

/** Spatial filter scoping which closed doors `openNearbyClosedDoors` is allowed to interact with. */
export type DoorProximityFilter =
  | {
      kind: "near-point";
      pos: LiveApiSchemas["WorldPosition"];
      maxDistance: number;
    }
  | {
      kind: "along-path";
      from: LiveApiSchemas["WorldPosition"];
      waypoints: readonly LiveApiSchemas["WorldPosition"][];
      corridorRadiusM?: number;
    };

/** Minimum server-reported lockpick success chance (%) required before attempting to pick a locked door. */
const MIN_LOCKPICK_SUCCESS_PERCENT = 10;

/** Declarative PVS entity watch checked in stride during navigation to avoid overshooting targets. */
export interface NavWatchSpec {
  /** Case-insensitive entity name substring (or portal name query when `category === "portal"`). */
  query: string;
  /** Optional entity category filter (e.g. `"portal"`, `"monster"`, `"npc"`, `"chest"`, `"corpse"`). */
  category?: string;
  /** Maximum detection range in meters (default `90`). */
  maxDistance?: number;
  /** Optional vertical separation cap (meters) to ignore targets on other dungeon floors. */
  maxDeltaZ?: number;
  /** Optional entity GUIDs temporarily excluded (e.g. PVS-visible portals unreachable from the current floor). */
  excludeGuids?: ReadonlySet<number>;
}

/** Directive returned by `runSteer` `onTick` to coordinate in-stride actions, hot-swaps, or early stops. */
export type SteerTickDirective =
  | { kind: "continue" }
  | { kind: "in-stride-action" }
  | { kind: "hot-swap"; goal: LiveApiSchemas["LocalSteeringGoal"]; maxDurationMs?: number }
  | { kind: "stop" };

export interface RunSteerOptions {
  /** Subscribe to `entities_lifecycle` alongside `movement` so PVS spawns wake `onTick` immediately. */
  watchEntities?: boolean;
  /**
   * Optional callback invoked periodically (~400ms) or immediately on entity lifecycle events
   * while steering is active. May return a `SteerTickDirective` (for hot-swapping goals in flight
   * or stopping early) or a boolean (`true` = in-stride action fired).
   */
  onTick?: (
    self: LiveApiSchemas["SelfView"],
    info: { sawEntityEvent: boolean },
  ) => Promise<boolean | SteerTickDirective>;
}

export interface SteerResult {
  outcome: LiveApiSchemas["LocalNavigationOutcome"] | "timed-out";
  stuckDetail?: LiveApiSchemas["LocalNavigationStuckDetail"] | null;
  navigationDetail?: LiveApiSchemas["NavigationStallDetail"] | null;
}

/**
 * Normalize a navigation failure (`stuck` / `timed-out`) into a single coarse reason key shared
 * across `nav.ts`, `session-log.ts`, and `audit-session.ts` correlation:
 * physical `stuckDetail.reason` → TUI `navigationDetail` (`unavailable-owner` / `in-void`) → `fallback`.
 */
export function classifyNavigationFailureReason(
  stuckDetail: { reason?: unknown } | null | undefined,
  navigationDetail: { inVoid?: unknown; unavailableOwner?: unknown } | null | undefined,
  fallback: string,
): string {
  if (typeof stuckDetail?.reason === "string" && stuckDetail.reason.length > 0) {
    return stuckDetail.reason;
  }
  if (
    typeof navigationDetail?.unavailableOwner === "number" &&
    Number.isFinite(navigationDetail.unavailableOwner)
  ) {
    return "unavailable-owner";
  }
  if (navigationDetail?.inVoid === true) {
    return "in-void";
  }
  return fallback;
}

/**
 * Format a compact diagnostic label for Live API v3.2.0 `NavigationStallDetail` (TUI noclip
 * `stuck` / `timed-out` outcomes), or `null` when absent/uninformative.
 */
export function formatNavigationStallDetail(
  detail: LiveApiSchemas["NavigationStallDetail"] | null | undefined,
): string | null {
  if (!detail) return null;
  const parts: string[] = [];
  if (typeof detail.unavailableOwner === "number" && Number.isFinite(detail.unavailableOwner)) {
    parts.push(`unavailable-owner ${formatHexId(detail.unavailableOwner)}`);
  }
  if (detail.inVoid) {
    parts.push("in-void");
  }
  if (detail.candidatePosition) {
    const pos = detail.candidatePosition;
    parts.push(
      `candidate ${formatHexId(pos.landblockId)}(${pos.coords.x.toFixed(1)},${pos.coords.y.toFixed(1)},${pos.coords.z.toFixed(1)})`,
    );
  }
  return parts.length > 0 ? parts.join(", ") : null;
}

// ---------------------------------------------------------------------------
// Pure spatial, topology, and entity-matching helpers
// ---------------------------------------------------------------------------

/** Convert an outdoor `WorldPosition` plus an `(dx, dy)` meter offset into a canonical outdoor `WorldPosition`. */
export function offsetOutdoorPosition(
  origin: LiveApiSchemas["WorldPosition"],
  dx: number,
  dy: number,
  z = origin.coords.z,
): LiveApiSchemas["WorldPosition"] {
  const block = landblockBlock(origin.landblockId);
  const bx = (block >>> 24) & 0xff;
  const by = (block >>> 16) & 0xff;

  const gx = bx * LANDBLOCK_SIZE + origin.coords.x + dx;
  const gy = by * LANDBLOCK_SIZE + origin.coords.y + dy;

  const newBx = Math.max(0, Math.min(255, Math.floor(gx / LANDBLOCK_SIZE)));
  const newBy = Math.max(0, Math.min(255, Math.floor(gy / LANDBLOCK_SIZE)));
  const localX = gx - newBx * LANDBLOCK_SIZE;
  const localY = gy - newBy * LANDBLOCK_SIZE;

  const cellX = Math.max(0, Math.min(7, Math.floor(localX / LANDCELL_SIZE)));
  const cellY = Math.max(0, Math.min(7, Math.floor(localY / LANDCELL_SIZE)));
  const cellIndex = cellX * 8 + cellY + 1;

  const landblockId = (((newBx & 0xff) << 24) | ((newBy & 0xff) << 16) | cellIndex) >>> 0;
  return {
    landblockId,
    coords: { x: localX, y: localY, z },
    rotation: IDENTITY_ROTATION,
  };
}

/**
 * Apply an `(dx, dy)` meter offset to either an indoor EnvCell position (keeping `landblockId`
 * unsigned and fixed) or an outdoor landblock position (updating outdoor cell/block indices).
 */
export function offsetPosition(
  pos: LiveApiSchemas["WorldPosition"],
  dx: number,
  dy: number,
  z = pos.coords.z,
): LiveApiSchemas["WorldPosition"] {
  const lb = toUint32(pos.landblockId);
  if (isIndoorLandblock(lb)) {
    return {
      landblockId: lb,
      coords: { x: pos.coords.x + dx, y: pos.coords.y + dy, z },
      rotation: pos.rotation,
    };
  }
  return offsetOutdoorPosition(pos, dx, dy, z);
}

/**
 * Pick a guaranteed floor-grounded `WorldPosition` inside an indoor `CellTopologyView`.
 * Prefers the engine-verified `cell.floorPoint` (which handles pit cells, curved cave elbows,
 * and doorway seams), falling back to a walkable portal's `floorCenter` or `cell.origin`.
 */
export function resolveCellFloorPosition(
  cell: LiveApiSchemas["CellTopologyView"],
  preferredNeighborId?: number,
): LiveApiSchemas["WorldPosition"] {
  const walkPortals = cell.portals.filter((p) => p.traversal === "walk");
  const preferred =
    preferredNeighborId !== undefined
      ? walkPortals.find(
          (p) =>
            p.otherCellId !== null &&
            p.otherCellId !== undefined &&
            toUint32(p.otherCellId) === toUint32(preferredNeighborId),
        )
      : undefined;
  const coords =
    preferred?.floorCenter ?? cell.floorPoint ?? walkPortals[0]?.floorCenter ?? cell.origin;
  return {
    landblockId: toUint32(cell.cellId),
    coords,
    rotation: IDENTITY_ROTATION,
  };
}

/** Normalize a portal/town name for fuzzy matching (strips "Portal to", "Portal", punctuation). */
export function normalizePlaceName(name: string): string {
  return name
    .toLowerCase()
    .replace(/^portal\s+to\s+/i, "")
    .replace(/\s+portal$/i, "")
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const SETTLEMENT_SUFFIX_RE = /\s+(?:village|town|city|outpost)$/;

/**
 * Pick the best-matching portal entity for a destination query (e.g. `"arwic"`, `"town network"`,
 * `"Plateau Village"`, or a 32-bit hex/numeric GUID such as `"0x78A02091"`).
 * Ranks exact GUID match > exact normalized name > prefix > substring > stripped settlement-suffix
 * exact match (e.g. `"Plateau Village"` -> `"Plateau Portal"`), breaking ties by distance.
 */
export function matchPortalEntity(
  portals: readonly LiveApiSchemas["EntitySummary"][],
  query: string,
): LiveApiSchemas["EntitySummary"] | null {
  const parsedGuid = parseUint32Id(query.trim());
  if (parsedGuid !== null) {
    const byGuid = portals.find(
      (entity) => entity.category === "portal" && toUint32(entity.guid) === parsedGuid,
    );
    if (byGuid) return byGuid;
  }

  const needle = normalizePlaceName(query);
  if (!needle) return null;
  const baseNeedle = needle.replace(SETTLEMENT_SUFFIX_RE, "").trim();
  const hasBaseNeedle = baseNeedle.length > 0 && baseNeedle !== needle;

  const scored: Array<{ rank: number; dist: number; entity: LiveApiSchemas["EntitySummary"] }> = [];
  for (const entity of portals) {
    if (entity.category !== "portal") continue;
    const norm = normalizePlaceName(entity.name);
    let rank: number | null = null;
    if (norm === needle) rank = 0;
    else if (norm.startsWith(needle)) rank = 1;
    else if (norm.includes(needle) || entity.name.toLowerCase().includes(needle)) rank = 2;
    else if (hasBaseNeedle && norm === baseNeedle) rank = 3;
    if (rank !== null) {
      scored.push({ rank, dist: entity.distanceToSelf ?? Number.POSITIVE_INFINITY, entity });
    }
  }
  scored.sort((a, b) => a.rank - b.rank || a.dist - b.dist);
  return scored[0]?.entity ?? null;
}

/** Resolve printed AC outdoor coordinates (e.g. `"33.2N, 56.5E"`) into a canonical `WorldPosition`. */
export async function resolveOutdoorCoords(
  ctx: TaskContext,
  coords: string,
): Promise<LiveApiSchemas["OutdoorCoordsPreview"]> {
  const preview = await ctx.client.preview(
    { kind: "outdoor-coords", coords, position: null },
    ctx.signal,
  );
  if (preview.kind !== "outdoor-coords") {
    throw new Error(`Unexpected preview response kind "${preview.kind}" for outdoor-coords`);
  }
  return preview;
}

/**
 * Trim leading waypoints that are already behind or underfoot while running so an in-flight
 * `hot-swap` or replan never whips the character 180 degrees backward toward a passed waypoint.
 */
export function trimLeadingWaypoints(
  waypoints: readonly LiveApiSchemas["WorldPosition"][],
  selfPos: LiveApiSchemas["WorldPosition"],
  dropLips?: ReadonlySet<number>,
): { waypoints: LiveApiSchemas["WorldPosition"][]; dropLips: Set<number> } {
  const crossesBoundary = (
    a: LiveApiSchemas["WorldPosition"],
    b: LiveApiSchemas["WorldPosition"],
  ): boolean => {
    const aIndoor = isIndoorLandblock(a.landblockId);
    const bIndoor = isIndoorLandblock(b.landblockId);
    return aIndoor !== bIndoor || (aIndoor && toUint32(a.landblockId) !== toUint32(b.landblockId));
  };
  let start = 0;
  const selfBlock = landblockBlock(selfPos.landblockId);
  while (start < waypoints.length - 1) {
    if (dropLips?.has(start)) break;
    const cur = waypoints[start] as LiveApiSchemas["WorldPosition"];
    const next = waypoints[start + 1] as LiveApiSchemas["WorldPosition"];
    // Never skip across a doorway or cell-portal boundary into a different space (`A->A->B`,
    // `A->B->B`, `A->B->C`), or the runner wedges into the doorframe jamb. When `selfPos` and
    // `next` are already in the same space (`B->A->B`, e.g. right after stepping through a
    // doorway during a hot-swap), allow trimming `cur` once `selfPos` has clearly passed it.
    if (crossesBoundary(selfPos, next)) break;
    const crossedCur = crossesBoundary(selfPos, cur);
    const dCur = worldDistance(selfPos, cur);
    const dNext = worldDistance(selfPos, next);
    if (!crossedCur && dCur !== null && dCur <= 2.2) {
      start++;
      continue;
    }
    if (dCur !== null && dNext !== null && dNext + 0.5 < dCur && dCur <= 8.0) {
      start++;
      continue;
    }
    // Segment-projection check: if `selfPos` has already moved past `cur` along `cur -> next`
    // while staying within corridor width (<= 3.5m perpendicular), drop `cur` to avoid a U-turn.
    if (
      dCur !== null &&
      dCur <= 12.0 &&
      landblockBlock(cur.landblockId) === selfBlock &&
      landblockBlock(next.landblockId) === selfBlock
    ) {
      const vx = next.coords.x - cur.coords.x;
      const vy = next.coords.y - cur.coords.y;
      const segLen = Math.hypot(vx, vy);
      if (segLen > 0.25) {
        const ux = selfPos.coords.x - cur.coords.x;
        const uy = selfPos.coords.y - cur.coords.y;
        const proj = (ux * vx + uy * vy) / segLen;
        const perp = Math.abs(ux * vy - uy * vx) / segLen;
        if (proj > 0 && perp <= 3.5) {
          start++;
          continue;
        }
      }
    }
    break;
  }
  const shiftedDrops = new Set<number>();
  if (dropLips) {
    for (const idx of dropLips) {
      if (idx >= start) shiftedDrops.add(idx - start);
    }
  }
  return {
    waypoints: waypoints.slice(start),
    dropLips: shiftedDrops,
  };
}

/** Find the closest alive world entity matching a `NavWatchSpec`. */
export function matchWatchedEntity(
  entities: readonly LiveApiSchemas["EntitySummary"][],
  watch: NavWatchSpec,
  selfGuid: number,
  selfZ?: number,
): LiveApiSchemas["EntitySummary"] | null {
  const maxDist = watch.maxDistance ?? 90;
  const maxDeltaZ = watch.maxDeltaZ;
  const excludeGuids = watch.excludeGuids;
  const inRange = entities.filter(
    (e) =>
      e.guid !== selfGuid &&
      !e.isDead &&
      e.container === null &&
      e.wielder === null &&
      !excludeGuids?.has(e.guid) &&
      (e.distanceToSelf === null ||
        e.distanceToSelf === undefined ||
        e.distanceToSelf <= maxDist) &&
      (maxDeltaZ === undefined ||
        selfZ === undefined ||
        e.position == null ||
        Math.abs(e.position.coords.z - selfZ) <= maxDeltaZ),
  );
  if (watch.category === "portal") {
    return matchPortalEntity(inRange, watch.query);
  }
  const needle = watch.query.toLowerCase().trim();
  if (!needle) return null;
  const wildcard = needle === "*";
  const matches = inRange.filter((e) => {
    if (watch.category && e.category !== watch.category) return false;
    if (wildcard) {
      return watch.category === "monster" ? e.isHostile : true;
    }
    return e.name.toLowerCase().includes(needle);
  });
  matches.sort(
    (a, b) =>
      (a.distanceToSelf ?? Number.POSITIVE_INFINITY) -
      (b.distanceToSelf ?? Number.POSITIVE_INFINITY),
  );
  return matches[0] ?? null;
}

/** Check whether any entity currently in PVS satisfies `watch`. */
export async function checkWatchInPvs(
  ctx: TaskContext,
  selfGuid: number,
  watch: NavWatchSpec,
  selfZ?: number,
): Promise<LiveApiSchemas["EntitySummary"] | null> {
  const entities = await ctx.client
    .getEntities(
      {
        ...(watch.category ? { category: watch.category } : {}),
        maxDistance: watch.maxDistance ?? 90,
        limit: 64,
        worldOnly: true,
      },
      ctx.signal,
    )
    .catch(() => [] as LiveApiSchemas["EntitySummary"][]);
  return matchWatchedEntity(entities, watch, selfGuid, selfZ);
}

// ---------------------------------------------------------------------------
// Low-level steering, door, jump, and crowd-detection primitives
// ---------------------------------------------------------------------------

/** Build a `move-to` (1 waypoint) or `follow-path` (2+ waypoints) `LocalSteeringGoal`. */
export function makePathGoal(
  waypoints: readonly LiveApiSchemas["WorldPosition"][],
  waypointRadius: number,
  arrivalDistance: number,
  gait: LiveApiSchemas["Gait"],
): LiveApiSchemas["LocalSteeringGoal"] {
  if (waypoints.length === 1) {
    return {
      kind: "move-to",
      destination: waypoints[0] as LiveApiSchemas["WorldPosition"],
      arrivalDistance,
      finalHeading: null,
      gait,
    };
  }
  return {
    kind: "follow-path",
    waypoints: [...waypoints],
    waypointRadius,
    arrivalDistance,
    finalHeading: null,
    gait,
  };
}

function isNotInWorldError(err: unknown): boolean {
  return (
    err instanceof LiveApiError &&
    err.status === 409 &&
    /not currently in the world/i.test(err.message)
  );
}

/**
 * Execute a steering goal non-blockingly (`until: "accepted"`) and watch `navigation-finished`
 * events over `/v1/events`. Supports walks longer than 30s without RPC timeouts, fast pause/stop
 * response, in-flight `hot-swap` goal replacement (cleanly ignoring `superseded` on replaced IDs),
 * portal-space races (treating 409 `"not currently in the world"` as `"teleported"` only when
 * `lifecycle === "portal-space"`), and concurrent in-stride actions (auto-resuming `steer` if a
 * concurrent cast emits `interrupted-by-server`).
 */
export async function runSteer(
  ctx: TaskContext,
  goal: LiveApiSchemas["LocalSteeringGoal"],
  stuckTimeoutMs: number,
  maxDurationMs = 25_000,
  options?: RunSteerOptions,
): Promise<SteerResult> {
  const startMs = Date.now();
  let currentGoal = goal;
  let deadlineMs = startMs + maxDurationMs + 5_000;

  const submitSteerOrTeleport = async (
    steerGoal: LiveApiSchemas["LocalSteeringGoal"],
    remainingMs: number,
  ): Promise<LiveApiSchemas["CommandResponse"] | "teleported"> => {
    try {
      return await ctx.client.command(
        {
          kind: "steer",
          goal: steerGoal,
          maxDurationMs: Math.max(1_000, remainingMs),
          stuckTimeoutMs,
        },
        { until: "accepted" },
        ctx.signal,
      );
    } catch (err) {
      if (isNotInWorldError(err)) {
        const info = await ctx.client.getInfo(ctx.signal).catch(() => null);
        if (info?.lifecycle === "portal-space") {
          return "teleported";
        }
      }
      throw err;
    }
  };

  let initial = await submitSteerOrTeleport(currentGoal, maxDurationMs);
  if (initial === "teleported") {
    return { outcome: "teleported" };
  }
  if (!initial.accepted || initial.correlationId === null || initial.correlationId === undefined) {
    return { outcome: "stuck" };
  }

  let correlationId = initial.correlationId;
  const supersededIds = new Set<number>();
  let sinceSeq = initial.latestEventSeq;
  let lastTickAt = 0;
  let lastInStrideActionAt = 0;
  let resumes = 0;
  let consecutivePollErrors = 0;
  const topics = options?.watchEntities ? "movement,entities_lifecycle" : "movement";

  while (Date.now() < deadlineMs && !ctx.signal.aborted) {
    await ctx.checkpoint();
    const pollStart = Date.now();
    const waitMs = Math.min(STEER_EVENT_POLL_MS, Math.max(50, deadlineMs - pollStart));
    let page: LiveApiSchemas["EventsPage"] | null = null;
    try {
      page = await ctx.client.getEvents({ since: sinceSeq, topics, waitMs, limit: 50 }, ctx.signal);
      consecutivePollErrors = 0;
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      if (++consecutivePollErrors >= 3) throw err;
      await ctx.sleep(STEER_EVENT_POLL_MS);
    }

    let sawEntityEvent = false;
    if (page) {
      if (page.nextSeq > sinceSeq) {
        sinceSeq = page.nextSeq;
      }
      for (const envelope of page.events) {
        if (envelope.topic === "entities_lifecycle") {
          sawEntityEvent = true;
          continue;
        }
        if (envelope.event.kind !== "navigation-finished") continue;
        const finishedId = envelope.event.finished.correlationId;
        if (supersededIds.has(finishedId)) {
          supersededIds.delete(finishedId);
          continue;
        }
        if (finishedId === correlationId) {
          const { outcome, stuckDetail, navigationDetail } = envelope.event.finished;
          const recentInStrideAction =
            lastInStrideActionAt > 0 &&
            Date.now() - lastInStrideActionAt <= IN_STRIDE_RESUME_WINDOW_MS;
          if (
            outcome === "interrupted-by-server" &&
            recentInStrideAction &&
            resumes < MAX_IN_STRIDE_RESUMES
          ) {
            resumes++;
            await ctx.sleep(IN_STRIDE_RESUME_DELAY_MS);
            const remaining = Math.max(1_000, deadlineMs - Date.now() - 5_000);
            initial = await submitSteerOrTeleport(currentGoal, remaining);
            if (initial === "teleported") {
              return { outcome: "teleported" };
            }
            if (
              !initial.accepted ||
              initial.correlationId === null ||
              initial.correlationId === undefined
            ) {
              return { outcome: "interrupted-by-server" };
            }
            correlationId = initial.correlationId;
            sinceSeq = Math.max(sinceSeq, initial.latestEventSeq);
            break;
          }
          return {
            outcome,
            stuckDetail: stuckDetail ?? null,
            navigationDetail: navigationDetail ?? null,
          };
        }
      }
    }

    const now = Date.now();
    if (options?.onTick && (sawEntityEvent || now - lastTickAt >= STEER_TICK_INTERVAL_MS)) {
      lastTickAt = now;
      const self = await ctx.client.getSelf(ctx.signal).catch(() => null);
      if (self) {
        const raw = await options.onTick(self, { sawEntityEvent });
        const directive: SteerTickDirective =
          typeof raw === "boolean"
            ? raw
              ? { kind: "in-stride-action" }
              : { kind: "continue" }
            : raw;

        if (directive.kind === "in-stride-action") {
          lastInStrideActionAt = Date.now();
        } else if (directive.kind === "stop") {
          await ctx.client
            .command({ kind: "stop-movement" }, { until: "accepted" }, ctx.signal)
            .catch(() => {});
          return { outcome: "cancelled" };
        } else if (directive.kind === "hot-swap") {
          const nextMaxMs = directive.maxDurationMs ?? maxDurationMs;
          const swapped = await submitSteerOrTeleport(directive.goal, nextMaxMs);
          if (swapped === "teleported") {
            return { outcome: "teleported" };
          }
          if (
            swapped.accepted &&
            swapped.correlationId !== null &&
            swapped.correlationId !== undefined
          ) {
            supersededIds.add(correlationId);
            correlationId = swapped.correlationId;
            currentGoal = directive.goal;
            deadlineMs = Date.now() + nextMaxMs + 5_000;
            sinceSeq = Math.max(sinceSeq, swapped.latestEventSeq);
          }
        }
      }
    }

    // Never hot-spin if `/v1/events` returned immediately with non-matching events.
    const elapsed = Date.now() - pollStart;
    if (elapsed < 50) {
      await ctx.sleep(50 - elapsed);
    }
  }

  return { outcome: "timed-out" };
}

function isLockedDoorOutcome(res: LiveApiSchemas["CommandResponse"] | null): boolean {
  return (
    res?.outcome?.kind === "busy" &&
    res.outcome.succeeded === false &&
    (res.outcome.locked === true ||
      /locked/i.test(res.outcome.error ?? "") ||
      /locked/i.test(res.outcome.weenieError ?? ""))
  );
}

function isDoorOpenSucceeded(res: LiveApiSchemas["CommandResponse"] | null): boolean {
  if (!res?.accepted || res.timedOut) return false;
  return res.outcome?.kind === "busy" ? res.outcome.succeeded : res.settled === true;
}

async function tryPickLockedDoor(ctx: TaskContext, doorGuid: number): Promise<boolean> {
  const [inventory, self] = await Promise.all([
    ctx.client.getInventory(ctx.signal).catch(() => null),
    ctx.client.getSelf(ctx.signal).catch(() => null),
  ]);
  if (!inventory) return false;
  const pick = getOwnedInventoryItems(inventory).find((item) => /lockpick/i.test(item.name));
  if (!pick) return false;

  await ensureCombatMode(ctx, self?.combatMode, "peace").catch(() => {});

  // Appraise before burning lockpick charges: skip locks with <10% server-reported chance.
  const appraisal = await ctx.client
    .command(
      { kind: "request-appraisal", guid: doorGuid, factsOnly: false },
      { until: "settled", timeoutMs: 4_000 },
      ctx.signal,
    )
    .catch(() => null);
  const details =
    appraisal?.outcome?.kind === "appraisal" &&
    appraisal.outcome.inspection?.kind === "item" &&
    typeof appraisal.outcome.inspection.details === "object" &&
    appraisal.outcome.inspection.details !== null
      ? (appraisal.outcome.inspection.details as {
          lockpicking?: { successPercent?: number | null } | null;
        })
      : null;
  const successPercent = details?.lockpicking?.successPercent;
  if (typeof successPercent === "number" && successPercent < MIN_LOCKPICK_SUCCESS_PERCENT) {
    ctx.beat?.(
      "door",
      `Skipped lockpicking door ${formatHexId(doorGuid)} (only ${Math.round(successPercent)}% chance)`,
      { doorGuid: formatHexId(doorGuid), successPercent: Math.round(successPercent) },
    );
    return false;
  }

  const deadline = Date.now() + 20_000;
  let picked = false;
  let attempts = 0;
  for (let attempt = 0; attempt < 12 && Date.now() < deadline; attempt++) {
    attempts = attempt + 1;
    await ctx.checkpoint();
    const pickRes = await ctx.client
      .command(
        { kind: "use-item", source: pick.guid, target: doorGuid },
        { until: "settled", timeoutMs: 6_000 },
        ctx.signal,
      )
      .catch(() => null);
    const msgs = pickRes?.outcome?.kind === "item-use" ? pickRes.outcome.messages : [];
    if (msgs.some((m) => /unlocked|successfully picked|not locked/i.test(m))) {
      picked = true;
      break;
    }
    if (
      !pickRes?.accepted ||
      msgs.some((m) =>
        /cannot be picked|too difficult|unpickable|no uses|out of|destroyed|cannot use/i.test(m),
      )
    ) {
      break;
    }
    const chanceMatch = msgs.join(" ").match(/(\d+)\s*%/);
    if (chanceMatch && Number(chanceMatch[1]) < MIN_LOCKPICK_SUCCESS_PERCENT) break;
  }
  ctx.beat?.(
    "door",
    picked
      ? `Picked locked door ${formatHexId(doorGuid)} in ${attempts} attempt(s)`
      : `Failed to pick locked door ${formatHexId(doorGuid)} after ${attempts} attempt(s)`,
    {
      doorGuid: formatHexId(doorGuid),
      picked,
      attempts,
      ...(typeof successPercent === "number" ? { successPercent: Math.round(successPercent) } : {}),
    },
  );
  if (!picked) return false;

  const openRes = await ctx.client
    .command(
      { kind: "use-entity", guid: doorGuid, unrestricted: false },
      { until: "settled", timeoutMs: 4_000 },
      ctx.signal,
    )
    .catch(() => null);
  return !isLockedDoorOutcome(openRes);
}

/** Attempt to unlock a locked door using a carried key item GUID, then open it. */
async function tryUnlockDoorWithKey(
  ctx: TaskContext,
  doorGuid: number,
  keyGuid: number,
): Promise<boolean> {
  const unlockRes = await ctx.client
    .command(
      { kind: "use-item", source: keyGuid, target: doorGuid },
      { until: "settled", timeoutMs: 6_000 },
      ctx.signal,
    )
    .catch(() => null);
  const itemOutcome = unlockRes?.outcome?.kind === "item-use" ? unlockRes.outcome : null;
  const msgs = itemOutcome?.messages ?? [];
  const keyConsumed = msgs.some((m) => /used up|consumed|destroyed/i.test(m));
  if (itemOutcome?.completion?.kind === "rejected") {
    ctx.beat?.(
      "door",
      `Key ${formatHexId(keyGuid)} rejected on locked door ${formatHexId(doorGuid)}`,
      { doorGuid: formatHexId(doorGuid), keyGuid: formatHexId(keyGuid), unlocked: false },
    );
    return false;
  }
  const openRes = await ctx.client
    .command(
      { kind: "use-entity", guid: doorGuid, unrestricted: false },
      { until: "settled", timeoutMs: 6_000 },
      ctx.signal,
    )
    .catch(() => null);
  const opened = isDoorOpenSucceeded(openRes);
  ctx.beat?.(
    "door",
    `Unlocked door ${formatHexId(doorGuid)} with key ${formatHexId(keyGuid)}${keyConsumed ? " (key used up)" : ""}${opened ? "" : " (open pending)"}`,
    {
      doorGuid: formatHexId(doorGuid),
      keyGuid: formatHexId(keyGuid),
      unlocked: true,
      opened,
      keyConsumed,
    },
  );
  return opened;
}

/** Open a door, unlocking with `keyGuid` when provided or lockpicking if `doorPolicy === "open-and-pick"`. */
export async function openOrPickDoor(
  ctx: TaskContext,
  doorGuid: number,
  doorPolicy: DoorPolicy = DEFAULT_DOOR_POLICY,
  keyGuid?: number,
): Promise<boolean> {
  if (doorPolicy === "avoid") return false;
  const res = await ctx.client
    .command(
      { kind: "use-entity", guid: doorGuid, unrestricted: false },
      { until: "settled", timeoutMs: 8_000 },
      ctx.signal,
    )
    .catch(() => null);
  if (isDoorOpenSucceeded(res)) return true;
  if (res?.timedOut || (res?.outcome?.kind === "busy" && res.outcome.timedOut)) {
    const detail = await ctx.client
      .getEntityDetail(doorGuid, undefined, ctx.signal)
      .catch(() => null);
    if (detail?.facts?.isOpen === true || detail?.facts?.blocksMovement === false) {
      return true;
    }
  }
  if (isLockedDoorOutcome(res)) {
    if (keyGuid !== undefined && (await tryUnlockDoorWithKey(ctx, doorGuid, keyGuid))) {
      return true;
    }
    if (doorPolicy === "open-and-pick") {
      return tryPickLockedDoor(ctx, doorGuid);
    }
  }
  return false;
}

/** Classify whether an unopenable door is lever/NPC-controlled vs regular key/pick-locked. */
export function classifyBlockedDoorFacts(
  facts: LiveApiSchemas["EntitySummary"]["facts"],
): BlockedDoorReason {
  return facts?.useCapability === "unsupported" ? "lever-locked-door" : "locked-door";
}

/** Failure-path lookup classifying an unopenable door by its live entity facts. */
export async function classifyBlockedDoor(
  ctx: TaskContext,
  doorGuid: number,
): Promise<BlockedDoorReason> {
  const detail = await ctx.client
    .getEntityDetail(doorGuid, undefined, ctx.signal)
    .catch(() => null);
  return classifyBlockedDoorFacts(detail?.facts);
}

function projectToShared2D(
  a: LiveApiSchemas["WorldPosition"],
  b: LiveApiSchemas["WorldPosition"],
): { ax: number; ay: number; bx: number; by: number } | null {
  const aIndoor = isIndoorLandblock(a.landblockId);
  const bIndoor = isIndoorLandblock(b.landblockId);
  if (aIndoor !== bIndoor) return null;
  if (aIndoor) {
    if (landblockBlock(a.landblockId) !== landblockBlock(b.landblockId)) return null;
    return { ax: a.coords.x, ay: a.coords.y, bx: b.coords.x, by: b.coords.y };
  }
  const ga = outdoorGlobalXY(a);
  const gb = outdoorGlobalXY(b);
  return { ax: ga.x, ay: ga.y, bx: gb.x, by: gb.y };
}

/**
 * Returns true when `doorPos` lies close to the upcoming path starting at `from`.
 * Rejects doors behind the player on the first segment and side doors outside `corridorRadiusM`
 * so stuck recovery never pokes or lockpicks irrelevant doors in multi-door hallways.
 */
export function isDoorAlongPath(
  doorPos: LiveApiSchemas["WorldPosition"],
  from: LiveApiSchemas["WorldPosition"],
  waypoints: readonly LiveApiSchemas["WorldPosition"][],
  corridorRadiusM = DOOR_PATH_CORRIDOR_RADIUS_M,
): boolean {
  const trimmed = waypoints.length > 0 ? trimLeadingWaypoints(waypoints, from).waypoints : [];
  if (trimmed.length === 0) {
    const d = worldDistance(doorPos, from);
    return d !== null && d <= corridorRadiusM;
  }

  const polyline = [from, ...trimmed];
  const radiusSq = corridorRadiusM * corridorRadiusM;
  for (let i = 0; i < polyline.length - 1; i++) {
    const aPos = polyline[i] as LiveApiSchemas["WorldPosition"];
    const bPos = polyline[i + 1] as LiveApiSchemas["WorldPosition"];
    const ab = projectToShared2D(aPos, bPos);
    const ap = projectToShared2D(aPos, doorPos);
    if (!ab || !ap) continue;

    const abx = ab.bx - ab.ax;
    const aby = ab.by - ab.ay;
    const lenSq = abx * abx + aby * aby;
    if (lenSq <= 1e-6) {
      const dz = Math.abs(doorPos.coords.z - bPos.coords.z);
      const dx = ap.bx - ab.bx;
      const dy = ap.by - ab.by;
      if (dz <= DOOR_PATH_MAX_ALTITUDE_DIFF_M && dx * dx + dy * dy <= radiusSq) return true;
      continue;
    }

    const len = Math.sqrt(lenSq);
    const projDist = ((ap.bx - ab.ax) * abx + (ap.by - ab.ay) * aby) / len;
    // On the immediate segment from `from`, reject doors behind the character so turning near
    // a side/rear doorway never triggers lockpicking behind us.
    if (i === 0 && (projDist < -0.35 || projDist > len + 0.8)) continue;

    const t = Math.max(0, Math.min(1, projDist / len));
    const cx = ab.ax + abx * t;
    const cy = ab.ay + aby * t;
    const cz = aPos.coords.z + (bPos.coords.z - aPos.coords.z) * t;
    if (Math.abs(doorPos.coords.z - cz) > DOOR_PATH_MAX_ALTITUDE_DIFF_M) continue;
    const dx = ap.bx - cx;
    const dy = ap.by - cy;
    if (dx * dx + dy * dy <= radiusSq) return true;
  }
  return false;
}

/** Attempt to open closed doors within `maxDistance` (optionally scoped by `filter`) under `doorPolicy`. */
export async function openNearbyClosedDoors(
  ctx: TaskContext,
  maxDistance = 4.5,
  doorPolicy: DoorPolicy = DEFAULT_DOOR_POLICY,
  filter?: DoorProximityFilter,
  keyGuid?: number,
): Promise<
  | { status: "opened" }
  | { status: "locked"; lockedDoorGuid: number; reason: BlockedDoorReason }
  | { status: "none" }
> {
  const doors = await ctx.client
    .getEntities({ category: "door", maxDistance, includeFacts: true, worldOnly: true }, ctx.signal)
    .catch(() => [] as LiveApiSchemas["EntitySummary"][]);

  let openedAny = false;
  let blockedDoor: { guid: number; reason: BlockedDoorReason } | undefined;
  for (const door of doors) {
    if (door.facts?.isOpen !== false) continue;
    if (filter) {
      if (!door.position) continue;
      if (filter.kind === "near-point") {
        const d = worldDistance(door.position, filter.pos);
        if (d === null || d > filter.maxDistance) continue;
      } else if (
        !isDoorAlongPath(door.position, filter.from, filter.waypoints, filter.corridorRadiusM)
      ) {
        continue;
      }
    }
    const reason = classifyBlockedDoorFacts(door.facts);
    if (doorPolicy === "avoid" || reason === "lever-locked-door") {
      blockedDoor ??= { guid: door.guid, reason };
      continue;
    }
    const opened =
      door.facts.isLocked === true
        ? (keyGuid !== undefined && (await tryUnlockDoorWithKey(ctx, door.guid, keyGuid))) ||
          (doorPolicy === "open-and-pick" ? await tryPickLockedDoor(ctx, door.guid) : false)
        : await openOrPickDoor(ctx, door.guid, doorPolicy, keyGuid);
    if (opened) openedAny = true;
    else blockedDoor ??= { guid: door.guid, reason };
  }
  if (openedAny) return { status: "opened" };
  if (blockedDoor !== undefined) {
    return { status: "locked", lockedDoorGuid: blockedDoor.guid, reason: blockedDoor.reason };
  }
  return { status: "none" };
}

/**
 * Resolve the grounded landing waypoint index for a drop lip at `lipIdx`.
 * Collapses consecutive `dropLips` or steep vertical shaft waypoints (`dz < -1.5m` within
 * `8m` horizontally) so `jumpOffDropLip` targets the floor at the bottom of a multi-cell
 * vertical shaft rather than an intermediate upper-air cell.
 */
export function resolveDropLandingIndex(
  waypoints: readonly LiveApiSchemas["WorldPosition"][],
  dropLips: ReadonlySet<number>,
  lipIdx: number,
): number {
  let landingIdx = Math.min(lipIdx + 1, waypoints.length - 1);
  const firstLanding = waypoints[landingIdx];
  if (!firstLanding) return landingIdx;

  while (landingIdx + 1 < waypoints.length) {
    const cur = waypoints[landingIdx] as LiveApiSchemas["WorldPosition"];
    const next = waypoints[landingIdx + 1] as LiveApiSchemas["WorldPosition"];
    const sameBlock = landblockBlock(cur.landblockId) === landblockBlock(next.landblockId);
    const horizDist = sameBlock
      ? Math.hypot(next.coords.x - firstLanding.coords.x, next.coords.y - firstLanding.coords.y)
      : Number.POSITIVE_INFINITY;
    const isConsecutiveDrop = dropLips.has(landingIdx);
    const continuesShaft = next.coords.z < cur.coords.z - 1.5 && horizDist <= 8.0;
    if (!isConsecutiveDrop && !continuesShaft) break;
    landingIdx++;
  }
  return landingIdx;
}

export type DropJumpOutcome = "cleared" | "descended" | "teleported" | "failed";

async function previewJumpTo(
  ctx: TaskContext,
  target: LiveApiSchemas["WorldPosition"],
  power: number | null,
): Promise<Extract<LiveApiSchemas["ApiPreviewResponse"], { kind: "jump-to" }> | null> {
  const preview = await ctx.client
    .preview(
      {
        kind: "jump-to",
        from: null,
        target,
        normal: null,
        power,
        includeTrajectory: false,
      },
      ctx.signal,
    )
    .catch(() => null);
  return preview?.kind === "jump-to" ? preview : null;
}

function classifyLiveDropOutcome(
  res: LiveApiSchemas["CommandResponse"] | null,
  landingZ: number,
  startZ: number | null,
): DropJumpOutcome | null {
  if (res?.outcome?.kind !== "jump") return null;
  if (res.outcome.outcome === "teleported") return "teleported";
  if (res.outcome.outcome !== "landed") return null;
  const landedZ = res.outcome.position?.coords.z;
  if (res.outcome.matchedTarget || (landedZ !== undefined && landedZ <= landingZ + 1.2)) {
    return "cleared";
  }
  // Multi-tier shafts merge consecutive drops into one target; descending >= 1.5m onto an
  // intermediate tier is real progress — replan from the new tier instead of escalating stuck.
  if (startZ !== null && landedZ !== undefined && landedZ <= startZ - 1.5) {
    return "descended";
  }
  return null;
}

const DROP_LIP_SHIFT_MIN_M = 0.75;
const DROP_LIP_POWERS = [null, 0.2, 0.35] as const;

function isLowerDropLanding(
  pos: LiveApiSchemas["WorldPosition"] | null | undefined,
  landingZ: number,
  startZ: number | null,
): pos is LiveApiSchemas["WorldPosition"] {
  if (!pos) return false;
  return pos.coords.z <= landingZ + 1.2 || (startZ !== null && pos.coords.z <= startZ - 1.5);
}

function isHorizontallyShifted(
  a: LiveApiSchemas["WorldPosition"],
  b: LiveApiSchemas["WorldPosition"],
): boolean {
  return (worldDistance(a, b) ?? 0) >= DROP_LIP_SHIFT_MIN_M;
}

async function scanDropPreviews(
  ctx: TaskContext,
  target: LiveApiSchemas["WorldPosition"],
  landingZ: number,
  startZ: number | null,
): Promise<{
  chosenPower: number | null | undefined;
  fallbackLanding: LiveApiSchemas["WorldPosition"] | null;
  fallbackPower: number | null;
  responded: number;
  lastReason: string | null;
}> {
  let chosenPower: number | null | undefined;
  let fallbackLanding: LiveApiSchemas["WorldPosition"] | null = null;
  let fallbackPower: number | null = null;
  let responded = 0;
  let lastReason: string | null = null;

  for (const power of DROP_LIP_POWERS) {
    const preview = await previewJumpTo(ctx, target, power);
    if (!preview) continue;
    responded++;
    const lowerLanded = isLowerDropLanding(preview.landedPosition, landingZ, startZ)
      ? preview.landedPosition
      : null;
    if (preview.reachable || (lowerLanded && !isHorizontallyShifted(target, lowerLanded))) {
      chosenPower = power;
      if (lowerLanded && isHorizontallyShifted(target, lowerLanded) && !fallbackLanding) {
        fallbackLanding = lowerLanded;
        fallbackPower = power;
      }
      break;
    }
    if (lowerLanded && !fallbackLanding) {
      fallbackLanding = lowerLanded;
      fallbackPower = power;
    }
    if (preview.reason) {
      lastReason = preview.reason;
    }
  }
  return { chosenPower, fallbackLanding, fallbackPower, responded, lastReason };
}

/**
 * Preview-first lip drop executor: selects the first `jump-to`-viable power (`null` auto-power
 * first, then low-arc explicit powers) before jumping so we clear low doorway lintels in one hop
 * without wasting an in-place jump on the lip. When a raw lip-hugging waypoint clips the wall,
 * targets the engine's shifted lower `landedPosition`/`predictedLanding` or any provided
 * `alternateLandings` (e.g. the landing cell's `floorPoint` center) directly without burning
 * extra hops on the wall rim.
 */
export async function jumpOffDropLip(
  ctx: TaskContext,
  landing: LiveApiSchemas["WorldPosition"],
  alternateLandings?: readonly LiveApiSchemas["WorldPosition"][],
): Promise<DropJumpOutcome> {
  if (!ctx.profile.canJump) return "failed";
  const startPos = (await ctx.client.getSelf(ctx.signal).catch(() => null))?.position;
  const startZ = startPos?.coords.z ?? null;

  const scan = await scanDropPreviews(ctx, landing, landing.coords.z, startZ);
  let lastReason = scan.lastReason;

  const reportRejected = (reason: string | null) => {
    const fromCell = startPos ? formatHexId(toUint32(startPos.landblockId)) : "unknown";
    const toCell = formatHexId(toUint32(landing.landblockId));
    const horiz = startPos ? (worldDistance(startPos, landing) ?? 0) : null;
    const dz = startZ !== null ? landing.coords.z - startZ : null;
    ctx.beat?.(
      "nav",
      `Drop lip ${fromCell} -> ${toCell} rejected (${horiz !== null ? `horiz=${horiz.toFixed(1)}m, ` : ""}${dz !== null ? `dz=${dz.toFixed(1)}m` : "dz=?"}${reason ? `: ${reason}` : ""})`,
      { fromCell, toCell, horizM: horiz, deltaZ: dz, reason },
    );
  };

  const tryJumpTarget = async (
    target: LiveApiSchemas["WorldPosition"],
    targetPowers: readonly (number | null)[],
    breakOnShiftedFallback = false,
  ): Promise<{
    outcome: DropJumpOutcome | null;
    predictedFallback: LiveApiSchemas["WorldPosition"] | null;
  }> => {
    let predictedFallback: LiveApiSchemas["WorldPosition"] | null = null;
    for (const power of targetPowers) {
      const res = await ctx.client
        .command(
          {
            kind: "jump-to",
            target,
            normal: null,
            power,
            horizontalSpeedOverride: null,
          },
          { until: "settled", timeoutMs: 8_000 },
          ctx.signal,
        )
        .catch(() => null);
      const outcome = classifyLiveDropOutcome(res, landing.coords.z, startZ);
      if (outcome) return { outcome, predictedFallback };
      if (res?.outcome?.kind === "jump") {
        if (res.outcome.unreachableReason) {
          lastReason = res.outcome.unreachableReason;
        }
        const predicted = res.outcome.predictedLanding;
        if (!predictedFallback && isLowerDropLanding(predicted, landing.coords.z, startZ)) {
          predictedFallback = predicted;
          // Stop burning low-power hops on a wall-clipping rim once we have a deeper target.
          if (breakOnShiftedFallback && isHorizontallyShifted(target, predicted)) {
            break;
          }
        }
      }
    }
    return { outcome: null, predictedFallback };
  };

  const dedupePowers = (first: number | null): readonly (number | null)[] =>
    first === null ? [null] : [first, null];

  const tryAlternateLandings = async (
    preferredFallback: LiveApiSchemas["WorldPosition"] | null,
    preferredPower: number | null,
  ): Promise<DropJumpOutcome | null> => {
    if (preferredFallback && isHorizontallyShifted(landing, preferredFallback)) {
      const res = await tryJumpTarget(preferredFallback, dedupePowers(preferredPower));
      if (res.outcome) return res.outcome;
    }
    for (const alt of alternateLandings ?? []) {
      if (!isHorizontallyShifted(landing, alt)) continue;
      if (preferredFallback && !isHorizontallyShifted(preferredFallback, alt)) continue;
      const altScan = await scanDropPreviews(ctx, alt, landing.coords.z, startZ);
      if (altScan.lastReason) lastReason = altScan.lastReason;
      if (altScan.chosenPower !== undefined) {
        const res = await tryJumpTarget(alt, [altScan.chosenPower]);
        if (res.outcome) return res.outcome;
      } else if (
        altScan.fallbackLanding &&
        isHorizontallyShifted(landing, altScan.fallbackLanding)
      ) {
        const res = await tryJumpTarget(
          altScan.fallbackLanding,
          dedupePowers(altScan.fallbackPower),
        );
        if (res.outcome) return res.outcome;
      }
    }
    return null;
  };

  if (scan.chosenPower === undefined && scan.responded === DROP_LIP_POWERS.length) {
    const altOutcome = await tryAlternateLandings(scan.fallbackLanding, scan.fallbackPower);
    if (altOutcome) return altOutcome;
    reportRejected(lastReason ?? "all-previews-unviable");
    return "failed";
  }

  const attempts: readonly (number | null)[] =
    scan.chosenPower !== undefined
      ? [scan.chosenPower, ...([0.2, 0.35, null] as const).filter((p) => p !== scan.chosenPower)]
      : [0.2, 0.35, null];

  const primary = await tryJumpTarget(landing, attempts, true);
  if (primary.outcome) return primary.outcome;

  const altOutcome = await tryAlternateLandings(
    primary.predictedFallback ?? scan.fallbackLanding,
    primary.predictedFallback ? null : scan.fallbackPower,
  );
  if (altOutcome) return altOutcome;
  reportRejected(lastReason);
  return "failed";
}

function madeEdgeDropProgress(
  from: LiveApiSchemas["WorldPosition"],
  target: LiveApiSchemas["WorldPosition"],
  landed: LiveApiSchemas["WorldPosition"],
  matchedTarget: boolean,
  minHorizM: number,
): boolean {
  if (matchedTarget) return true;
  if (from.coords.z - landed.coords.z >= 0.35) return true;
  const horizMoved = worldDistance(from, landed) ?? 0;
  if (horizMoved < minHorizM) return false;
  const distBefore = worldDistance(from, target);
  const distAfter = worldDistance(landed, target);
  if (distBefore === null || distAfter === null) return true;
  return distAfter <= distBefore - 0.5;
}

export type EdgeDropEscapeOutcome = "escaped" | "teleported" | "failed";

/**
 * Preview-gated hop off an unflagged `edge-drop` lip (such as an outdoor raised landing dais
 * or an indoor elevated floor grate) toward the upcoming path, strictly honoring `maxDropHeight`
 * indoors so we never hop blindly into deep pits.
 */
export async function escapeEdgeDrop(
  ctx: TaskContext,
  pos: LiveApiSchemas["WorldPosition"],
  upcomingWaypoints: readonly LiveApiSchemas["WorldPosition"][],
  maxDropHeight: number,
): Promise<EdgeDropEscapeOutcome> {
  const indoor = isIndoorLandblock(pos.landblockId);
  const allowedDrop = indoor ? maxDropHeight : 12.0;
  const candidates: LiveApiSchemas["WorldPosition"][] = [];
  const raycastCandidates: LiveApiSchemas["WorldPosition"][] = [];

  for (const wp of upcomingWaypoints) {
    if (candidates.length >= 3) break;
    const proj = projectToShared2D(pos, wp);
    if (!proj) continue;
    const horiz = Math.hypot(proj.bx - proj.ax, proj.by - proj.ay);
    const drop = pos.coords.z - wp.coords.z;
    if (horiz >= 1.5 && horiz <= 8.5 && drop <= allowedDrop && drop >= -0.5) {
      candidates.push(wp);
    }
  }

  // Also probe 3.5m / 6.0m forward along the route direction via raycast so outdoor paths
  // (whose waypoints can be 15-24m apart) still find ground directly below a raised dais.
  const dirTarget = upcomingWaypoints.find((wp) => {
    const proj = projectToShared2D(pos, wp);
    return proj !== null && Math.hypot(proj.bx - proj.ax, proj.by - proj.ay) >= 1.0;
  });
  const dirProj = dirTarget ? projectToShared2D(pos, dirTarget) : null;
  if (dirProj) {
    const dx = dirProj.bx - dirProj.ax;
    const dy = dirProj.by - dirProj.ay;
    const len = Math.hypot(dx, dy);
    const ux = dx / len;
    const uy = dy / len;
    const probes = [3.5, 6.0].map((dist): LiveApiSchemas["WorldPosition"] =>
      offsetPosition(pos, ux * dist, uy * dist, pos.coords.z),
    );
    // Indoors on narrow descending ramps (e.g. Hunter's Leap 0x01C60104), also probe laterally
    // offset centerline points so we can step clear of a side edge-drop guard.
    if (indoor) {
      const px = -uy;
      const py = ux;
      for (const side of [1.25, -1.25]) {
        probes.push({
          ...pos,
          coords: {
            x: pos.coords.x + ux * 2.5 + px * side,
            y: pos.coords.y + uy * 2.5 + py * side,
            z: pos.coords.z,
          },
        });
      }
    }
    const raycast = await ctx.client
      .preview(
        {
          kind: "raycast",
          includeDynamicDoors: false,
          rays: probes.map((p) => ({
            from: { ...p, coords: { ...p.coords, z: p.coords.z + 3.0 } },
            to: { ...p, coords: { ...p.coords, z: p.coords.z - allowedDrop - 2.0 } },
          })),
        },
        ctx.signal,
      )
      .catch(() => null);
    const results = raycast?.kind === "raycast" ? raycast.results : [];
    for (let i = 0; i < probes.length; i++) {
      const hit = results[i];
      if (!hit?.hit || !hit.position || (hit.normal?.z ?? 0) < 0.664) continue;
      const drop = pos.coords.z - hit.position.coords.z;
      if (drop > allowedDrop || drop < -0.5) continue;
      const base = probes[i] as LiveApiSchemas["WorldPosition"];
      const verifiedPos: LiveApiSchemas["WorldPosition"] = {
        ...base,
        coords: { x: base.coords.x, y: base.coords.y, z: hit.position.coords.z },
      };
      candidates.push(verifiedPos);
      raycastCandidates.push(verifiedPos);
    }
  }

  if (ctx.profile.canJump) {
    const powers: readonly (number | null)[] = indoor ? [null, 0.2, 0.35] : [null];
    for (const target of candidates) {
      for (const power of powers) {
        const preview = await previewJumpTo(ctx, target, power);
        if (!preview?.reachable) continue;
        const previewZ = preview.landedPosition?.coords.z;
        if (previewZ !== undefined && pos.coords.z - previewZ > allowedDrop + 0.5) continue;

        const res = await ctx.client
          .command(
            {
              kind: "jump-to",
              target,
              normal: null,
              power: power ?? preview.power ?? null,
              horizontalSpeedOverride:
                (power ?? preview.power) != null ? (preview.horizontalSpeedOverride ?? null) : null,
            },
            { until: "settled", timeoutMs: 8_000 },
            ctx.signal,
          )
          .catch(() => null);
        if (res?.outcome?.kind !== "jump") continue;
        if (res.outcome.outcome === "teleported") return "teleported";
        if (res.outcome.outcome !== "landed") continue;
        const landed = res.outcome.position;
        if (
          landed &&
          madeEdgeDropProgress(pos, target, landed, Boolean(res.outcome.matchedTarget), 1.0)
        ) {
          return "escaped";
        }
      }
    }
  }

  // Fallback for indoor ramp lips where low ceilings or side rails reject `jump-to`:
  // gently walk onto a raycast-verified nearby ramp/centerline candidate (`drop <= 2.5m`).
  if (indoor) {
    for (const target of raycastCandidates) {
      const drop = pos.coords.z - target.coords.z;
      if (drop > Math.min(allowedDrop, 2.5) || drop < -0.5) continue;
      const walkRes = await runSteer(
        ctx,
        {
          kind: "move-to",
          destination: target,
          arrivalDistance: 0.6,
          finalHeading: null,
          gait: "walk",
        },
        2_500,
        4_000,
      );
      if (walkRes.outcome === "teleported") return "teleported";
      const afterPos = (await ctx.client.getSelf(ctx.signal).catch(() => null))?.position;
      if (!afterPos) continue;
      if (madeEdgeDropProgress(pos, target, afterPos, false, 0.9)) {
        return "escaped";
      }
    }
  }
  return "failed";
}

/** Hop downhill off a steep outdoor terrain triangle (`normal.xy`) using raycast + pre-flighted `jump-to`. */
export async function escapeSteepSlopeDownhill(
  ctx: TaskContext,
  pos: LiveApiSchemas["WorldPosition"],
  normal?: LiveApiSchemas["Vector3"],
): Promise<boolean> {
  if (!ctx.profile.canJump) return false;
  let slopeNormal = normal;
  if (!slopeNormal) {
    const sample = await ctx.client
      .preview(
        {
          kind: "raycast",
          includeDynamicDoors: false,
          rays: [
            {
              from: { ...pos, coords: { ...pos.coords, z: pos.coords.z + 4 } },
              to: { ...pos, coords: { ...pos.coords, z: pos.coords.z - 12 } },
            },
          ],
        },
        ctx.signal,
      )
      .catch(() => null);
    slopeNormal = sample?.kind === "raycast" ? (sample.results[0]?.normal ?? undefined) : undefined;
  }
  if (!slopeNormal) return false;
  const horizLen = Math.hypot(slopeNormal.x, slopeNormal.y);
  if (horizLen < 0.05) return false;
  const ux = slopeNormal.x / horizLen;
  const uy = slopeNormal.y / horizLen;
  const probes = [6.0, 10.0].map((dist) =>
    offsetOutdoorPosition(pos, ux * dist, uy * dist, pos.coords.z),
  );
  const raycast = await ctx.client
    .preview(
      {
        kind: "raycast",
        includeDynamicDoors: false,
        rays: probes.map((p) => ({
          from: { ...p, coords: { ...p.coords, z: p.coords.z + 30 } },
          to: { ...p, coords: { ...p.coords, z: p.coords.z - 60 } },
        })),
      },
      ctx.signal,
    )
    .catch(() => null);
  const results = raycast?.kind === "raycast" ? raycast.results : [];

  for (let i = 0; i < probes.length; i++) {
    const hit = results[i];
    if (!hit?.hit || !hit.position || (hit.normal?.z ?? 0) < 0.664) continue;
    const base = probes[i] as LiveApiSchemas["WorldPosition"];
    const candidate: LiveApiSchemas["WorldPosition"] = {
      ...base,
      coords: { x: base.coords.x, y: base.coords.y, z: hit.position.coords.z },
    };
    const preview = await previewJumpTo(ctx, candidate, null);
    if (!preview?.reachable) continue;
    const res = await ctx.client
      .command(
        {
          kind: "jump-to",
          target: candidate,
          normal: null,
          power: preview.power ?? null,
          horizontalSpeedOverride:
            preview.power != null ? (preview.horizontalSpeedOverride ?? null) : null,
        },
        { until: "settled", timeoutMs: 8_000 },
        ctx.signal,
      )
      .catch(() => null);
    if (res?.outcome?.kind === "jump" && res.outcome.outcome === "landed") {
      return true;
    }
  }
  return false;
}

export interface UnpinchStartOptions {
  /** Only step when a probe unlocks a reachable path or door (ignore partial frontiers). */
  requireReachable?: boolean;
  arrivalRadius?: number | null;
  allowWindowReach?: boolean;
  /** Keep `landblockId` fixed for indoor EnvCells (never convert via outdoor block math). */
  indoor?: boolean;
  /** Ground elevation to probe when perched on an indoor prop collider (e.g. a tavern table). */
  indoorGroundZ?: number;
  /** Priority floor candidates tested before the radial ring (e.g. `curCell.floorPoint`). */
  priorityCandidates?: readonly LiveApiSchemas["WorldPosition"][];
}

/**
 * Step a few meters away from a wall, pillar, tight town archway, or prop collider
 * (e.g. an outdoor Life Stone or an indoor tavern table) when unified `path` reports
 * `start-off-mesh` or `goal-unreachable` without a frontier prefix.
 */
export async function unpinchStart(
  ctx: TaskContext,
  pos: LiveApiSchemas["WorldPosition"],
  destination: LiveApiSchemas["WorldPosition"],
  gait: LiveApiSchemas["Gait"],
  stuckTimeoutMs: number,
  options?: UnpinchStartOptions,
): Promise<"moved" | "teleported" | "none"> {
  const isIndoor = options?.indoor === true;
  const probeDist = isIndoor ? 2.5 : 3.5;
  const probeZ =
    isIndoor && options?.indoorGroundZ !== undefined ? options.indoorGroundZ : pos.coords.z;
  const arrivalRadius =
    options?.arrivalRadius !== undefined &&
    options.arrivalRadius !== null &&
    options.arrivalRadius > 0
      ? Math.min(8, options.arrivalRadius)
      : null;

  const priority = (options?.priorityCandidates ?? [])
    .filter((cand) => {
      const horiz = Math.hypot(cand.coords.x - pos.coords.x, cand.coords.y - pos.coords.y);
      return !isIndoor || toUint32(cand.landblockId) !== toUint32(pos.landblockId) || horiz >= 0.8;
    })
    .map((cand) => ({ pos: cand }));

  const radial = Array.from({ length: 8 }, (_, i) => {
    const angle = (i * Math.PI) / 4;
    const cand = offsetPosition(
      pos,
      Math.cos(angle) * probeDist,
      Math.sin(angle) * probeDist,
      probeZ,
    );
    return {
      pos: cand,
      distToGoal: worldDistance(cand, destination) ?? Number.POSITIVE_INFINITY,
    };
  });

  // Cast rays slightly above the current stance (`+0.9m`) so tabletop/bench props do not block
  // line-of-sight checks toward open floor while walls and closed doors still reject candidates.
  const allCandidates = [...priority, ...radial];
  const raycast = await ctx.client
    .preview(
      {
        kind: "raycast",
        includeDynamicDoors: true,
        rays: allCandidates.map((c) => ({
          from: { ...pos, coords: { ...pos.coords, z: pos.coords.z + 0.9 } },
          to: { ...c.pos, coords: { ...c.pos.coords, z: pos.coords.z + 0.9 } },
        })),
      },
      ctx.signal,
    )
    .catch(() => null);
  const results = raycast?.kind === "raycast" ? raycast.results : [];

  const clearPriority = priority.filter((_, i) => !results[i]?.hit);
  const clearRadial = radial
    .filter((_, i) => !results[priority.length + i]?.hit)
    .sort((a, b) => a.distToGoal - b.distToGoal)
    .slice(0, 4);
  const clear = [...clearPriority, ...clearRadial];

  for (const cand of clear) {
    const probe = await ctx.client
      .preview(
        {
          kind: "path",
          from: cand.pos,
          to: destination,
          arrivalRadius,
          allowWindowReach: options?.allowWindowReach === true,
          corridorCellIds: null,
          avoidCellIds: null,
          avoidPortals: true,
          avoidPositions: null,
          maxDropHeight: null,
          minSlopeNormalZ: null,
          includeDynamicDoors: true,
        },
        ctx.signal,
      )
      .catch(() => null);
    const unlocked =
      probe?.kind === "path" &&
      (probe.reachable ||
        probe.blockedByDoor != null ||
        (!options?.requireReachable && probe.waypoints.length > 0));
    if (unlocked) {
      const moveRes = await runSteer(
        ctx,
        { kind: "move-to", destination: cand.pos, arrivalDistance: 0.8, finalHeading: null, gait },
        stuckTimeoutMs,
        6_000,
      );
      if (moveRes.outcome === "teleported") return "teleported";
      return moveRes.outcome === "arrived" ? "moved" : "none";
    }
  }
  return "none";
}

/** Concentric ring radii (meters) probed when an outdoor `--coords` goal lands off-mesh. */
export const OUTDOOR_GOAL_SNAP_RADII_M: readonly number[] = [16, 32];
/** Minimum `arrivalDistance` required before auto-snapping an off-mesh outdoor goal. */
export const OUTDOOR_GOAL_SNAP_MIN_ARRIVAL_M = 4.0;

/**
 * Probe concentric 8-direction rings around an off-mesh outdoor coordinate goal (e.g. a wiki
 * dungeon entrance sitting atop a solid mound/rock outside `arrivalRadius`'s 8m cap) and return
 * the closest reachable offset to `fromPos` within the tightest working ring.
 */
export async function findReachableOutdoorGoalOffset(
  ctx: TaskContext,
  fromPos: LiveApiSchemas["WorldPosition"],
  destination: LiveApiSchemas["WorldPosition"],
  params: {
    arrivalRadius: number | null;
    avoidCellIds: readonly number[] | null;
    avoidPositions: readonly LiveApiSchemas["PathAvoidZoneSpec"][] | null;
    maxDropHeight: number;
  },
): Promise<{ position: LiveApiSchemas["WorldPosition"]; offsetM: number } | null> {
  if (isIndoorLandblock(destination.landblockId)) return null;
  for (const radius of OUTDOOR_GOAL_SNAP_RADII_M) {
    const candidates = Array.from({ length: 8 }, (_, i) => {
      const angle = (i * Math.PI) / 4;
      const pos = offsetOutdoorPosition(
        destination,
        Math.cos(angle) * radius,
        Math.sin(angle) * radius,
        destination.coords.z,
      );
      return {
        pos,
        distFromStart: worldDistance(fromPos, pos) ?? Number.POSITIVE_INFINITY,
      };
    }).sort((a, b) => a.distFromStart - b.distFromStart);

    for (const cand of candidates) {
      const probe = await ctx.client
        .preview(
          {
            kind: "path",
            from: fromPos,
            to: cand.pos,
            arrivalRadius: params.arrivalRadius,
            allowWindowReach: false,
            corridorCellIds: null,
            avoidCellIds:
              params.avoidCellIds && params.avoidCellIds.length > 0
                ? [...params.avoidCellIds]
                : null,
            avoidPortals: true,
            avoidPositions:
              params.avoidPositions && params.avoidPositions.length > 0
                ? [...params.avoidPositions]
                : null,
            maxDropHeight: params.maxDropHeight,
            minSlopeNormalZ: null,
            includeDynamicDoors: true,
          },
          ctx.signal,
        )
        .catch(() => null);
      if (probe?.kind === "path" && probe.reachable) {
        return { position: cand.pos, offsetM: radius };
      }
    }
  }
  return null;
}

/** Torso/counter-window height offset (meters) above feet elevation for interaction line-of-sight rays. */
const INTERACTION_LOS_HEIGHT_OFFSET_M = 1.4;

/** Maximum elevation delta (meters) between an outdoor caller and an indoor counter/window target. */
export const MAX_OUTDOOR_WINDOW_DZ_M = 2.0;

/**
 * Check whether `from` and `to` share unobstructed torso-height line of sight (respecting
 * closed dynamic doors and rejecting uncovered non-resident ray segments).
 */
export async function hasInteractionLineOfSight(
  client: Pick<LiveApiClient, "preview">,
  from: LiveApiSchemas["WorldPosition"],
  to: LiveApiSchemas["WorldPosition"],
  signal?: AbortSignal,
): Promise<boolean> {
  if (Math.abs(from.coords.z - to.coords.z) > MAX_OUTDOOR_WINDOW_DZ_M) {
    return false;
  }
  const preview = await client
    .preview(
      {
        kind: "raycast",
        includeDynamicDoors: true,
        rays: [
          {
            from: {
              ...from,
              coords: { ...from.coords, z: from.coords.z + INTERACTION_LOS_HEIGHT_OFFSET_M },
            },
            to: {
              ...to,
              coords: { ...to.coords, z: to.coords.z + INTERACTION_LOS_HEIGHT_OFFSET_M },
            },
          },
        ],
      },
      signal,
    )
    .catch(() => null);
  if (preview?.kind !== "raycast") {
    return false;
  }
  const hit = preview.results[0];
  return hit !== undefined && !hit.hit && !hit.uncovered && !rayOriginPunchedOutOfCell(from, hit);
}

/** Return living hostiles physically crowding the player (`<= 2.5m`), closest first. */
export async function findCrowdBlockers(ctx: TaskContext): Promise<number[]> {
  const nearby = await ctx.client
    .getEntities({ category: "monster", maxDistance: 2.8, worldOnly: true }, ctx.signal)
    .catch(() => [] as LiveApiSchemas["EntitySummary"][]);
  return nearby
    .filter((e) => e.isHostile && !e.isDead && (e.distanceToSelf ?? 99) <= 2.5)
    .sort((a, b) => (a.distanceToSelf ?? 99) - (b.distanceToSelf ?? 99))
    .map((e) => e.guid);
}

/** Character-scoped durable namespace storing recently visited/cleared indoor EnvCells. */
export const INDOOR_SAFE_CELLS_NAMESPACE = "indoor-safe-cells";
/** TTL (ms) for recently visited/cleared indoor cells used as flee retreat bias (10 min). */
export const INDOOR_SAFE_CELL_TTL_MS = 10 * 60_000;
/** Maximum number of indoor cells retained per character. */
const MAX_SAFE_INDOOR_CELLS = 128;

interface SafeIndoorCellsState {
  /** Maps uppercase 4-byte hex cellId (`0xXXXXXXXX`) to last-safe epoch ms. */
  cells: Record<string, number>;
}

/**
 * Record an indoor EnvCell as recently visited or cleared so indoor flee scoring prefers
 * retreating along known-safe halls over diving into unexplored dungeon spawns.
 */
export function recordSafeIndoorCell(
  state: StateStore | null | undefined,
  landblockId: number,
  now = Date.now(),
): void {
  if (!state?.hasScope("character")) return;
  const cid = toUint32(landblockId);
  if (!isIndoorLandblock(cid)) return;
  const key = formatHexId(cid);
  state.update<SafeIndoorCellsState>("character", INDOOR_SAFE_CELLS_NAMESPACE, (current) => {
    const pruned: Array<[string, number]> = [];
    if (current?.cells && typeof current.cells === "object") {
      for (const [k, ts] of Object.entries(current.cells)) {
        if (k === key || typeof ts !== "number" || now - ts > INDOOR_SAFE_CELL_TTL_MS) continue;
        pruned.push([k, ts]);
      }
    }
    pruned.push([key, now]);
    if (pruned.length > MAX_SAFE_INDOOR_CELLS) {
      pruned.sort((a, b) => a[1] - b[1]);
      pruned.splice(0, pruned.length - MAX_SAFE_INDOOR_CELLS);
    }
    return { cells: Object.fromEntries(pruned) };
  });
}

/**
 * Remove an indoor EnvCell from `indoor-safe-cells` when fleeing from it proves it is contested,
 * preventing stale safe-trail bonuses from luring future flees back into the same fight.
 */
export function evictSafeIndoorCell(
  state: StateStore | null | undefined,
  landblockId: number,
): void {
  if (!state?.hasScope("character")) return;
  const cid = toUint32(landblockId);
  if (!isIndoorLandblock(cid)) return;
  const key = formatHexId(cid);
  const current = state.get<SafeIndoorCellsState>("character", INDOOR_SAFE_CELLS_NAMESPACE);
  if (!current?.cells || typeof current.cells !== "object" || !(key in current.cells)) return;
  state.update<SafeIndoorCellsState>("character", INDOOR_SAFE_CELLS_NAMESPACE, (prev) => {
    if (!prev?.cells || typeof prev.cells !== "object") return { cells: {} };
    const next = { ...prev.cells };
    delete next[key];
    return { cells: next };
  });
}

/** Load non-expired safe indoor EnvCells sharing `blockLandblockId`'s landblock prefix. */
export function loadSafeIndoorCells(
  state: StateStore | null | undefined,
  blockLandblockId: number,
  now = Date.now(),
): Set<number> {
  const result = new Set<number>();
  if (!state?.hasScope("character")) return result;
  const targetBlock = landblockBlock(blockLandblockId);
  const raw = state.get<SafeIndoorCellsState>("character", INDOOR_SAFE_CELLS_NAMESPACE);
  if (!raw?.cells || typeof raw.cells !== "object") return result;
  for (const [hex, ts] of Object.entries(raw.cells)) {
    if (typeof ts !== "number" || now - ts > INDOOR_SAFE_CELL_TTL_MS) continue;
    const cid = parseUint32Id(hex);
    if (cid !== null && isIndoorLandblock(cid) && landblockBlock(cid) === targetBlock) {
      result.add(cid);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Direct noclip (`Navigation` / TUI) leg helpers
// ---------------------------------------------------------------------------

/** Maximum outdoor straight-line `move-to` leg length (stays comfortably inside 384m steering limit). */
export const NOCLIP_OUTDOOR_MAX_STEP_M = 300;
/** Lateral clearance radius (m) kept around stray non-target portals outdoors during direct noclip runs. */
export const NOCLIP_OUTDOOR_PORTAL_CLEARANCE_M = 7.5;
/** Lateral clearance radius (m) kept around stray non-target portals indoors during direct noclip runs. */
export const NOCLIP_INDOOR_PORTAL_CLEARANCE_M = 2.5;
/** Maximum vertical separation (m) for an indoor portal to count as on the active segment's floor. */
const NOCLIP_INDOOR_PORTAL_MAX_DZ_M = 4.0;

/**
 * Slice a long outdoor straight-line leg into `<= maxStepM` segments so `LocalSteeringGoal::MoveTo`
 * stays under `MAX_STEERING_TARGET_DISTANCE_M` (384m) and tracks streaming landblocks cleanly.
 * Only indoor *destinations* bypass slicing: indoor town-building exits (e.g. `0xBC9F01xx` to a
 * distant outdoor coordinate) share their parent landblock's XY frame and would otherwise fail
 * with `steering target exceeds maximum 384m range`.
 */
export function computeOutdoorStepTarget(
  from: LiveApiSchemas["WorldPosition"],
  to: LiveApiSchemas["WorldPosition"],
  maxStepM = NOCLIP_OUTDOOR_MAX_STEP_M,
): { target: LiveApiSchemas["WorldPosition"]; isIntermediate: boolean } {
  if (isIndoorLandblock(to.landblockId)) {
    return { target: to, isIntermediate: false };
  }
  const a = outdoorGlobalXY(from);
  const b = outdoorGlobalXY(to);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.hypot(dx, dy);
  if (!Number.isFinite(dist) || dist <= maxStepM) {
    return { target: to, isIntermediate: false };
  }
  const scale = maxStepM / dist;
  return {
    target: offsetOutdoorPosition(from, dx * scale, dy * scale, to.coords.z),
    isIntermediate: true,
  };
}

/**
 * Sample terrain elevation for an outdoor `WorldPosition` via `POST /v1/preview` (`outdoor-coords`),
 * falling back to `pos` unchanged if the preview fails or returns an unexpected response.
 */
export async function sampleOutdoorTerrainPosition(
  ctx: Pick<TaskContext, "client" | "signal">,
  pos: LiveApiSchemas["WorldPosition"],
): Promise<LiveApiSchemas["WorldPosition"]> {
  if (isIndoorLandblock(pos.landblockId)) return pos;
  const preview = await ctx.client
    .preview({ kind: "outdoor-coords", coords: null, position: pos }, ctx.signal)
    .catch(() => null);
  return preview?.kind === "outdoor-coords" ? preview.position : pos;
}

/**
 * Compute ordered walkable ramp/floor waypoints between two same-landblock indoor positions
 * via BFS over `CellPortalView` entries where `walkable === true && !isOutdoor`.
 * Downsamples intermediate collinear cells so noclip `MoveTo` follows real ramps cleanly instead
 * of attempting doomed vertical straight-line hops through solid floors/ceilings.
 */
export function findIndoorWalkableWaypoints(
  cells: readonly LiveApiSchemas["CellTopologyView"][],
  fromPos: LiveApiSchemas["WorldPosition"],
  toPos: LiveApiSchemas["WorldPosition"],
  options?: { avoidCellIds?: ReadonlySet<number>; simplify?: boolean },
): LiveApiSchemas["WorldPosition"][] {
  if (!isIndoorLandblock(fromPos.landblockId) || !isIndoorLandblock(toPos.landblockId)) {
    return [];
  }
  const block = landblockBlock(fromPos.landblockId);
  if (landblockBlock(toPos.landblockId) !== block) {
    return [];
  }
  const byId = new Map<number, LiveApiSchemas["CellTopologyView"]>();
  for (const cell of cells) {
    byId.set(toUint32(cell.cellId), cell);
  }
  const startId = toUint32(fromPos.landblockId);
  const goalId = toUint32(toPos.landblockId);
  if (startId === goalId || !byId.has(startId) || !byId.has(goalId)) {
    return [];
  }

  const runBfs = (avoid: ReadonlySet<number> | undefined): Map<number, number> | null => {
    const visited = new Set<number>([startId]);
    const parent = new Map<number, number>();
    const queue: number[] = [startId];
    while (queue.length > 0) {
      const curId = queue.shift();
      if (curId === undefined) break;
      if (curId === goalId) return parent;
      const cur = byId.get(curId);
      if (!cur) continue;
      for (const portal of cur.portals) {
        if (!portal.walkable || portal.isOutdoor || portal.otherCellId == null) continue;
        const nextId = toUint32(portal.otherCellId);
        if (visited.has(nextId) || !byId.has(nextId)) continue;
        if (nextId !== goalId && avoid?.has(nextId)) continue;
        visited.add(nextId);
        parent.set(nextId, curId);
        queue.push(nextId);
      }
    }
    return null;
  };

  // Prefer a path strictly avoiding portal cells; fall back only when no portal-free route exists.
  const avoid =
    options?.avoidCellIds && options.avoidCellIds.size > 0 ? options.avoidCellIds : undefined;
  const parent = (avoid ? runBfs(avoid) : null) ?? runBfs(undefined);
  if (!parent) {
    return [];
  }

  const chain: number[] = [];
  for (let cur: number | undefined = goalId; cur !== undefined && cur !== startId; ) {
    chain.push(cur);
    cur = parent.get(cur);
  }
  chain.reverse();
  // Exclude the goal cell itself; caller finishes with the exact `toPos` destination.
  chain.pop();

  const rawWaypoints: LiveApiSchemas["WorldPosition"][] = [];
  for (const cellId of chain) {
    const cell = byId.get(cellId);
    if (!cell?.floorPoint) continue;
    rawWaypoints.push({
      landblockId: cellId,
      coords: { x: cell.floorPoint.x, y: cell.floorPoint.y, z: cell.floorPoint.z },
      rotation: IDENTITY_ROTATION,
    });
  }
  if (options?.simplify === false || rawWaypoints.length <= 2) {
    return rawWaypoints;
  }

  const simplified: LiveApiSchemas["WorldPosition"][] = [];
  let prev = fromPos;
  for (let i = 0; i < rawWaypoints.length; i++) {
    const wp = rawWaypoints[i];
    if (!wp) continue;
    const isLast = i === rawWaypoints.length - 1;
    const dz = Math.abs(wp.coords.z - prev.coords.z);
    const dist = worldDistance(prev, wp) ?? 0;
    if (isLast || dz >= 1.5 || dist >= 6.0) {
      simplified.push(wp);
      prev = wp;
    }
  }
  return simplified;
}

export interface PortalDetourOptions {
  /** Portal GUID intentionally targeted by this travel run (exempt from avoidance). */
  excludePortalGuid?: number;
  /** Minimum lateral clearance (meters) from stray portal centers. */
  clearanceM?: number;
  /**
   * Resident indoor cell topology (`GET /v1/world/cells`). When provided indoors, detour
   * waypoints are snapped to verified walkable `floorPoint`s so noclip `MoveTo` never targets
   * an out-of-bounds void outside a dungeon wall.
   */
  worldCells?: readonly LiveApiSchemas["CellTopologyView"][];
  /** Indoor cell IDs whose detour waypoints previously stalled and should not be retried. */
  avoidCellIds?: ReadonlySet<number>;
  /** Detour positions that previously stalled and should not be retried. */
  avoidPositions?: readonly LiveApiSchemas["WorldPosition"][];
}

interface ActivePortal {
  xy: { x: number; y: number };
  z: number;
  pos: LiveApiSchemas["WorldPosition"];
}

interface SegmentPortalHit {
  along: number;
  signedLat: number;
  portal: ActivePortal;
  px: number;
  py: number;
}

function collectActivePortals(
  from: LiveApiSchemas["WorldPosition"],
  portals: readonly LiveApiSchemas["EntitySummary"][],
  indoor: boolean,
  excludeGuid: number | null,
): ActivePortal[] {
  const fromBlock = indoor ? landblockBlock(from.landblockId) : 0;
  const active: ActivePortal[] = [];
  for (const portal of portals) {
    if (portal.category !== "portal" || !portal.position) continue;
    if (excludeGuid !== null && toUint32(portal.guid) === excludeGuid) continue;
    if (isIndoorLandblock(portal.position.landblockId) !== indoor) continue;
    if (indoor && landblockBlock(portal.position.landblockId) !== fromBlock) continue;
    const xy = indoor
      ? { x: portal.position.coords.x, y: portal.position.coords.y }
      : outdoorGlobalXY(portal.position);
    active.push({ xy, z: portal.position.coords.z, pos: portal.position });
  }
  return active;
}

function findNearestPortalOnSegment(
  aXY: { x: number; y: number },
  aZ: number,
  bXY: { x: number; y: number },
  bZ: number,
  indoor: boolean,
  activePortals: readonly ActivePortal[],
  clearanceM: number,
  skipNearEndpoint: boolean,
): SegmentPortalHit | null {
  const segDx = bXY.x - aXY.x;
  const segDy = bXY.y - aXY.y;
  const segLenSq = segDx * segDx + segDy * segDy;
  if (segLenSq < 1e-3) return null;
  const segLen = Math.sqrt(segLenSq);
  const ux = segDx / segLen;
  const uy = segDy / segLen;
  const px = -uy;
  const py = ux;

  let nearest: SegmentPortalHit | null = null;
  for (const portal of activePortals) {
    const relX = portal.xy.x - aXY.x;
    const relY = portal.xy.y - aXY.y;
    const along = relX * ux + relY * uy;
    if (along <= 0.5 || along >= segLen - 0.5) continue;

    if (skipNearEndpoint && Math.hypot(bXY.x - portal.xy.x, bXY.y - portal.xy.y) <= 1.0) {
      continue;
    }

    if (indoor) {
      const segZ = aZ + (bZ - aZ) * (along / segLen);
      if (Math.abs(portal.z - segZ) > NOCLIP_INDOOR_PORTAL_MAX_DZ_M) continue;
    }

    const signedLat = relX * px + relY * py;
    if (Math.abs(signedLat) >= clearanceM) continue;

    if (!nearest || along < nearest.along) {
      nearest = { along, signedLat, portal, px, py };
    }
  }
  return nearest;
}

function isPointClearOfPortals(
  ptXY: { x: number; y: number },
  ptZ: number,
  indoor: boolean,
  activePortals: readonly ActivePortal[],
  clearanceM: number,
): boolean {
  for (const portal of activePortals) {
    if (indoor && Math.abs(portal.z - ptZ) > NOCLIP_INDOOR_PORTAL_MAX_DZ_M) continue;
    if (Math.hypot(ptXY.x - portal.xy.x, ptXY.y - portal.xy.y) < clearanceM) {
      return false;
    }
  }
  return true;
}

function isAvoidedDetourXY(
  ptXY: { x: number; y: number },
  indoor: boolean,
  avoidPositions: readonly LiveApiSchemas["WorldPosition"][] | undefined,
): boolean {
  if (!avoidPositions || avoidPositions.length === 0) return false;
  for (const avoided of avoidPositions) {
    if (isIndoorLandblock(avoided.landblockId) !== indoor) continue;
    const aXY = indoor ? { x: avoided.coords.x, y: avoided.coords.y } : outdoorGlobalXY(avoided);
    if (Math.hypot(ptXY.x - aXY.x, ptXY.y - aXY.y) <= 2.0) return true;
  }
  return false;
}

function pickIndoorCellPortalDetour(
  from: LiveApiSchemas["WorldPosition"],
  to: LiveApiSchemas["WorldPosition"],
  fromXY: { x: number; y: number },
  toXY: { x: number; y: number },
  hit: SegmentPortalHit,
  activePortals: readonly ActivePortal[],
  clearanceM: number,
  worldCells: readonly LiveApiSchemas["CellTopologyView"][],
  avoidCellIds: ReadonlySet<number> | undefined,
  avoidPositions: readonly LiveApiSchemas["WorldPosition"][] | undefined,
): LiveApiSchemas["WorldPosition"] | null {
  const fromBlock = landblockBlock(from.landblockId);
  const directDist = Math.hypot(toXY.x - fromXY.x, toXY.y - fromXY.y);
  let bestClear: { pos: LiveApiSchemas["WorldPosition"]; score: number } | null = null;
  let bestStep: { pos: LiveApiSchemas["WorldPosition"]; score: number } | null = null;

  for (const cell of worldCells) {
    const fp = cell.floorPoint;
    if (!fp) continue;
    const cellId = toUint32(cell.cellId);
    if (landblockBlock(cellId) !== fromBlock) continue;
    if (avoidCellIds?.has(cellId)) continue;
    if (Math.abs(fp.z - hit.portal.z) > NOCLIP_INDOOR_PORTAL_MAX_DZ_M) continue;

    const cellXY = { x: fp.x, y: fp.y };
    const distFrom = Math.hypot(cellXY.x - fromXY.x, cellXY.y - fromXY.y);
    if (distFrom < 2.0) continue;
    if (isAvoidedDetourXY(cellXY, true, avoidPositions)) continue;
    if (!isPointClearOfPortals(cellXY, fp.z, true, activePortals, clearanceM)) continue;

    // The approach leg `from -> cell` must itself clear all non-target portals.
    if (
      findNearestPortalOnSegment(
        fromXY,
        from.coords.z,
        cellXY,
        fp.z,
        true,
        activePortals,
        clearanceM,
        false,
      ) !== null
    ) {
      continue;
    }

    const distTo = Math.hypot(toXY.x - cellXY.x, toXY.y - cellXY.y);
    const totalDist = distFrom + distTo;
    const pos: LiveApiSchemas["WorldPosition"] = {
      landblockId: cellId,
      coords: { x: fp.x, y: fp.y, z: fp.z },
      rotation: IDENTITY_ROTATION,
    };

    const clearsRemainder =
      findNearestPortalOnSegment(
        cellXY,
        fp.z,
        toXY,
        to.coords.z,
        true,
        activePortals,
        clearanceM,
        true,
      ) === null;
    if (clearsRemainder) {
      if (!bestClear || totalDist < bestClear.score) {
        bestClear = { pos, score: totalDist };
      }
      continue;
    }

    // Multi-portal corridors: accept a partial detour only if it advances toward the goal
    // (or sidesteps near the blocking portal without backtracking away from the target).
    const makesProgress = distTo < directDist - 1.0;
    const nearPortalSidestep =
      distFrom <= 20 &&
      distTo <= directDist + 8 &&
      Math.hypot(cellXY.x - hit.portal.xy.x, cellXY.y - hit.portal.xy.y) <= 18;
    if ((makesProgress || nearPortalSidestep) && (!bestStep || totalDist < bestStep.score)) {
      bestStep = { pos, score: totalDist };
    }
  }

  return bestClear?.pos ?? bestStep?.pos ?? null;
}

function pickLateralPortalDetour(
  from: LiveApiSchemas["WorldPosition"],
  fromXY: { x: number; y: number },
  toXY: { x: number; y: number },
  toZ: number,
  hit: SegmentPortalHit,
  indoor: boolean,
  activePortals: readonly ActivePortal[],
  clearanceM: number,
  avoidPositions: readonly LiveApiSchemas["WorldPosition"][] | undefined,
): LiveApiSchemas["WorldPosition"] {
  const preferredSide = hit.signedLat > 0 ? -1 : 1;
  // Pad well past `clearanceM` so stopping slightly shy of the detour waypoint still clears the portal.
  const candidateOffsets = [
    { side: preferredSide, dist: clearanceM + 2.5 },
    { side: -preferredSide, dist: clearanceM + 2.5 },
    { side: preferredSide, dist: clearanceM + 5.0 },
    { side: -preferredSide, dist: clearanceM + 5.0 },
    { side: preferredSide, dist: clearanceM + 8.5 },
    { side: -preferredSide, dist: clearanceM + 8.5 },
  ];

  const toWorldPos = (xy: { x: number; y: number }): LiveApiSchemas["WorldPosition"] =>
    indoor
      ? {
          landblockId: hit.portal.pos.landblockId,
          coords: { x: xy.x, y: xy.y, z: hit.portal.z },
          rotation: IDENTITY_ROTATION,
        }
      : offsetOutdoorPosition(from, xy.x - fromXY.x, xy.y - fromXY.y, hit.portal.z);

  // Single candidate clearance evaluator shared across wide, from-anchored, and tight-ring passes.
  const evaluateCandidate = (
    candXY: { x: number; y: number },
    reqClearanceM: number,
    isIndoor: boolean,
    checkTo: boolean,
  ): "both" | "from" | "point" | "reject" => {
    if (Math.hypot(candXY.x - fromXY.x, candXY.y - fromXY.y) < 1.5) return "reject";
    if (isAvoidedDetourXY(candXY, isIndoor, avoidPositions)) return "reject";
    if (!isPointClearOfPortals(candXY, hit.portal.z, isIndoor, activePortals, reqClearanceM)) {
      return "reject";
    }
    const clearsFrom =
      findNearestPortalOnSegment(
        fromXY,
        from.coords.z,
        candXY,
        hit.portal.z,
        isIndoor,
        activePortals,
        reqClearanceM,
        false,
      ) === null;
    if (!clearsFrom) return "point";
    if (!checkTo) return "both";
    const clearsTo =
      findNearestPortalOnSegment(
        candXY,
        hit.portal.z,
        toXY,
        toZ,
        isIndoor,
        activePortals,
        reqClearanceM,
        true,
      ) === null;
    return clearsTo ? "both" : "from";
  };

  let fallbackFromClear: { x: number; y: number } | null = null;
  let fallbackClearPoint: { x: number; y: number } | null = null;
  for (const { side, dist } of candidateOffsets) {
    const candXY = {
      x: hit.portal.xy.x + hit.px * side * dist,
      y: hit.portal.xy.y + hit.py * side * dist,
    };
    const verdict = evaluateCandidate(candXY, clearanceM, indoor, true);
    if (verdict === "reject") continue;
    if (!fallbackClearPoint) fallbackClearPoint = candXY;
    if (verdict === "both") return toWorldPos(candXY);
    if (verdict === "from" && !fallbackFromClear) fallbackFromClear = candXY;
  }

  // When standing right in front of an outdoor portal (`hit.along < clearanceM + 2`), any lateral
  // offset at the portal's own along-track coordinate cuts diagonally across its trigger radius.
  // Try stepping laterally (and gently backing away) from `fromXY` with full segment clearance first.
  const tryFromAnchoredOutdoorDetour = (reqClearanceM: number): { x: number; y: number } | null => {
    const segDx = toXY.x - fromXY.x;
    const segDy = toXY.y - fromXY.y;
    const segLen = Math.hypot(segDx, segDy);
    if (segLen < 1e-3) return null;
    const ux = segDx / segLen;
    const uy = segDy / segLen;
    const backDists = [0, Math.max(2.0, reqClearanceM - hit.along + 1.5)];
    let bestFromOnly: { x: number; y: number } | null = null;
    for (const backDist of backDists) {
      for (const side of [preferredSide, -preferredSide] as const) {
        for (const dist of [reqClearanceM, reqClearanceM + 2.5, reqClearanceM + 5.0]) {
          const candXY = {
            x: fromXY.x - ux * backDist + hit.px * side * dist,
            y: fromXY.y - uy * backDist + hit.py * side * dist,
          };
          const verdict = evaluateCandidate(candXY, reqClearanceM, false, true);
          if (verdict === "both") return candXY;
          if (verdict === "from" && !bestFromOnly) bestFromOnly = candXY;
        }
      }
    }
    return bestFromOnly;
  };

  let triedAnchoredFull = false;
  if (!indoor && hit.along < clearanceM + 2.0) {
    triedAnchoredFull = true;
    const anchored = tryFromAnchoredOutdoorDetour(clearanceM);
    if (anchored) return toWorldPos(anchored);
  }

  if (fallbackFromClear) {
    return toWorldPos(fallbackFromClear);
  }

  // Dense outdoor portal rings (e.g. ~15 settlement portals spaced tightly around a town hub):
  // when no wide detour clears every neighboring portal, try a tighter safe clearance (>= 4.0m,
  // still >2x AC's ~1.5m trigger radius) so we weave between portals instead of clipping one.
  if (!indoor) {
    const tightClearanceM = Math.max(4.0, clearanceM * 0.55);
    for (const side of [preferredSide, -preferredSide] as const) {
      for (const dist of [tightClearanceM + 0.5, tightClearanceM + 1.5]) {
        const candXY = {
          x: hit.portal.xy.x + hit.px * side * dist,
          y: hit.portal.xy.y + hit.py * side * dist,
        };
        if (evaluateCandidate(candXY, tightClearanceM, false, false) === "both") {
          return toWorldPos(candXY);
        }
      }
    }
    if (!triedAnchoredFull) {
      const anchoredFull = tryFromAnchoredOutdoorDetour(clearanceM);
      if (anchoredFull) return toWorldPos(anchoredFull);
    }
    const anchoredTight = tryFromAnchoredOutdoorDetour(tightClearanceM);
    if (anchoredTight) return toWorldPos(anchoredTight);
  }

  const chosen = fallbackClearPoint ?? {
    x: hit.portal.xy.x + hit.px * preferredSide * (clearanceM + 2.5),
    y: hit.portal.xy.y + hit.py * preferredSide * (clearanceM + 2.5),
  };
  return toWorldPos(chosen);
}

/**
 * Check whether any visible non-target portal intersects the straight 2D segment `from -> to`
 * within `clearanceM`. When blocked, returns a portal-safe detour waypoint — preferring verified
 * indoor `worldCells` floor points when indoors so noclip `MoveTo` never targets a void — or
 * `null` when the chord is clear.
 */
export function computePortalDetourWaypoint(
  from: LiveApiSchemas["WorldPosition"],
  to: LiveApiSchemas["WorldPosition"],
  portals: readonly LiveApiSchemas["EntitySummary"][],
  options: PortalDetourOptions = {},
): LiveApiSchemas["WorldPosition"] | null {
  if (portals.length === 0) return null;
  const indoor = isIndoorLandblock(from.landblockId) || isIndoorLandblock(to.landblockId);
  if (indoor && landblockBlock(from.landblockId) !== landblockBlock(to.landblockId)) {
    return null;
  }

  const clearanceM =
    options.clearanceM ??
    (indoor ? NOCLIP_INDOOR_PORTAL_CLEARANCE_M : NOCLIP_OUTDOOR_PORTAL_CLEARANCE_M);
  const excludeGuid =
    options.excludePortalGuid !== undefined ? toUint32(options.excludePortalGuid) : null;
  const activePortals = collectActivePortals(from, portals, indoor, excludeGuid);
  if (activePortals.length === 0) return null;

  const fromXY = indoor ? { x: from.coords.x, y: from.coords.y } : outdoorGlobalXY(from);
  const toXY = indoor ? { x: to.coords.x, y: to.coords.y } : outdoorGlobalXY(to);
  const hit = findNearestPortalOnSegment(
    fromXY,
    from.coords.z,
    toXY,
    to.coords.z,
    indoor,
    activePortals,
    clearanceM,
    true,
  );
  if (!hit) return null;

  if (indoor && options.worldCells && options.worldCells.length > 0) {
    const cellDetour = pickIndoorCellPortalDetour(
      from,
      to,
      fromXY,
      toXY,
      hit,
      activePortals,
      clearanceM,
      options.worldCells,
      options.avoidCellIds,
      options.avoidPositions,
    );
    if (cellDetour) return cellDetour;
  }

  return pickLateralPortalDetour(
    from,
    fromXY,
    toXY,
    to.coords.z,
    hit,
    indoor,
    activePortals,
    clearanceM,
    options.avoidPositions,
  );
}
