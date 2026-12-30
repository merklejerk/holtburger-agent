import type { LiveApiSchemas } from "../protocol/types.js";
import {
  engageCombat,
  hasSameFloorHostile,
  inferCombatStyle,
  OPEN_AIR_LOS_MAX_DZ,
  resolveRampHostileLos,
  SAME_FLOOR_MAX_DZ,
} from "./combat.js";
import { collectWalkableComponentToCell, executeJumpChain, type JumpGoal } from "./jump-nav.js";
import {
  DEFAULT_DOOR_POLICY,
  type DoorPolicy,
  enterPortal,
  type NavIncident,
  type NavigateOptions,
  type NavigateResult,
  type NavTiming,
  type NavWatchSpec,
  navigateToEntity,
  navigateToPosition,
} from "./nav.js";
import { offsetOutdoorPosition, resolveCellFloorPosition } from "./nav-primitives.js";
import {
  DEFAULT_SURVIVAL_CONFIG,
  formatOverwhelmedVerdict,
  loadSurvivalResources,
  runSurvivalReflex,
  SPRINT_SURVIVAL_CONFIG,
  type SurvivalConfig,
} from "./reflex.js";
import {
  distance3d,
  formatHexId,
  formatOutdoorCoords,
  isIndoorLandblock,
  landblockBlock,
  outdoorGlobalXY,
  TOWN_NETWORK_BLOCK,
  toUint32,
  worldDistance,
} from "./spatial.js";
import { ensureCombatMode, PausedInterruptedError, type TaskContext } from "./task-runtime.js";

/** Combat avoidance vs. engagement posture during traversal (`flee` never stops to fight). */
export type CombatPosture = "flee" | "rush" | "defensive" | "clear";

/** Survival reflex aggressiveness during traversal. */
export type SurvivalPosture = "sprint" | "balanced" | "safe";

/** Declarative proactive PVS watch policy attached to a traversal run. */
export type TraverseWatchPolicy =
  | {
      kind: "seek-entity";
      query: string;
      category?: string;
      maxDistance?: number;
      onSpot: "divert" | "stop" | "kill" | "interact";
    }
  | {
      kind: "seek-portal";
      query: string;
      maxDistance?: number;
      enter: boolean;
    };

/** Composite autonomous policy handed from the Brain to the Spine for traversal. */
export interface TraversalPolicy {
  combat: CombatPosture;
  doors: DoorPolicy;
  /** Optional carried key item GUID used to unlock locked doors along the route. */
  keyGuid?: number;
  survival: SurvivalPosture;
  watch?: TraverseWatchPolicy;
  /** Maximum inline combat interruptions before escalating to Brain (defaults: 2 rush, 6 defensive/clear). */
  maxCombatInterrupts?: number;
  /**
   * When true, blocking escalations enter a reflex-protected safe-hold loop (up to `holdTimeoutMs`)
   * instead of exiting immediately into unguarded `standby`.
   */
  holdOnEscalate?: boolean;
  /** Maximum duration in milliseconds to hold safely awaiting Brain override (default `60_000`). */
  holdTimeoutMs?: number;
  /**
   * When true, falls back to multi-hop `walkable-surfaces` + `jump-to` climbing when grounded
   * routing returns `no-path` (e.g., vertical jumping puzzles or elevated ledges).
   */
  allowJump?: boolean;
}

export const DEFAULT_TRAVERSAL_POLICY: TraversalPolicy = {
  combat: "rush",
  doors: DEFAULT_DOOR_POLICY,
  survival: "sprint",
};

/** Machine-readable escalation category so the Brain can react in one turn without guessing. */
export type EscalationCode =
  | "locked-door"
  | "lever-locked-door"
  | "portal-rejected"
  | "path-unreachable"
  | "pinned-by-hostiles"
  | "overwhelmed"
  | "target-not-found"
  | "unexpected-teleport"
  | "stuck";

/** Maximum vertical delta (m) for a nearby interactive POI to count as same-floor. */
export const SAME_FLOOR_POI_MAX_DZ = 2.5;

/** Structured diagnostic payload sent with `ctx.escalate(...)`. */
export interface EscalationPayload {
  code: EscalationCode;
  state: "holding" | "running" | "exited";
  engineReason?: string;
  position: { cellId: number; outdoorCoords?: string | null };
  remainingGoal: string;
  blockingDoorGuid?: number;
  blockingHostileGuids?: number[];
  nearbyPointsOfInterest?: Array<{
    guid: number;
    name: string;
    category: string;
    distance: number;
    cellId?: string;
    deltaZ?: number;
    sameFloor?: boolean;
  }>;
  incidents?: NavIncident[];
}

export interface TraverseOptions
  extends Pick<
    NavigateOptions,
    | "arrivalDistance"
    | "fallbackArrivalDistance"
    | "allowWindowReach"
    | "gait"
    | "maxSteps"
    | "stuckTimeoutMs"
    | "maxDropHeight"
    | "excludePortalGuid"
  > {
  /** Human-readable goal label for HUD & escalations. */
  goalLabel: string;
  /** Autonomous policy regulating combat, doors, survival, and PVS watches. */
  policy?: Partial<TraversalPolicy>;
  /**
   * Optional hook invoked right after inline combat clears >= 1 hostile, before steering resumes.
   * Useful for quests with post-kill spawns (e.g., respawned NPCs), boss-key looting, or door checks.
   */
  onCombatCleared?: (kills: number) => Promise<void>;
}

/** Aggregated phase timing across a `traverse` run (navigation + inline combat). */
export interface TraverseTiming extends NavTiming {
  combatMs: number;
}

export interface TraverseResult {
  reached: boolean;
  reason:
    | "arrived"
    | "teleported"
    | "spotted-target"
    | "killed-target"
    | "interacted-target"
    | "entered-portal"
    | "escalated";
  steps: number;
  kills: number;
  finalDistance: number | null;
  spottedEntity?: LiveApiSchemas["EntitySummary"];
  escalation?: EscalationPayload;
  incidents?: NavIncident[];
  timing?: TraverseTiming;
}

const UNREACHABLE_CLEAR_SUPPRESS_MS = 8_000;
const UNREACHABLE_CLEAR_ENTITY_TTL_MS = 15_000;

const SAFE_SURVIVAL_CONFIG: SurvivalConfig = {
  healThreshold: 0.68,
  manaThreshold: 0,
  staminaThreshold: 0.35,
  safeHealthForManaConversion: 0.8,
};

/** Map a high-level `SurvivalPosture` to concrete reflex thresholds. */
export function survivalConfigForPosture(posture: SurvivalPosture): SurvivalConfig {
  switch (posture) {
    case "sprint":
      return SPRINT_SURVIVAL_CONFIG;
    case "balanced":
      return DEFAULT_SURVIVAL_CONFIG;
    case "safe":
      return SAFE_SURVIVAL_CONFIG;
  }
}

function toNavWatch(watch: TraverseWatchPolicy | undefined): NavWatchSpec | undefined {
  if (!watch) return undefined;
  if (watch.kind === "seek-portal") {
    return {
      query: watch.query,
      category: "portal",
      ...(watch.maxDistance !== undefined ? { maxDistance: watch.maxDistance } : {}),
    };
  }
  return {
    query: watch.query,
    ...(watch.category !== undefined ? { category: watch.category } : {}),
    ...(watch.maxDistance !== undefined ? { maxDistance: watch.maxDistance } : {}),
  };
}

/**
 * Format and rank nearby world POIs with cell/vertical cues so agents never mistake a
 * ceiling/upper-floor door for a reachable same-floor interaction target.
 */
export function formatNearbyPois(
  entities: readonly LiveApiSchemas["EntitySummary"][],
  selfPos?: LiveApiSchemas["WorldPosition"] | null,
): NonNullable<EscalationPayload["nearbyPointsOfInterest"]> {
  const formatted = entities.map((e) => {
    const distance = Number((e.distanceToSelf ?? 0).toFixed(1));
    const hasCoords = Boolean(selfPos && e.position);
    const deltaZ =
      hasCoords && selfPos && e.position
        ? Number((e.position.coords.z - selfPos.coords.z).toFixed(2))
        : undefined;
    const sameFloor = deltaZ !== undefined ? Math.abs(deltaZ) <= SAME_FLOOR_POI_MAX_DZ : undefined;
    const cellId = e.position ? formatHexId(e.position.landblockId) : undefined;
    return {
      guid: e.guid,
      name: e.name,
      category: e.category,
      distance,
      ...(cellId !== undefined ? { cellId } : {}),
      ...(deltaZ !== undefined ? { deltaZ } : {}),
      ...(sameFloor !== undefined ? { sameFloor } : {}),
    };
  });
  formatted.sort((a, b) => {
    const aRank = a.sameFloor === false ? 1 : 0;
    const bRank = b.sameFloor === false ? 1 : 0;
    if (aRank !== bRank) return aRank - bRank;
    return a.distance - b.distance;
  });
  return formatted.slice(0, 8);
}

/** Collect a compact snapshot of nearby world points of interest for one-turn Brain diagnosis. */
async function collectNearbyPois(
  ctx: TaskContext,
  selfGuid: number,
  selfPos?: LiveApiSchemas["WorldPosition"] | null,
): Promise<NonNullable<EscalationPayload["nearbyPointsOfInterest"]>> {
  const [entities, widePortals] = await Promise.all([
    ctx.client
      .getEntities({ maxDistance: 25, limit: 32, worldOnly: true }, ctx.signal)
      .catch(() => [] as LiveApiSchemas["EntitySummary"][]),
    // Include wider-range portals (up to 90m) so walled fort/compound entrances surface on goal-unreachable.
    ctx.client
      .getEntities({ category: "portal", maxDistance: 90, limit: 6, worldOnly: true }, ctx.signal)
      .catch(() => [] as LiveApiSchemas["EntitySummary"][]),
  ]);
  const seen = new Set<number>();
  const combined: LiveApiSchemas["EntitySummary"][] = [];
  for (const e of [...entities, ...widePortals]) {
    if (e.guid === selfGuid || e.isDead || seen.has(e.guid)) continue;
    if (
      e.category === "door" ||
      e.category === "portal" ||
      e.category === "npc" ||
      e.category === "chest" ||
      /lever|switch|button|gate/i.test(e.name)
    ) {
      seen.add(e.guid);
      combined.push(e);
    }
  }
  return formatNearbyPois(combined, selfPos);
}

/**
 * Emit a structured escalation to the Brain inbox and optionally hold safely (running survival
 * reflexes) until the Brain issues a replacement task (`./bot run`) or stops the worker.
 */
export async function escalateWithPayload(
  ctx: TaskContext,
  reason: string,
  payload: EscalationPayload,
  survivalConfig: SurvivalConfig,
  holdTimeoutMs = 60_000,
): Promise<void> {
  ctx.escalate(reason, payload as unknown as Record<string, unknown>);
  if (payload.state !== "holding") {
    return;
  }

  ctx.hud.setProgress([
    `- [!] Escalated (**${payload.code}**) — holding safely for Brain...`,
    `Goal: ${payload.remainingGoal}`,
  ]);

  const resources = await loadSurvivalResources(ctx).catch(() => null);
  const deadline = Date.now() + holdTimeoutMs;
  while (Date.now() < deadline && !ctx.signal.aborted) {
    try {
      await ctx.checkpoint();
      if (resources) {
        const self = await ctx.client.getSelf(ctx.signal).catch(() => null);
        if (self) {
          await runSurvivalReflex(ctx, self, resources, survivalConfig).catch(() => {});
        }
      }
      await ctx.sleep(1_000);
    } catch (err) {
      if (err instanceof PausedInterruptedError) {
        continue;
      }
      break;
    }
  }
}

function escalationCodeForReason(reason: string): EscalationCode {
  switch (reason) {
    case "locked-door":
      return "locked-door";
    case "lever-locked-door":
      return "lever-locked-door";
    case "portal-rejected":
      return "portal-rejected";
    case "no-path":
      return "path-unreachable";
    case "blocked-by-hostiles":
      return "pinned-by-hostiles";
    case "overwhelmed":
      return "overwhelmed";
    case "teleported":
    case "unexpected-teleport":
      return "unexpected-teleport";
    case "missing-target":
      return "target-not-found";
    default:
      return "stuck";
  }
}

function escalationCodeForNav(nav: NavigateResult): EscalationCode {
  return escalationCodeForReason(nav.reason);
}

interface WatchFailure {
  code: EscalationCode;
  engineReason?: string;
}

type WatchResolution = Omit<TraverseResult, "steps" | "kills" | "incidents"> & {
  addedKills: number;
  addedSteps: number;
  failure?: WatchFailure;
};

async function resolveSpottedWatch(
  ctx: TaskContext,
  entity: LiveApiSchemas["EntitySummary"],
  watch: TraverseWatchPolicy,
  policy: TraversalPolicy,
  survivalConfig: SurvivalConfig,
  navOpts: NavigateOptions,
): Promise<WatchResolution> {
  const outcome = (
    reached: boolean,
    reason: TraverseResult["reason"],
    opts?: {
      finalDistance?: number | null;
      addedKills?: number;
      addedSteps?: number;
      failure?: WatchFailure;
    },
  ): WatchResolution => ({
    reached,
    reason,
    finalDistance: opts?.finalDistance ?? entity.distanceToSelf ?? null,
    spottedEntity: entity,
    addedKills: opts?.addedKills ?? 0,
    addedSteps: opts?.addedSteps ?? 0,
    ...(opts?.failure ? { failure: opts.failure } : {}),
  });

  if (watch.kind === "seek-portal") {
    if (!watch.enter) return outcome(true, "spotted-target");
    ctx.hud.setProgress([`- [ ] Spotted portal **${entity.name}** — entering...`]);
    const entered = await enterPortal(ctx, entity.guid, {
      ...navOpts,
      doorPolicy: policy.doors,
      ...(policy.keyGuid !== undefined ? { keyGuid: policy.keyGuid } : {}),
      survivalConfig,
    });
    return outcome(entered.entered, entered.entered ? "entered-portal" : "escalated", {
      finalDistance: entered.entered ? 0 : (entity.distanceToSelf ?? null),
      addedSteps: 1,
      ...(!entered.entered
        ? {
            failure: {
              code: escalationCodeForReason(entered.reason),
              ...(entered.detail ? { engineReason: entered.detail } : {}),
            },
          }
        : {}),
    });
  }

  if (watch.onSpot === "stop") {
    return outcome(true, "spotted-target");
  }

  if (watch.onSpot === "divert") {
    ctx.hud.setProgress([`- [ ] Spotted **${entity.name}** — diverting...`]);
    const div = await navigateToEntity(ctx, entity.guid, {
      ...navOpts,
      doorPolicy: policy.doors,
      ...(policy.keyGuid !== undefined ? { keyGuid: policy.keyGuid } : {}),
      survivalConfig,
    });
    return outcome(div.reached, div.reached ? "spotted-target" : "escalated", {
      finalDistance: div.finalDistance,
      addedSteps: div.steps,
      ...(!div.reached ? { failure: { code: escalationCodeForNav(div) } } : {}),
    });
  }

  if (watch.onSpot === "interact") {
    ctx.hud.setProgress([`- [ ] Spotted **${entity.name}** — approaching to use...`]);
    const div = await navigateToEntity(ctx, entity.guid, {
      ...navOpts,
      arrivalDistance: 2.5,
      doorPolicy: policy.doors,
      ...(policy.keyGuid !== undefined ? { keyGuid: policy.keyGuid } : {}),
      survivalConfig,
    });
    if (!div.reached) {
      return outcome(false, "escalated", {
        finalDistance: div.finalDistance,
        addedSteps: div.steps,
        failure: { code: escalationCodeForNav(div) },
      });
    }
    const self = await ctx.client.getSelf(ctx.signal);
    await ensureCombatMode(ctx, self.combatMode, "peace", 3_000);
    await ctx.client.command(
      { kind: "use-entity", guid: entity.guid, unrestricted: false },
      { until: "settled", timeoutMs: 6_000 },
      ctx.signal,
    );
    return outcome(true, "interacted-target", {
      finalDistance: div.finalDistance,
      addedSteps: div.steps,
    });
  }

  // `watch.onSpot === "kill"`
  ctx.hud.setProgress([`- [ ] Spotted **${entity.name}** — engaging target...`]);
  let addedSteps = 0;
  if ((entity.distanceToSelf ?? 999) > 22) {
    const approach = await navigateToEntity(ctx, entity.guid, {
      ...navOpts,
      arrivalDistance: 18,
      doorPolicy: policy.doors,
      ...(policy.keyGuid !== undefined ? { keyGuid: policy.keyGuid } : {}),
      survivalConfig,
    });
    addedSteps += approach.steps;
  }
  const combat = await engageCombat(ctx, {
    targetGuid: entity.guid,
    singleOnly: true,
    maxRange: 35,
    survivalConfig,
    hudPrefix: `Target: ${entity.name}`,
  });
  return outcome(combat.kills > 0, combat.kills > 0 ? "killed-target" : "escalated", {
    addedKills: combat.kills,
    addedSteps,
    ...(combat.kills === 0 ? { failure: { code: "target-not-found" } } : {}),
  });
}

/** Collect live world context, emit a structured escalation, and hold safely when policy dictates. */
async function buildAndEmitEscalation(
  ctx: TaskContext,
  nav: NavigateResult,
  options: TraverseOptions,
  policy: TraversalPolicy,
  survivalConfig: SurvivalConfig,
  totalSteps: number,
  allIncidents: NavIncident[],
  remainingDests: readonly LiveApiSchemas["WorldPosition"][],
  watchFailure?: WatchFailure,
): Promise<EscalationPayload> {
  const self = await ctx.client.getSelf(ctx.signal).catch(() => null);
  const cellId = self?.position ? toUint32(self.position.landblockId) : 0;
  const outdoorCoords = self?.outdoorCoords ? formatOutdoorCoords(self.outdoorCoords) : null;
  const indoor = self?.position ? isIndoorLandblock(self.position.landblockId) : false;
  const pois = self ? await collectNearbyPois(ctx, self.guid, self.position) : [];
  const shouldHold = policy.holdOnEscalate ?? indoor;

  const failingDest = remainingDests[0];
  const effectiveGoalLabel =
    failingDest && remainingDests.length > 1
      ? `${isIndoorLandblock(failingDest.landblockId) ? "indoor cell" : "waypoint"} ${formatHexId(failingDest.landblockId)} (en route to ${options.goalLabel})`
      : options.goalLabel;

  const engineReason = watchFailure?.engineReason ?? nav.engineFailureReason;
  const payload: EscalationPayload = {
    code: watchFailure?.code ?? escalationCodeForNav(nav),
    state: shouldHold ? "holding" : "exited",
    ...(engineReason ? { engineReason } : {}),
    position: { cellId, outdoorCoords },
    remainingGoal: effectiveGoalLabel,
    ...(nav.blockingDoorGuid !== undefined ? { blockingDoorGuid: nav.blockingDoorGuid } : {}),
    ...(nav.blockingGuids?.length ? { blockingHostileGuids: nav.blockingGuids } : {}),
    ...(pois.length > 0 ? { nearbyPointsOfInterest: pois } : {}),
    ...(allIncidents.length > 0 ? { incidents: allIncidents } : {}),
  };

  const engineSuffix = engineReason ? `:${engineReason}` : "";
  const doorSuffix =
    nav.blockingDoorGuid !== undefined ? ` [door: ${formatHexId(nav.blockingDoorGuid)}]` : "";
  const hostilesSuffix = nav.blockingGuids?.length
    ? ` [hostiles: ${nav.blockingGuids.map(formatHexId).join(", ")}]`
    : "";
  const overwhelmedSuffix = nav.overwhelmedVerdict
    ? ` [${formatOverwhelmedVerdict(nav.overwhelmedVerdict)}]`
    : "";
  const reasonText = `Failed to reach ${effectiveGoalLabel} (${payload.code}${engineSuffix} after ${totalSteps} legs).${doorSuffix}${hostilesSuffix}${overwhelmedSuffix}`;

  await escalateWithPayload(
    ctx,
    reasonText,
    payload,
    survivalConfig,
    policy.holdTimeoutMs ?? 60_000,
  );
  return payload;
}

const HOSTILE_STANCE_SCAN_RADIUS_M = 30;
/** Known safe indoor hub landblocks (Town Network 0x0007) where peace mode is fine without scanning hostiles. */
const SAFE_INDOOR_HUB_BLOCKS = new Set<number>([TOWN_NETWORK_BLOCK]);

/**
 * Raise active combat stance when traversing or fleeing in a dungeon or near living hostiles so we
 * never eat Peace Mode's defense penalty while moving past monsters. Even unarmed, `melee` stance
 * grants full Melee Defense.
 */
async function ensureHostileCombatStance(
  ctx: TaskContext,
  knownSelf?: LiveApiSchemas["SelfView"] | null,
  force = false,
): Promise<void> {
  const self = knownSelf ?? (await ctx.client.getSelf(ctx.signal).catch(() => null));
  if (self?.combatMode !== "peace") return;

  const indoor = self.position ? isIndoorLandblock(self.position.landblockId) : false;
  const inDungeon =
    indoor &&
    self.position != null &&
    !SAFE_INDOOR_HUB_BLOCKS.has(landblockBlock(self.position.landblockId));

  let threatened = force || inDungeon;
  if (!threatened) {
    const monsters = await ctx.client
      .getEntities(
        {
          category: "monster",
          maxDistance: HOSTILE_STANCE_SCAN_RADIUS_M,
          limit: 12,
          worldOnly: true,
        },
        ctx.signal,
      )
      .catch(() => [] as LiveApiSchemas["EntitySummary"][]);
    threatened = indoor
      ? hasSameFloorHostile(monsters, self.position?.coords.z ?? 0)
      : monsters.some((m) => m.isHostile && !m.isDead);
  }
  if (!threatened) return;

  const equipment = await ctx.client.getEquipment(ctx.signal).catch(() => ({ items: [] }));
  const style = inferCombatStyle(self, equipment);
  await ensureCombatMode(ctx, self.combatMode, style, 2_000).catch(() => {});
}

function formatCombatStallReason(stallGuid: number | null, lastAttackError?: string): string {
  const parts = ["combat-stalled"];
  if (lastAttackError) parts.push(lastAttackError);
  if (stallGuid !== null) parts.push(formatHexId(stallGuid));
  return parts.join(":");
}

/**
 * Policy-driven autonomous traversal coordinator.
 * Composes streaming navigation (`nav.ts`), inline combat (`combat.ts`), door handling,
 * PVS target watching, and structured Brain escalation with optional safe-hold.
 */
export async function traverse(
  ctx: TaskContext,
  destinations: readonly LiveApiSchemas["WorldPosition"][],
  options: TraverseOptions,
): Promise<TraverseResult> {
  if (destinations.length === 0) {
    return { reached: true, reason: "arrived", steps: 0, kills: 0, finalDistance: 0 };
  }

  const policy: TraversalPolicy = {
    ...DEFAULT_TRAVERSAL_POLICY,
    ...options.policy,
  };
  const survivalConfig = survivalConfigForPosture(policy.survival);
  const maxCombatInterrupts =
    policy.maxCombatInterrupts ?? (policy.combat === "flee" ? 0 : policy.combat === "rush" ? 2 : 6);
  const navWatch = toNavWatch(policy.watch);

  const startedAt = Date.now();
  let remainingDests = [...destinations];
  let totalSteps = 0;
  let totalKills = 0;
  let combatInterrupts = 0;
  let jumpAttempts = 0;
  let clearWatchSuppressUntil = 0;
  const unreachableClearGuids = new Map<number, number>();
  const stalledTargetCounts = new Map<number, number>();
  let consecutiveStalls = 0;
  const allIncidents: NavIncident[] = [];
  const timingAccum = { steerMs: 0, planMs: 0, doorMs: 0, combatMs: 0, replans: 0, hotSwaps: 0 };
  const snapshotTiming = (): TraverseTiming => ({
    totalMs: Math.max(0, Date.now() - startedAt),
    ...timingAccum,
  });
  const activeExcludedClearGuids = (now: number): Set<number> | undefined => {
    let excluded: Set<number> | undefined;
    for (const [guid, until] of unreachableClearGuids) {
      if (until <= now) {
        unreachableClearGuids.delete(guid);
      } else {
        if (!excluded) excluded = new Set<number>();
        excluded.add(guid);
      }
    }
    return excluded;
  };
  const fleeBeforeEscalate = async (): Promise<void> => {
    await fleeToSafety(ctx, { maxHops: 2, recoverVitals: false, survivalConfig }).catch((err) => {
      if (err instanceof PausedInterruptedError || ctx.signal.aborted) throw err;
    });
  };
  const escalateAndReturn = async (
    nav: NavigateResult,
    watchFailureOverride?: WatchFailure,
  ): Promise<TraverseResult> => {
    const payload = await buildAndEmitEscalation(
      ctx,
      nav,
      options,
      policy,
      survivalConfig,
      totalSteps,
      allIncidents,
      remainingDests,
      watchFailureOverride,
    );
    return {
      reached: false,
      reason: "escalated",
      steps: totalSteps,
      kills: totalKills,
      finalDistance: nav.finalDistance,
      escalation: payload,
      ...(allIncidents.length > 0 ? { incidents: allIncidents } : {}),
      timing: snapshotTiming(),
    };
  };
  const handleCombatStall = async (
    cleared: Awaited<ReturnType<typeof engageCombat>>,
    fallbackGuid: number | null,
    nav: NavigateResult,
    forceEscalate = false,
  ): Promise<TraverseResult | null> => {
    const stallGuid = cleared.stallDetails?.targetGuid ?? fallbackGuid;
    const stallCount = stallGuid !== null ? (stalledTargetCounts.get(stallGuid) ?? 0) + 1 : 1;
    if (stallGuid !== null) {
      stalledTargetCounts.set(stallGuid, stallCount);
      unreachableClearGuids.set(stallGuid, Date.now() + UNREACHABLE_CLEAR_ENTITY_TTL_MS);
    }
    if (fallbackGuid !== null) {
      unreachableClearGuids.set(fallbackGuid, Date.now() + UNREACHABLE_CLEAR_ENTITY_TTL_MS);
    }
    consecutiveStalls++;
    clearWatchSuppressUntil = Date.now() + UNREACHABLE_CLEAR_SUPPRESS_MS;
    const shouldEscalate = forceEscalate || stallCount >= 2 || consecutiveStalls >= 2;
    const stallLabel = stallGuid !== null ? formatHexId(stallGuid) : "unknown";
    const errSuffix = cleared.stallDetails?.lastAttackError
      ? ` (${cleared.stallDetails.lastAttackError})`
      : "";
    ctx.beat?.(
      "nav",
      `Route clear stalled on ${stallLabel}${errSuffix} (attempt #${stallCount}, consecutive #${consecutiveStalls}) — ${shouldEscalate ? "escalating" : "suppressing re-engage"}`,
      {
        targetGuid: stallGuid,
        stallCount,
        consecutiveStalls,
        stallDetails: cleared.stallDetails ?? null,
      },
    );
    if (!shouldEscalate) {
      return null;
    }
    return await escalateAndReturn(nav, {
      code: "stuck",
      engineReason: formatCombatStallReason(stallGuid, cleared.stallDetails?.lastAttackError),
    });
  };
  const addNavTiming = (t?: NavTiming) => {
    if (!t) return;
    timingAccum.steerMs += t.steerMs;
    timingAccum.planMs += t.planMs;
    timingAccum.doorMs += t.doorMs;
    timingAccum.replans += t.replans;
    timingAccum.hotSwaps += t.hotSwaps;
  };
  const baseNavOpts: NavigateOptions = {
    ...(options.arrivalDistance !== undefined ? { arrivalDistance: options.arrivalDistance } : {}),
    ...(options.fallbackArrivalDistance !== undefined
      ? { fallbackArrivalDistance: options.fallbackArrivalDistance }
      : {}),
    ...(options.allowWindowReach !== undefined
      ? { allowWindowReach: options.allowWindowReach }
      : {}),
    ...(options.gait !== undefined ? { gait: options.gait } : {}),
    ...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
    ...(options.stuckTimeoutMs !== undefined ? { stuckTimeoutMs: options.stuckTimeoutMs } : {}),
    ...(options.maxDropHeight !== undefined ? { maxDropHeight: options.maxDropHeight } : {}),
    ...(options.excludePortalGuid !== undefined
      ? { excludePortalGuid: options.excludePortalGuid }
      : {}),
    ...(policy.combat === "flee" ? { ignoreHostileBlockers: true } : {}),
  };

  while (!ctx.signal.aborted && remainingDests.length > 0) {
    await ctx.checkpoint();
    await ensureHostileCombatStance(ctx);

    // Under `clear`, proactively clear nearby same-floor hostiles before advancing.
    // Under `defensive`, peel active same-floor attackers (`isTargetingSelf`) instead of
    // silently dragging a multi-mob dungeon train into dead-end rooms.
    if (policy.combat === "clear" || policy.combat === "defensive") {
      const self = await ctx.client.getSelf(ctx.signal);
      const monsters = await ctx.client
        .getEntities(
          {
            category: "monster",
            maxDistance: policy.combat === "clear" ? 16 : 12,
            limit: 20,
            includeFacts: true,
            worldOnly: true,
          },
          ctx.signal,
        )
        .catch(() => [] as LiveApiSchemas["EntitySummary"][]);
      const now = Date.now();
      const excludeGuids = activeExcludedClearGuids(now);
      const candidates = (
        policy.combat === "clear"
          ? monsters
          : monsters.filter((m) => m.isTargetingSelf && !m.isDead && m.isHostile)
      ).filter((m) => !excludeGuids?.has(m.guid));
      if (hasSameFloorHostile(candidates, self.position?.coords.z ?? 0)) {
        const combatStart = Date.now();
        const cleared = await engageCombat(ctx, {
          defensiveOnly: policy.combat === "defensive",
          maxRange: 18,
          maxKills: policy.combat === "clear" ? 6 : 3,
          maxDurationMs: policy.combat === "clear" ? 30_000 : 20_000,
          ...(excludeGuids ? { excludeGuids } : {}),
          survivalConfig,
          hudPrefix:
            policy.combat === "clear"
              ? `Clearing route (${options.goalLabel})`
              : `Peeling attackers (${options.goalLabel})`,
        });
        timingAccum.combatMs += Date.now() - combatStart;
        totalKills += cleared.kills;
        if (cleared.kills > 0) {
          consecutiveStalls = 0;
          if (cleared.lastTargetGuid !== null) {
            unreachableClearGuids.delete(cleared.lastTargetGuid);
            stalledTargetCounts.delete(cleared.lastTargetGuid);
          }
          if (options.onCombatCleared) {
            await options.onCombatCleared(cleared.kills);
          }
        }
        if (cleared.reason === "stalled" && cleared.kills === 0) {
          const escalated = await handleCombatStall(cleared, null, {
            reached: false,
            reason: "stuck",
            steps: totalSteps,
            completedDestinations: 0,
            finalDistance: null,
          });
          if (escalated) {
            return escalated;
          }
        }
        if (cleared.reason === "flee-needed") {
          await fleeBeforeEscalate();
          return await escalateAndReturn({
            reached: false,
            reason: "overwhelmed",
            steps: totalSteps,
            completedDestinations: 0,
            finalDistance: null,
          });
        }
        if (cleared.kills > 0) {
          await restToRecoverVitals(ctx, {
            safeRadiusM: 22,
            targetHpFrac: 0.85,
            targetStamFrac: 0.75,
            maxWaitMs: 12_000,
          });
        }
      }
    }

    ctx.hud.setProgress([
      `- [ ] Traversing to **${options.goalLabel}** [combat:${policy.combat} | doors:${policy.doors}]`,
    ]);

    const clearRoomWatch: NavWatchSpec | undefined =
      !navWatch && policy.combat === "clear" && Date.now() >= clearWatchSuppressUntil
        ? { query: "*", category: "monster", maxDistance: 18, maxDeltaZ: SAME_FLOOR_MAX_DZ }
        : undefined;
    const effectiveWatch = navWatch ?? clearRoomWatch;

    const primaryDest = remainingDests[0] as LiveApiSchemas["WorldPosition"];
    const nav = await navigateToPosition(ctx, primaryDest, {
      ...baseNavOpts,
      ...(remainingDests.length > 1 && policy.combat !== "clear"
        ? { nextDestinations: remainingDests.slice(1) }
        : {}),
      doorPolicy: policy.doors,
      ...(policy.keyGuid !== undefined ? { keyGuid: policy.keyGuid } : {}),
      survivalConfig,
      ...(effectiveWatch ? { watch: effectiveWatch } : {}),
    });
    totalSteps += nav.steps;
    addNavTiming(nav.timing);
    if (nav.completedDestinations > 0) {
      remainingDests = remainingDests.slice(nav.completedDestinations);
    }
    if (nav.incidents?.length) {
      allIncidents.push(...nav.incidents);
    }

    let watchFailure: WatchFailure | undefined;
    if (nav.reason === "spotted-target" && nav.spottedEntity && clearRoomWatch && !policy.watch) {
      const spottedGuid = nav.spottedEntity.guid;
      const skipUntil = unreachableClearGuids.get(spottedGuid) ?? 0;
      if (Date.now() < skipUntil) {
        clearWatchSuppressUntil = Date.now() + UNREACHABLE_CLEAR_SUPPRESS_MS;
        continue;
      }
      // Under `clear` posture, spotting a hostile mid-route engages it inline and then resumes advancing!
      const excludeGuids = activeExcludedClearGuids(Date.now());
      const combatStart = Date.now();
      const cleared = await engageCombat(ctx, {
        maxRange: 24,
        maxKills: 10,
        ...(excludeGuids ? { excludeGuids } : {}),
        survivalConfig,
        hudPrefix: `Clearing route (${options.goalLabel})`,
      });
      timingAccum.combatMs += Date.now() - combatStart;
      totalKills += cleared.kills;
      if (cleared.kills > 0) {
        consecutiveStalls = 0;
        unreachableClearGuids.delete(spottedGuid);
        stalledTargetCounts.delete(spottedGuid);
        if (options.onCombatCleared) {
          await options.onCombatCleared(cleared.kills);
        }
        continue;
      }
      if (cleared.reason === "flee-needed") {
        await fleeBeforeEscalate();
        return await escalateAndReturn({
          ...nav,
          reached: false,
          reason: "overwhelmed",
        });
      }
      if (cleared.reason === "stalled") {
        const escalated = await handleCombatStall(cleared, spottedGuid, nav);
        if (escalated) {
          return escalated;
        }
        continue;
      }
      // Spotted mob had no LoS / sat behind a locked door — back off clear-watch & this target so we keep advancing.
      unreachableClearGuids.set(spottedGuid, Date.now() + UNREACHABLE_CLEAR_ENTITY_TTL_MS);
      clearWatchSuppressUntil = Date.now() + UNREACHABLE_CLEAR_SUPPRESS_MS;
      continue;
    }
    if (nav.reason === "spotted-target" && nav.spottedEntity && policy.watch) {
      const resolved = await resolveSpottedWatch(
        ctx,
        nav.spottedEntity,
        policy.watch,
        policy,
        survivalConfig,
        baseNavOpts,
      );
      totalKills += resolved.addedKills;
      totalSteps += resolved.addedSteps;
      if (resolved.reached) {
        return {
          reached: true,
          reason: resolved.reason,
          steps: totalSteps,
          kills: totalKills,
          finalDistance: resolved.finalDistance,
          ...(resolved.spottedEntity ? { spottedEntity: resolved.spottedEntity } : {}),
          ...(allIncidents.length > 0 ? { incidents: allIncidents } : {}),
          timing: snapshotTiming(),
        };
      }
      watchFailure = resolved.failure;
    } else if (nav.reached) {
      if (remainingDests.length > 0 && nav.reason !== "teleported") {
        continue;
      }
      // Never silently drop out of `travel` into unguarded standby with active attackers dogpiling in melee.
      if (nav.reason !== "teleported" && policy.combat !== "flee") {
        const arriveSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
        const arriveMonsters = arriveSelf?.position
          ? await ctx.client
              .getEntities(
                {
                  category: "monster",
                  maxDistance: 10,
                  limit: 20,
                  includeFacts: true,
                  worldOnly: true,
                },
                ctx.signal,
              )
              .catch(() => [] as LiveApiSchemas["EntitySummary"][])
          : [];
        const activeAttackers = arriveSelf?.position
          ? arriveMonsters.filter(
              (m) =>
                !m.isDead &&
                m.isHostile &&
                (m.isTargetingSelf || (m.distanceToSelf ?? Number.POSITIVE_INFINITY) <= 6) &&
                hasSameFloorHostile([m], arriveSelf.position?.coords.z ?? 0),
            )
          : [];
        if (activeAttackers.length >= 4) {
          await fleeBeforeEscalate();
          return await escalateAndReturn({
            ...nav,
            reached: false,
            reason: "overwhelmed",
            blockingGuids: activeAttackers.map((m) => toUint32(m.guid)),
          });
        }
      }
      return {
        reached: true,
        reason: nav.reason === "teleported" ? "teleported" : "arrived",
        steps: totalSteps,
        kills: totalKills,
        finalDistance: nav.finalDistance,
        ...(allIncidents.length > 0 ? { incidents: allIncidents } : {}),
        timing: snapshotTiming(),
      };
    }

    // Rapid HP burst or stamina collapse under fire -> break away to safety first so we don't
    // freeze in standby surrounded by mobs while the Brain decides whether to peel or retreat.
    if (nav.reason === "overwhelmed" && policy.combat !== "flee") {
      await fleeBeforeEscalate();
    }

    // Inline autonomous resolution of `blocked-by-hostiles` under policy budget (`flee` never stops to fight).
    if (
      policy.combat !== "flee" &&
      nav.reason === "blocked-by-hostiles" &&
      combatInterrupts < maxCombatInterrupts
    ) {
      combatInterrupts++;
      const blockerGuid = nav.blockingGuids?.[0] ?? null;
      const excludeGuids = activeExcludedClearGuids(Date.now());
      const combatStart = Date.now();
      const combat =
        policy.combat === "rush"
          ? await engageCombat(ctx, {
              targetGuid: blockerGuid,
              singleOnly: true,
              defensiveOnly: blockerGuid === null,
              maxKills: 1,
              maxDurationMs: 15_000,
              maxRange: 12,
              disableSummon: true,
              survivalConfig,
              hudPrefix: "Rush blocker clear",
            })
          : await engageCombat(ctx, {
              defensiveOnly: policy.combat === "defensive",
              maxKills: policy.combat === "defensive" ? 3 : 8,
              maxDurationMs: 30_000,
              maxRange: 18,
              ...(excludeGuids ? { excludeGuids } : {}),
              survivalConfig,
              hudPrefix: "Clearing hostiles",
            });
      timingAccum.combatMs += Date.now() - combatStart;
      totalKills += combat.kills;
      if (combat.kills > 0) {
        consecutiveStalls = 0;
        if (blockerGuid !== null) {
          unreachableClearGuids.delete(blockerGuid);
          stalledTargetCounts.delete(blockerGuid);
        }
        if (options.onCombatCleared) {
          await options.onCombatCleared(combat.kills);
        }
        // Blocker cleared — resume monotonically from the remaining destinations!
        continue;
      }
      if (combat.reason === "flee-needed") {
        await fleeBeforeEscalate();
        return await escalateAndReturn({
          ...nav,
          reached: false,
          reason: "overwhelmed",
        });
      }
      if (combat.reason === "stalled") {
        const escalated = await handleCombatStall(combat, blockerGuid, nav, true);
        if (escalated) {
          return escalated;
        }
      }
    }

    // Optional multi-hop vertical/gap jump climb when grounded routing has no walkable path.
    if (nav.reason === "no-path" && policy.allowJump === true && jumpAttempts < 2) {
      jumpAttempts++;
      const indoorGoal = isIndoorLandblock(primaryDest.landblockId);
      const [topology, selfNow] = await Promise.all([
        indoorGoal
          ? ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null)
          : Promise.resolve(null),
        ctx.client.getSelf(ctx.signal).catch(() => null),
      ]);
      const cellComponent =
        indoorGoal && topology
          ? collectWalkableComponentToCell(topology.cells, primaryDest.landblockId)
          : null;
      const selfCellId = selfNow?.position ? toUint32(selfNow.position.landblockId) : null;
      const trappedInGoalComponent =
        selfCellId !== null && (cellComponent?.has(selfCellId) ?? false);
      const jumpGoal: JumpGoal =
        cellComponent !== null
          ? {
              kind: "cells",
              cellIds: cellComponent,
              targetPos: primaryDest,
              ...(trappedInGoalComponent ? { escapeFromCellId: selfCellId } : {}),
            }
          : {
              kind: "position",
              position: primaryDest,
              radius: Math.max(4.0, options.arrivalDistance ?? 2.0),
            };
      const climb = await executeJumpChain(ctx, jumpGoal, {
        topology,
        survivalConfig,
        goalLabel: options.goalLabel,
        doorPolicy: policy.doors,
        ...(policy.keyGuid !== undefined ? { keyGuid: policy.keyGuid } : {}),
      });
      totalSteps += climb.hopsExecuted;
      if (climb.reached) {
        continue;
      }
    }

    // Outside policy or policy budget exhausted -> emit structured escalation (+ optional safe-hold).
    return await escalateAndReturn(nav, watchFailure);
  }

  return {
    reached: false,
    reason: "escalated",
    steps: totalSteps,
    kills: totalKills,
    finalDistance: null,
    ...(allIncidents.length > 0 ? { incidents: allIncidents } : {}),
    timing: snapshotTiming(),
  };
}

/** Options for `fleeToSafety`. */
export interface FleeOptions {
  /** Maximum escape sprint hops before reporting status (default `3`). */
  maxHops?: number;
  /** Outdoor hop distance in meters per escape leg (default `85`). */
  hopDistanceM?: number;
  /** Radius in meters that must be clear of living same-floor hostiles to count as safe (default `30`). */
  safeRadiusM?: number;
  /** Rest briefly in safety until HP >= 80% and Stamina >= 50% (default `true`). */
  recoverVitals?: boolean;
  /** Survival reflex config used while fleeing (defaults to `SPRINT_SURVIVAL_CONFIG`). */
  survivalConfig?: SurvivalConfig;
}

/** Result returned by `fleeToSafety`. */
export interface FleeResult {
  escaped: boolean;
  hops: number;
  distanceMoved: number;
  remainingHostiles: number;
}

const FLEE_HEADING_OFFSETS_RAD = [
  0,
  Math.PI / 3,
  -Math.PI / 3,
  (2 * Math.PI) / 3,
  (-2 * Math.PI) / 3,
  Math.PI,
] as const;
const MIN_FLEE_HOP_PROGRESS_M = 10;

/**
 * Compute an outdoor flee target `hopDistanceM` meters away from the distance-weighted centroid
 * of nearby hostiles (closer threats repel more strongly), optionally rotated by `angleOffsetRad`
 * when retrying around steep cliffs or unwalkable terrain.
 */
export function chooseFleeDestination(
  selfPos: LiveApiSchemas["WorldPosition"],
  hostiles: readonly LiveApiSchemas["EntitySummary"][],
  hopDistanceM = 85,
  angleOffsetRad = 0,
): LiveApiSchemas["WorldPosition"] {
  const selfGlobal = outdoorGlobalXY(selfPos);
  let rx = 0;
  let ry = 0;
  for (const h of hostiles) {
    if (!h.position || isIndoorLandblock(h.position.landblockId)) continue;
    const dist = worldDistance(selfPos, h.position);
    if (dist === null) continue;
    const hGlobal = outdoorGlobalXY(h.position);
    const dx = selfGlobal.x - hGlobal.x;
    const dy = selfGlobal.y - hGlobal.y;
    const len = Math.hypot(dx, dy);
    if (len < 0.05) continue;
    const weight = 1 / Math.max(dist, 2.0);
    rx += (dx / len) * weight;
    ry += (dy / len) * weight;
  }
  const rLen = Math.hypot(rx, ry);
  const baseUx = rLen > 0.05 ? rx / rLen : 0;
  const baseUy = rLen > 0.05 ? ry / rLen : -1;
  const cos = Math.cos(angleOffsetRad);
  const sin = Math.sin(angleOffsetRad);
  const ux = baseUx * cos - baseUy * sin;
  const uy = baseUx * sin + baseUy * cos;
  return offsetOutdoorPosition(selfPos, ux * hopDistanceM, uy * hopDistanceM, selfPos.coords.z);
}

/** Options for `restToRecoverVitals`. */
export interface RestRecoveryOptions {
  /** Radius (meters) that must be free of living same-floor hostiles before lying down (default `24`). */
  safeRadiusM?: number;
  /** Target HP fraction to stop resting at (default `0.85`). */
  targetHpFrac?: number;
  /** Target Stamina fraction to stop resting at (default `0.75`). */
  targetStamFrac?: number;
  /** Target Mana fraction to stop resting at (default `0.0`, disabled unless requested). */
  targetManaFrac?: number;
  /** Maximum time to stay resting in milliseconds (default `15_000`). */
  maxWaitMs?: number;
  /** Rest posture sent when safe (`"lying"` gives fastest regen in AC; default `"lying"`). */
  posture?: LiveApiSchemas["RestPosture"];
  /** Optional HUD progress line prefix. */
  hudPrefix?: string;
}

/** Result returned by `restToRecoverVitals`. */
export interface RestRecoveryResult {
  recovered: boolean;
  threatened: boolean;
  restedMs: number;
  remainingHostiles: number;
}

/**
 * Out-of-combat vital recovery using AC's rest posture (`lying` by default) to regenerate
 * stamina/HP/mana for free instead of burning tinctures or healing kits. Immediately stands up
 * if a same-floor hostile approaches or deals damage, and always cancels rest posture on exit.
 */
export async function restToRecoverVitals(
  ctx: TaskContext,
  options: RestRecoveryOptions = {},
): Promise<RestRecoveryResult> {
  const safeRadiusM = options.safeRadiusM ?? 24;
  const targetHpFrac = options.targetHpFrac ?? 0.85;
  const targetStamFrac = options.targetStamFrac ?? 0.75;
  const targetManaFrac = options.targetManaFrac ?? 0;
  const maxWaitMs = options.maxWaitMs ?? 15_000;
  const posture = options.posture ?? "lying";
  const prefix = options.hudPrefix ?? "Resting out of combat";

  const isRecovered = (s: LiveApiSchemas["SelfView"]): boolean => {
    const hpOk = s.healthMax <= 0 || s.health / s.healthMax >= targetHpFrac;
    const stamOk = s.staminaMax <= 0 || s.stamina / s.staminaMax >= targetStamFrac;
    const manaOk = targetManaFrac <= 0 || s.manaMax <= 0 || s.mana / s.manaMax >= targetManaFrac;
    return hpOk && stamOk && manaOk;
  };

  const countThreats = async (s: LiveApiSchemas["SelfView"]): Promise<number> => {
    const monsters = await ctx.client
      .getEntities(
        { category: "monster", maxDistance: safeRadiusM, limit: 16, worldOnly: true },
        ctx.signal,
      )
      .catch(() => [] as LiveApiSchemas["EntitySummary"][]);
    const livingHostiles = monsters.filter((m) => m.isHostile && !m.isDead);
    if (livingHostiles.length === 0) return 0;
    const indoor = s.position ? isIndoorLandblock(s.position.landblockId) : false;
    if (!indoor) return livingHostiles.length;
    const selfZ = s.position?.coords.z ?? 0;
    const rampLos = await resolveRampHostileLos(ctx.client, livingHostiles, s.position, {
      signal: ctx.signal,
    });
    return hasSameFloorHostile(monsters, selfZ, { ...(rampLos ? { losMap: rampLos } : {}) })
      ? livingHostiles.length
      : 0;
  };

  const initialSelf = await ctx.client.getSelf(ctx.signal);
  if (initialSelf.health <= 0) {
    return { recovered: false, threatened: false, restedMs: 0, remainingHostiles: 0 };
  }
  if (isRecovered(initialSelf)) {
    return { recovered: true, threatened: false, restedMs: 0, remainingHostiles: 0 };
  }
  const initialThreats = await countThreats(initialSelf);
  if (initialThreats > 0) {
    return {
      recovered: false,
      threatened: true,
      restedMs: 0,
      remainingHostiles: initialThreats,
    };
  }

  const startedAt = Date.now();
  let lastHealth = initialSelf.health;
  let switchedToPeace = false;
  let resting = false;
  let threatened = false;
  let recovered = false;
  let remainingHostiles = 0;

  try {
    if (initialSelf.combatMode !== "peace") {
      const peaceOk = await ensureCombatMode(ctx, initialSelf.combatMode, "peace", 2_500);
      if (!peaceOk) {
        return {
          recovered: false,
          threatened: false,
          restedMs: Date.now() - startedAt,
          remainingHostiles: 0,
        };
      }
      switchedToPeace = true;
    }
    const postureRes = await ctx.client
      .command({ kind: "set-rest-posture", posture }, { until: "accepted" }, ctx.signal)
      .catch(() => null);
    if (!postureRes?.accepted) {
      return {
        recovered: false,
        threatened: false,
        restedMs: Date.now() - startedAt,
        remainingHostiles: 0,
      };
    }
    resting = true;
    ctx.beat?.("reflex", `Resting (${posture}) for free vital recovery`, {
      posture,
      hp: initialSelf.health,
      hpMax: initialSelf.healthMax,
      stamina: initialSelf.stamina,
      staminaMax: initialSelf.staminaMax,
    });

    const deadline = startedAt + maxWaitMs;
    while (Date.now() < deadline && !ctx.signal.aborted) {
      await ctx.checkpoint();
      await ctx.sleep(1_200);
      const self = await ctx.client.getSelf(ctx.signal);
      if (self.health <= 0) {
        threatened = true;
        break;
      }
      const tookDamage = self.health < lastHealth - 1;
      lastHealth = self.health;
      remainingHostiles = await countThreats(self);
      if (tookDamage || remainingHostiles > 0) {
        threatened = true;
        break;
      }
      if (isRecovered(self)) {
        recovered = true;
        break;
      }
      ctx.hud.setProgress([
        `- [x] ${prefix} (${posture}: HP ${self.health}/${self.healthMax}, Stam ${self.stamina}/${self.staminaMax})...`,
      ]);
    }
  } finally {
    if (resting) {
      await ctx.client
        .command({ kind: "cancel-rest-posture" }, { until: "accepted" })
        .catch(() => {});
    }
    if (resting || switchedToPeace) {
      // Restore active combat stance whenever threatened OR still inside a dungeon
      // (a no-op in safe towns/hubs with no nearby hostiles).
      await ensureHostileCombatStance(ctx, undefined, threatened).catch(() => {});
    }
  }

  return {
    recovered,
    threatened,
    restedMs: Date.now() - startedAt,
    remainingHostiles,
  };
}

/**
 * Disengage from combat and sprint clear of aggro while preserving active combat defense stance,
 * repeating hops until attackers drop leash and no same-floor hostiles remain within `safeRadiusM`.
 */
export async function fleeToSafety(
  ctx: TaskContext,
  options: FleeOptions = {},
): Promise<FleeResult> {
  const maxHops = Math.max(1, options.maxHops ?? 3);
  const hopDistanceM = Math.max(25, options.hopDistanceM ?? 85);
  const safeRadiusM = Math.max(15, options.safeRadiusM ?? 30);
  const recoverVitals = options.recoverVitals !== false;
  const survivalConfig = options.survivalConfig ?? SPRINT_SURVIVAL_CONFIG;
  const survivalResources = await loadSurvivalResources(ctx);

  const initialSelf = await ctx.client.getSelf(ctx.signal);
  const startPos = initialSelf.position ?? null;
  await ctx.client
    .command({ kind: "stop-combat" }, { until: "accepted" }, ctx.signal)
    .catch(() => {});
  // Keep active combat stance while sprinting past hostiles (Peace Mode drops defense posture).
  await ensureHostileCombatStance(ctx, initialSelf);
  ctx.beat?.("nav", "Disengaging and fleeing to break aggro leash", {
    maxHops,
    hopDistanceM,
    safeRadiusM,
  });

  let hops = 0;
  let escaped = false;
  let remainingHostiles = 0;
  const triedIndoorCellIds = new Set<number>();

  const didTeleportFromStart = (
    pos: LiveApiSchemas["WorldPosition"] | null | undefined,
  ): boolean => {
    if (!startPos || !pos) return false;
    if (
      isIndoorLandblock(startPos.landblockId) &&
      landblockBlock(pos.landblockId) !== landblockBlock(startPos.landblockId)
    ) {
      return true;
    }
    const moved = worldDistance(startPos, pos) ?? 0;
    return moved > Math.max(hopDistanceM * Math.max(hops, 1) * 3, 250);
  };

  for (let hop = 0; hop <= maxHops && !ctx.signal.aborted; hop++) {
    await ctx.checkpoint();
    const [self, combat, monsters] = await Promise.all([
      ctx.client.getSelf(ctx.signal),
      ctx.client.getCombat(ctx.signal).catch(() => null),
      ctx.client
        .getEntities(
          {
            category: "monster",
            maxDistance: Math.max(safeRadiusM, 45),
            limit: 40,
            worldOnly: true,
          },
          ctx.signal,
        )
        .catch(() => [] as LiveApiSchemas["EntitySummary"][]),
    ]);
    if (!self.position || self.health <= 0 || didTeleportFromStart(self.position)) {
      escaped = false;
      break;
    }
    await runSurvivalReflex(ctx, self, survivalResources, survivalConfig);

    const indoor = isIndoorLandblock(self.position.landblockId);
    const selfZ = self.position.coords.z;
    const rampLos = indoor
      ? await resolveRampHostileLos(ctx.client, monsters, self.position, {
          maxDistance: safeRadiusM,
          signal: ctx.signal,
        })
      : undefined;
    const nearbyThreats = monsters.filter(
      (m) =>
        m.isHostile &&
        !m.isDead &&
        m.position != null &&
        (m.distanceToSelf ?? 999) <= safeRadiusM &&
        (!indoor ||
          Math.abs(m.position.coords.z - selfZ) <= SAME_FLOOR_MAX_DZ ||
          (Math.abs(m.position.coords.z - selfZ) <= OPEN_AIR_LOS_MAX_DZ &&
            rampLos?.get(m.guid) === true)),
    );
    remainingHostiles = nearbyThreats.length;
    // Count only recent attackers that are still alive and nearby (not stale ring-buffer entries
    // whose owner has already been left far behind after breaking leash).
    const recentAttackerSet = new Set(combat?.recentAttackers ?? []);
    const activeNearbyAttackers = monsters.filter(
      (m) =>
        !m.isDead &&
        m.isHostile &&
        (m.isTargetingSelf || recentAttackerSet.has(m.guid)) &&
        (!indoor ||
          m.position == null ||
          Math.abs(m.position.coords.z - selfZ) <= SAME_FLOOR_MAX_DZ ||
          (Math.abs(m.position.coords.z - selfZ) <= OPEN_AIR_LOS_MAX_DZ &&
            rampLos?.get(m.guid) === true)),
    ).length;

    if (remainingHostiles === 0 && activeNearbyAttackers === 0) {
      escaped = true;
      break;
    }
    if (hop >= maxHops) break;

    hops++;
    ctx.hud.setProgress([
      `- [ ] Fleeing aggro (hop **${hops}/${maxHops}**, ${remainingHostiles} nearby hostiles)...`,
    ]);

    const hopStartPos = self.position;
    const tryFleeTargets = async (
      targets: readonly { pos: LiveApiSchemas["WorldPosition"]; cellId?: number }[],
      arrivalDistance: number,
    ): Promise<boolean> => {
      for (const target of targets) {
        await ctx.checkpoint();
        if (ctx.signal.aborted) break;
        if (target.cellId !== undefined) {
          triedIndoorCellIds.add(target.cellId);
        }
        const nav = await navigateToPosition(ctx, target.pos, {
          arrivalDistance,
          ignoreHostileBlockers: true,
          survivalConfig,
          maxSteps: 12,
          doorPolicy: "avoid",
        }).catch((err) => {
          if (err instanceof PausedInterruptedError || ctx.signal.aborted) throw err;
          return null;
        });
        if (nav?.reached) return true;
        const afterHop = await ctx.client.getSelf(ctx.signal).catch(() => null);
        if (
          !afterHop?.position ||
          afterHop.health <= 0 ||
          didTeleportFromStart(afterHop.position)
        ) {
          return false;
        }
        if ((worldDistance(hopStartPos, afterHop.position) ?? 0) >= MIN_FLEE_HOP_PROGRESS_M) {
          return true;
        }
      }
      return false;
    };

    if (indoor) {
      const candidates: Array<{
        cellId: number;
        pos: LiveApiSchemas["WorldPosition"];
        score: number;
      }> = [];
      const topology = await ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null);
      if (topology) {
        const selfCell = toUint32(hopStartPos.landblockId);
        for (const cell of topology.cells) {
          const cid = toUint32(cell.cellId);
          if (cid === selfCell || triedIndoorCellIds.has(cid)) continue;
          if (!cell.floorPoint || Math.abs(cell.floorPoint.z - selfZ) > 3.5) continue;
          const pos = resolveCellFloorPosition(cell);
          if ((worldDistance(hopStartPos, pos) ?? 0) < 6.0) continue;
          const minThreat = nearbyThreats.reduce(
            (min, h) => Math.min(min, h.position ? distance3d(pos.coords, h.position.coords) : 99),
            99,
          );
          candidates.push({ cellId: cid, pos, score: minThreat });
        }
        candidates.sort((a, b) => b.score - a.score);
      }
      const selected = candidates.slice(0, 6);
      if (selected.length === 0 || !(await tryFleeTargets(selected, 2.0))) {
        break;
      }
    } else {
      const repellers = monsters.filter((m) => m.isHostile && !m.isDead && m.position != null);
      const escapeTargets = FLEE_HEADING_OFFSETS_RAD.map((angleOffset) => ({
        pos: chooseFleeDestination(hopStartPos, repellers, hopDistanceM, angleOffset),
      }));
      if (!(await tryFleeTargets(escapeTargets, 12.0))) {
        break;
      }
    }
  }

  // Brief recovery pause once safe so standby-defense or follow-up fights don't catch us limping.
  if (escaped && recoverVitals) {
    const restRes = await restToRecoverVitals(ctx, {
      safeRadiusM,
      targetHpFrac: 0.8,
      targetStamFrac: 0.65,
      maxWaitMs: 12_000,
      hudPrefix: "Escaped aggro — recovering vitals",
    });
    if (restRes.threatened) {
      escaped = false;
      remainingHostiles = restRes.remainingHostiles;
    } else if (!restRes.recovered) {
      const postRestSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
      if (postRestSelf) {
        await runSurvivalReflex(ctx, postRestSelf, survivalResources, DEFAULT_SURVIVAL_CONFIG);
      }
    }
  }

  const endSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
  const distanceMoved =
    startPos && endSelf?.position ? (worldDistance(startPos, endSelf.position) ?? 0) : 0;
  const teleported = didTeleportFromStart(endSelf?.position);
  if (teleported || (endSelf !== null && endSelf.health <= 0)) {
    escaped = false;
  }
  ctx.beat?.(
    "nav",
    teleported
      ? `Flee interrupted by teleport/death (${Math.round(distanceMoved)}m)`
      : escaped
        ? `Fled to safety in ${hops} hop(s) (${Math.round(distanceMoved)}m)`
        : `Flee incomplete after ${hops} hop(s) (${remainingHostiles} hostiles still nearby)`,
    { escaped, hops, distanceMoved: Math.round(distanceMoved), remainingHostiles, teleported },
  );
  return {
    escaped,
    hops,
    distanceMoved: Math.round(distanceMoved),
    remainingHostiles,
  };
}
