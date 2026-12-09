import type { LiveApiSchemas } from "../protocol/types.js";
import { LiveApiError } from "./client.js";
import {
  IDENTITY_ROTATION,
  makePathGoal,
  offsetOutdoorPosition,
  resolveCellFloorPosition,
} from "./nav-primitives.js";
import {
  DEFAULT_SURVIVAL_CONFIG,
  loadSurvivalResources,
  runSurvivalReflex,
  type SurvivalConfig,
} from "./reflex.js";
import { distance2d, isIndoorLandblock, toUint32, worldDistance } from "./spatial.js";
import { extractSkillLevels, pickBestSpell } from "./spell-helpers.js";
import { ensureCombatMode, PausedInterruptedError, type TaskContext } from "./task-runtime.js";

export type CombatStyle = "melee" | "missile" | "magic";

/** Movement & positioning posture during combat (`auto` picks `kite`/`pull` for ranged/magic and `stand` for melee). */
export type CombatTactic = "auto" | "kite" | "pull" | "stand";

const ALL_OFFENSIVE_ELEMENTS = ["frost", "lightning", "flame", "shock", "force", "acid"] as const;
const SAME_FLOOR_MAX_DZ = 3.5;
const KITE_RETREAT_TRIGGER_M = 4.5;
const KITE_INTERRUPT_COOLDOWN_MS = 2_200;
const MAGIC_STRAFE_REFRESH_MS = 260;
const MAGIC_STRAFE_PULSE_MS = 450;
const ORBIT_FLIP_INTERVAL_MS = 12_000;
const COVER_HP_THRESHOLD = 0.6;
const COMBAT_TICK_MS = 260;

/**
 * Return true if any alive hostile monster is vertically on the same floor (`|dz| <= 3.5m`),
 * optionally restricted to active attackers (`targetingOnly`).
 */
export function hasSameFloorHostile(
  monsters: readonly LiveApiSchemas["EntitySummary"][],
  selfZ: number,
  options?: { targetingOnly?: boolean; recentAttackers?: ReadonlySet<number> },
): boolean {
  return monsters.some((m) => {
    if (m.isDead || !m.isHostile) return false;
    if (options?.targetingOnly && !m.isTargetingSelf && !options.recentAttackers?.has(m.guid)) {
      return false;
    }
    const mZ = m.position?.coords.z;
    return mZ === undefined || Math.abs(mZ - selfZ) <= SAME_FLOOR_MAX_DZ;
  });
}

/** Select the highest-priority alive hostile from nearby entities. */
export function pickHostileTarget(
  entities: LiveApiSchemas["EntitySummary"][],
  options: {
    selfGuid: number;
    preferredGuid?: number | null;
    preferredName?: string | null;
    maxDistance: number;
    obstructedCooldowns?: Map<number, number>;
    defensiveOnly?: boolean;
    recentAttackers?: ReadonlySet<number>;
  },
): LiveApiSchemas["EntitySummary"] | null {
  const now = Date.now();
  const isAttacker = (e: LiveApiSchemas["EntitySummary"]): boolean =>
    e.isTargetingSelf || Boolean(options.recentAttackers?.has(e.guid));

  const candidates = entities.filter((e) => {
    if (e.guid === options.selfGuid || e.container !== null || e.wielder !== null) {
      return false;
    }
    if (e.isDead || !e.isHostile) {
      return false;
    }
    if (options.defensiveOnly && !isAttacker(e)) {
      return false;
    }
    if (
      e.distanceToSelf === null ||
      e.distanceToSelf === undefined ||
      e.distanceToSelf > options.maxDistance
    ) {
      return false;
    }
    const cooldownUntil = options.obstructedCooldowns?.get(e.guid);
    if (cooldownUntil !== undefined && cooldownUntil > now) {
      return false;
    }
    return true;
  });

  if (candidates.length === 0) {
    return null;
  }

  if (options.preferredGuid !== undefined && options.preferredGuid !== null) {
    const exact = candidates.find((c) => c.guid === options.preferredGuid);
    if (exact) {
      return exact;
    }
  }

  if (options.preferredName) {
    const needle = options.preferredName.toLowerCase();
    const byName = candidates.find((c) => c.name.toLowerCase().includes(needle));
    if (byName) {
      return byName;
    }
  }

  candidates.sort((a, b) => {
    const aAggro = isAttacker(a) ? 0 : 1;
    const bAggro = isAttacker(b) ? 0 : 1;
    if (aAggro !== bAggro) {
      return aAggro - bAggro;
    }
    // Focus-fire: finish already-damaged targets before opening on a fresh 100% mob.
    const aHp = a.healthFraction ?? 1;
    const bHp = b.healthFraction ?? 1;
    const aDamaged = aHp < 0.99 ? 0 : 1;
    const bDamaged = bHp < 0.99 ? 0 : 1;
    if (aDamaged !== bDamaged) {
      return aDamaged - bDamaged;
    }
    if (aDamaged === 0 && Math.abs(aHp - bHp) > 0.05) {
      return aHp - bHp;
    }
    return (a.distanceToSelf ?? 999) - (b.distanceToSelf ?? 999);
  });
  return candidates[0] ?? null;
}

/**
 * Batch-verify chest-height line-of-sight (`z + 1.2 m`) to candidate targets via `POST /v1/preview` `raycast`.
 * Returns a map of `guid -> hasClearLos`.
 */
export async function checkTargetsLineOfSight(
  ctx: TaskContext,
  targets: LiveApiSchemas["EntitySummary"][],
): Promise<Map<number, boolean>> {
  const result = new Map<number, boolean>();
  const batch = targets.slice(0, 64);
  if (batch.length === 0) {
    return result;
  }

  const rays: LiveApiSchemas["RaycastSpec"][] = batch.map((target) => {
    const pose = target.bodyPosition ?? target.position;
    return {
      from: null,
      to: {
        landblockId: pose.landblockId >>> 0,
        coords: {
          x: pose.coords.x,
          y: pose.coords.y,
          z: pose.coords.z + 1.2,
        },
        rotation: pose.rotation,
      },
    };
  });

  const preview = await ctx.client.preview(
    {
      kind: "raycast",
      includeDynamicDoors: true,
      rays,
    },
    ctx.signal,
  );

  if (preview.kind === "raycast") {
    for (let i = 0; i < batch.length; i++) {
      const target = batch[i];
      const hit = preview.results[i];
      if (target) {
        result.set(target.guid, hit ? !hit.hit : true);
      }
    }
  }

  return result;
}

/** Infer default combat style from the character's current stance and equipped gear. */
export function inferCombatStyle(
  self: LiveApiSchemas["SelfView"],
  equipment: LiveApiSchemas["EquipmentView"],
  explicit?: string,
): CombatStyle {
  if (explicit === "melee" || explicit === "missile" || explicit === "magic") {
    return explicit;
  }
  if (self.combatMode === "melee" || self.combatMode === "missile" || self.combatMode === "magic") {
    return self.combatMode;
  }

  const names = equipment.items.map((i) => (i.name ?? "").toLowerCase()).join(" ");
  if (/bow|crossbow|atlatl|dart|throwing/i.test(names)) {
    return "missile";
  }
  if (/wand|orb|staff|scepter|focus/i.test(names)) {
    return "magic";
  }
  return "melee";
}

export interface EngageCombatOptions {
  /** Maximum target acquisition radius in meters (default `30`). */
  maxRange?: number;
  /** Stop after killing the first engaged target. */
  singleOnly?: boolean;
  /** Restrict targets to hostiles currently targeting or recently attacking self. */
  defensiveOnly?: boolean;
  /** Optional hard cap on kills before returning (useful for inline blocker clearing). */
  maxKills?: number;
  /** Optional time budget in milliseconds before returning cleanly. */
  maxDurationMs?: number;
  /** Explicit combat mode override (`melee` | `missile` | `magic`). */
  explicitMode?: string;
  /** Explicit offensive spell name override. */
  explicitSpell?: string;
  /** Explicit target entity GUID. */
  targetGuid?: number | null;
  /** Explicit case-insensitive target name substring. */
  targetName?: string | null;
  /** Movement & positioning posture (`auto` | `kite` | `pull` | `stand`, default `"auto"`). */
  tactic?: CombatTactic;
  /** Optional survival reflex config override. */
  survivalConfig?: SurvivalConfig;
  /** Optional prefix shown on HUD progress lines (e.g. `"Clearing blocker"`). */
  hudPrefix?: string;
}

export interface EngageCombatResult {
  kills: number;
  style: CombatStyle;
  reason: "cleared" | "single-done" | "max-kills" | "timed-out" | "no-spell" | "aborted";
  lastTargetGuid: number | null;
}

function spellElement(spellName: string): string | null {
  const lower = spellName.toLowerCase();
  if (/frost|cold/.test(lower)) return "frost";
  if (/flame|fire/.test(lower)) return "flame";
  if (/lightning/.test(lower)) return "lightning";
  if (/shock|bludgeon/.test(lower)) return "shock";
  if (/acid/.test(lower)) return "acid";
  if (/force|pierc/.test(lower)) return "force";
  if (/blade/.test(lower)) return "blade";
  return null;
}

function preferredElementsForTarget(targetName?: string): string[] {
  const lower = (targetName ?? "").toLowerCase();
  if (/magma|fire|flame|lava|ember|pyre|efreet|inferno|hellfire/.test(lower)) {
    return ["frost", "shock", "force", "lightning"];
  }
  if (/ice|frost|snow|glacial|frozen|cold/.test(lower)) {
    return ["flame", "shock", "lightning", "force"];
  }
  if (
    /undead|skeleton|lich|zombie|wight|reaper|revenant|wraith|mummy|spectre|aerfalle/.test(lower)
  ) {
    return ["flame", "shock", "force", "frost"];
  }
  if (/mist|nubilous|vapor|cloud|steam|water/.test(lower)) {
    return ["frost", "acid", "lightning", "force"];
  }
  if (/golem|gargoyle|construct|statue|crystal/.test(lower)) {
    return ["shock", "frost", "lightning", "force"];
  }
  if (/acid|slime|ooze|reedshark|olthoi/.test(lower)) {
    return ["lightning", "flame", "frost", "force"];
  }
  return ["force", "frost", "lightning", "flame", "shock", "acid"];
}

function selectVulnSpellForAttack(
  knownSpells: LiveApiSchemas["SpellDefinitionView"][],
  attackSpell: LiveApiSchemas["SpellDefinitionView"],
  skillLevels?: ReadonlyMap<string, number>,
): LiveApiSchemas["SpellDefinitionView"] | null {
  const lower = attackSpell.name.toLowerCase();
  let vulnElement: string | null = null;
  if (/frost|cold/.test(lower)) vulnElement = "cold";
  else if (/flame|fire/.test(lower)) vulnElement = "fire";
  else if (/lightning/.test(lower)) vulnElement = "lightning";
  else if (/shock|bludgeon/.test(lower)) vulnElement = "bludgeoning";
  else if (/acid/.test(lower)) vulnElement = "acid";
  else if (/blade/.test(lower)) vulnElement = "blade";
  else if (/force|pierc/.test(lower)) vulnElement = "piercing";

  if (!vulnElement) return null;
  return pickBestSpell(
    knownSpells,
    new RegExp(`${vulnElement}\\s+vulnerability\\s+other`, "i"),
    (s) => !s.isBeneficial && s.castingRoute === "selected-target",
    skillLevels,
  );
}

function selectOffensiveSpell(
  knownSpells: LiveApiSchemas["SpellDefinitionView"][],
  skillLevels?: ReadonlyMap<string, number>,
  explicitName?: string,
  targetName?: string,
  excludeElements?: ReadonlySet<string>,
): LiveApiSchemas["SpellDefinitionView"] | null {
  const isTargetedAttack = (s: LiveApiSchemas["SpellDefinitionView"]) =>
    !s.isBeneficial && s.castingRoute === "selected-target";

  if (explicitName) {
    const escaped = explicitName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exact = pickBestSpell(
      knownSpells,
      new RegExp(escaped, "i"),
      (s) => !s.isBeneficial,
      skillLevels,
    );
    if (exact) return exact;
  }

  const ordered = [...preferredElementsForTarget(targetName), ...ALL_OFFENSIVE_ELEMENTS].filter(
    (el, idx, arr) => arr.indexOf(el) === idx && !excludeElements?.has(el),
  );
  // Prefer accurate single-target Bolts/Waves/Streaks matching target weakness over Arcs.
  for (const el of ordered) {
    const direct = pickBestSpell(
      knownSpells,
      new RegExp(
        `\\b${el}\\b.*\\b(bolt|wave|streak)\\b|\\b(bolt|wave|streak)\\b.*\\b${el}\\b`,
        "i",
      ),
      isTargetedAttack,
      skillLevels,
    );
    if (direct) return direct;
  }
  for (const el of ordered) {
    const anyForm = pickBestSpell(
      knownSpells,
      new RegExp(`\\b${el}\\b.*\\b(arc|blast|bolt|wave|streak)\\b`, "i"),
      isTargetedAttack,
      skillLevels,
    );
    if (anyForm) return anyForm;
  }

  const fallback = pickBestSpell(
    knownSpells,
    /(bolt|wave|streak|arc|blast|nether|curse)/i,
    isTargetedAttack,
    skillLevels,
  );
  if (fallback) return fallback;

  return pickBestSpell(knownSpells, /.+/, isTargetedAttack, skillLevels);
}

// ---------------------------------------------------------------------------
// Dynamic combat positioning (concurrent kite, orbit, pull, and LoS cover)
// ---------------------------------------------------------------------------

/** Resolve the active concrete movement tactic (`stand` | `kite` | `pull`) for the current encounter. */
export function resolveCombatTactic(
  style: CombatStyle,
  requested: CombatTactic,
  nearbyHostileCount: number,
  hasIndoorAnchor: boolean,
): "stand" | "kite" | "pull" {
  if (requested !== "auto") return requested;
  if (style === "melee") return "stand";
  if (hasIndoorAnchor && nearbyHostileCount >= 4) return "pull";
  return "kite";
}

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
function pickCornerEscapePoint(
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
          coords: { x: cand.pos.coords.x, y: cand.pos.coords.y, z: cand.pos.coords.z + 1.2 },
          rotation: cand.pos.rotation,
        },
        to: {
          landblockId: toUint32(aPose.landblockId),
          coords: { x: aPose.coords.x, y: aPose.coords.y, z: aPose.coords.z + 1.2 },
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
  const dx = selfPos.coords.x - targetPos.coords.x;
  const dy = selfPos.coords.y - targetPos.coords.y;
  const startRadius = Math.max(3.0, Math.hypot(dx, dy));
  const startAngle = Math.atan2(dy, dx);
  const stepAngle = 0.38 * orbitSign; // ~21.8 deg per segment (well within h3d's 35 deg curve limit)
  const outdoor = !isIndoorLandblock(selfPos.landblockId);

  const waypoints: LiveApiSchemas["WorldPosition"][] = [];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const r = startRadius + (desiredRadius - startRadius) * t;
    const angle = startAngle + stepAngle * i;
    const wx = targetPos.coords.x + Math.cos(angle) * r;
    const wy = targetPos.coords.y + Math.sin(angle) * r;
    if (outdoor) {
      waypoints.push(
        offsetOutdoorPosition(
          selfPos,
          wx - selfPos.coords.x,
          wy - selfPos.coords.y,
          selfPos.coords.z,
        ),
      );
    } else {
      waypoints.push({
        landblockId: toUint32(selfPos.landblockId),
        coords: { x: wx, y: wy, z: selfPos.coords.z },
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
export async function chooseClearStrafeDirection(
  ctx: TaskContext,
  selfPos: LiveApiSchemas["WorldPosition"],
  targetPos: LiveApiSchemas["WorldPosition"],
  preferredSign: 1 | -1,
  probeDist = 4.5,
): Promise<{ lateral: "right" | "left" | null; canBackpedal: boolean; nextSign: 1 | -1 }> {
  let fx = targetPos.coords.x - selfPos.coords.x;
  let fy = targetPos.coords.y - selfPos.coords.y;
  const len = Math.hypot(fx, fy);
  if (len < 0.05) {
    fx = 1;
    fy = 0;
  } else {
    fx /= len;
    fy /= len;
  }

  // Right-handed Z-up: right = (fy, -fx), left = (-fy, fx), back = (-fx, -fy).
  const dirs = [
    { x: fy, y: -fx },
    { x: -fy, y: fx },
    { x: -fx, y: -fy },
  ];
  const makeProbeEnd = (dx: number, dy: number): LiveApiSchemas["WorldPosition"] =>
    isIndoorLandblock(selfPos.landblockId)
      ? {
          landblockId: toUint32(selfPos.landblockId),
          coords: {
            x: selfPos.coords.x + dx * probeDist,
            y: selfPos.coords.y + dy * probeDist,
            z: selfPos.coords.z + 1.2,
          },
          rotation: selfPos.rotation,
        }
      : offsetOutdoorPosition(selfPos, dx * probeDist, dy * probeDist, selfPos.coords.z + 1.2);

  const rays: LiveApiSchemas["RaycastSpec"][] = dirs.map((d) => ({
    from: {
      landblockId: toUint32(selfPos.landblockId),
      coords: { x: selfPos.coords.x, y: selfPos.coords.y, z: selfPos.coords.z + 1.2 },
      rotation: selfPos.rotation,
    },
    to: makeProbeEnd(d.x, d.y),
  }));

  const preview = await ctx.client
    .preview({ kind: "raycast", includeDynamicDoors: true, rays }, ctx.signal)
    .catch(() => null);

  if (preview?.kind !== "raycast" || preview.results.length < 3) {
    return {
      lateral: preferredSign === 1 ? "right" : "left",
      canBackpedal: true,
      nextSign: preferredSign,
    };
  }

  const clearance = (hit: { hit?: boolean; distance?: number | null } | undefined): number =>
    hit?.hit ? (hit.distance ?? 0) : probeDist;

  const rightClear = clearance(preview.results[0]);
  const leftClear = clearance(preview.results[1]);
  const backClear = clearance(preview.results[2]);
  const canBackpedal = backClear >= 2.2;

  const prefClear = preferredSign === 1 ? rightClear : leftClear;
  const altClear = preferredSign === 1 ? leftClear : rightClear;
  if (prefClear >= 2.2) {
    return {
      lateral: preferredSign === 1 ? "right" : "left",
      canBackpedal,
      nextSign: preferredSign,
    };
  }
  if (altClear >= 2.2) {
    const flipped: 1 | -1 = preferredSign === 1 ? -1 : 1;
    return {
      lateral: flipped === 1 ? "right" : "left",
      canBackpedal,
      nextSign: flipped,
    };
  }
  return { lateral: null, canBackpedal, nextSign: preferredSign };
}

/** Issue a non-blocking path-checked combat `steer` (`until: "accepted"`) while keeping casts active. */
async function issueCombatSteer(
  ctx: TaskContext,
  destination: LiveApiSchemas["WorldPosition"],
  indoor: boolean,
): Promise<boolean> {
  if (indoor) {
    const preview = await ctx.client
      .preview(
        {
          kind: "indoor-path",
          from: null,
          to: destination,
          corridorCellIds: null,
          avoidCellIds: null,
          maxDropHeight: 1.5,
          spacing: null,
          clearanceRadius: null,
          includeDynamicDoors: true,
        },
        ctx.signal,
      )
      .catch(() => null);
    if (preview?.kind !== "indoor-path" || !preview.reachable || preview.waypoints.length === 0) {
      return false;
    }
    const res = await ctx.client
      .command(
        {
          kind: "steer",
          goal: makePathGoal(preview.waypoints, 0.75, 1.5, "run"),
          maxDurationMs: 6_000,
          stuckTimeoutMs: 1_800,
        },
        { until: "accepted" },
        ctx.signal,
      )
      .catch(() => null);
    return Boolean(res?.accepted);
  }

  const preview = await ctx.client
    .preview(
      {
        kind: "outdoor-path",
        from: null,
        to: destination,
        avoidPositions: null,
        clearanceRadius: null,
        spacing: null,
        minSlopeNormalZ: 0.72,
        includeDynamicDoors: true,
      },
      ctx.signal,
    )
    .catch(() => null);

  const goal: LiveApiSchemas["LocalSteeringGoal"] =
    preview?.kind === "outdoor-path" && preview.reachable && preview.waypoints.length > 0
      ? makePathGoal(preview.waypoints, 1.5, 2.0, "run")
      : {
          kind: "move-to",
          destination,
          arrivalDistance: 2.0,
          finalHeading: null,
          gait: "run",
        };
  const res = await ctx.client
    .command(
      { kind: "steer", goal, maxDurationMs: 6_000, stuckTimeoutMs: 1_800 },
      { until: "accepted" },
      ctx.signal,
    )
    .catch(() => null);
  return Boolean(res?.accepted);
}

interface CombatSessionConfig {
  readonly maxRange: number;
  readonly singleOnly: boolean;
  readonly defensiveOnly: boolean;
  readonly maxKills: number;
  readonly deadlineMs: number;
  readonly explicitGuid: number | null;
  readonly explicitName: string | null;
  readonly explicitSpell: string | undefined;
  readonly requestedTactic: CombatTactic;
  readonly survivalConfig: SurvivalConfig;
  readonly hudPrefix: string;
  readonly style: CombatStyle;
  readonly knownSpells: LiveApiSchemas["SpellDefinitionView"][];
  readonly skillLevels: ReadonlyMap<string, number> | undefined;
  readonly defaultSpell: LiveApiSchemas["SpellDefinitionView"] | null;
  readonly topology: LiveApiSchemas["WorldCellsView"] | null;
  readonly anchorPos: LiveApiSchemas["WorldPosition"] | null;
}

interface DamageProbe {
  guid: number;
  element: string;
  healthFraction: number;
  zeroDamageStreak: number;
}

interface CombatSessionState {
  visitedCellIds: Set<number>;
  obstructedCooldowns: Map<number, number>;
  losMissStreaks: Map<number, number>;
  engagedGuids: Set<number>;
  vulnedGuids: Set<number>;
  ineffectiveElementsByName: Map<string, Set<string>>;
  lastDamageProbe: DamageProbe | null;
  currentTargetGuid: number | null;
  lastTargetGuid: number | null;
  kills: number;
  orbitSign: 1 | -1;
  lastOrbitFlipAt: number;
  lastSteerAt: number;
  pullRetreating: boolean;
}

/**
 * Confirm whether the previously engaged target died (vs merely walking past `maxRange`).
 * Returns `"single-done" | "max-kills"` when the kill quota has been reached.
 */
async function checkTargetKilled(
  ctx: TaskContext,
  entities: readonly LiveApiSchemas["EntitySummary"][],
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<"single-done" | "max-kills" | null> {
  const prevGuid = state.currentTargetGuid;
  if (prevGuid === null || !state.engagedGuids.has(prevGuid)) {
    return null;
  }
  const prev = entities.find((e) => e.guid === prevGuid);
  if (prev && !prev.isDead) {
    return null;
  }

  // If the target disappeared from the `maxRange` scan, distinguish death/despawn from kiting out of range.
  if (!prev) {
    const detail = await ctx.client.getEntityDetail(prevGuid, true, ctx.signal).catch(() => null);
    if (detail && !detail.summary.isDead) {
      state.currentTargetGuid = null;
      state.pullRetreating = false;
      return null;
    }
  }

  state.kills++;
  state.engagedGuids.delete(prevGuid);
  state.currentTargetGuid = null;
  state.pullRetreating = false;
  await ctx.client.command({ kind: "stop-combat" }, { until: "accepted" }, ctx.signal);
  if (cfg.singleOnly) return "single-done";
  if (state.kills >= cfg.maxKills) return "max-kills";
  return null;
}

/** Pick the highest-priority target and verify ranged/magic chest-height LoS with 3-tick streak tolerance. */
async function selectCombatTarget(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  selection: LiveApiSchemas["SelectionView"],
  entities: LiveApiSchemas["EntitySummary"][],
  recentAttackers: ReadonlySet<number>,
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<LiveApiSchemas["EntitySummary"] | null> {
  const explicitNameNeedle = cfg.explicitName?.toLowerCase() ?? null;
  const preferredGuid =
    state.currentTargetGuid ??
    cfg.explicitGuid ??
    (cfg.explicitName ? null : (selection.guid ?? null));
  const candidateEntities = explicitNameNeedle
    ? entities.filter((e) => e.name.toLowerCase().includes(explicitNameNeedle))
    : cfg.explicitGuid !== null
      ? entities.filter((e) => e.guid === cfg.explicitGuid)
      : entities;

  let target = pickHostileTarget(candidateEntities, {
    selfGuid: self.guid,
    preferredGuid,
    preferredName: cfg.explicitName,
    maxDistance: cfg.maxRange,
    obstructedCooldowns: state.obstructedCooldowns,
    defensiveOnly: cfg.defensiveOnly,
    recentAttackers,
  });

  if (target && (cfg.style === "magic" || cfg.style === "missile")) {
    const hostiles = candidateEntities
      .filter(
        (e) =>
          e.guid !== self.guid &&
          e.container === null &&
          e.wielder === null &&
          e.isHostile &&
          !e.isDead &&
          (!cfg.defensiveOnly || e.isTargetingSelf || recentAttackers.has(e.guid)),
      )
      .slice(0, 12);
    const losMap = await checkTargetsLineOfSight(ctx, hostiles);
    if (losMap.get(target.guid) === false) {
      const streak = (state.losMissStreaks.get(target.guid) ?? 0) + 1;
      state.losMissStreaks.set(target.guid, streak);
      if (!cfg.explicitName && cfg.explicitGuid === null && streak >= 3) {
        state.losMissStreaks.delete(target.guid);
        state.obstructedCooldowns.set(target.guid, Date.now() + 2_500);
        target =
          hostiles.find((h) => h.guid !== target?.guid && losMap.get(h.guid) === true) ?? null;
      }
    } else {
      state.losMissStreaks.delete(target.guid);
    }
  }

  return target;
}

/** Run concurrent move-while-casting positioning (cover, pull retreat, circle-strafe, or curved orbit). */
async function stepCombatMovement(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  target: LiveApiSchemas["EntitySummary"],
  aliveHostiles: readonly LiveApiSchemas["EntitySummary"][],
  activeAttackers: readonly LiveApiSchemas["EntitySummary"][],
  tactic: "stand" | "kite" | "pull",
  indoor: boolean,
  dist: number,
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<void> {
  const now = Date.now();
  // Only timer-flip orbit outdoors; indoors, hold one continuous direction until the wall feeler bounces.
  if (!indoor && now - state.lastOrbitFlipAt >= ORBIT_FLIP_INTERVAL_MS) {
    state.orbitSign = state.orbitSign === 1 ? -1 : 1;
    state.lastOrbitFlipAt = now;
  }

  if (tactic === "stand" || cfg.style === "melee" || !self.position || !target.position) {
    return;
  }

  const hpFrac = self.healthMax > 0 ? self.health / self.healthMax : 1;
  const closestThreatDist = aliveHostiles.reduce(
    (min, h) => Math.min(min, h.distanceToSelf ?? 999),
    999,
  );
  const needsCover = indoor && hpFrac < COVER_HP_THRESHOLD && activeAttackers.length >= 2;
  const isIdleStanding = !self.navigation;
  const canInterruptActiveSteer = now - state.lastSteerAt >= KITE_INTERRUPT_COOLDOWN_MS;
  const shouldPullRetreat = tactic === "pull" && state.pullRetreating && cfg.anchorPos !== null;

  if (needsCover && (isIdleStanding || canInterruptActiveSteer) && cfg.topology) {
    const safeCandidates = collectIndoorSafeCandidates(
      cfg.topology,
      toUint32(self.position.landblockId),
      state.visitedCellIds,
      aliveHostiles,
    );
    if (safeCandidates.length > 0) {
      const coverPos = await findLoSCoverDestination(
        ctx,
        self.position,
        activeAttackers,
        safeCandidates,
      );
      if (coverPos && (await issueCombatSteer(ctx, coverPos, true))) {
        state.lastSteerAt = now;
      }
    }
    return;
  }

  if (shouldPullRetreat && cfg.anchorPos && (isIdleStanding || canInterruptActiveSteer)) {
    const anchorDist = worldDistance(self.position, cfg.anchorPos) ?? 0;
    if (anchorDist > 3.5) {
      if (await issueCombatSteer(ctx, cfg.anchorPos, indoor)) {
        state.lastSteerAt = now;
      }
    } else {
      state.pullRetreating = false;
    }
    return;
  }

  if (cfg.style === "magic" && now - state.lastSteerAt >= MAGIC_STRAFE_REFRESH_MS) {
    // Closed-loop circle-strafing: snap-facing + overlapping lateral drive-pulse traces a tight
    // circle while keeping nose inside ACE's 5-20 deg spell release cone.
    const strafe = await chooseClearStrafeDirection(
      ctx,
      self.position,
      target.position,
      state.orbitSign,
    );
    state.orbitSign = strafe.nextSign;
    if (strafe.lateral || strafe.canBackpedal) {
      await ctx.client
        .command(
          {
            kind: "snap-facing",
            target: target.guid,
            targetPosition: null,
            heading: null,
          },
          { until: "accepted" },
          ctx.signal,
        )
        .catch(() => {});
      await ctx.client
        .command(
          {
            kind: "drive-pulse",
            lateral: strafe.lateral,
            longitudinal:
              closestThreatDist < 6.5 && strafe.canBackpedal
                ? "backward"
                : dist > 16.0
                  ? "forward"
                  : null,
            turning: null,
            durationMs: MAGIC_STRAFE_PULSE_MS,
            gait: "run",
          },
          { until: "accepted" },
          ctx.signal,
        )
        .catch(() => {});
      state.lastSteerAt = now;
    } else {
      const escapeDest = pickCornerEscapePoint(
        self.position,
        target.position,
        indoor,
        cfg.topology,
        state.visitedCellIds,
        aliveHostiles,
        state.orbitSign,
      );
      if (escapeDest && (await issueCombatSteer(ctx, escapeDest, indoor))) {
        state.lastSteerAt = now;
      }
    }
    return;
  }

  if (
    cfg.style === "missile" &&
    (isIdleStanding || (canInterruptActiveSteer && closestThreatDist < KITE_RETREAT_TRIGGER_M))
  ) {
    const arc = buildCurvedOrbitArc(self.position, target.position, state.orbitSign, 14.0, 5);
    if (arc.length > 0) {
      await ctx.client
        .command(
          {
            kind: "steer",
            goal: makePathGoal(arc, indoor ? 1.2 : 1.8, 1.8, "run"),
            maxDurationMs: 6_000,
            stuckTimeoutMs: 1_800,
          },
          { until: "accepted" },
          ctx.signal,
        )
        .catch(() => {});
      state.lastSteerAt = now;
    }
  }
}

/** Pick the offensive spell for `target`, rotating away from an element after 2 zero-damage casts. */
function resolveMagicSpell(
  target: LiveApiSchemas["EntitySummary"],
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): LiveApiSchemas["SpellDefinitionView"] | null {
  const excluded = state.ineffectiveElementsByName.get(target.name);
  let chosen =
    selectOffensiveSpell(
      cfg.knownSpells,
      cfg.skillLevels,
      cfg.explicitSpell,
      target.name,
      excluded,
    ) ?? cfg.defaultSpell;

  if (
    !chosen ||
    cfg.explicitSpell ||
    target.healthFraction === null ||
    target.healthFraction === undefined
  ) {
    return chosen;
  }

  const curEl = spellElement(chosen.name);
  const probe = state.lastDamageProbe;
  if (curEl && probe?.guid === target.guid && probe.element === curEl) {
    if (target.healthFraction >= probe.healthFraction - 0.005) {
      probe.zeroDamageStreak++;
      if (probe.zeroDamageStreak >= 2) {
        let bad = state.ineffectiveElementsByName.get(target.name);
        if (!bad) {
          bad = new Set<string>();
          state.ineffectiveElementsByName.set(target.name, bad);
        }
        bad.add(curEl);
        state.vulnedGuids.delete(target.guid);
        state.lastDamageProbe = null;
        chosen =
          selectOffensiveSpell(
            cfg.knownSpells,
            cfg.skillLevels,
            cfg.explicitSpell,
            target.name,
            bad,
          ) ?? cfg.defaultSpell;
      }
    } else {
      probe.healthFraction = target.healthFraction;
      probe.zeroDamageStreak = 0;
    }
  }
  return chosen;
}

/** Dispatch a magic attack (closing if `> 24m`, opening with matching Elemental Vulnerability). */
async function stepMagicAttack(
  ctx: TaskContext,
  self: LiveApiSchemas["SelfView"],
  target: LiveApiSchemas["EntitySummary"],
  dist: number,
  tactic: "stand" | "kite" | "pull",
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<void> {
  const chosenSpell = resolveMagicSpell(target, cfg, state);
  if (!chosenSpell) return;

  if (dist > 24) {
    await ctx.client.command(
      {
        kind: "steer",
        goal: { kind: "approach", target: target.guid, arrivalDistance: 19, gait: "run" },
        maxDurationMs: 4_000,
        stuckTimeoutMs: 2_000,
      },
      { until: "accepted" },
      ctx.signal,
    );
    state.lastSteerAt = Date.now();
    return;
  }

  await ctx.client.command(
    { kind: "set-selection", guid: target.guid },
    { until: "accepted" },
    ctx.signal,
  );

  // Open with matching Elemental Vulnerability once per target (Imperil only helps physical damage).
  let castSpellToFire = chosenSpell;
  let isVulnCast = false;
  if (!state.vulnedGuids.has(target.guid)) {
    state.vulnedGuids.add(target.guid);
    const vulnSpell = selectVulnSpellForAttack(cfg.knownSpells, chosenSpell, cfg.skillLevels);
    if (vulnSpell && self.mana >= vulnSpell.baseMana) {
      castSpellToFire = vulnSpell;
      isVulnCast = true;
    }
  }

  const castRes = await ctx.client.command(
    {
      kind: "cast-spell",
      spellId: castSpellToFire.id,
      aim: { kind: "normal", selection: target.guid },
    },
    { until: "accepted" },
    ctx.signal,
  );

  if (!castRes.accepted) {
    const streak = (state.losMissStreaks.get(target.guid) ?? 0) + 1;
    state.losMissStreaks.set(target.guid, streak);
    if (streak >= 3) {
      state.losMissStreaks.delete(target.guid);
      state.obstructedCooldowns.set(target.guid, Date.now() + 2_500);
    }
    return;
  }

  if (tactic === "pull" && cfg.anchorPos && self.position) {
    if ((worldDistance(self.position, cfg.anchorPos) ?? 0) > 4.0) {
      state.pullRetreating = true;
    }
  }
  if (
    !isVulnCast &&
    !cfg.explicitSpell &&
    target.healthFraction !== null &&
    target.healthFraction !== undefined
  ) {
    const curEl = spellElement(chosenSpell.name);
    const probe = state.lastDamageProbe;
    if (curEl && (!probe || probe.guid !== target.guid || probe.element !== curEl)) {
      state.lastDamageProbe = {
        guid: target.guid,
        element: curEl,
        healthFraction: target.healthFraction,
        zeroDamageStreak: 0,
      };
    }
  }
}

/** Dispatch a melee or missile attack (closing to attack range when needed). */
async function stepPhysicalAttack(
  ctx: TaskContext,
  target: LiveApiSchemas["EntitySummary"],
  dist: number,
  cfg: CombatSessionConfig,
  state: CombatSessionState,
): Promise<void> {
  const desiredDist = cfg.style === "melee" ? 2.5 : 20;
  if (dist > desiredDist + 2.0) {
    await ctx.client.command(
      {
        kind: "steer",
        goal: {
          kind: "approach",
          target: target.guid,
          arrivalDistance: desiredDist,
          gait: "run",
        },
        maxDurationMs: 4_000,
        stuckTimeoutMs: 2_000,
      },
      { until: "accepted" },
      ctx.signal,
    );
    state.lastSteerAt = Date.now();
  }

  const profile: LiveApiSchemas["AttackProfileSpec"] =
    cfg.style === "melee"
      ? { kind: "melee", height: "medium", power: 0.7 }
      : { kind: "missile", height: "medium", accuracy: 0.85 };

  await ctx.client.command(
    { kind: "begin-combat", target: target.guid, profile },
    { until: "accepted" },
    ctx.signal,
  );
}

/**
 * Reusable real-time combat loop supporting magic (elemental vuln + immunity rotation),
 * melee, and missile stances, with concurrent move-while-casting (`kite`, `pull`, LoS cover).
 */
export async function engageCombat(
  ctx: TaskContext,
  options: EngageCombatOptions = {},
): Promise<EngageCombatResult> {
  const [initialSelf, equipment, survivalResources, knownSpells, sheet] = await Promise.all([
    ctx.client.getSelf(ctx.signal),
    ctx.client.getEquipment(ctx.signal),
    loadSurvivalResources(ctx),
    ctx.client.getSpells({ known: true, hasComponents: true }, ctx.signal).catch(() => []),
    ctx.client.getSelfSheet(ctx.signal).catch(() => null),
  ]);

  const skillLevels = sheet ? extractSkillLevels(sheet) : undefined;
  const style = inferCombatStyle(initialSelf, equipment, options.explicitMode);
  const defaultSpell =
    style === "magic"
      ? selectOffensiveSpell(knownSpells, skillLevels, options.explicitSpell)
      : null;

  if (style === "magic" && !defaultSpell) {
    return { kills: 0, style, reason: "no-spell", lastTargetGuid: null };
  }

  const indoorStart = initialSelf.position
    ? isIndoorLandblock(initialSelf.position.landblockId)
    : false;
  const topology = indoorStart
    ? await ctx.client.getWorldCells(undefined, ctx.signal).catch(() => null)
    : null;

  const singleOnly = options.singleOnly === true;
  const cfg: CombatSessionConfig = {
    maxRange: options.maxRange ?? 30,
    singleOnly,
    defensiveOnly: options.defensiveOnly === true,
    maxKills: options.maxKills ?? (singleOnly ? 1 : Number.POSITIVE_INFINITY),
    deadlineMs:
      options.maxDurationMs !== undefined
        ? Date.now() + options.maxDurationMs
        : Number.POSITIVE_INFINITY,
    explicitGuid: options.targetGuid ?? null,
    explicitName: options.targetName ?? null,
    explicitSpell: options.explicitSpell,
    requestedTactic: options.tactic ?? "auto",
    survivalConfig: options.survivalConfig ?? DEFAULT_SURVIVAL_CONFIG,
    hudPrefix: options.hudPrefix ? `${options.hudPrefix} | ` : "",
    style,
    knownSpells,
    skillLevels,
    defaultSpell,
    topology,
    anchorPos: initialSelf.position ?? null,
  };

  const state: CombatSessionState = {
    visitedCellIds: new Set<number>(
      initialSelf.position && indoorStart ? [toUint32(initialSelf.position.landblockId)] : [],
    ),
    obstructedCooldowns: new Map(),
    losMissStreaks: new Map(),
    engagedGuids: new Set(),
    vulnedGuids: new Set(),
    ineffectiveElementsByName: new Map(),
    lastDamageProbe: null,
    currentTargetGuid: cfg.explicitGuid,
    lastTargetGuid: cfg.explicitGuid,
    kills: 0,
    orbitSign: 1,
    lastOrbitFlipAt: Date.now(),
    lastSteerAt: 0,
    pullRetreating: false,
  };

  let exitReason: EngageCombatResult["reason"] = "cleared";
  ctx.hud.setProgress([`${cfg.hudPrefix}Style: **${style}**`, "Scanning for hostiles..."]);

  while (!ctx.signal.aborted) {
    await ctx.checkpoint();
    if (Date.now() >= cfg.deadlineMs) {
      exitReason = "timed-out";
      break;
    }

    try {
      const [self, selection, combatState, entities] = await Promise.all([
        ctx.client.getSelf(ctx.signal),
        ctx.client.getSelection(ctx.signal),
        ctx.client.getCombat(ctx.signal).catch(() => null),
        ctx.client.getEntities(
          {
            category: "monster",
            maxDistance: cfg.maxRange,
            limit: 100,
            includeFacts: true,
            worldOnly: true,
          },
          ctx.signal,
        ),
      ]);
      const recentAttackers = new Set(combatState?.recentAttackers ?? []);
      const indoor = self.position ? isIndoorLandblock(self.position.landblockId) : false;
      if (self.position && indoor) {
        state.visitedCellIds.add(toUint32(self.position.landblockId));
      }

      const quotaDone = await checkTargetKilled(ctx, entities, cfg, state);
      if (quotaDone) {
        exitReason = quotaDone;
        break;
      }

      const target = await selectCombatTarget(
        ctx,
        self,
        selection,
        entities,
        recentAttackers,
        cfg,
        state,
      );
      if (!target) {
        exitReason = "cleared";
        break;
      }

      state.currentTargetGuid = target.guid;
      state.lastTargetGuid = target.guid;
      state.engagedGuids.add(target.guid);
      const dist = target.distanceToSelf ?? 0;

      const aliveHostiles = entities.filter(
        (e) => e.guid !== self.guid && e.isHostile && !e.isDead && e.position,
      );
      const activeAttackers = aliveHostiles.filter(
        (e) => e.isTargetingSelf || recentAttackers.has(e.guid),
      );
      const tactic = resolveCombatTactic(
        style,
        cfg.requestedTactic,
        aliveHostiles.length,
        Boolean(indoor && cfg.anchorPos && cfg.topology),
      );
      const isMobile = tactic !== "stand" && style !== "melee";

      await stepCombatMovement(
        ctx,
        self,
        target,
        aliveHostiles,
        activeAttackers,
        tactic,
        indoor,
        dist,
        cfg,
        state,
      );

      const hpLabel =
        target.healthFraction !== null && target.healthFraction !== undefined
          ? `${Math.round(target.healthFraction * 100)}%`
          : "?%";
      ctx.hud.setProgress([
        `${cfg.hudPrefix}Style: **${style}** (${tactic}) | Kills: **${state.kills}**`,
        `Target: **${target.name}** (${hpLabel}, ${dist.toFixed(1)}m)`,
        `Vitals: HP ${self.health}/${self.healthMax} | MP ${self.mana}/${self.manaMax}`,
      ]);
      await ctx.hud.markers([
        {
          id: "target",
          namespace: "combat",
          ttlMs: 4_000,
          color: [1.0, 0.25, 0.2, 0.9],
          geometry: {
            shape: "entity",
            beacon: true,
            throughWall: true,
            guid: target.guid,
            label: `Target (${hpLabel})`,
          },
        },
      ]);

      // Keep ticking during windup so movement stays responsive.
      if (self.busy) {
        await ctx.sleep(COMBAT_TICK_MS);
        continue;
      }

      const reflex = await runSurvivalReflex(ctx, self, survivalResources, cfg.survivalConfig, {
        nonBlocking: isMobile,
      });
      if (reflex.acted) {
        ctx.hud.setProgress([
          `${cfg.hudPrefix}Style: **${style}** (${tactic}) | Kills: **${state.kills}**`,
          `Reflex: ${reflex.action ?? "recovered"}`,
        ]);
        await ctx.sleep(COMBAT_TICK_MS);
        continue;
      }

      await ensureCombatMode(ctx, self.combatMode, style);

      if (style === "magic") {
        await stepMagicAttack(ctx, self, target, dist, tactic, cfg, state);
        await ctx.sleep(COMBAT_TICK_MS);
      } else {
        await stepPhysicalAttack(ctx, target, dist, cfg, state);
        await ctx.sleep(style === "melee" ? 600 : COMBAT_TICK_MS);
      }
    } catch (err) {
      if (err instanceof PausedInterruptedError) {
        continue;
      }
      if (err instanceof LiveApiError && /busy/i.test(err.message)) {
        await ctx.sleep(COMBAT_TICK_MS);
        continue;
      }
      throw err;
    }
  }

  await ctx.client
    .command({ kind: "stop-combat" }, { until: "accepted" }, ctx.signal)
    .catch(() => {});
  await ctx.client
    .command({ kind: "stop-movement" }, { until: "accepted" }, ctx.signal)
    .catch(() => {});

  if (ctx.signal.aborted) {
    exitReason = "aborted";
  }

  return { kills: state.kills, style, reason: exitReason, lastTargetGuid: state.lastTargetGuid };
}
