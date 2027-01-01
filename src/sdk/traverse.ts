import type { LiveApiSchemas } from "../protocol/types.js";
import {
  DEFAULT_FLEE_ATTACKER_THRESHOLD,
  type EngageCombatResult,
  engageCombat,
  inferCombatStyle,
  shouldFleeCombat,
} from "./combat.js";
import { assessNearbyThreats, SAME_FLOOR_MAX_DZ } from "./combat-threats.js";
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
  NOCLIP_INDOOR_PORTAL_CLEARANCE_M,
  navigateToEntity,
  navigateToPosition,
} from "./nav.js";
import {
  evictSafeIndoorCell,
  IDENTITY_ROTATION,
  loadSafeIndoorCells,
  offsetOutdoorPosition,
  recordSafeIndoorCell,
  resolveCellFloorPosition,
} from "./nav-primitives.js";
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

const ARRIVAL_DOGPILE_HOSTILE_THRESHOLD = 4;

/**
 * Only run post-combat auto-loot when inline combat exited cleanly (`"cleared"`) with kills and
 * no active attackers remain nearby (prevents mid-fight loot sweeps that abort under fire).
 */
async function shouldRunPostCombatLoot(
  ctx: TaskContext,
  result: EngageCombatResult,
): Promise<boolean> {
  if (result.kills <= 0 || result.reason !== "cleared") {
    return false;
  }
  const [self, combatState, monsters] = await Promise.all([
    ctx.client.getSelf(ctx.signal).catch(() => null),
    ctx.client.getCombat(ctx.signal).catch(() => null),
    ctx.client
      .getEntities({ category: "monster", maxDistance: 24, limit: 24, worldOnly: true }, ctx.signal)
      .catch(() => [] as LiveApiSchemas["EntitySummary"][]),
  ]);
  if (!self || self.health <= 0) {
    return false;
  }
  const recentAttackers = new Set(combatState?.recentAttackers ?? []);
  const threats = await assessNearbyThreats(ctx.client, self.position, monsters, {
    recentAttackers,
    signal: ctx.signal,
  });
  return !threats.isThreatened;
}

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
      excludeGuids?: ReadonlySet<number>;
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
  | "max-steps"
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
  /** Target destination cell and vertical separation when known (surfaces elevated/rooftop goals on escalation). */
  target?: { cellId: string; deltaZ: number; distance?: number };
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
   * Optional explicit hostile target GUID (set by `travel --entity <hostile>`). Forwarded to inline
   * `engageCombat` calls when present in the active room/blocker set so boss rooms stay focused on
   * the requested target instead of turning into a generic room clear.
   */
  focusTargetGuid?: number;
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

const UNREACHABLE_CLEAR_ENTITY_TTL_MS = 15_000;

const SAFE_SURVIVAL_CONFIG: SurvivalConfig = {
  healThreshold: 0.68,
  manaThreshold: 0.25,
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
    ...(watch.excludeGuids !== undefined && watch.excludeGuids.size > 0
      ? { excludeGuids: watch.excludeGuids }
      : {}),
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
    case "max-steps":
      return "max-steps";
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
  targetLabel?: string;
  /** True when diverting to a PVS-spotted target failed purely due to `no-path` from the current floor. */
  suppressible?: boolean;
}

type WatchResolution = Omit<TraverseResult, "steps" | "kills" | "incidents"> & {
  addedKills: number;
  addedSteps: number;
  addedTiming?: NavTiming;
  failure?: WatchFailure;
};

function formatWatchTargetLabel(entity: LiveApiSchemas["EntitySummary"]): string {
  const prefix = entity.category === "portal" ? "portal " : "";
  const cellSuffix = entity.position ? ` in ${formatHexId(entity.position.landblockId)}` : "";
  return `${prefix}${entity.name} (${formatHexId(entity.guid)})${cellSuffix}`;
}

/**
 * Translate a non-killing `engageCombat` outcome for `watch.onSpot === "kill"` into an accurate
 * escalation code instead of unconditionally misreporting alive targets as `"target-not-found"`.
 */
export function watchCombatFailure(
  combat: Pick<EngageCombatResult, "reason" | "fleeReason" | "stallDetails" | "lastTargetGuid">,
  targetLabel: string,
): WatchFailure {
  switch (combat.reason) {
    case "flee-needed":
      return {
        code: "overwhelmed",
        engineReason: combat.fleeReason ?? "overwhelmed",
        targetLabel,
      };
    case "obstructed":
      return {
        code: "path-unreachable",
        engineReason: "target-obstructed",
        targetLabel,
      };
    case "stalled":
      return {
        code: "stuck",
        engineReason: formatCombatStallReason(
          combat.stallDetails?.targetGuid ?? combat.lastTargetGuid,
          combat.stallDetails?.lastAttackError,
        ),
        targetLabel,
      };
    case "timed-out":
      return { code: "stuck", engineReason: "combat-timed-out", targetLabel };
    case "no-spell":
      return { code: "stuck", engineReason: "no-spell", targetLabel };
    case "died":
      return { code: "stuck", engineReason: "died", targetLabel };
    case "teleported":
      return { code: "unexpected-teleport", engineReason: "teleported", targetLabel };
    case "aborted":
      return { code: "stuck", engineReason: "combat-aborted", targetLabel };
    default:
      return { code: "target-not-found", targetLabel };
  }
}

async function resolveSpottedWatch(
  ctx: TaskContext,
  entity: LiveApiSchemas["EntitySummary"],
  watch: TraverseWatchPolicy,
  policy: TraversalPolicy,
  survivalConfig: SurvivalConfig,
  navOpts: NavigateOptions,
): Promise<WatchResolution> {
  const watchTargetLabel = formatWatchTargetLabel(entity);
  const outcome = (
    reached: boolean,
    reason: TraverseResult["reason"],
    opts?: {
      finalDistance?: number | null;
      addedKills?: number;
      addedSteps?: number;
      addedTiming?: NavTiming;
      failure?: WatchFailure;
    },
  ): WatchResolution => ({
    reached,
    reason,
    finalDistance: opts?.finalDistance ?? entity.distanceToSelf ?? null,
    spottedEntity: entity,
    addedKills: opts?.addedKills ?? 0,
    addedSteps: opts?.addedSteps ?? 0,
    ...(opts?.addedTiming ? { addedTiming: opts.addedTiming } : {}),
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
              targetLabel: watchTargetLabel,
              ...(entered.detail ? { engineReason: entered.detail } : {}),
              ...(entered.reason === "no-path" ? { suppressible: true } : {}),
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
      ...(div.timing ? { addedTiming: div.timing } : {}),
      ...(!div.reached
        ? {
            failure: {
              code: escalationCodeForNav(div),
              targetLabel: watchTargetLabel,
              ...(div.engineFailureReason ? { engineReason: div.engineFailureReason } : {}),
              ...(div.reason === "no-path" ? { suppressible: true } : {}),
            },
          }
        : {}),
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
        ...(div.timing ? { addedTiming: div.timing } : {}),
        failure: {
          code: escalationCodeForNav(div),
          targetLabel: watchTargetLabel,
          ...(div.engineFailureReason ? { engineReason: div.engineFailureReason } : {}),
          ...(div.reason === "no-path" ? { suppressible: true } : {}),
        },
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
      ...(div.timing ? { addedTiming: div.timing } : {}),
    });
  }

  // `watch.onSpot === "kill"`
  ctx.hud.setProgress([`- [ ] Spotted **${entity.name}** — engaging target...`]);
  let addedSteps = 0;
  let addedTiming: NavTiming | undefined;
  if ((entity.distanceToSelf ?? 999) > 22) {
    const approach = await navigateToEntity(ctx, entity.guid, {
      ...navOpts,
      arrivalDistance: 18,
      doorPolicy: policy.doors,
      ...(policy.keyGuid !== undefined ? { keyGuid: policy.keyGuid } : {}),
      survivalConfig,
    });
    addedSteps += approach.steps;
    addedTiming = approach.timing;
    if (!approach.reached && approach.reason === "no-path") {
      return outcome(false, "escalated", {
        finalDistance: approach.finalDistance,
        addedSteps,
        ...(addedTiming ? { addedTiming } : {}),
        failure: {
          code: escalationCodeForNav(approach),
          targetLabel: watchTargetLabel,
          ...(approach.engineFailureReason ? { engineReason: approach.engineFailureReason } : {}),
          suppressible: true,
        },
      });
    }
  }
  const combat = await engageCombat(ctx, {
    targetGuid: entity.guid,
    singleOnly: true,
    maxRange: 35,
    fleeOnOverwhelmed: true,
    survivalConfig,
    hudPrefix: `Target: ${entity.name}`,
  });
  return outcome(combat.kills > 0, combat.kills > 0 ? "killed-target" : "escalated", {
    addedKills: combat.kills,
    addedSteps,
    ...(addedTiming ? { addedTiming } : {}),
    ...(combat.kills === 0 ? { failure: watchCombatFailure(combat, watchTargetLabel) } : {}),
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
  const effectiveGoalLabel = watchFailure?.targetLabel
    ? `${watchFailure.targetLabel} (spotted en route to ${options.goalLabel})`
    : failingDest && remainingDests.length > 1
      ? `${isIndoorLandblock(failingDest.landblockId) ? "indoor cell" : "waypoint"} ${formatHexId(failingDest.landblockId)} (en route to ${options.goalLabel})`
      : options.goalLabel;

  const engineReason = watchFailure?.engineReason ?? nav.engineFailureReason;
  const targetInfo =
    failingDest && self?.position
      ? (() => {
          const dist = worldDistance(self.position, failingDest);
          return {
            cellId: formatHexId(failingDest.landblockId),
            deltaZ: Number((failingDest.coords.z - self.position.coords.z).toFixed(2)),
            ...(dist !== null && Number.isFinite(dist)
              ? { distance: Number(dist.toFixed(1)) }
              : {}),
          };
        })()
      : undefined;
  const payload: EscalationPayload = {
    code: watchFailure?.code ?? escalationCodeForNav(nav),
    state: shouldHold ? "holding" : "exited",
    ...(engineReason ? { engineReason } : {}),
    position: { cellId, outdoorCoords },
    remainingGoal: effectiveGoalLabel,
    ...(targetInfo ? { target: targetInfo } : {}),
    ...(nav.blockingDoorGuid !== undefined ? { blockingDoorGuid: nav.blockingDoorGuid } : {}),
    ...(nav.blockingGuids?.length ? { blockingHostileGuids: nav.blockingGuids } : {}),
    ...(pois.length > 0 ? { nearbyPointsOfInterest: pois } : {}),
    ...(allIncidents.length > 0 ? { incidents: allIncidents } : {}),
  };

  const engineSuffix = engineReason ? `:${engineReason}` : "";
  const targetSuffix =
    targetInfo && Math.abs(targetInfo.deltaZ) >= SAME_FLOOR_POI_MAX_DZ
      ? ` [target: ${targetInfo.cellId}, dz=${targetInfo.deltaZ >= 0 ? "+" : ""}${targetInfo.deltaZ}m${targetInfo.distance !== undefined ? `, d=${targetInfo.distance}m` : ""}]`
      : "";
  const doorSuffix =
    nav.blockingDoorGuid !== undefined ? ` [door: ${formatHexId(nav.blockingDoorGuid)}]` : "";
  const hostilesSuffix = nav.blockingGuids?.length
    ? ` [hostiles: ${nav.blockingGuids.map(formatHexId).join(", ")}]`
    : "";
  const overwhelmedSuffix = nav.overwhelmedVerdict
    ? ` [${formatOverwhelmedVerdict(nav.overwhelmedVerdict)}]`
    : "";
  const retryHint =
    payload.code === "overwhelmed" && totalSteps === 0 && policy.combat !== "rush"
      ? " (retry with --combat rush to push through, or clear/buff before re-entering)"
      : "";
  const reasonText = `Failed to reach ${effectiveGoalLabel} (${payload.code}${engineSuffix} after ${totalSteps} legs).${targetSuffix}${doorSuffix}${hostilesSuffix}${overwhelmedSuffix}${retryHint}`;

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
    const threats = await assessNearbyThreats(ctx.client, self.position, monsters, {
      indoor,
      signal: ctx.signal,
    });
    threatened = threats.visibleHostiles.length > 0;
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
  const unreachableClearGuids = new Map<number, number>();
  const unreachableWatchGuids = new Map<number, number>();
  const stalledTargetCounts = new Map<number, number>();
  let consecutiveStalls = 0;
  const allIncidents: NavIncident[] = [];
  const timingAccum = { steerMs: 0, planMs: 0, doorMs: 0, combatMs: 0, replans: 0, hotSwaps: 0 };
  const snapshotTiming = (): TraverseTiming => ({
    totalMs: Math.max(0, Date.now() - startedAt),
    ...timingAccum,
  });
  const activeExcludedGuids = (
    ttlMap: Map<number, number>,
    now: number,
  ): Set<number> | undefined => {
    let excluded: Set<number> | undefined;
    for (const [guid, until] of ttlMap) {
      if (until <= now) {
        ttlMap.delete(guid);
      } else {
        if (!excluded) excluded = new Set<number>();
        excluded.add(guid);
      }
    }
    return excluded;
  };
  const activeExcludedClearGuids = (now: number): Set<number> | undefined =>
    activeExcludedGuids(unreachableClearGuids, now);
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
      const [combatState, monsters] = await Promise.all([
        policy.combat === "defensive"
          ? ctx.client.getCombat(ctx.signal).catch(() => null)
          : Promise.resolve(null),
        ctx.client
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
          .catch(() => [] as LiveApiSchemas["EntitySummary"][]),
      ]);
      const now = Date.now();
      const excludeGuids = activeExcludedClearGuids(now);
      const filteredMonsters = monsters.filter((m) => !excludeGuids?.has(m.guid));
      const recentAttackers = new Set(combatState?.recentAttackers ?? []);
      const threats = await assessNearbyThreats(ctx.client, self.position, filteredMonsters, {
        recentAttackers,
        signal: ctx.signal,
      });
      const shouldEngagePreStep =
        policy.combat === "clear"
          ? threats.visibleHostiles.length > 0
          : threats.immediateAttackers.length > 0;
      if (shouldEngagePreStep) {
        const focusInRoom =
          options.focusTargetGuid !== undefined &&
          filteredMonsters.some(
            (m) => toUint32(m.guid) === toUint32(options.focusTargetGuid as number),
          );
        const combatStart = Date.now();
        const cleared = await engageCombat(ctx, {
          ...(focusInRoom ? { targetGuid: options.focusTargetGuid } : {}),
          defensiveOnly: policy.combat === "defensive",
          maxRange: 18,
          maxKills: policy.combat === "clear" ? 6 : 3,
          maxDurationMs: policy.combat === "clear" ? 30_000 : 20_000,
          fleeOnOverwhelmed: true,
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
          if (options.onCombatCleared && (await shouldRunPostCombatLoot(ctx, cleared))) {
            await options.onCombatCleared(cleared.kills);
          }
        }
        if (cleared.reason === "stalled") {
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

    const navTag = ctx.profile.useDirectNoclipNav ? "noclip" : `doors:${policy.doors}`;
    ctx.hud.setProgress([
      `- [ ] Traversing to **${options.goalLabel}** [combat:${policy.combat} | ${navTag}]`,
    ]);

    const excludedClearGuids = activeExcludedClearGuids(Date.now());
    const clearRoomWatch: NavWatchSpec | undefined =
      !navWatch && policy.combat === "clear"
        ? {
            query: "*",
            category: "monster",
            maxDistance: 18,
            maxDeltaZ: SAME_FLOOR_MAX_DZ,
            ...(excludedClearGuids ? { excludeGuids: excludedClearGuids } : {}),
          }
        : undefined;
    const excludedWatchGuids = activeExcludedGuids(unreachableWatchGuids, Date.now());
    const effectiveWatch =
      navWatch && excludedWatchGuids
        ? {
            ...navWatch,
            excludeGuids: navWatch.excludeGuids
              ? new Set<number>([...navWatch.excludeGuids, ...excludedWatchGuids])
              : excludedWatchGuids,
          }
        : (navWatch ?? clearRoomWatch);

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
      unreachableWatchGuids.clear();
      jumpAttempts = 0;
    }
    if (nav.incidents?.length) {
      allIncidents.push(...nav.incidents);
    }

    let watchFailure: WatchFailure | undefined;
    if (nav.reason === "spotted-target" && nav.spottedEntity && clearRoomWatch && !policy.watch) {
      const spottedGuid = nav.spottedEntity.guid;
      const skipUntil = unreachableClearGuids.get(spottedGuid) ?? 0;
      if (Date.now() < skipUntil) {
        continue;
      }
      // Under `clear` posture, spotting a hostile mid-route engages it inline and then resumes advancing!
      const isFocusSpotted =
        options.focusTargetGuid !== undefined &&
        toUint32(spottedGuid) === toUint32(options.focusTargetGuid);
      const excludeGuids = activeExcludedClearGuids(Date.now());
      const combatStart = Date.now();
      const cleared = await engageCombat(ctx, {
        ...(isFocusSpotted ? { targetGuid: options.focusTargetGuid } : {}),
        maxRange: 24,
        maxKills: 10,
        fleeOnOverwhelmed: true,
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
        // Suppress the specific stalled target even after earlier kills in this engageCombat batch.
        const escalated = await handleCombatStall(
          cleared,
          cleared.kills === 0 ? spottedGuid : null,
          nav,
        );
        if (escalated) {
          return escalated;
        }
      }
      if (cleared.kills > 0) {
        if (options.onCombatCleared && (await shouldRunPostCombatLoot(ctx, cleared))) {
          await options.onCombatCleared(cleared.kills);
        }
        continue;
      }
      if (cleared.reason === "stalled") {
        continue;
      }
      // Spotted mob had no LoS / sat behind a locked door — exclude only that target so clear-watch stays armed.
      unreachableClearGuids.set(spottedGuid, Date.now() + UNREACHABLE_CLEAR_ENTITY_TTL_MS);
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
      addNavTiming(resolved.addedTiming);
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
      if (resolved.failure?.suppressible && remainingDests.length > 0) {
        // Target is visible in PVS (e.g. down a pit or across a ledge) before the route reaches
        // its floor; suppress briefly so we finish advancing/jumping rather than aborting early.
        unreachableWatchGuids.set(
          nav.spottedEntity.guid,
          Date.now() + UNREACHABLE_CLEAR_ENTITY_TTL_MS,
        );
        ctx.beat?.(
          "nav",
          `Spotted ${nav.spottedEntity.name} (${formatHexId(nav.spottedEntity.guid)}) is unreachable from here (${resolved.failure.engineReason ?? "no-path"}) — continuing route to ${options.goalLabel}`,
          {
            entityGuid: formatHexId(nav.spottedEntity.guid),
            engineReason: resolved.failure.engineReason ?? null,
          },
        );
        continue;
      }
      if (resolved.failure?.code === "overwhelmed") {
        await fleeBeforeEscalate();
      }
      watchFailure = resolved.failure;
    } else if (nav.reached) {
      if (remainingDests.length > 0 && nav.reason !== "teleported") {
        continue;
      }
      // Never silently drop out of `travel` into unguarded standby when overwhelmed at low HP.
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
        const arrivalThreats = arriveSelf?.position
          ? await assessNearbyThreats(ctx.client, arriveSelf.position, arriveMonsters, {
              signal: ctx.signal,
            })
          : null;
        const activeAttackerGuids = new Set<number>();
        if (arrivalThreats) {
          for (const m of arrivalThreats.immediateAttackers) {
            activeAttackerGuids.add(m.guid);
          }
          // Ignore passive close-range bystanders when closing onto an explicit focus target.
          if (options.focusTargetGuid === undefined) {
            for (const m of arrivalThreats.visibleHostiles) {
              if ((m.distanceToSelf ?? Number.POSITIVE_INFINITY) <= 6) {
                activeAttackerGuids.add(m.guid);
              }
            }
          }
        }
        const dogpileThreshold =
          options.focusTargetGuid !== undefined
            ? DEFAULT_FLEE_ATTACKER_THRESHOLD
            : ARRIVAL_DOGPILE_HOSTILE_THRESHOLD;
        if (
          arriveSelf &&
          shouldFleeCombat(arriveSelf, activeAttackerGuids.size, true, dogpileThreshold) ===
            "overwhelmed"
        ) {
          await fleeBeforeEscalate();
          return await escalateAndReturn({
            ...nav,
            reached: false,
            reason: "overwhelmed",
            blockingGuids: [...activeAttackerGuids].map((guid) => toUint32(guid)),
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
      const focusIsBlocking =
        options.focusTargetGuid !== undefined &&
        Boolean(
          nav.blockingGuids?.some(
            (g) => toUint32(g) === toUint32(options.focusTargetGuid as number),
          ),
        );
      const blockerGuid = focusIsBlocking
        ? (options.focusTargetGuid as number)
        : (nav.blockingGuids?.[0] ?? null);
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
              fleeOnOverwhelmed: true,
              survivalConfig,
              hudPrefix: "Rush blocker clear",
            })
          : await engageCombat(ctx, {
              ...(focusIsBlocking ? { targetGuid: options.focusTargetGuid } : {}),
              defensiveOnly: policy.combat === "defensive",
              maxKills: policy.combat === "defensive" ? 3 : 8,
              maxDurationMs: 30_000,
              maxRange: 18,
              fleeOnOverwhelmed: true,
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
        const escalated = await handleCombatStall(
          combat,
          combat.kills === 0 ? blockerGuid : null,
          nav,
          combat.kills === 0,
        );
        if (escalated) {
          return escalated;
        }
      }
      if (combat.kills > 0) {
        if (options.onCombatCleared && (await shouldRunPostCombatLoot(ctx, combat))) {
          await options.onCombatCleared(combat.kills);
        }
        // Blocker cleared — resume monotonically from the remaining destinations!
        continue;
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
        unreachableWatchGuids.clear();
        if (climb.hopsExecuted > 0) {
          jumpAttempts = 0;
        }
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
  /** Outdoor hop distance in meters per escape leg (default `45`). */
  hopDistanceM?: number;
  /** Radius in meters that must be clear of living same-floor hostiles to count as fully clear (default `20`). */
  safeRadiusM?: number;
  /** Rest briefly in safety until HP >= 80% and Stamina >= 65% (default `true`). */
  recoverVitals?: boolean;
  /** Survival reflex config used while fleeing (defaults to `SPRINT_SURVIVAL_CONFIG`). */
  survivalConfig?: SurvivalConfig;
}

export type FleeStopMode = "clear" | "safer" | "continue";

/** Snapshot of active threat metrics used to compare flee progress against the starting baseline. */
export interface FleeThreatSnapshot {
  /** Attackers currently targeting us or recently hitting us with LoS. */
  activeAttackers: number;
  /** Living same-floor hostiles with LoS inside `safeRadiusM`. */
  nearbyHostiles: number;
  /** Closest active attacker distance in meters (`Infinity` if none). */
  closestAttackerM: number;
  /** Whether HP dropped since the previous check. */
  hpDropping: boolean;
  /** Distance moved from the flee start position in meters. */
  movedFromStartM: number;
}

/** Result returned by `fleeToSafety`. */
export interface FleeResult {
  escaped: boolean;
  hops: number;
  distanceMoved: number;
  remainingHostiles: number;
  /** Active LoS attackers remaining when fleeing ended. */
  activeAttackers?: number;
  /** Whether HP dropped during the latest flee check. */
  hpDropping?: boolean;
  /** Whether flee exited because the spot was completely clear, safer than baseline, or incomplete. */
  stopMode?: FleeStopMode;
}

const FLEE_HEADING_OFFSETS_RAD = [
  0,
  Math.PI / 3,
  -Math.PI / 3,
  (2 * Math.PI) / 3,
  (-2 * Math.PI) / 3,
  Math.PI,
] as const;
const DEFAULT_OUTDOOR_FLEE_HOP_M = 45;
const DEFAULT_OUTDOOR_FLEE_ARRIVAL_M = 4.0;
const DEFAULT_FLEE_SAFE_RADIUS_M = 20;
const MIN_FLEE_HOP_PROGRESS_M = 10;
/** Minimum displacement (m) accepted when a flee hop crosses into a different indoor cell. */
const MIN_FLEE_CELL_CHANGE_PROGRESS_M = 4;
const SAFER_MAX_ACTIVE_ATTACKERS = 2;
const SAFER_MIN_ATTACKER_DIST_M = 14;
const SAFER_MIN_DISPLACEMENT_M = 25;
const INDOOR_FLEE_SAME_FLOOR_DZ_M = 3.5;
const INDOOR_FLEE_RAMP_DZ_M = 14.0;
const INDOOR_FLEE_SAFE_THREAT_CAP_M = 24.0;
const INDOOR_FLEE_NOCLIP_SAFE_THREAT_CAP_M = 45.0;
const INDOOR_FLEE_MIN_SAFE_THREAT_M = 10.0;
const INDOOR_FLEE_DIST_PENALTY = 0.35;
const INDOOR_FLEE_NOCLIP_DIST_PENALTY = 0.12;
const INDOOR_FLEE_NOCLIP_MIN_HOP_DIST_M = 18.0;
const INDOOR_FLEE_NOCLIP_SHORT_HOP_PENALTY = 12.0;
const INDOOR_FLEE_LOS_BREAK_BONUS = 15.0;
const INDOOR_FLEE_NOCLIP_LOS_BREAK_BONUS = 24.0;
const INDOOR_FLEE_NOCLIP_CROSS_FLOOR_BONUS = 12.0;
const INDOOR_FLEE_SAFE_TRAIL_BONUS = 14.0;
const INDOOR_FLEE_CORRIDOR_RADIUS_M = 10.0;
const INDOOR_FLEE_CORRIDOR_MIN_T = 0.12;
const INDOOR_FLEE_ROUTE_ACTIVE_PENALTY = 10.0;
const INDOOR_FLEE_ROUTE_FRESH_PENALTY = 18.0;
const OUTDOOR_FLEE_CORRIDOR_RADIUS_M = 18.0;
const OUTDOOR_FLEE_CORRIDOR_MIN_T = 0.08;
const OUTDOOR_FLEE_CORRIDOR_PENALTY = 30.0;
const OUTDOOR_FLEE_ENDPOINT_RADIUS_M = 28.0;
const OUTDOOR_FLEE_ENDPOINT_PENALTY = 25.0;
const OUTDOOR_FLEE_HEADING_BONUS = 4.0;
const OUTDOOR_FLEE_START_MIN_DIST_M = 4.0;
const OUTDOOR_FLEE_START_REPEL_WEIGHT = 0.75;
const OUTDOOR_FLEE_START_REPEL_RADIUS_M = 22.0;
const OUTDOOR_FLEE_START_REPEL_PENALTY = 20.0;

/** Closest point parameter `t in [0, 1]` and 2D Euclidean distance from `p` to segment `a -> b`. */
function projectPointToSegment2d(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  px: number,
  py: number,
): { dist: number; t: number } {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  const t =
    lenSq > 1e-6 ? Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / lenSq)) : 0;
  return {
    dist: Math.hypot(px - (ax + abx * t), py - (ay + aby * t)),
    t,
  };
}

/**
 * BFS walkable indoor portal adjacency from `selfCell`, mapping each reachable cell ID to the
 * strictly intermediate cells crossed on the shortest walkable route (excluding start & dest).
 */
function buildIndoorRouteIntermediateCells(
  topology: LiveApiSchemas["WorldCellsView"],
  selfCell: number,
): Map<number, Set<number>> {
  const cellSet = new Set<number>();
  const adjacency = new Map<number, Set<number>>();
  const addEdge = (a: number, b: number): void => {
    let neighbors = adjacency.get(a);
    if (!neighbors) {
      neighbors = new Set<number>();
      adjacency.set(a, neighbors);
    }
    neighbors.add(b);
  };
  for (const cell of topology.cells) {
    cellSet.add(toUint32(cell.cellId));
  }
  for (const cell of topology.cells) {
    const a = toUint32(cell.cellId);
    for (const portal of cell.portals) {
      if (portal.isOutdoor || !portal.walkable || portal.otherCellId == null) continue;
      const b = toUint32(portal.otherCellId);
      if (b === a || !cellSet.has(b)) continue;
      // Preserve portal directionality so one-way drops are never treated as climbable escape routes.
      addEdge(a, b);
    }
  }
  const routes = new Map<number, Set<number>>();
  if (!adjacency.has(selfCell)) return routes;
  const queue: number[] = [selfCell];
  const parent = new Map<number, number | null>([[selfCell, null]]);
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i] as number;
    const neighbors = adjacency.get(cur);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (parent.has(next)) continue;
      parent.set(next, cur);
      queue.push(next);
      const intermediate = new Set<number>();
      let step: number | null = cur;
      while (step !== null && step !== selfCell) {
        intermediate.add(step);
        step = parent.get(step) ?? null;
      }
      routes.set(next, intermediate);
    }
  }
  return routes;
}

function computeIndoorRoutePenalty(
  hopStartPos: LiveApiSchemas["WorldPosition"],
  destPos: LiveApiSchemas["WorldPosition"],
  allHostiles: readonly LiveApiSchemas["EntitySummary"][],
  routeIntermediateCells: ReadonlySet<number> | undefined,
  activeThreatCells: ReadonlySet<number> | undefined,
): number {
  const selfZ = hopStartPos.coords.z;
  let penalty = 0;
  for (const h of allHostiles) {
    if (!h.position) continue;
    const hCell = toUint32(h.position.landblockId);
    const isFresh =
      activeThreatCells !== undefined &&
      activeThreatCells.size > 0 &&
      !activeThreatCells.has(hCell);
    const unitPenalty = isFresh
      ? INDOOR_FLEE_ROUTE_FRESH_PENALTY
      : INDOOR_FLEE_ROUTE_ACTIVE_PENALTY;
    if (routeIntermediateCells !== undefined) {
      if (routeIntermediateCells.has(hCell)) {
        penalty += unitPenalty;
      }
      continue;
    }
    if (Math.abs(h.position.coords.z - selfZ) > INDOOR_FLEE_SAME_FLOOR_DZ_M) continue;
    if (distance3d(h.position.coords, destPos.coords) < 3.5) continue;
    const { dist, t } = projectPointToSegment2d(
      hopStartPos.coords.x,
      hopStartPos.coords.y,
      destPos.coords.x,
      destPos.coords.y,
      h.position.coords.x,
      h.position.coords.y,
    );
    if (t < INDOOR_FLEE_CORRIDOR_MIN_T || dist >= INDOOR_FLEE_CORRIDOR_RADIUS_M) continue;
    const proximity = 1 - dist / INDOOR_FLEE_CORRIDOR_RADIUS_M;
    penalty += proximity * proximity * unitPenalty;
  }
  return penalty;
}

/**
 * Decide whether fleeing reached a completely clear spot, became meaningfully safer than the
 * starting baseline, or should keep hopping.
 */
export function evaluateFleeStop(
  current: FleeThreatSnapshot,
  baseline: FleeThreatSnapshot | null,
  hopsCompleted: number,
): { stop: boolean; escaped: boolean; mode: FleeStopMode } {
  if (current.activeAttackers === 0 && !current.hpDropping && current.nearbyHostiles === 0) {
    return { stop: true, escaped: true, mode: "clear" };
  }
  if (hopsCompleted >= 1 && current.movedFromStartM >= MIN_FLEE_HOP_PROGRESS_M) {
    // Once we moved and zero attackers/nearby hostiles remain, treat a single cross-hop
    // `hpDropping` tick (e.g. a hit taken before breaking LoS or a DoT) as "safer" rather than
    // falsely escalating an incomplete flee with 0 hostiles nearby. `mode: "safer"` skips resting.
    if (current.activeAttackers === 0 && current.nearbyHostiles === 0) {
      return { stop: true, escaped: true, mode: "safer" };
    }
    if (!current.hpDropping) {
      // Unaggroed bystanders inside `safeRadiusM` should not force cross-zone sprints once we
      // broke LoS/aggro from every active attacker.
      if (current.activeAttackers === 0) {
        return { stop: true, escaped: true, mode: "safer" };
      }
      if (
        baseline !== null &&
        current.activeAttackers < baseline.activeAttackers &&
        current.activeAttackers <= SAFER_MAX_ACTIVE_ATTACKERS &&
        (current.closestAttackerM >= SAFER_MIN_ATTACKER_DIST_M ||
          current.movedFromStartM >= SAFER_MIN_DISPLACEMENT_M)
      ) {
        return { stop: true, escaped: true, mode: "safer" };
      }
    }
  }
  return { stop: false, escaped: false, mode: "continue" };
}

/** Optional client-profile tuning for indoor flee candidate ranking. */
export interface SelectIndoorFleeOptions {
  /**
   * True on TUI `noclip` clients: prioritize LoS-broken cross-wall and ramp-reachable cross-floor
   * safe cells, skip same-floor corridor penalties, and reject unbridged tall vertical hops.
   */
  noclip?: boolean;
  /** Nearby world portals to exclude so fleeing never picks a dungeon exit portal cell. */
  portals?: readonly LiveApiSchemas["EntitySummary"][];
}

const INDOOR_FLEE_PORTAL_AVOID_RADIUS_M = NOCLIP_INDOOR_PORTAL_CLEARANCE_M + 1.5;
const INDOOR_FLEE_PORTAL_MAX_DZ_M = 4.0;

/**
 * Rank unvisited indoor cells within `maxDz` vertical delta, preferring recently cleared/visited
 * retreat cells and nearby PVS/LoS-break pockets whose route avoids crossing fresh hostiles
 * (and never selecting indoor exit portal cells).
 */
export function selectIndoorFleeCandidates(
  topology: LiveApiSchemas["WorldCellsView"] | null,
  hopStartPos: LiveApiSchemas["WorldPosition"],
  allHostiles: readonly LiveApiSchemas["EntitySummary"][],
  triedIndoorCellIds: ReadonlySet<number>,
  maxDz: number,
  activeThreatCells?: ReadonlySet<number>,
  safeCellIds?: ReadonlySet<number>,
  options?: SelectIndoorFleeOptions,
): Array<{
  cellId: number;
  pos: LiveApiSchemas["WorldPosition"];
  score: number;
  breaksLos: boolean;
  inSafeTrail: boolean;
}> {
  if (!topology) return [];
  const noclip = options?.noclip === true;
  const selfCell = toUint32(hopStartPos.landblockId);
  const selfBlock = landblockBlock(selfCell);
  const selfZ = hopStartPos.coords.z;
  const portalCellIds = new Set<number>();
  const indoorPortals: LiveApiSchemas["WorldPosition"][] = [];
  for (const p of options?.portals ?? []) {
    if (p.category !== "portal" || !p.position || !isIndoorLandblock(p.position.landblockId)) {
      continue;
    }
    if (landblockBlock(p.position.landblockId) !== selfBlock) continue;
    portalCellIds.add(toUint32(p.position.landblockId));
    indoorPortals.push(p.position);
  }
  const routeMap = buildIndoorRouteIntermediateCells(topology, selfCell);
  const candidates: Array<{
    cellId: number;
    pos: LiveApiSchemas["WorldPosition"];
    score: number;
    breaksLos: boolean;
    inSafeTrail: boolean;
  }> = [];
  for (const cell of topology.cells) {
    const cid = toUint32(cell.cellId);
    if (cid === selfCell || triedIndoorCellIds.has(cid) || portalCellIds.has(cid)) continue;
    if (!cell.floorPoint || Math.abs(cell.floorPoint.z - selfZ) > maxDz) continue;
    const fp = cell.floorPoint;
    if (
      indoorPortals.some(
        (pp) =>
          Math.abs(pp.coords.z - fp.z) <= INDOOR_FLEE_PORTAL_MAX_DZ_M &&
          Math.hypot(pp.coords.x - fp.x, pp.coords.y - fp.y) <= INDOOR_FLEE_PORTAL_AVOID_RADIUS_M,
      )
    ) {
      continue;
    }
    const dz = Math.abs(cell.floorPoint.z - selfZ);
    const isTallVerticalHop = dz > SAME_FLOOR_MAX_DZ;
    // `navigateDirectNoclip` aborts same-landblock tall vertical hops without a walkable ramp path.
    if (noclip && isTallVerticalHop && !routeMap.has(cid)) continue;
    const pos = resolveCellFloorPosition(cell);
    const distFromSelf = worldDistance(hopStartPos, pos) ?? 0;
    if (distFromSelf < 6.0) continue;
    const minThreat = allHostiles.reduce(
      (min, h) => Math.min(min, h.position ? distance3d(pos.coords, h.position.coords) : 99),
      99,
    );
    const clampedSafety = Math.min(
      minThreat,
      noclip ? INDOOR_FLEE_NOCLIP_SAFE_THREAT_CAP_M : INDOOR_FLEE_SAFE_THREAT_CAP_M,
    );
    const breaksLos =
      activeThreatCells && activeThreatCells.size > 0
        ? !cell.visibleCells.some((vc) => activeThreatCells.has(toUint32(vc)))
        : false;
    // Only reward LoS breaks, cross-floor separation, or cleared-trail cells when the pocket itself stays clear.
    const losBonus =
      breaksLos && minThreat >= INDOOR_FLEE_MIN_SAFE_THREAT_M
        ? noclip
          ? INDOOR_FLEE_NOCLIP_LOS_BREAK_BONUS
          : INDOOR_FLEE_LOS_BREAK_BONUS
        : 0;
    const crossFloorBonus =
      noclip && dz > INDOOR_FLEE_SAME_FLOOR_DZ_M && minThreat >= INDOOR_FLEE_MIN_SAFE_THREAT_M
        ? INDOOR_FLEE_NOCLIP_CROSS_FLOOR_BONUS
        : 0;
    const inSafeTrail = Boolean(safeCellIds?.has(cid));
    const safeTrailBonus =
      inSafeTrail && minThreat >= INDOOR_FLEE_MIN_SAFE_THREAT_M ? INDOOR_FLEE_SAFE_TRAIL_BONUS : 0;
    const routePenalty =
      noclip && !isTallVerticalHop
        ? 0
        : computeIndoorRoutePenalty(
            hopStartPos,
            pos,
            allHostiles,
            routeMap.get(cid),
            activeThreatCells,
          );
    const distPenalty =
      distFromSelf * (noclip ? INDOOR_FLEE_NOCLIP_DIST_PENALTY : INDOOR_FLEE_DIST_PENALTY);
    const shortHopPenalty =
      noclip && !breaksLos && distFromSelf < INDOOR_FLEE_NOCLIP_MIN_HOP_DIST_M
        ? INDOOR_FLEE_NOCLIP_SHORT_HOP_PENALTY
        : 0;
    const score =
      clampedSafety -
      distPenalty -
      shortHopPenalty +
      losBonus +
      crossFloorBonus +
      safeTrailBonus -
      routePenalty;
    candidates.push({ cellId: cid, pos, score, breaksLos, inSafeTrail });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, 6);
}

/**
 * Extract outdoor-exit flee targets from `topology` when an indoor building (such as a small
 * outdoor hut/tower) has no indoor room far enough to escape. Pushes past the doorway sill along
 * `-inwardNormal` so the character exits into open terrain instead of stopping at the threshold.
 */
function buildOutdoorPortalExitTargets(
  topology: LiveApiSchemas["WorldCellsView"] | null,
  hopStartPos: LiveApiSchemas["WorldPosition"],
  exitPushM: number,
): Array<{ pos: LiveApiSchemas["WorldPosition"]; breaksLos: boolean }> {
  if (!topology) return [];
  const selfBlock = landblockBlock(toUint32(hopStartPos.landblockId));
  const pushDist = Math.min(Math.max(exitPushM * 0.5, 12), 25);
  const targets: Array<{ pos: LiveApiSchemas["WorldPosition"]; dist: number; breaksLos: boolean }> =
    [];
  for (const cell of topology.cells) {
    const cid = toUint32(cell.cellId);
    if (landblockBlock(cid) !== selfBlock) continue;
    for (const portal of cell.portals) {
      if (!portal.isOutdoor) continue;
      const nx = portal.inwardNormal?.x ?? 0;
      const ny = portal.inwardNormal?.y ?? 0;
      const nLen = Math.hypot(nx, ny);
      const dx = nLen > 0.1 ? -(nx / nLen) * pushDist : 0;
      const dy = nLen > 0.1 ? -(ny / nLen) * pushDist : 0;
      // Anchor on the outdoor surface of `selfBlock` and wrap across 192m block borders cleanly
      // so the exit target carries a valid outdoor `landblockId` rather than the indoor cell ID.
      const sillOutdoor: LiveApiSchemas["WorldPosition"] = {
        landblockId: selfBlock,
        coords: portal.floorCenter,
        rotation: IDENTITY_ROTATION,
      };
      const pos = offsetOutdoorPosition(sillOutdoor, dx, dy, portal.floorCenter.z);
      const fromXY = outdoorGlobalXY(hopStartPos);
      const toXY = outdoorGlobalXY(pos);
      const dist = Math.hypot(toXY.x - fromXY.x, toXY.y - fromXY.y);
      if (dist >= MIN_FLEE_HOP_PROGRESS_M) {
        targets.push({ pos, dist, breaksLos: true });
      }
    }
  }
  targets.sort((a, b) => a.dist - b.dist);
  return targets.slice(0, 4).map(({ pos, breaksLos }) => ({ pos, breaksLos }));
}

/** Ranked outdoor flee candidate ray scored by corridor, endpoint, and anti-backtrack safety. */
export interface OutdoorFleeCandidate {
  pos: LiveApiSchemas["WorldPosition"];
  angleOffsetRad: number;
  score: number;
  corridorThreat: number;
  endpointThreat: number;
  backtrackPenalty: number;
}

function computeOutdoorFleeBaseVector(
  selfPos: LiveApiSchemas["WorldPosition"],
  hostiles: readonly LiveApiSchemas["EntitySummary"][],
  fleeStartPos?: LiveApiSchemas["WorldPosition"] | null,
): { ux: number; uy: number } {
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
  if (fleeStartPos && !isIndoorLandblock(fleeStartPos.landblockId)) {
    const startGlobal = outdoorGlobalXY(fleeStartPos);
    const dx = selfGlobal.x - startGlobal.x;
    const dy = selfGlobal.y - startGlobal.y;
    const startDist = Math.hypot(dx, dy);
    if (startDist >= OUTDOOR_FLEE_START_MIN_DIST_M) {
      const weight = OUTDOOR_FLEE_START_REPEL_WEIGHT / Math.max(startDist, 8.0);
      rx += (dx / startDist) * weight;
      ry += (dy / startDist) * weight;
    }
  }
  const rLen = Math.hypot(rx, ry);
  return rLen > 0.05 ? { ux: rx / rLen, uy: ry / rLen } : { ux: 0, uy: -1 };
}

/**
 * Score all candidate outdoor flee rays (`FLEE_HEADING_OFFSETS_RAD`) against hostiles along the
 * travel segment, hostiles near the landing endpoint, and backtracking toward `fleeStartPos`.
 */
export function rankOutdoorFleeDestinations(
  selfPos: LiveApiSchemas["WorldPosition"],
  hostiles: readonly LiveApiSchemas["EntitySummary"][],
  hopDistanceM = DEFAULT_OUTDOOR_FLEE_HOP_M,
  fleeStartPos?: LiveApiSchemas["WorldPosition"] | null,
): OutdoorFleeCandidate[] {
  const selfGlobal = outdoorGlobalXY(selfPos);
  const base = computeOutdoorFleeBaseVector(selfPos, hostiles, fleeStartPos);
  const outdoorHostiles = hostiles
    .filter((h) => h.position && !isIndoorLandblock(h.position.landblockId))
    .map((h) => outdoorGlobalXY(h.position as LiveApiSchemas["WorldPosition"]));
  const startGlobal =
    fleeStartPos && !isIndoorLandblock(fleeStartPos.landblockId)
      ? outdoorGlobalXY(fleeStartPos)
      : null;
  const checkStartBacktrack =
    startGlobal !== null &&
    Math.hypot(selfGlobal.x - startGlobal.x, selfGlobal.y - startGlobal.y) >=
      OUTDOOR_FLEE_START_MIN_DIST_M;

  const candidates: OutdoorFleeCandidate[] = [];
  for (const angleOffsetRad of FLEE_HEADING_OFFSETS_RAD) {
    const cos = Math.cos(angleOffsetRad);
    const sin = Math.sin(angleOffsetRad);
    const ux = base.ux * cos - base.uy * sin;
    const uy = base.ux * sin + base.uy * cos;
    const dest = offsetOutdoorPosition(
      selfPos,
      ux * hopDistanceM,
      uy * hopDistanceM,
      selfPos.coords.z,
    );
    const destGlobal = outdoorGlobalXY(dest);

    let corridorThreat = 0;
    let endpointThreat = 0;
    for (const hPos of outdoorHostiles) {
      const { dist: segDist, t } = projectPointToSegment2d(
        selfGlobal.x,
        selfGlobal.y,
        destGlobal.x,
        destGlobal.y,
        hPos.x,
        hPos.y,
      );
      if (t >= OUTDOOR_FLEE_CORRIDOR_MIN_T && segDist < OUTDOOR_FLEE_CORRIDOR_RADIUS_M) {
        const prox = 1 - segDist / OUTDOOR_FLEE_CORRIDOR_RADIUS_M;
        corridorThreat += prox * prox * OUTDOOR_FLEE_CORRIDOR_PENALTY;
      }
      const endDist = Math.hypot(hPos.x - destGlobal.x, hPos.y - destGlobal.y);
      if (endDist < OUTDOOR_FLEE_ENDPOINT_RADIUS_M) {
        const prox = 1 - endDist / OUTDOOR_FLEE_ENDPOINT_RADIUS_M;
        endpointThreat += prox * prox * OUTDOOR_FLEE_ENDPOINT_PENALTY;
      }
    }

    let backtrackPenalty = 0;
    if (checkStartBacktrack && startGlobal !== null) {
      const { dist: startSegDist, t: startT } = projectPointToSegment2d(
        selfGlobal.x,
        selfGlobal.y,
        destGlobal.x,
        destGlobal.y,
        startGlobal.x,
        startGlobal.y,
      );
      const startEndDist = Math.hypot(startGlobal.x - destGlobal.x, startGlobal.y - destGlobal.y);
      if (
        (startT >= OUTDOOR_FLEE_CORRIDOR_MIN_T &&
          startSegDist < OUTDOOR_FLEE_START_REPEL_RADIUS_M) ||
        startEndDist < OUTDOOR_FLEE_START_REPEL_RADIUS_M
      ) {
        const closest = Math.min(
          startT >= OUTDOOR_FLEE_CORRIDOR_MIN_T ? startSegDist : Infinity,
          startEndDist,
        );
        const prox = Math.max(0, 1 - closest / OUTDOOR_FLEE_START_REPEL_RADIUS_M);
        backtrackPenalty = Math.max(0.5, prox) * OUTDOOR_FLEE_START_REPEL_PENALTY;
      }
    }

    const score =
      Math.cos(angleOffsetRad) * OUTDOOR_FLEE_HEADING_BONUS -
      corridorThreat -
      endpointThreat -
      backtrackPenalty;
    candidates.push({
      pos: dest,
      angleOffsetRad,
      score,
      corridorThreat,
      endpointThreat,
      backtrackPenalty,
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates;
}

/**
 * Compute an outdoor flee target `hopDistanceM` meters away from nearby hostiles (and optionally
 * `fleeStartPos`). When `angleOffsetRad` is omitted, returns the safest ray across
 * `FLEE_HEADING_OFFSETS_RAD` scored by corridor + endpoint threats; when specified, returns the
 * exact heading rotated by `angleOffsetRad` from the weighted away vector.
 */
export function chooseFleeDestination(
  selfPos: LiveApiSchemas["WorldPosition"],
  hostiles: readonly LiveApiSchemas["EntitySummary"][],
  hopDistanceM = DEFAULT_OUTDOOR_FLEE_HOP_M,
  angleOffsetRad?: number,
  fleeStartPos?: LiveApiSchemas["WorldPosition"] | null,
): LiveApiSchemas["WorldPosition"] {
  if (angleOffsetRad === undefined) {
    const ranked = rankOutdoorFleeDestinations(selfPos, hostiles, hopDistanceM, fleeStartPos);
    const best = ranked[0];
    if (best) return best.pos;
  }
  const base = computeOutdoorFleeBaseVector(selfPos, hostiles, fleeStartPos);
  const offset = angleOffsetRad ?? 0;
  const cos = Math.cos(offset);
  const sin = Math.sin(offset);
  const ux = base.ux * cos - base.uy * sin;
  const uy = base.ux * sin + base.uy * cos;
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
    const threats = await assessNearbyThreats(ctx.client, s.position, livingHostiles, {
      visibleRangeM: safeRadiusM,
      signal: ctx.signal,
    });
    return threats.visibleHostiles.length;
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
 * stopping once completely clear or meaningfully safer than the starting threat baseline.
 */
export async function fleeToSafety(
  ctx: TaskContext,
  options: FleeOptions = {},
): Promise<FleeResult> {
  const maxHops = Math.max(1, options.maxHops ?? 3);
  const hopDistanceM = Math.max(20, options.hopDistanceM ?? DEFAULT_OUTDOOR_FLEE_HOP_M);
  const safeRadiusM = Math.max(12, options.safeRadiusM ?? DEFAULT_FLEE_SAFE_RADIUS_M);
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
  let activeAttackers = 0;
  let lastHpDropping = false;
  let stopMode: FleeStopMode = "continue";
  let baselineThreat: FleeThreatSnapshot | null = null;
  let prevHp: number | null = null;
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
      stopMode = "continue";
      break;
    }
    await runSurvivalReflex(ctx, self, survivalResources, survivalConfig);

    const indoor = isIndoorLandblock(self.position.landblockId);
    const hpDropping = prevHp !== null && self.health < prevHp;
    prevHp = self.health;
    lastHpDropping = hpDropping;
    const recentAttackerSet = new Set(combat?.recentAttackers ?? []);
    // Flee breaks leash once no eligible hostile has LoS AND HP is no longer dropping (so shutting
    // a door or rounding a corner actually escapes, while active non-LoS drains still keep us moving).
    const threats = await assessNearbyThreats(ctx.client, self.position, monsters, {
      indoor,
      recentAttackers: recentAttackerSet,
      visibleRangeM: safeRadiusM,
      includeRecentWithoutLos: false,
      hpDropping,
      signal: ctx.signal,
    });
    const nearbyThreats = threats.visibleHostiles;
    remainingHostiles = nearbyThreats.length;
    activeAttackers = threats.immediateAttackers.length;
    const closestAttackerM = threats.immediateAttackers.reduce((min, a) => {
      const dist =
        a.distanceToSelf ??
        (self.position && a.position ? (worldDistance(self.position, a.position) ?? 0) : 0);
      return Math.min(min, dist);
    }, Number.POSITIVE_INFINITY);
    const movedFromStartM = startPos ? (worldDistance(startPos, self.position) ?? 0) : 0;
    const snapshot: FleeThreatSnapshot = {
      activeAttackers,
      nearbyHostiles: remainingHostiles,
      closestAttackerM,
      hpDropping,
      movedFromStartM,
    };
    if (baselineThreat === null) {
      baselineThreat = snapshot;
    }

    const decision = evaluateFleeStop(snapshot, baselineThreat, hops);
    if (decision.stop) {
      escaped = decision.escaped;
      stopMode = decision.mode;
      break;
    }
    if (hop >= maxHops) break;

    hops++;
    ctx.hud.setProgress([
      `- [ ] Fleeing aggro (hop **${hops}/${maxHops}**, ${remainingHostiles} nearby hostiles)...`,
    ]);

    const hopStartPos = self.position;
    const tryFleeTargets = async (
      targets: readonly {
        pos: LiveApiSchemas["WorldPosition"];
        cellId?: number;
        breaksLos?: boolean;
      }[],
      arrivalDistance: number,
      doorPolicy: DoorPolicy = "avoid",
      markTried = true,
    ): Promise<boolean> => {
      const fromCellId = toUint32(hopStartPos.landblockId);
      const fromCell = formatHexId(fromCellId);
      for (const target of targets) {
        await ctx.checkpoint();
        if (ctx.signal.aborted) break;
        if (markTried && target.cellId !== undefined) {
          triedIndoorCellIds.add(target.cellId);
        }
        const nav = await navigateToPosition(ctx, target.pos, {
          arrivalDistance,
          ignoreHostileBlockers: true,
          survivalConfig,
          maxSteps: 12,
          doorPolicy,
        }).catch((err) => {
          if (err instanceof PausedInterruptedError || ctx.signal.aborted) throw err;
          return null;
        });
        const afterHop = await ctx.client.getSelf(ctx.signal).catch(() => null);
        if (
          !nav?.reached &&
          (!afterHop?.position || afterHop.health <= 0 || didTeleportFromStart(afterHop.position))
        ) {
          return false;
        }
        let progressM = afterHop?.position
          ? (worldDistance(hopStartPos, afterHop.position) ?? 0)
          : 0;
        // Indoor-to-outdoor exits crossing a 192m building border return null from `worldDistance`;
        // measure continuous XY distance when transitioning between indoor and outdoor frames.
        if (
          progressM === 0 &&
          afterHop?.position &&
          isIndoorLandblock(hopStartPos.landblockId) !==
            isIndoorLandblock(afterHop.position.landblockId)
        ) {
          const fromXY = outdoorGlobalXY(hopStartPos);
          const toXY = outdoorGlobalXY(afterHop.position);
          progressM = Math.hypot(toXY.x - fromXY.x, toXY.y - fromXY.y);
        }
        const landedCell = afterHop?.position ? toUint32(afterHop.position.landblockId) : null;
        const changedCell = landedCell !== null && landedCell !== fromCellId;
        const meaningfulProgress =
          progressM >= MIN_FLEE_HOP_PROGRESS_M ||
          (changedCell && progressM >= MIN_FLEE_CELL_CHANGE_PROGRESS_M);
        if (meaningfulProgress) {
          if (target.cellId !== undefined) {
            triedIndoorCellIds.add(target.cellId);
          }
          if (landedCell !== null) {
            triedIndoorCellIds.add(landedCell);
          }
          const toCell = formatHexId(landedCell ?? toUint32(target.pos.landblockId));
          ctx.beat?.(
            "nav",
            `Flee hop ${hops}: ${fromCell} -> ${toCell} (${Math.round(progressM)}m, ${doorPolicy}${target.breaksLos ? ", LoS-break" : ""})`,
            {
              hop: hops,
              fromCell,
              toCell,
              progressM: Math.round(progressM),
              doorPolicy,
              breaksLos: Boolean(target.breaksLos),
              reached: Boolean(nav?.reached),
            },
          );
          return true;
        }
        // Reject tiny in-cell wiggles (e.g. a 5m step inside a 2-room hut) even if nav reported
        // `reached`, and mark the target tried so the next hop cannot ping-pong back to it.
        if (nav?.reached && target.cellId !== undefined) {
          triedIndoorCellIds.add(target.cellId);
        }
      }
      return false;
    };

    if (indoor) {
      const fromCellId = toUint32(hopStartPos.landblockId);
      triedIndoorCellIds.add(fromCellId);
      evictSafeIndoorCell(ctx.state, fromCellId);
      const allHostiles = monsters.filter((m) => m.isHostile && !m.isDead && m.position != null);
      const threatPool = allHostiles.length > 0 ? allHostiles : nearbyThreats;
      const activeThreatCells = new Set<number>();
      for (const h of nearbyThreats) {
        if (h.position != null) {
          activeThreatCells.add(toUint32(h.position.landblockId));
        }
      }
      const [topology, nearbyPortals] = await Promise.all([
        ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null),
        ctx.client
          .getEntities(
            { category: "portal", maxDistance: 90, limit: 100, worldOnly: true },
            ctx.signal,
          )
          .catch(() => [] as LiveApiSchemas["EntitySummary"][]),
      ]);
      const safeCellIds = loadSafeIndoorCells(ctx.state, hopStartPos.landblockId);
      let moved = false;
      if (ctx.profile.useDirectNoclipNav) {
        // On noclip clients, walls and closed doors do not block horizontal movement: rank full
        // ramp-eligible topology immediately, favoring LoS-broken and cross-floor safe pockets.
        const noclipCandidates = selectIndoorFleeCandidates(
          topology,
          hopStartPos,
          threatPool,
          triedIndoorCellIds,
          INDOOR_FLEE_RAMP_DZ_M,
          activeThreatCells,
          safeCellIds,
          { noclip: true, portals: nearbyPortals },
        );
        moved =
          noclipCandidates.length > 0 &&
          (await tryFleeTargets(noclipCandidates, 2.0, "avoid", false));
      } else {
        const sameFloor = selectIndoorFleeCandidates(
          topology,
          hopStartPos,
          threatPool,
          triedIndoorCellIds,
          INDOOR_FLEE_SAME_FLOOR_DZ_M,
          activeThreatCells,
          safeCellIds,
          { portals: nearbyPortals },
        );
        moved = sameFloor.length > 0 && (await tryFleeTargets(sameFloor, 2.0, "avoid", false));
        if (!moved && !ctx.signal.aborted) {
          // Closed doors or steep ramps can trap pure same-floor `avoid` flees (e.g. LVL -4 rooms).
          // Retry same-floor cells opening unlocked doors first, then expand vertically to ramps/stairs.
          if (sameFloor.length > 0) {
            moved = await tryFleeTargets(sameFloor, 2.0, "open-only", true);
          }
          if (!moved && !ctx.signal.aborted) {
            const rampCandidates = selectIndoorFleeCandidates(
              topology,
              hopStartPos,
              threatPool,
              triedIndoorCellIds,
              INDOOR_FLEE_RAMP_DZ_M,
              activeThreatCells,
              safeCellIds,
              { portals: nearbyPortals },
            );
            if (rampCandidates.length > 0) {
              moved = await tryFleeTargets(rampCandidates, 2.0, "open-only", true);
            }
          }
        }
      }
      if (!moved && !ctx.signal.aborted) {
        const outdoorExits = buildOutdoorPortalExitTargets(topology, hopStartPos, hopDistanceM);
        if (outdoorExits.length > 0) {
          moved = await tryFleeTargets(
            outdoorExits,
            DEFAULT_OUTDOOR_FLEE_ARRIVAL_M,
            ctx.profile.useDirectNoclipNav ? "avoid" : "open-only",
            false,
          );
        }
      }
      if (!moved) {
        break;
      }
    } else {
      const repellers = monsters.filter((m) => m.isHostile && !m.isDead && m.position != null);
      const escapeTargets = rankOutdoorFleeDestinations(
        hopStartPos,
        repellers,
        hopDistanceM,
        startPos,
      );
      if (!(await tryFleeTargets(escapeTargets, DEFAULT_OUTDOOR_FLEE_ARRIVAL_M))) {
        break;
      }
    }
  }

  // Brief recovery pause once safe: lie down only when fully clear; when merely safer (unaggroed
  // bystanders or distant attackers remain), stay standing in combat stance and run reflex heals.
  if (escaped && recoverVitals) {
    if (stopMode === "clear") {
      const restRes = await restToRecoverVitals(ctx, {
        safeRadiusM,
        targetHpFrac: 0.8,
        targetStamFrac: 0.65,
        maxWaitMs: 12_000,
        hudPrefix: "Escaped aggro — recovering vitals",
      });
      if (restRes.threatened) {
        escaped = false;
        stopMode = "continue";
        remainingHostiles = restRes.remainingHostiles;
      } else if (!restRes.recovered) {
        const postRestSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
        if (postRestSelf) {
          await runSurvivalReflex(ctx, postRestSelf, survivalResources, DEFAULT_SURVIVAL_CONFIG);
        }
      }
    } else {
      const postFleeSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
      if (postFleeSelf) {
        await runSurvivalReflex(ctx, postFleeSelf, survivalResources, DEFAULT_SURVIVAL_CONFIG);
      }
    }
  }

  const endSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
  const distanceMoved =
    startPos && endSelf?.position ? (worldDistance(startPos, endSelf.position) ?? 0) : 0;
  const teleported = didTeleportFromStart(endSelf?.position);
  if (teleported || (endSelf !== null && endSelf.health <= 0)) {
    escaped = false;
    stopMode = "continue";
  }
  // Only mark the destination safe when fully clear; `stopMode === "safer"` still has active
  // attackers or nearby hostiles and would poison future flees into ping-ponging back to it.
  if (
    escaped &&
    stopMode === "clear" &&
    endSelf?.position &&
    isIndoorLandblock(endSelf.position.landblockId)
  ) {
    recordSafeIndoorCell(ctx.state, endSelf.position.landblockId);
  }
  const baselineAttackers = baselineThreat?.activeAttackers ?? activeAttackers;
  ctx.beat?.(
    "nav",
    teleported
      ? `Flee interrupted by teleport/death (${Math.round(distanceMoved)}m)`
      : escaped
        ? stopMode === "safer"
          ? `Fled to safety (safer: ${baselineAttackers}->${activeAttackers} attackers, ${remainingHostiles} nearby) in ${hops} hop(s) (${Math.round(distanceMoved)}m)`
          : `Fled to safety in ${hops} hop(s) (${Math.round(distanceMoved)}m)`
        : `Flee incomplete after ${hops} hop(s) (${remainingHostiles} hostiles still nearby)`,
    {
      escaped,
      stopMode,
      hops,
      distanceMoved: Math.round(distanceMoved),
      remainingHostiles,
      activeAttackers,
      baselineAttackers,
      hpDropping: lastHpDropping,
      teleported,
    },
  );
  return {
    escaped,
    hops,
    distanceMoved: Math.round(distanceMoved),
    remainingHostiles,
    activeAttackers,
    hpDropping: lastHpDropping,
    stopMode,
  };
}
