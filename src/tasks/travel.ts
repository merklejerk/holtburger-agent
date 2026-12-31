import type { LiveApiSchemas } from "../protocol/types.js";
import {
  BotPausedError,
  type CombatPosture,
  DEFAULT_DOOR_POLICY,
  type DoorPolicy,
  defineTask,
  ensureCombatMode,
  enterPortal,
  evaluateBurdenGuard,
  fleeToSafety,
  formatEntityTag,
  formatHexId,
  formatOutdoorCoords,
  hasAnyPortalTie,
  isIndoorLandblock,
  landblockBlock,
  loadPortalTies,
  matchPortalEntity,
  type NavIncident,
  type NavigateOptions,
  navigateToEntity,
  OVERBURDENED_THRESHOLD,
  PausedInterruptedError,
  type PortalTiesDocument,
  parseNumberArg,
  parseUint32Id,
  resolveCellFloorPosition,
  resolveEntityArrivalPlan,
  resolveOutdoorCoords,
  runSteer,
  type SurvivalPosture,
  selectMatchingPortalRecall,
  type TaskContext,
  type TaskResult,
  TOWN_NETWORK_BLOCK,
  type TraversalPolicy,
  type TraverseOptions,
  type TraverseResult,
  type TraverseWatchPolicy,
  toUint32,
  traverse,
  worldDistance,
} from "../sdk/index.js";
import {
  formatLootRejectionSummary,
  lootOwnCorpsesNearby,
  lootValuableCorpsesNearby,
  openAndLootWorldContainer,
} from "./loot.js";

/**
 * Resolve an explicit `--cells` target to its walkable floor point, rejecting upper-air/ceiling
 * cells (`floorPoint == null`) loudly instead of falling back to an off-mesh cell origin.
 * When no direct walkable portal neighbor exists, searches vertical/stacked portals (depth <= 3)
 * and then same-column cells near `origin` so callers get an actionable floor cell immediately.
 */
export function resolveIndoorCellDestination(
  cell: LiveApiSchemas["CellTopologyView"],
  blockCells: readonly LiveApiSchemas["CellTopologyView"][],
):
  | { ok: true; position: LiveApiSchemas["WorldPosition"] }
  | { ok: false; reason: string; walkableNeighbors: string[]; nearbyFloorCells: string[] } {
  if (cell.floorPoint != null) {
    return { ok: true, position: resolveCellFloorPosition(cell) };
  }
  const byId = new Map<number, LiveApiSchemas["CellTopologyView"]>();
  for (const entry of blockCells) {
    byId.set(toUint32(entry.cellId), entry);
  }
  const walkableNeighbors: string[] = [];
  const seen = new Set<number>();
  for (const portal of cell.portals) {
    if (portal.otherCellId == null) continue;
    if (portal.walkable === false || portal.traversal === "none") continue;
    const neighborId = toUint32(portal.otherCellId);
    if (seen.has(neighborId)) continue;
    const neighbor = byId.get(neighborId);
    if (neighbor?.floorPoint != null) {
      seen.add(neighborId);
      walkableNeighbors.push(formatHexId(neighborId));
      if (walkableNeighbors.length >= 6) break;
    }
  }
  if (walkableNeighbors.length > 0) {
    return {
      ok: false,
      walkableNeighbors,
      nearbyFloorCells: [],
      reason: `Indoor cell ${formatHexId(cell.cellId)} has no walkable floor (floorPoint is null — likely an upper-air/ceiling cell). Walkable neighbors: ${walkableNeighbors.join(", ")}.`,
    };
  }

  // Fallback 1: BFS up to 3 hops across all portals (including vertical/drop/non-walkable air links).
  const startId = toUint32(cell.cellId);
  const visited = new Set<number>([startId]);
  const queue: { entry: LiveApiSchemas["CellTopologyView"]; depth: number }[] = [
    { entry: cell, depth: 0 },
  ];
  const portalFloorCells: string[] = [];
  while (queue.length > 0 && portalFloorCells.length < 6) {
    const cur = queue.shift() as { entry: LiveApiSchemas["CellTopologyView"]; depth: number };
    if (cur.depth >= 3) continue;
    for (const portal of cur.entry.portals) {
      if (portal.otherCellId == null) continue;
      const nextId = toUint32(portal.otherCellId);
      if (visited.has(nextId)) continue;
      visited.add(nextId);
      const next = byId.get(nextId);
      if (!next) continue;
      if (next.floorPoint != null) {
        portalFloorCells.push(formatHexId(nextId));
        if (portalFloorCells.length >= 6) break;
      } else if (cur.depth + 1 < 3) {
        queue.push({ entry: next, depth: cur.depth + 1 });
      }
    }
  }
  if (portalFloorCells.length > 0) {
    return {
      ok: false,
      walkableNeighbors,
      nearbyFloorCells: portalFloorCells,
      reason: `Indoor cell ${formatHexId(cell.cellId)} has no walkable floor (floorPoint is null — likely an upper-air/ceiling cell). No walkable neighbors found in cell portals. Nearest floor cell(s) via vertical/stacked portals: ${portalFloorCells.join(", ")}.`,
    };
  }

  // Fallback 2: Floor cells vertically stacked beneath/near this cell's origin (<= 6m XY).
  const columnFloorCells = blockCells
    .filter((candidate) => {
      if (candidate.floorPoint == null || toUint32(candidate.cellId) === startId) return false;
      const dx = candidate.floorPoint.x - cell.origin.x;
      const dy = candidate.floorPoint.y - cell.origin.y;
      return dx * dx + dy * dy <= 36;
    })
    .sort((a, b) => {
      const af = a.floorPoint as LiveApiSchemas["Vector3"];
      const bf = b.floorPoint as LiveApiSchemas["Vector3"];
      const da = Math.hypot(af.x - cell.origin.x, af.y - cell.origin.y);
      const db = Math.hypot(bf.x - cell.origin.x, bf.y - cell.origin.y);
      return da - db || Math.abs(af.z - cell.origin.z) - Math.abs(bf.z - cell.origin.z);
    })
    .slice(0, 4)
    .map((candidate) => formatHexId(candidate.cellId));
  const fallbackHint =
    columnFloorCells.length > 0
      ? ` Nearest floor cell(s) near origin: ${columnFloorCells.join(", ")}.`
      : "";
  return {
    ok: false,
    walkableNeighbors,
    nearbyFloorCells: columnFloorCells,
    reason: `Indoor cell ${formatHexId(cell.cellId)} has no walkable floor (floorPoint is null — likely an upper-air/ceiling cell). No walkable neighbors found in cell portals.${fallbackHint}`,
  };
}

/**
 * Pick up to 4 reachable cardinal wing-tip floor positions inside Town Network (`0x0007`) so
 * `--to <town>` can sweep across PVS-isolated wings when the destination portal isn't visible from
 * the arrival wing. Restricts to cells connected by walkable portals (and to `fromPos`'s walkable
 * component when `fromPos` is inside `0x0007`) so disconnected extreme cells never abort the sweep.
 */
export function selectTownNetworkWingAnchors(
  cells: readonly LiveApiSchemas["CellTopologyView"][],
  fromPos: LiveApiSchemas["WorldPosition"] | null | undefined,
): LiveApiSchemas["WorldPosition"][] {
  const byId = new Map<number, LiveApiSchemas["CellTopologyView"]>();
  for (const c of cells) {
    byId.set(toUint32(c.cellId), c);
  }
  const hasPortalGraph = cells.some((c) => c.portals.length > 0);
  let reachableSet: Set<number> | null = null;
  if (hasPortalGraph && fromPos && landblockBlock(fromPos.landblockId) === TOWN_NETWORK_BLOCK) {
    const startId = toUint32(fromPos.landblockId);
    if (byId.has(startId)) {
      reachableSet = new Set<number>([startId]);
      const queue = [startId];
      while (queue.length > 0) {
        const cur = queue.shift() as number;
        const cell = byId.get(cur);
        for (const p of cell?.portals ?? []) {
          if (p.otherCellId == null || (p.traversal !== "walk" && !p.walkable)) continue;
          const next = toUint32(p.otherCellId);
          if (byId.has(next) && !reachableSet.has(next)) {
            reachableSet.add(next);
            queue.push(next);
          }
        }
      }
    }
  }
  const walkable = cells.filter((c) => {
    if (c.floorPoint == null) return false;
    const id = toUint32(c.cellId);
    if (reachableSet !== null) return reachableSet.has(id);
    return !hasPortalGraph || c.portals.some((p) => p.traversal === "walk" || p.walkable === true);
  });
  if (walkable.length === 0) return [];

  let north = walkable[0] as LiveApiSchemas["CellTopologyView"];
  let south = north;
  let east = north;
  let west = north;
  for (const c of walkable) {
    const fp = c.floorPoint;
    if (!fp) continue;
    if (fp.y > (north.floorPoint?.y ?? -Infinity)) north = c;
    if (fp.y < (south.floorPoint?.y ?? Infinity)) south = c;
    if (fp.x > (east.floorPoint?.x ?? -Infinity)) east = c;
    if (fp.x < (west.floorPoint?.x ?? Infinity)) west = c;
  }

  const unique = new Map<number, LiveApiSchemas["WorldPosition"]>();
  for (const c of [north, south, east, west]) {
    const id = toUint32(c.cellId);
    if (!unique.has(id)) {
      unique.set(id, resolveCellFloorPosition(c));
    }
  }
  const anchors = [...unique.values()];
  if (fromPos) {
    // Visit closer wings first, leaving the current wing tip last since its PVS was already checked.
    anchors.sort((a, b) => (worldDistance(fromPos, a) ?? 999) - (worldDistance(fromPos, b) ?? 999));
    if (anchors.length > 1) {
      const currentWing = anchors.shift();
      if (currentWing) anchors.push(currentWing);
    }
  }
  return anchors;
}

function formatNavIncidents(incidents?: NavIncident[]): string {
  if (!incidents || incidents.length === 0) return "";
  const preview = incidents
    .slice(0, 4)
    .map(
      (inc) =>
        `${inc.kind}(${inc.detail})@${formatHexId(inc.cellId)} ${(inc.elapsedMs / 1000).toFixed(1)}s`,
    )
    .join(", ");
  const more = incidents.length > 4 ? ` +${incidents.length - 4} more` : "";
  return ` [${incidents.length} nav issues: ${preview}${more}]`;
}

function parseCombatPosture(value: string | boolean | undefined): CombatPosture {
  if (value === "flee" || value === "defensive" || value === "clear" || value === "rush") {
    return value;
  }
  return "rush";
}

function parseDoorPolicy(value: string | boolean | undefined): DoorPolicy {
  if (value === "open-and-pick" || value === "open-only" || value === "avoid") {
    return value;
  }
  return DEFAULT_DOOR_POLICY;
}

function parseSurvivalPosture(
  value: string | boolean | undefined,
  combat: CombatPosture,
): SurvivalPosture {
  if (value === "sprint" || value === "balanced" || value === "safe") {
    return value;
  }
  return combat === "clear" ? "safe" : combat === "defensive" ? "balanced" : "sprint";
}

function parseWatchPolicy(args: Record<string, string | boolean>): TraverseWatchPolicy | undefined {
  const seekPortal = typeof args["seek-portal"] === "string" ? args["seek-portal"].trim() : "";
  if (seekPortal) {
    return {
      kind: "seek-portal",
      query: seekPortal,
      enter: args["no-enter"] !== true,
    };
  }
  const seekEntity = typeof args["seek-entity"] === "string" ? args["seek-entity"].trim() : "";
  if (seekEntity) {
    const rawOnSpot = typeof args["on-spot"] === "string" ? args["on-spot"].trim() : "divert";
    const onSpot =
      rawOnSpot === "stop" ||
      rawOnSpot === "kill" ||
      rawOnSpot === "interact" ||
      rawOnSpot === "divert"
        ? rawOnSpot
        : "divert";
    const category =
      typeof args["seek-category"] === "string" ? args["seek-category"].trim() : undefined;
    const rawExclude = typeof args["seek-exclude"] === "string" ? args["seek-exclude"].trim() : "";
    const excludeIds = rawExclude
      ? rawExclude
          .split(",")
          .map((part) => parseUint32Id(part))
          .filter((id): id is number => id !== null && id > 0)
      : [];
    return {
      kind: "seek-entity",
      query: seekEntity,
      ...(category ? { category } : {}),
      ...(excludeIds.length > 0 ? { excludeGuids: new Set(excludeIds) } : {}),
      onSpot,
    };
  }
  return undefined;
}

function formatTraverseTiming(timing: TraverseResult["timing"]): string {
  if (!timing || timing.totalMs <= 0) return "";
  const parts = [`steer ${(timing.steerMs / 1000).toFixed(1)}s`];
  if (timing.planMs >= 100) parts.push(`plan ${(timing.planMs / 1000).toFixed(1)}s`);
  if (timing.doorMs >= 100) parts.push(`door ${(timing.doorMs / 1000).toFixed(1)}s`);
  if (timing.combatMs >= 100) parts.push(`combat ${(timing.combatMs / 1000).toFixed(1)}s`);
  if (timing.replans > 1) parts.push(`replans ${timing.replans}`);
  if (timing.hotSwaps > 0) parts.push(`swaps ${timing.hotSwaps}`);
  return ` [${(timing.totalMs / 1000).toFixed(1)}s: ${parts.join(", ")}]`;
}

function formatTraverseOutcome(
  goalLabel: string,
  res: TraverseResult,
): {
  summary: string;
  data?: Record<string, unknown>;
} {
  const killsSuffix =
    res.kills > 0 ? ` (${res.kills} hostile${res.kills === 1 ? "" : "s"} cleared)` : "";
  const incSuffix = formatNavIncidents(res.incidents);
  const timingSuffix = formatTraverseTiming(res.timing);
  const data: Record<string, unknown> = {
    ...(res.kills > 0 ? { kills: res.kills } : {}),
    ...(res.incidents?.length ? { incidents: res.incidents } : {}),
    ...(res.timing ? { timing: res.timing } : {}),
    ...(res.escalation ? { escalation: res.escalation } : {}),
  };
  const withData = Object.keys(data).length > 0 ? { data } : {};

  if (!res.reached) {
    const code = res.escalation?.code ?? res.reason;
    const engineSuffix = res.escalation?.engineReason ? `:${res.escalation.engineReason}` : "";
    return {
      summary: `Stopped before ${goalLabel} (${code}${engineSuffix})${killsSuffix}${timingSuffix}${incSuffix}`,
      ...withData,
    };
  }

  const watchOutcomeLabel: Partial<Record<TraverseResult["reason"], string>> = {
    "entered-portal": "Spotted and entered",
    "killed-target": "Spotted and defeated",
    "interacted-target": "Spotted and used",
    "spotted-target": "Spotted",
  };
  const verb = watchOutcomeLabel[res.reason];
  if (verb && res.spottedEntity) {
    const targetLabel =
      res.reason === "spotted-target"
        ? formatEntityTag(res.spottedEntity.name, res.spottedEntity.guid)
        : res.spottedEntity.name;
    return {
      summary: `${verb} ${targetLabel} in ${res.steps} legs.${killsSuffix}${timingSuffix}${incSuffix}`,
      ...withData,
    };
  }
  return {
    summary: `Reached ${goalLabel} in ${res.steps} legs.${killsSuffix}${timingSuffix}${incSuffix}`,
    ...withData,
  };
}

async function finalizeLootOwn(
  ctx: TaskContext,
  goalLabel: string,
  successLabel: string,
  res: TraverseResult,
): Promise<TaskResult> {
  ctx.hud.setProgress([`- [ ] Looting own corpse(s) near **${goalLabel}**...`]);
  const looted = await lootOwnCorpsesNearby(ctx);
  const rejectedSuffix = formatLootRejectionSummary(looted);
  ctx.hud.setProgress([
    `- [x] Reached **${goalLabel}** (looted ${looted.itemsLooted} item(s) from ${looted.corpsesLooted} corpse(s)${rejectedSuffix})`,
  ]);
  const base = formatTraverseOutcome(successLabel, res);
  return {
    summary: `${base.summary} Looted ${looted.itemsLooted} item(s) from ${looted.corpsesLooted} own corpse(s)${rejectedSuffix}.`,
    data: {
      ...base.data,
      corpsesLooted: looted.corpsesLooted,
      itemsLooted: looted.itemsLooted,
      ...(looted.rejectedCount > 0
        ? { rejectedCount: looted.rejectedCount, rejectedReasons: looted.rejectedReasons }
        : {}),
      ...(looted.inventoryFull
        ? { inventoryFull: true, remainingCount: looted.remainingCount }
        : {}),
      ...(looted.importantRejected?.length ? { importantRejected: looted.importantRejected } : {}),
    },
  };
}

export type WorldPickupResult = { picked: true } | { picked: false; error: string };

/**
 * Pick up a loose ground entity into inventory (`inventory` `pickup` with `container: null`).
 * Unlike `use-entity` (which maps 1:1 to AC wire `Use` and reads/activates objects in place),
 * this transfers the item directly and reports failure loudly rather than swallowing errors.
 */
export async function pickupWorldEntity(
  ctx: TaskContext,
  target: Pick<LiveApiSchemas["EntitySummary"], "guid">,
): Promise<WorldPickupResult> {
  try {
    const res = await ctx.client.command(
      { kind: "inventory", item: target.guid, target: { kind: "pickup", container: null } },
      { until: "settled", timeoutMs: 6_000 },
      ctx.signal,
    );
    const invOutcome = res.outcome?.kind === "inventory" ? res.outcome : null;
    if (invOutcome?.settledBy === "rejected") {
      return { picked: false, error: invOutcome.error ?? "rejected" };
    }
    if (res.timedOut) {
      return { picked: false, error: "timed out" };
    }
    if (!res.accepted) {
      return { picked: false, error: "command not accepted" };
    }
    return { picked: true };
  } catch (err) {
    if (
      err instanceof PausedInterruptedError ||
      err instanceof BotPausedError ||
      ctx.signal.aborted
    ) {
      throw err;
    }
    return { picked: false, error: err instanceof Error ? err.message : String(err) };
  }
}

const AUTO_LOOT_RADIUS_M = 18;

function buildAutoLootHook(
  ctx: TaskContext,
  enabled: boolean,
): TraverseOptions["onCombatCleared"] | undefined {
  if (!enabled) return undefined;
  const visitedCorpseGuids = new Set<number>();
  return async () => {
    await lootValuableCorpsesNearby(ctx, AUTO_LOOT_RADIUS_M, visitedCorpseGuids).catch(() => {});
  };
}

async function runTraverseAndFinalize(
  ctx: TaskContext,
  destinations: readonly LiveApiSchemas["WorldPosition"][],
  options: TraverseOptions,
  successLabel: string,
  thenArg: string,
  autoLoot: boolean,
): Promise<TaskResult> {
  const autoLootHook = !options.onCombatCleared ? buildAutoLootHook(ctx, autoLoot) : undefined;
  const effectiveOptions: TraverseOptions = autoLootHook
    ? { ...options, onCombatCleared: autoLootHook }
    : options;
  const res = await traverse(ctx, destinations, effectiveOptions);
  await ctx.hud.clearMarkers();
  if (res.reached && res.reason !== "teleported" && thenArg === "loot-own") {
    return await finalizeLootOwn(ctx, options.goalLabel, successLabel, res);
  }
  if (res.reached) {
    ctx.hud.setProgress([`- [x] Reached **${options.goalLabel}**`]);
  }
  return formatTraverseOutcome(res.reached ? successLabel : options.goalLabel, res);
}

async function getNearbyDoors(ctx: TaskContext): Promise<LiveApiSchemas["EntitySummary"][]> {
  return ctx.client
    .getEntities(
      { category: "door", maxDistance: 30, includeFacts: true, worldOnly: true },
      ctx.signal,
    )
    .catch(() => []);
}

async function waitForTriggeredDoorOpen(
  ctx: TaskContext,
  closedDoorsBefore: ReadonlySet<number>,
): Promise<void> {
  if (closedDoorsBefore.size === 0) {
    await ctx.sleep(1_200);
    return;
  }
  const deadline = Date.now() + 1_500;
  while (Date.now() < deadline && !ctx.signal.aborted) {
    await ctx.sleep(150);
    const doorsNow = await getNearbyDoors(ctx);
    if (doorsNow.some((d) => closedDoorsBefore.has(toUint32(d.guid)) && d.facts?.isOpen === true)) {
      return;
    }
  }
}

async function findNearbyPortal(
  ctx: TaskContext,
  query: string,
  waitMs = 0,
): Promise<LiveApiSchemas["EntitySummary"] | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const portals = await ctx.client.getEntities(
      { category: "portal", maxDistance: 200, limit: 200, worldOnly: true },
      ctx.signal,
    );
    const match = matchPortalEntity(portals, query);
    if (match || Date.now() >= deadline) return match;
    await ctx.sleep(250);
  }
}

async function tryEnterPortal(
  ctx: TaskContext,
  portal: LiveApiSchemas["EntitySummary"],
  opts: NavigateOptions,
): Promise<{ entered: true; where: string } | { entered: false; failure: TaskResult }> {
  const res = await enterPortal(ctx, portal.guid, opts);
  await ctx.hud.clearMarkers();
  if (!res.entered) {
    const detail = res.detail ? `${res.reason}:${res.detail}` : res.reason;
    ctx.escalate(`Failed to enter ${portal.name} (${detail}).`);
    return {
      entered: false,
      failure: { summary: `Failed to enter ${portal.name} (${detail})` },
    };
  }
  const self = await ctx.client.getSelf(ctx.signal);
  const where = self.outdoorCoords ? formatOutdoorCoords(self.outdoorCoords) : "destination";
  ctx.beat?.("nav", `Entered ${portal.name} -> ${where}`, { portal: portal.name, where });
  return { entered: true, where };
}

export type ResolvedTravelEntity =
  | { ok: true; entity: LiveApiSchemas["EntitySummary"] }
  | { ok: false; reason: string; summary: string };

/**
 * Resolve `--entity <name|guid>` against the full current PVS without crowded-town truncation:
 * numeric GUIDs check `GET /v1/entities/{guid}` directly (distinguishing inventory/equipped items
 * from out-of-PVS/stale GUIDs), while name queries use server-side `name` filtering.
 */
export async function resolveTravelEntityTarget(
  ctx: TaskContext,
  entityArg: string,
): Promise<ResolvedTravelEntity> {
  const numericGuid = parseUint32Id(entityArg);
  if (numericGuid !== null) {
    const detail = await ctx.client
      .getEntityDetail(numericGuid, undefined, ctx.signal)
      .catch(() => null);
    if (detail) {
      if (detail.container !== null || detail.wielder !== null) {
        const reason = `Entity ${formatHexId(numericGuid)} ("${detail.name}") is in inventory or equipped, not placed in the world.`;
        return { ok: false, reason, summary: `Entity "${entityArg}" is not in world` };
      }
      return { ok: true, entity: detail };
    }
    const fallbackEntities = await ctx.client
      .getEntities({ maxDistance: 200, limit: 200, worldOnly: true }, ctx.signal)
      .catch(() => []);
    const fallbackMatch = fallbackEntities.find((e) => toUint32(e.guid) === numericGuid);
    if (fallbackMatch) {
      return { ok: true, entity: fallbackMatch };
    }
    const hex = formatHexId(numericGuid);
    const reason = `Entity ${hex} ("${entityArg}") is not currently in PVS (out of visibility range or stale GUID after portal/cell change).`;
    return { ok: false, reason, summary: `Entity ${hex} not in PVS` };
  }

  const entities = await ctx.client.getEntities(
    { name: entityArg, limit: 50, worldOnly: true },
    ctx.signal,
  );
  const needle = entityArg.toLowerCase();
  const target = entities
    .filter((e) => e.name.toLowerCase().includes(needle))
    .sort(
      (a, b) =>
        (a.distanceToSelf ?? Number.POSITIVE_INFINITY) -
        (b.distanceToSelf ?? Number.POSITIVE_INFINITY),
    )[0];
  if (!target) {
    const reason = `No world entity matching "${entityArg}" is currently in PVS (move closer or route by --coords/--cells first).`;
    return { ok: false, reason, summary: `Entity "${entityArg}" not in PVS` };
  }
  return { ok: true, entity: target };
}

/**
 * Attempt to cast a matching Item Enchantment portal recall spell from `ties`, aborting
 * immediately on fizzle/rejection instead of stalling, and verifying an actual landblock change.
 */
export async function tryCastPortalRecall(
  ctx: TaskContext,
  curSelf: LiveApiSchemas["SelfView"],
  ties: PortalTiesDocument | null,
  matchQuery: string,
  knownIds: ReadonlySet<number>,
): Promise<{ recalled: boolean; label?: string; where?: string; landblockId?: number }> {
  const match = selectMatchingPortalRecall(ties, matchQuery, knownIds);
  if (!match) return { recalled: false };
  const startBlock = curSelf.position ? landblockBlock(curSelf.position.landblockId) : null;
  ctx.hud.setProgress([
    `- [ ] Casting **${match.slot}** portal recall to **${match.entry.label}**...`,
  ]);
  await ensureCombatMode(ctx, curSelf.combatMode, "magic", 3_000).catch(() => {});
  const castRes = await ctx.client
    .command(
      { kind: "cast-spell", spellId: match.spellId, aim: { kind: "untargeted" } },
      { until: "settled", timeoutMs: 12_000 },
      ctx.signal,
    )
    .catch(() => null);
  if (!castRes?.accepted || castRes.timedOut) return { recalled: false };
  if (castRes.outcome?.kind === "busy" && !castRes.outcome.succeeded) {
    return { recalled: false };
  }
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline && !ctx.signal.aborted) {
    await ctx.sleep(300);
    const afterSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
    if (
      afterSelf?.position &&
      startBlock !== null &&
      landblockBlock(afterSelf.position.landblockId) !== startBlock
    ) {
      const where = afterSelf.outdoorCoords
        ? formatOutdoorCoords(afterSelf.outdoorCoords)
        : formatHexId(afterSelf.position.landblockId);
      return {
        recalled: true,
        label: match.entry.label,
        where,
        landblockId: toUint32(afterSelf.position.landblockId),
      };
    }
  }
  return { recalled: false };
}

/**
 * Check carried burden before traveling: warn + HUD toast at >=85%, and refuse/escalate at >=100%
 * unless `--allow-overburdened` or emergency `--flee` is active.
 */
export async function enforceTravelBurdenGuard(
  ctx: TaskContext,
  options: { allowOverburdened: boolean; fleeMode: boolean },
): Promise<TaskResult | null> {
  const self = await ctx.client.getSelf(ctx.signal).catch((err: unknown) => {
    if (
      err instanceof PausedInterruptedError ||
      err instanceof BotPausedError ||
      ctx.signal.aborted
    ) {
      throw err;
    }
    return null;
  });
  const guard = evaluateBurdenGuard(self?.burden);
  if (guard.level === "ok" || !guard.warning) return null;

  const mustBlock =
    guard.level === "overburdened" && !options.allowOverburdened && !options.fleeMode;
  if (mustBlock) {
    ctx.hud.setProgress([`- [ ] Blocked: ${guard.warning}`]);
    await ctx.hud.toast(guard.warning, "error").catch(() => {});
    await ctx.sayLocal(guard.warning, "error").catch(() => {});
    ctx.escalate(guard.warning, {
      burden: guard.burden,
      threshold: OVERBURDENED_THRESHOLD,
      overrideFlag: "--allow-overburdened",
    });
    return {
      summary: `Aborted: ${guard.warning}`,
      data: { burden: guard.burden, overburdened: true },
    };
  }

  await ctx.hud.toast(guard.warning, "warn").catch(() => {});
  await ctx.sayLocal(guard.warning, "warn").catch(() => {});
  ctx.beat?.("nav", guard.warning, {
    burden: guard.burden,
    level: guard.level,
    ...(options.fleeMode ? { flee: true } : {}),
    ...(options.allowOverburdened ? { allowOverburdened: true } : {}),
  });
  return null;
}

export default defineTask({
  name: "travel",
  description:
    'Navigate with streaming horizon splicing and autonomous policy (--to <town> | --coords "33.2N, 56.5E" | --portal <name> | --entity <name|guid> | --cells <id1,id2> [--use-first <guid>] [--then use|open|pickup|loot|loot-own] [--allow-jump] [--allow-overburdened] [--combat rush|defensive|clear] [--no-loot] [--doors open-only|open-and-pick|avoid] [--seek-portal <name> | --seek-entity <name> [--seek-exclude <guid1,guid2>] --on-spot divert|stop|kill|interact])',
  async run(ctx, args) {
    const fleeMode = args.flee === true;
    const toTown = typeof args.to === "string" ? args.to.trim() : "";
    const coordsArg = typeof args.coords === "string" ? args.coords.trim() : "";
    const portalArg = typeof args.portal === "string" ? args.portal.trim() : "";
    const entityArg = typeof args.entity === "string" ? args.entity.trim() : "";
    const rawCellsArg =
      typeof args.cells === "string"
        ? args.cells.trim()
        : typeof args.cell === "string"
          ? args.cell.trim()
          : "";
    const cellIds = rawCellsArg
      ? rawCellsArg
          .split(",")
          .map((part) => parseUint32Id(part))
          .filter((id): id is number => id !== null && id > 0)
      : [];
    const useFirstArg = typeof args["use-first"] === "string" ? args["use-first"].trim() : "";
    const useFirstGuid = useFirstArg ? parseUint32Id(useFirstArg) : null;
    const keyArg = typeof args.key === "string" ? args.key.trim() : "";
    const keyGuid = keyArg ? parseUint32Id(keyArg) : null;
    const thenArg = typeof args.then === "string" ? args.then.trim().toLowerCase() : "";

    const combat = fleeMode ? "flee" : parseCombatPosture(args.combat);
    const noLoot = args["no-loot"] === true;
    const doors = parseDoorPolicy(args.doors);
    const survival = parseSurvivalPosture(args.survival, combat);
    const watch = parseWatchPolicy(args);
    const policy: TraversalPolicy = {
      combat,
      doors,
      ...(keyGuid !== null ? { keyGuid } : {}),
      survival,
      ...(watch ? { watch } : {}),
      ...(args["no-hold"] === true ? { holdOnEscalate: false } : {}),
      ...(args["allow-jump"] === true ? { allowJump: true } : {}),
    };

    const explicitDistance =
      typeof args.distance === "string" && Number.isFinite(Number(args.distance))
        ? Math.max(0.8, Number(args.distance))
        : null;
    const arrivalDistance = explicitDistance ?? (coordsArg ? 12.0 : 2.0);
    const maxSteps = Math.max(5, Math.round(parseNumberArg(args["max-steps"], 80)));
    const maxDropHeight = Math.min(48, Math.max(0.5, parseNumberArg(args["max-drop"], 1.5)));
    const gait = args.walk === true ? "walk" : "run";

    if (!fleeMode && !toTown && !coordsArg && !portalArg && !entityArg && cellIds.length === 0) {
      ctx.escalate(
        'Missing destination. Pass --flee, --to <town>, --coords "33.2N, 56.5E", --portal <name>, --entity <name|guid>, or --cells <cellId[,cellId2,...]>.',
      );
      return { summary: "Aborted: no travel destination provided" };
    }

    const burdenAbort = await enforceTravelBurdenGuard(ctx, {
      allowOverburdened: args["allow-overburdened"] === true,
      fleeMode,
    });
    if (burdenAbort) return burdenAbort;

    if (fleeMode && !toTown && !coordsArg && !portalArg && !entityArg && cellIds.length === 0) {
      const fleeRes = await fleeToSafety(ctx, {
        maxHops: Math.max(1, Math.round(parseNumberArg(args.hops, 3))),
        recoverVitals: args["no-recover"] !== true,
      });
      if (!fleeRes.escaped) {
        ctx.escalate(
          `Flee ran ${fleeRes.hops} hop(s) (${fleeRes.distanceMoved}m) but ${fleeRes.remainingHostiles} hostile(s) remain nearby.`,
        );
        return {
          summary: `Flee incomplete (${fleeRes.distanceMoved}m moved, ${fleeRes.remainingHostiles} hostiles nearby)`,
          data: { ...fleeRes },
        };
      }
      ctx.hud.setProgress([`- [x] Escaped aggro (${fleeRes.distanceMoved}m)`]);
      return {
        summary: `Fled to safety in ${fleeRes.hops} hop(s) (${fleeRes.distanceMoved}m).`,
        data: { ...fleeRes },
      };
    }

    let usedFirst = false;

    while (!ctx.signal.aborted) {
      await ctx.checkpoint();

      try {
        // Optional atomic pre-travel interaction (e.g. pulling a timed lever immediately before sprinting).
        // Navigate into the target's room first so AC's raw use-entity never walks straight into a wall.
        if (useFirstGuid !== null && !usedFirst) {
          const useFirstHex = formatHexId(useFirstGuid);
          ctx.hud.setProgress([
            `- [ ] Moving to & using entity **${useFirstHex}** before travel...`,
          ]);
          const [self, entities] = await Promise.all([
            ctx.client.getSelf(ctx.signal),
            ctx.client.getEntities({ limit: 200, worldOnly: true }, ctx.signal).catch(() => []),
          ]);
          const targetEntity = entities.find((e) => toUint32(e.guid) === useFirstGuid) ?? null;
          if (!targetEntity) {
            ctx.escalate(`Cannot use entity ${useFirstHex}: not visible in current PVS.`);
            return { summary: `Entity ${useFirstHex} not found in PVS` };
          }
          const sameCell =
            self.position &&
            targetEntity.position &&
            toUint32(self.position.landblockId) === toUint32(targetEntity.position.landblockId);
          const dist = targetEntity.distanceToSelf ?? 999;
          if (dist > 3.5 || !sameCell) {
            const navRes = await navigateToEntity(ctx, useFirstGuid, {
              arrivalDistance: 2.5,
              maxSteps: 20,
              doorPolicy: doors,
              maxDropHeight,
              gait,
            });
            if (!navRes.reached) {
              ctx.escalate(
                `Failed to reach --use-first entity ${targetEntity.name} (${navRes.reason}).`,
              );
              return { summary: `Failed to reach ${targetEntity.name} (${navRes.reason})` };
            }
          }
          const freshSelf = await ctx.client.getSelf(ctx.signal);
          await ensureCombatMode(ctx, freshSelf.combatMode, "peace", 3_000);
          const indoorUseFirst = Boolean(
            freshSelf.position && isIndoorLandblock(freshSelf.position.landblockId),
          );
          const closedDoorsBefore = indoorUseFirst
            ? new Set(
                (await getNearbyDoors(ctx))
                  .filter((d) => d.facts?.isOpen === false)
                  .map((d) => toUint32(d.guid)),
              )
            : null;
          for (let attempt = 0; attempt < 2; attempt++) {
            const res = await ctx.client
              .command(
                { kind: "use-entity", guid: useFirstGuid, unrestricted: false },
                { until: "settled", timeoutMs: 6_000 },
                ctx.signal,
              )
              .catch(() => null);
            if (res?.accepted && (res.outcome?.kind !== "busy" || res.outcome.succeeded)) {
              break;
            }
            await ctx.sleep(400);
          }
          if (closedDoorsBefore) {
            await waitForTriggeredDoorOpen(ctx, closedDoorsBefore);
          }
          usedFirst = true;
        }

        // 0. Stream continuously across one or more ordered indoor EnvCell waypoints (supporting
        //    cross-landblock buildings like 0xB686 outdoor -> 0xB687 indoor seamlessly).
        if (cellIds.length > 0) {
          const topologyByBlock = new Map<number, LiveApiSchemas["WorldCellsView"]>();
          const destinations = [];
          for (const id of cellIds) {
            const block = landblockBlock(id);
            let topology = topologyByBlock.get(block);
            if (!topology) {
              topology = await ctx.client.getWorldCells({ landblock: block }, ctx.signal);
              topologyByBlock.set(block, topology);
            }
            const cell = topology.cells.find((c) => toUint32(c.cellId) === id);
            if (!cell) {
              ctx.escalate(
                `Indoor cell ${formatHexId(id)} not found in landblock ${formatHexId(block)}.`,
              );
              return { summary: `Cell ${formatHexId(id)} not found` };
            }
            const resolvedDest = resolveIndoorCellDestination(cell, topology.cells);
            if (!resolvedDest.ok) {
              ctx.escalate(resolvedDest.reason, {
                cellId: formatHexId(id),
                walkableNeighbors: resolvedDest.walkableNeighbors,
                ...(resolvedDest.nearbyFloorCells.length > 0
                  ? { nearbyFloorCells: resolvedDest.nearbyFloorCells }
                  : {}),
              });
              return { summary: `Cell ${formatHexId(id)} has no walkable floor` };
            }
            destinations.push(resolvedDest.position);
          }
          const lastCellId = cellIds[cellIds.length - 1];
          const label =
            lastCellId !== undefined ? `indoor cell ${formatHexId(lastCellId)}` : "indoor cell";
          return await runTraverseAndFinalize(
            ctx,
            destinations,
            {
              goalLabel: label,
              policy,
              arrivalDistance,
              gait,
              maxSteps,
              maxDropHeight,
            },
            label,
            thenArg,
            combat === "clear" && !noLoot,
          );
        }

        // 1. Travel to printed outdoor AC coordinates (with optional --seek-portal / --seek-entity).
        if (coordsArg) {
          ctx.hud.setProgress([`- [ ] Resolving outdoor coords **${coordsArg}**...`]);
          const resolved = await resolveOutdoorCoords(ctx, coordsArg);
          const coordLabel = formatOutdoorCoords(resolved.outdoorCoords);
          const waypointLabel =
            typeof args.label === "string" && args.label.trim().length > 0
              ? args.label.trim().slice(0, 64)
              : coordLabel;
          await ctx.hud.setWaypoint?.({
            coords: null,
            label: waypointLabel,
            position: resolved.position,
          });
          const result = await runTraverseAndFinalize(
            ctx,
            [resolved.position],
            {
              goalLabel: coordLabel,
              policy,
              arrivalDistance,
              gait,
              maxSteps,
            },
            coordLabel,
            thenArg,
            combat === "clear" && !noLoot,
          );
          await ctx.hud.setWaypoint?.(null);
          return result;
        }

        // 2. Navigate to a specific nearby entity by name or GUID.
        if (entityArg) {
          const resolved = await resolveTravelEntityTarget(ctx, entityArg);
          if (!resolved.ok) {
            ctx.escalate(resolved.reason);
            return { summary: resolved.summary };
          }
          const target = resolved.entity;

          ctx.hud.setProgress([`- [ ] Navigating to **${target.name}**...`]);
          await ctx.hud.markers([
            {
              id: "travel-target",
              namespace: "travel",
              ttlMs: 15_000,
              color: [0.22, 0.74, 0.97, 0.95],
              geometry: {
                shape: "entity",
                beacon: true,
                throughWall: true,
                guid: target.guid,
                label: `Destination: ${target.name}`,
              },
            },
          ]);

          const {
            arrivalDistance: entityArrival,
            fallbackArrivalDistance,
            maxAcceptableArrival,
            allowWindowReach,
          } = resolveEntityArrivalPlan(target, explicitDistance);
          const autoLootHook = buildAutoLootHook(ctx, combat === "clear" && !noLoot);
          const res = await traverse(ctx, [target.position], {
            goalLabel: target.name,
            policy,
            arrivalDistance: Math.max(entityArrival, 2.5),
            ...(fallbackArrivalDistance !== undefined ? { fallbackArrivalDistance } : {}),
            allowWindowReach,
            gait,
            maxSteps,
            maxDropHeight,
            ...(target.isHostile ? { focusTargetGuid: target.guid } : {}),
            ...(autoLootHook ? { onCombatCleared: autoLootHook } : {}),
          });
          if (res.reached && res.reason === "arrived") {
            // Skip trailing `approach` when already within acceptable arrival range (e.g. across a shop counter).
            const afterSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
            const afterDist = afterSelf?.position
              ? worldDistance(afterSelf.position, target.position)
              : null;
            if (afterDist === null || afterDist > maxAcceptableArrival) {
              await runSteer(
                ctx,
                { kind: "approach", target: target.guid, arrivalDistance: entityArrival, gait },
                2_500,
                10_000,
              ).catch(() => {});
            }
          }
          await ctx.hud.clearMarkers();
          if (res.reached) {
            if (thenArg === "loot-own" && res.reason !== "teleported") {
              return await finalizeLootOwn(
                ctx,
                target.name,
                formatEntityTag(target.name, target.guid),
                res,
              );
            }
            let actionNote = "";
            let extraData: Record<string, unknown> = {};
            if (thenArg === "pickup") {
              const pickupRes = await pickupWorldEntity(ctx, target);
              actionNote = pickupRes.picked
                ? ` (picked up ${target.name})`
                : ` (pickup failed: ${pickupRes.error})`;
              extraData = pickupRes.picked
                ? { pickedUp: true }
                : { pickedUp: false, pickupError: pickupRes.error };
            } else if (thenArg === "loot") {
              const lootRes = await openAndLootWorldContainer(ctx, target.guid, target.name);
              if (!lootRes.opened) {
                actionNote = lootRes.locked
                  ? " (locked)"
                  : lootRes.error
                    ? ` (failed to open: ${lootRes.error})`
                    : " (failed to open)";
              } else {
                const pickedSummary =
                  lootRes.pickedNames.length > 0 ? `: ${lootRes.pickedNames.join(", ")}` : "";
                const rejectedSummary = formatLootRejectionSummary(lootRes);
                actionNote = ` (looted ${lootRes.itemsLooted} item(s)${pickedSummary}${rejectedSummary})`;
                extraData = {
                  itemsLooted: lootRes.itemsLooted,
                  ...(lootRes.rejectedCount > 0
                    ? {
                        rejectedCount: lootRes.rejectedCount,
                        rejectedReasons: lootRes.rejectedReasons,
                      }
                    : {}),
                  ...(lootRes.inventoryFull
                    ? { inventoryFull: true, remainingCount: lootRes.remainingCount }
                    : {}),
                  ...(lootRes.importantRejected?.length
                    ? { importantRejected: lootRes.importantRejected }
                    : {}),
                };
              }
            } else if (thenArg === "open" || thenArg === "use") {
              const useRes = await ctx.client
                .command(
                  { kind: "use-entity", guid: target.guid, unrestricted: false },
                  { until: "settled", timeoutMs: 6_000 },
                  ctx.signal,
                )
                .catch((err: unknown) => ({
                  error: err instanceof Error ? err.message : String(err),
                }));
              if ("error" in useRes) {
                actionNote = ` (failed to ${thenArg}: ${useRes.error})`;
              } else if (useRes.outcome?.kind === "busy") {
                if (
                  !useRes.outcome.succeeded ||
                  useRes.outcome.timedOut ||
                  useRes.outcome.openedContainer === false
                ) {
                  const detail =
                    useRes.outcome.error ??
                    (useRes.outcome.openedContainer === false
                      ? "container did not open"
                      : useRes.outcome.timedOut
                        ? "timed out"
                        : "failed");
                  actionNote = ` (failed to ${thenArg}: ${detail})`;
                } else {
                  actionNote = thenArg === "open" ? " (opened)" : " (used)";
                }
              }
            }
            ctx.hud.setProgress([
              `- [x] Reached **${target.name}**${thenArg ? ` (${thenArg})` : ""}${actionNote}`,
            ]);
            const outcome = formatTraverseOutcome(formatEntityTag(target.name, target.guid), res);
            const mergedData =
              Object.keys(extraData).length > 0 ? { ...outcome.data, ...extraData } : outcome.data;
            return {
              ...outcome,
              ...(actionNote ? { summary: `${outcome.summary}${actionNote}` } : {}),
              ...(mergedData ? { data: mergedData } : {}),
            };
          }
          return formatTraverseOutcome(
            res.reached ? formatEntityTag(target.name, target.guid) : target.name,
            res,
          );
        }

        const portalOpts: NavigateOptions = {
          gait,
          maxSteps,
          maxDropHeight,
          doorPolicy: doors,
          ...(keyGuid !== null ? { keyGuid } : {}),
        };

        // 3. Enter a specific nearby portal.
        if (portalArg) {
          const portal = await findNearbyPortal(ctx, portalArg);
          if (!portal) {
            ctx.escalate(`No nearby portal matching "${portalArg}".`);
            return { summary: `Portal "${portalArg}" not found` };
          }
          ctx.hud.setProgress([`- [ ] Entering **${portal.name}**...`]);
          const entered = await tryEnterPortal(ctx, portal, portalOpts);
          if (!entered.entered) return entered.failure;
          ctx.hud.setProgress([`- [x] Entered **${portal.name}** (${entered.where})`]);
          return { summary: `Entered ${portal.name} → ${entered.where}` };
        }

        // 4. Town-to-town travel via direct portal, tied Item Enchantment recall, or Town Network hop
        //    (including PVS wing sweep when already inside Town Network `0x0007` and the target wing
        //    isn't yet in PVS).
        let destPortal = await findNearbyPortal(ctx, toTown);
        if (!destPortal) {
          const curSelf = await ctx.client.getSelf(ctx.signal);
          const startedInTownNetwork =
            curSelf.position != null &&
            landblockBlock(curSelf.position.landblockId) === TOWN_NETWORK_BLOCK;
          let inTownNetwork = startedInTownNetwork;

          if (!inTownNetwork) {
            const ties = loadPortalTies(ctx.state);
            const usableKnownIds = hasAnyPortalTie(ties)
              ? new Set(
                  (
                    await ctx.client
                      .getSpells({ known: true, hasComponents: true }, ctx.signal)
                      .catch(() => [])
                  ).map((s) => s.id),
                )
              : new Set<number>();

            // Fast path: if a portal tie points straight at the target town, recall directly!
            const directRecall = await tryCastPortalRecall(
              ctx,
              curSelf,
              ties,
              toTown,
              usableKnownIds,
            );
            if (directRecall.recalled) {
              ctx.hud.setProgress([
                `- [x] Recalled to **${toTown}** (${directRecall.where ?? directRecall.label})`,
              ]);
              return {
                summary: `Recalled to ${toTown} (${directRecall.where}) via tied portal "${directRecall.label}".`,
              };
            }

            const tnPortal = await findNearbyPortal(ctx, "town network");
            if (!tnPortal) {
              // Fallback before escalating: recall to a tied Town Network anchor if available.
              const tnRecall = await tryCastPortalRecall(
                ctx,
                curSelf,
                ties,
                "town network",
                usableKnownIds,
              );
              if (
                tnRecall.recalled &&
                tnRecall.landblockId !== undefined &&
                landblockBlock(tnRecall.landblockId) === TOWN_NETWORK_BLOCK
              ) {
                inTownNetwork = true;
              } else {
                ctx.escalate(
                  `No direct portal to "${toTown}" and no nearby Portal to Town Network found.`,
                );
                return { summary: `No route to "${toTown}" from here` };
              }
            } else {
              ctx.hud.setProgress([
                `- [ ] Hop 1: Enter **${tnPortal.name}**`,
                `- [ ] Hop 2: Take **${toTown}** portal in Town Network`,
              ]);
              const hop1 = await tryEnterPortal(ctx, tnPortal, portalOpts);
              if (!hop1.entered) return hop1.failure;
              inTownNetwork = true;
            }
            // Newly entered Town Network cells replicate destination portals briefly after in-world.
            destPortal = await findNearbyPortal(ctx, toTown, 2_500);
          }

          if (!destPortal) {
            // Town Network's 4 wings (Aluvian/N, Gharu'ndim/W, Sho/E, Annex/S) are PVS-isolated:
            // sweep the wing tips with `seek-portal` so out-of-PVS town portals (e.g. Sanamar in
            // Annex wing) spawn and are entered automatically.
            const tnSelf = startedInTownNetwork ? curSelf : await ctx.client.getSelf(ctx.signal);
            const tnCells = await ctx.client
              .getWorldCells({ landblock: TOWN_NETWORK_BLOCK }, ctx.signal)
              .catch(() => null);
            const wingAnchors = tnCells
              ? selectTownNetworkWingAnchors(tnCells.cells, tnSelf.position)
              : [];
            if (wingAnchors.length > 0) {
              ctx.hud.setProgress([
                `- [ ] Sweeping Town Network wings for **${toTown}** portal...`,
              ]);
              const sweep = await traverse(ctx, wingAnchors, {
                goalLabel: `${toTown} portal in Town Network`,
                policy: {
                  combat: "rush",
                  doors: "open-only",
                  survival: "sprint",
                  holdOnEscalate: false,
                  watch: { kind: "seek-portal", query: toTown, enter: true },
                },
                arrivalDistance: 4.0,
                gait,
                maxSteps: 60,
              });
              await ctx.hud.clearMarkers();
              if (sweep.reached && sweep.reason === "entered-portal") {
                const arrivedSelf = await ctx.client.getSelf(ctx.signal);
                const where = arrivedSelf.outdoorCoords
                  ? formatOutdoorCoords(arrivedSelf.outdoorCoords)
                  : "destination";
                ctx.hud.setProgress([`- [x] Arrived in **${toTown}** (${where})`]);
                return {
                  summary: `Arrived in ${toTown} (${where}) via ${sweep.spottedEntity?.name ?? `${toTown} portal`}.`,
                };
              }
              destPortal = await findNearbyPortal(ctx, toTown);
            }
          }

          if (!destPortal) {
            ctx.escalate(`Searched Town Network wings, but found no portal matching "${toTown}".`);
            return { summary: `No portal matching "${toTown}" in Town Network` };
          }
        }

        ctx.hud.setProgress([
          `- [x] Located **${destPortal.name}**`,
          `- [ ] Navigating to **${destPortal.name}**...`,
        ]);
        const hop2 = await tryEnterPortal(ctx, destPortal, portalOpts);
        if (!hop2.entered) return hop2.failure;

        ctx.hud.setProgress([`- [x] Arrived at **${toTown}** (${hop2.where})`]);
        return { summary: `Arrived in ${toTown} (${hop2.where}) via ${destPortal.name}.` };
      } catch (err) {
        if (err instanceof PausedInterruptedError) {
          continue;
        }
        throw err;
      }
    }

    return { summary: "Travel cancelled." };
  },
});
