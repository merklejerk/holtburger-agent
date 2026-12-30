import type { LiveApiSchemas } from "../protocol/types.js";
import { type LiveApiClient, LiveApiError } from "./client.js";
import {
  formatHexId,
  isIndoorLandblock,
  landblockBlock,
  outdoorGlobalXY,
  parseUint32Id,
  toUint32,
  worldDistance,
} from "./spatial.js";
import { getOwnedInventoryItems } from "./spell-helpers.js";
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
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/**
 * Pick the best-matching portal entity for a destination query (e.g. `"arwic"`, `"town network"`,
 * or a 32-bit hex/numeric GUID such as `"0x78A02091"`).
 * Ranks exact GUID match > exact normalized name > prefix > substring, breaking ties by distance.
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

  const scored: Array<{ rank: number; dist: number; entity: LiveApiSchemas["EntitySummary"] }> = [];
  for (const entity of portals) {
    if (entity.category !== "portal") continue;
    const norm = normalizePlaceName(entity.name);
    let rank: number | null = null;
    if (norm === needle) rank = 0;
    else if (norm.startsWith(needle)) rank = 1;
    else if (norm.includes(needle) || entity.name.toLowerCase().includes(needle)) rank = 2;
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
  const inRange = entities.filter(
    (e) =>
      e.guid !== selfGuid &&
      !e.isDead &&
      e.container === null &&
      e.wielder === null &&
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
          const { outcome, stuckDetail } = envelope.event.finished;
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
          return { outcome, stuckDetail: stuckDetail ?? null };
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
  if (itemOutcome?.completion?.kind === "rejected") {
    return false;
  }
  const openRes = await ctx.client
    .command(
      { kind: "use-entity", guid: doorGuid, unrestricted: false },
      { until: "settled", timeoutMs: 6_000 },
      ctx.signal,
    )
    .catch(() => null);
  return isDoorOpenSucceeded(openRes);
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

/**
 * Preview-first lip drop executor: selects the first `jump-to`-viable power (`null` auto-power
 * first, then low-arc explicit powers) before jumping so we clear low doorway lintels in one hop
 * without wasting an in-place jump on the lip.
 */
export async function jumpOffDropLip(
  ctx: TaskContext,
  landing: LiveApiSchemas["WorldPosition"],
): Promise<DropJumpOutcome> {
  const startPos = (await ctx.client.getSelf(ctx.signal).catch(() => null))?.position;
  const startZ = startPos?.coords.z ?? null;

  let chosenPower: number | null | undefined;
  for (const power of [null, 0.2, 0.35] as const) {
    const preview = await previewJumpTo(ctx, landing, power);
    if (!preview) continue;
    const previewZ = preview.landedPosition?.coords.z;
    const viable =
      preview.reachable ||
      (previewZ !== undefined && previewZ <= landing.coords.z + 1.2) ||
      (startZ !== null && previewZ !== undefined && previewZ <= startZ - 1.5);
    if (viable) {
      chosenPower = power;
      break;
    }
  }

  const attempts: readonly (number | null)[] =
    chosenPower !== undefined
      ? [chosenPower, ...([0.2, 0.35, null] as const).filter((p) => p !== chosenPower)]
      : [0.2, 0.35, null];

  for (const power of attempts) {
    const res = await ctx.client
      .command(
        {
          kind: "jump-to",
          target: landing,
          normal: null,
          power,
          horizontalSpeedOverride: null,
        },
        { until: "settled", timeoutMs: 8_000 },
        ctx.signal,
      )
      .catch(() => null);
    const outcome = classifyLiveDropOutcome(res, landing.coords.z, startZ);
    if (outcome) return outcome;
  }
  return "failed";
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
      const horizMoved = landed ? (worldDistance(pos, landed) ?? 0) : 0;
      const dropped = landed ? pos.coords.z - landed.coords.z : 0;
      if (horizMoved >= 1.0 || dropped >= 0.35) {
        return "escaped";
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
      const horizMoved = worldDistance(pos, afterPos) ?? 0;
      const dropped = pos.coords.z - afterPos.coords.z;
      if (horizMoved >= 0.9 || dropped >= 0.35) {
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
  return hit !== undefined && !hit.hit && !hit.uncovered;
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
