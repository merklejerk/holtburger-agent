import type { LiveApiSchemas } from "../protocol/types.js";
import type { LiveApiClient } from "./client.js";
import type { StateStore } from "./state.js";

/** Character-scope state namespace for active high-level progression strategy. */
export const STRATEGY_NAMESPACE = "strategy";
/** Character-scope state namespace for declarative attribute/vital/skill XP targets. */
export const BUILD_NAMESPACE = "build";
/** Character-scope state namespace for declarative corpse looting policy. */
export const LOOT_RULES_NAMESPACE = "loot-rules";

/** Multi-session campaign milestone tracker persisted inside `character/strategy.json`. */
export interface StrategyMilestones {
  /** Completed quests, flags, respecs, or gear/level milestones (keep concise, prune stale noise). */
  done: string[];
  /** Ordered upcoming medium/long-term milestones. */
  upcoming: string[];
}

/** Durable strategic guidance produced by the Read-Only Strategist and read by Tactical + Spine. */
export interface StrategyDocument {
  version: 1;
  updatedAt: string;
  /** Wall-clock UTC epoch ms of the latest raw session JSONL event reviewed by the Strategist. */
  lastReviewedTs: number;
  /** Overarching multi-session campaign goal (preserved across tactical pivots). */
  longTermGoal?: string;
  /** Short active progression objective (e.g. "Level 40-50 in Tusker Barracks after upgrading bow"). */
  activeGoal: string;
  /** Recommended hunting zone or quest arc. */
  huntingZone?: string;
  /** Completed and upcoming multi-session milestones. */
  milestones?: StrategyMilestones;
  /** Durable character/server landmarks (lifestone tie, housing ties, known buff bots). */
  landmarks?: string[];
  /** Prioritized equipment, consumable, or buff upgrade targets. */
  upgradeTargets: string[];
  /** Concise behavioral directives Tactical should honor. */
  directives: string[];
  /** Optional freeform notes or rationale from the latest Strategist review. */
  notes?: string;
}

/** One ordered attribute, vital, or skill rank target in `character/build.json`. */
export interface BuildTarget {
  kind: "attribute" | "vital" | "skill";
  /** Canonical name (e.g. "coordination", "health", "missile_weapons", "Missile Weapons"). */
  name: string;
  /** Desired invested ranks (clamped automatically against `maxRanks` from `/v1/self/sheet`). */
  targetRanks: number;
}

/** Durable declarative XP progression roadmap consumed by the Spine XP spender. */
export interface BuildDocument {
  version: 1;
  updatedAt: string;
  /** Minimum unassigned XP reserved unspent (default `0`). */
  reserveXp: number;
  /** Ordered target list; XP spender advances top-down, clamping each target at `maxRanks`. */
  targets: BuildTarget[];
  /** Optional future skill-credit training/specialization plan for Strategist continuity. */
  skillCreditPlan?: string[];
  notes?: string;
}

/** Durable declarative corpse looting rules enforced deterministically by Spine (`tasks/loot.ts`). */
export interface LootRulesDocument {
  version: 1;
  updatedAt: string;
  /** Minimum pyreal value per burden point for appraised items. */
  minValuePerBurden: number;
  /** Maximum player burden fraction (`0.2..1.0`) above which non-weightless pickups are skipped. */
  maxBurden: number;
  /** Always keep cloaks (zero-appraisal fast path). */
  keepCloaks: boolean;
  /** Always keep `Encapsulated Spirit` and summoning essences (zero-appraisal fast path). */
  keepSummonGear: boolean;
  /** Always keep cantrip-enchanted items after appraisal. */
  keepCantrips: boolean;
  /** Case-insensitive item name substrings to always keep. */
  keepPatterns: string[];
  /** Case-insensitive item name substrings to always skip. */
  skipPatterns: string[];
}

/** Baseline Spine loot defaults used when no `character/loot-rules.json` override is saved. */
export const DEFAULT_LOOT_RULES: Readonly<Omit<LootRulesDocument, "updatedAt">> = {
  version: 1,
  minValuePerBurden: 10,
  maxBurden: 0.9,
  keepCloaks: true,
  keepSummonGear: true,
  keepCantrips: true,
  keepPatterns: [],
  skipPatterns: [],
};

function normalizeStatKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

function asStringArray(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new Error(`Expected "${field}" to be an array of strings.`);
  }
  return value.map((v) => v.trim()).filter((v) => v.length > 0);
}

function expectPlainObject(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return raw as Record<string, unknown>;
}

function optionalTrimmedString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function resolveUpdatedAt(obj: Record<string, unknown>, nowIso?: string): string {
  return optionalTrimmedString(obj.updatedAt) ?? nowIso ?? new Date().toISOString();
}

/** Validate and normalize a raw JSON object into a canonical `StrategyDocument`. */
export function parseStrategyDocument(
  raw: unknown,
  options?: { defaultLastReviewedTs?: number; nowIso?: string },
): StrategyDocument {
  const obj = expectPlainObject(raw, "Strategy document");
  const activeGoal = optionalTrimmedString(obj.activeGoal);
  if (!activeGoal) {
    throw new Error('Strategy document requires a non-empty string "activeGoal".');
  }
  const lastReviewedTs =
    typeof obj.lastReviewedTs === "number" && Number.isFinite(obj.lastReviewedTs)
      ? Math.max(0, Math.round(obj.lastReviewedTs))
      : (options?.defaultLastReviewedTs ?? Date.now());
  const longTermGoal = optionalTrimmedString(obj.longTermGoal);
  const huntingZone = optionalTrimmedString(obj.huntingZone);
  const notes = optionalTrimmedString(obj.notes);
  const landmarks = asStringArray(obj.landmarks, "landmarks");
  let milestones: StrategyMilestones | undefined;
  if (obj.milestones !== undefined && obj.milestones !== null) {
    const m = expectPlainObject(obj.milestones, "Strategy milestones");
    const done = asStringArray(m.done, "milestones.done");
    const upcoming = asStringArray(m.upcoming, "milestones.upcoming");
    if (done.length > 0 || upcoming.length > 0) {
      milestones = { done, upcoming };
    }
  }

  return {
    version: 1,
    updatedAt: resolveUpdatedAt(obj, options?.nowIso),
    lastReviewedTs,
    ...(longTermGoal ? { longTermGoal } : {}),
    activeGoal,
    ...(huntingZone ? { huntingZone } : {}),
    ...(milestones ? { milestones } : {}),
    ...(landmarks.length > 0 ? { landmarks } : {}),
    upgradeTargets: asStringArray(obj.upgradeTargets, "upgradeTargets"),
    directives: asStringArray(obj.directives, "directives"),
    ...(notes ? { notes } : {}),
  };
}

/** Validate and normalize a raw JSON object into a canonical `BuildDocument`. */
export function parseBuildDocument(raw: unknown, nowIso?: string): BuildDocument {
  const obj = expectPlainObject(raw, "Build document");
  const reserveXp =
    typeof obj.reserveXp === "number" && Number.isFinite(obj.reserveXp) && obj.reserveXp >= 0
      ? Math.round(obj.reserveXp)
      : 0;
  if (!Array.isArray(obj.targets)) {
    throw new Error('Build document requires a "targets" array.');
  }
  const targets: BuildTarget[] = obj.targets.map((entry, idx) => {
    const t = expectPlainObject(entry, `Build target at index ${idx}`);
    if (t.kind !== "attribute" && t.kind !== "vital" && t.kind !== "skill") {
      throw new Error(
        `Build target at index ${idx} has invalid kind "${String(t.kind)}". Expected "attribute", "vital", or "skill".`,
      );
    }
    const name = optionalTrimmedString(t.name);
    if (!name) {
      throw new Error(`Build target at index ${idx} requires a non-empty string "name".`);
    }
    if (typeof t.targetRanks !== "number" || !Number.isFinite(t.targetRanks) || t.targetRanks < 1) {
      throw new Error(`Build target at index ${idx} requires a positive integer "targetRanks".`);
    }
    return { kind: t.kind, name, targetRanks: Math.round(t.targetRanks) };
  });
  const skillCreditPlan = asStringArray(obj.skillCreditPlan, "skillCreditPlan");
  const notes = optionalTrimmedString(obj.notes);

  return {
    version: 1,
    updatedAt: resolveUpdatedAt(obj, nowIso),
    reserveXp,
    targets,
    ...(skillCreditPlan.length > 0 ? { skillCreditPlan } : {}),
    ...(notes ? { notes } : {}),
  };
}

/** Validate and normalize a raw JSON object into a canonical `LootRulesDocument`. */
export function parseLootRulesDocument(raw: unknown, nowIso?: string): LootRulesDocument {
  const obj = expectPlainObject(raw, "Loot rules document");
  const minValuePerBurden =
    typeof obj.minValuePerBurden === "number" &&
    Number.isFinite(obj.minValuePerBurden) &&
    obj.minValuePerBurden >= 1
      ? obj.minValuePerBurden
      : DEFAULT_LOOT_RULES.minValuePerBurden;
  const maxBurden =
    typeof obj.maxBurden === "number" &&
    Number.isFinite(obj.maxBurden) &&
    obj.maxBurden >= 0.2 &&
    obj.maxBurden <= 1.0
      ? obj.maxBurden
      : DEFAULT_LOOT_RULES.maxBurden;

  return {
    version: 1,
    updatedAt: resolveUpdatedAt(obj, nowIso),
    minValuePerBurden,
    maxBurden,
    keepCloaks:
      typeof obj.keepCloaks === "boolean" ? obj.keepCloaks : DEFAULT_LOOT_RULES.keepCloaks,
    keepSummonGear:
      typeof obj.keepSummonGear === "boolean"
        ? obj.keepSummonGear
        : DEFAULT_LOOT_RULES.keepSummonGear,
    keepCantrips:
      typeof obj.keepCantrips === "boolean" ? obj.keepCantrips : DEFAULT_LOOT_RULES.keepCantrips,
    keepPatterns: asStringArray(obj.keepPatterns, "keepPatterns"),
    skipPatterns: asStringArray(obj.skipPatterns, "skipPatterns"),
  };
}

export function loadStrategyDocument(store: StateStore): StrategyDocument | null {
  if (!store.hasScope("character")) return null;
  const raw = store.get("character", STRATEGY_NAMESPACE);
  return raw ? parseStrategyDocument(raw) : null;
}

/** Load `character/strategy.json` defensively, returning `null` if absent or malformed. */
export function tryLoadStrategyDocument(store: StateStore): StrategyDocument | null {
  try {
    return loadStrategyDocument(store);
  } catch {
    return null;
  }
}

export function saveStrategyDocument(store: StateStore, doc: StrategyDocument): void {
  store.set("character", STRATEGY_NAMESPACE, doc);
}

export function loadBuildDocument(store: StateStore): BuildDocument | null {
  if (!store.hasScope("character")) return null;
  const raw = store.get("character", BUILD_NAMESPACE);
  return raw ? parseBuildDocument(raw) : null;
}

/** Load `character/build.json` defensively, returning `null` if absent or malformed. */
export function tryLoadBuildDocument(store: StateStore): BuildDocument | null {
  try {
    return loadBuildDocument(store);
  } catch {
    return null;
  }
}

export function saveBuildDocument(store: StateStore, doc: BuildDocument): void {
  store.set("character", BUILD_NAMESPACE, doc);
}

export function loadLootRules(store: StateStore): LootRulesDocument {
  if (store.hasScope("character")) {
    const raw = store.get("character", LOOT_RULES_NAMESPACE);
    if (raw) {
      return parseLootRulesDocument(raw);
    }
  }
  return {
    ...DEFAULT_LOOT_RULES,
    keepPatterns: [...DEFAULT_LOOT_RULES.keepPatterns],
    skipPatterns: [...DEFAULT_LOOT_RULES.skipPatterns],
    updatedAt: new Date(0).toISOString(),
  };
}

/** Load `character/loot-rules.json` defensively, returning defaults if malformed. */
export function tryLoadLootRules(store: StateStore): LootRulesDocument {
  try {
    return loadLootRules(store);
  } catch {
    return {
      ...DEFAULT_LOOT_RULES,
      keepPatterns: [...DEFAULT_LOOT_RULES.keepPatterns],
      skipPatterns: [...DEFAULT_LOOT_RULES.skipPatterns],
      updatedAt: new Date(0).toISOString(),
    };
  }
}

export function saveLootRules(store: StateStore, doc: LootRulesDocument): void {
  store.set("character", LOOT_RULES_NAMESPACE, doc);
}

/** One single-rank XP spend action chosen deterministically from `character/build.json` and `/v1/self/sheet`. */
export interface PlannedXpSpendStep {
  kind: "attribute" | "vital" | "skill";
  /** Canonical display/API name for this stat. */
  name: string;
  currentRanks: number;
  targetRanks: number;
  maxRanks: number;
  costXp: number;
  command: LiveApiSchemas["ApiCommand"];
}

const ATTRIBUTE_ALIAS_MAP: Readonly<Record<string, LiveApiSchemas["AttributeType"]>> = {
  strength: "StrengthAttr",
  strengthattr: "StrengthAttr",
  endurance: "EnduranceAttr",
  enduranceattr: "EnduranceAttr",
  coordination: "CoordinationAttr",
  coordinationattr: "CoordinationAttr",
  quickness: "QuicknessAttr",
  quicknessattr: "QuicknessAttr",
  focus: "FocusAttr",
  focusattr: "FocusAttr",
  self: "SelfAttr",
  selfattr: "SelfAttr",
};

const VITAL_ALIAS_MAP: Readonly<Record<string, LiveApiSchemas["VitalType"]>> = {
  health: "Health",
  stamina: "Stamina",
  mana: "Mana",
};

function resolveAttributeType(name: string): LiveApiSchemas["AttributeType"] | null {
  return ATTRIBUTE_ALIAS_MAP[normalizeStatKey(name)] ?? null;
}

function resolveVitalType(name: string): LiveApiSchemas["VitalType"] | null {
  return VITAL_ALIAS_MAP[normalizeStatKey(name)] ?? null;
}

function parseUnspentXp(sheet: LiveApiSchemas["CharacterSheetView"]): number {
  const parsed = Number(sheet.level.unspentXp);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function computeNextRankDeltaXp(
  nextRankXp: number | null | undefined,
  spentXp: number,
): number | null {
  if (nextRankXp === null || nextRankXp === undefined) return null;
  const delta = nextRankXp - spentXp;
  return delta > 0 ? delta : null;
}

interface ResolvedBuildStat {
  kind: BuildTarget["kind"];
  name: string;
  ranks: number;
  maxRanks: number;
  spentXp: number;
  nextRankXp: number | null | undefined;
  target: LiveApiSchemas["StatTargetView"];
}

function resolveBuildTargetStat(
  sheet: LiveApiSchemas["CharacterSheetView"],
  target: BuildTarget,
): ResolvedBuildStat | null {
  if (target.kind === "attribute") {
    const attrType = resolveAttributeType(target.name);
    const stat = attrType ? sheet.attributes.find((a) => a.attrType === attrType) : undefined;
    return attrType && stat
      ? {
          kind: "attribute",
          name: attrType,
          ranks: stat.ranks,
          maxRanks: stat.maxRanks,
          spentXp: stat.spentXp,
          nextRankXp: stat.nextRankXp,
          target: { kind: "attribute", attribute: attrType },
        }
      : null;
  }
  if (target.kind === "vital") {
    const vitalType = resolveVitalType(target.name);
    const stat = vitalType ? sheet.vitals.find((v) => v.vitalType === vitalType) : undefined;
    return vitalType && stat
      ? {
          kind: "vital",
          name: vitalType,
          ranks: stat.ranks,
          maxRanks: stat.maxRanks,
          spentXp: stat.spentXp,
          nextRankXp: stat.nextRankXp,
          target: { kind: "vital", vital: vitalType },
        }
      : null;
  }
  const needle = normalizeStatKey(target.name);
  const stat = sheet.skills.find((s) => normalizeStatKey(s.stat.skillType) === needle)?.stat;
  if (!stat || (stat.training !== "Trained" && stat.training !== "Specialized")) {
    return null;
  }
  return {
    kind: "skill",
    name: stat.skillType,
    ranks: stat.ranks,
    maxRanks: stat.maxRanks,
    spentXp: stat.spentXp,
    nextRankXp: stat.nextRankXp,
    target: { kind: "skill", skill: stat.skillType },
  };
}

/**
 * Compute the next affordable single-rank XP spend step from `build` against live `sheet`.
 * Strictly enforces `maxRanks` from Holtburger `/v1/self/sheet`, computes exact remaining XP
 * (`nextRankXp - spentXp` since `nextRankXp` is cumulative), skips untrained/unusable skills,
 * and never dips into `build.reserveXp`.
 */
export function planNextXpSpendStep(
  sheet: LiveApiSchemas["CharacterSheetView"],
  build: BuildDocument,
): PlannedXpSpendStep | null {
  const spendableXp = Math.max(0, parseUnspentXp(sheet) - Math.max(0, build.reserveXp));
  if (spendableXp <= 0) {
    return null;
  }

  for (const target of build.targets) {
    const stat = resolveBuildTargetStat(sheet, target);
    if (!stat) continue;
    const clampedTarget = Math.min(target.targetRanks, stat.maxRanks);
    if (stat.ranks >= clampedTarget) continue;
    const costXp = computeNextRankDeltaXp(stat.nextRankXp, stat.spentXp);
    if (costXp === null) continue;
    if (costXp > spendableXp) {
      return null;
    }
    return {
      kind: stat.kind,
      name: stat.name,
      currentRanks: stat.ranks,
      targetRanks: clampedTarget,
      maxRanks: stat.maxRanks,
      costXp,
      command: {
        kind: "progression",
        action: { kind: "raise", ranks: 1, target: stat.target },
      },
    };
  }

  return null;
}

export interface ExecuteXpSpendResult {
  dryRun: boolean;
  stepsExecuted: number;
  spentXp: number;
  remainingUnassignedXp: number;
  steps: { kind: string; name: string; fromRanks: number; toRanks: number; costXp: number }[];
  stoppedReason: "complete" | "max-steps" | "rejected" | "dry-run";
  error?: string;
}

export const STRATEGIST_TRIGGER_REASONS = ["cold-start", "cadence", "death", "escalated"] as const;
export type StrategistTriggerReason = (typeof STRATEGIST_TRIGGER_REASONS)[number];

export function isStrategistTriggerReason(value: string): value is StrategistTriggerReason {
  return (STRATEGIST_TRIGGER_REASONS as readonly string[]).includes(value);
}

/** Trigger metadata used to render a canonical, self-contained Strategist subagent prompt. */
export interface StrategistBriefInput {
  reason: StrategistTriggerReason;
  detail?: string | null;
  userGoal?: string | null;
  tacticalNotes?: string | null;
  sessionFile: string | null;
  lastReviewedTs: number;
  hasStrategy: boolean;
  hasBuild: boolean;
}

const WEAPON_COMBAT_SKILLS = new Set<string>([
  "heavyweapons",
  "lightweapons",
  "finesseweapons",
  "twohandedcombat",
  "missileweapons",
]);

const BUFF_MAGIC_SCHOOLS = new Set<string>(["creatureenchantment", "itemenchantment", "lifemagic"]);

/** Warn when cast self-buffs drop below this remaining duration (seconds). */
export const MIN_BUFF_REMAINING_SECONDS = 600;
/** Upper bound (seconds) separating normal cast buffs from multi-hour/permanent buff gems (e.g. Blackmoor's Favor). */
const MAX_CAST_BUFF_DURATION_SECONDS = 6 * 3_600;

/**
 * Inspect equipped weapons/shields, active Vitae, trained magic buff schools, and active buff
 * timers against `/v1/self/sheet` (plus optional `knownSpells` and `enchantments`) to emit
 * concise, high-signal survival warnings on `./bot snapshot` (empty array when nothing is
 * misconfigured).
 */
export function detectEquipmentSkillWarnings(
  sheet: LiveApiSchemas["CharacterSheetView"] | null,
  equipment: LiveApiSchemas["EquipmentView"] | null,
  detailsByGuid: ReadonlyMap<number, LiveApiSchemas["EntityDetail"]>,
  knownSpells?: readonly LiveApiSchemas["SpellDefinitionView"][] | null,
  enchantments?: LiveApiSchemas["ResolvedEnchantments"] | null,
): string[] {
  if (!sheet) return [];
  const warnings: string[] = [];

  const vitaePct = Number.isFinite(sheet.vitae) ? Math.round((1 - sheet.vitae) * 100) : 0;
  if (vitaePct >= 5) {
    warnings.push(
      `Vitae -${vitaePct}% active: attributes & skills reduced; work off Vitae on safe targets before lethal dungeons.`,
    );
  }

  const skillByKey = new Map(
    sheet.skills.map((s) => [normalizeStatKey(s.stat.skillType), s.stat] as const),
  );
  const trainedWeaponSkills = sheet.skills
    .map((s) => s.stat)
    .filter(
      (st) =>
        WEAPON_COMBAT_SKILLS.has(normalizeStatKey(st.skillType)) &&
        (st.training === "Trained" || st.training === "Specialized"),
    )
    .sort((a, b) => b.current - a.current);
  const bestTrained = trainedWeaponSkills[0] ?? null;

  for (const item of equipment?.items ?? []) {
    const slots = item.slots.map((s) => s.toLowerCase());
    const isShield = slots.some((s) => s.includes("shield"));
    const detail = detailsByGuid.get(item.guid >>> 0);
    const skillName = detail?.weaponProfile?.weaponSkillName ?? (isShield ? "Shield" : null);
    if (!skillName) continue;
    const stat = skillByKey.get(normalizeStatKey(skillName));
    if (!stat || stat.training === "Trained" || stat.training === "Specialized") continue;
    const primaryHint =
      !isShield && bestTrained
        ? `; primary trained weapon skill is ${bestTrained.skillType} (${bestTrained.current})`
        : "";
    warnings.push(
      `Equipped ${item.name ?? "item"} uses untrained ${stat.skillType} (${stat.current})${primaryHint}.`,
    );
  }

  if (knownSpells) {
    const knownSchoolKeys = new Set(knownSpells.map((sp) => normalizeStatKey(sp.school)));
    for (const s of sheet.skills) {
      const st = s.stat;
      if (st.training !== "Trained" && st.training !== "Specialized") continue;
      const key = normalizeStatKey(st.skillType);
      if (!BUFF_MAGIC_SCHOOLS.has(key)) continue;
      if (!knownSchoolKeys.has(key)) {
        warnings.push(
          `Trained ${st.skillType} (${st.current}) has 0 known spells — buy & scribe scrolls before dangerous dungeons.`,
        );
      }
    }
    const knowsBuffSpell = knownSpells.some(
      (sp) =>
        sp.isBeneficial &&
        typeof sp.duration === "number" &&
        sp.duration >= 60 &&
        BUFF_MAGIC_SCHOOLS.has(normalizeStatKey(sp.school)),
    );
    if (enchantments && knowsBuffSpell) {
      // Exclude permanent/long-duration buff gems (>= 6h remaining, e.g. Blackmoor's Favor) and
      // 0s item-bound passive enchantments so we accurately track cast buff timers.
      const castBuffDurations = enchantments.instances.flatMap((inst) => {
        const rem = inst.remainingSeconds;
        return inst.kind === "beneficial" &&
          typeof rem === "number" &&
          rem > 0 &&
          rem < MAX_CAST_BUFF_DURATION_SECONDS
          ? [rem]
          : [];
      });
      if (castBuffDurations.length === 0) {
        warnings.push(
          "No active cast buffs despite known buff spells — run ./bot run buff before entering dangerous zones or hostile villages.",
        );
      } else {
        const soonestSec = Math.min(...castBuffDurations);
        if (soonestSec < MIN_BUFF_REMAINING_SECONDS) {
          warnings.push(
            `Active buff expiring in ${Math.max(1, Math.round(soonestSec / 60))}m — refresh buffs before entering dangerous zones or hostile villages.`,
          );
        }
      }
    }
  }

  return warnings;
}

/** Default passive Strategist cadence when `HOLTBURGER_STRATEGIST_CADENCE_MS` is unset (10 min). */
export const DEFAULT_STRATEGIST_CADENCE_MS = 10 * 60_000;

/**
 * Parse `HOLTBURGER_STRATEGIST_CADENCE_MS`, treating unset/blank strings as the default cadence
 * (avoiding JS `Number("") === 0` accidentally disabling the timer) while preserving explicit `0`
 * as opt-out.
 */
export function resolveStrategistCadenceMs(raw: string | undefined): number {
  const trimmed = raw?.trim() ?? "";
  if (trimmed === "") {
    return DEFAULT_STRATEGIST_CADENCE_MS;
  }
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_STRATEGIST_CADENCE_MS;
}

/**
 * Render a deterministic, self-contained prompt for the async read-only Strategist subagent so
 * Tactical never drops required context, schemas, or gear-appraisal reminders under load.
 */
export function buildStrategistBrief(input: StrategistBriefInput): string {
  const lines: string[] = [
    "You are the async, read-only Strategist subagent for holtburger-agent (Topology A).",
    "STRICT BOUNDARY: Read-only toward the live game. NEVER run `./bot run`, `./bot cmd`, `./bot stop`, `./bot pause`, `./bot resume`, or `./bot server-cmd`.",
    "Allowed writes: ONLY `./bot strategist set <strategy|build|loot-rules> '<JSON>'`.",
    "",
    `Trigger: ${input.reason}${input.detail ? ` — ${input.detail}` : ""}`,
  ];
  if (input.userGoal?.trim()) {
    lines.push(`User goal: ${input.userGoal.trim()}`);
  }
  if (input.tacticalNotes?.trim()) {
    lines.push(
      `Raw factual observations (do NOT treat as a proposed plan): ${input.tacticalNotes.trim()}`,
    );
  }
  lines.push(
    `Session JSONL: ${input.sessionFile ?? "(none open yet)"} (review events with ts >= ${input.lastReviewedTs})`,
    `Existing durable state: strategy=${input.hasStrategy ? "present" : "missing"}, build=${input.hasBuild ? "present" : "missing"}`,
    "",
    "Independence mandate: Stay meta across ALL 6 pillars on EVERY run (do not fixate only on the trigger or corroborate Tactical's current obsession). Treat the existing `activeGoal` and Tactical observations as hypotheses to falsify.",
    "",
    "Required steps:",
    "1. Read `STRATEGIST.md`, `knowledge/gear-and-economy.md`, and `knowledge/progression-and-builds.md`.",
    "2. Run `./bot strategist context` to inspect live sheet (`maxRanks`, `unspentXp`, `unspentSkillPoints`), `equipmentDetails`, `backpackGearDetails`, `enchantments`, `knownSpells`, `warnings`, `inventory`, active `quests` (`quest-*` journals), `worldNotes`, and `recentSessionFiles`.",
    "3. If `unappraisedEquipmentGuids` or `unappraisedBackpackGearGuids` contains gear you need to evaluate, run `./bot strategist appraise <guid...>` (read-only, non-intrusive) so you compare real stats—never judge upgrades from item names alone. Remember equipped-item appraisals include active item buffs; normalize them out before comparing against unbuffed backpack loot.",
    "4. Inspect raw JSONL events in `sessionFile` (and prior files in `recentSessionFiles` if `lastReviewedTs` predates today's session) since `lastReviewedTs` directly to audit combat performance, survivability, preflight gaps, nav/command friction, supply drag, and XP/cash pace.",
    "5. Query `asheron.fandom.com/api.php` via `curl` for level-appropriate EoR quests, XP level caps, and gear/economy facts—never guess from memory.",
    "6. Audit all 6 pillars (Combat & Survivability; Build & Progression; Equipment, Spells & Consumables; Resource & Time Efficiency; Preflight & Ops Discipline; Strategic Alternatives comparing 2–3 distinct options and red-teaming Tactical's current `activeGoal`).",
    "7. Persist updated directives via `./bot strategist set strategy '<JSON>'` (preserving `longTermGoal`, updating `milestones.done`/`upcoming` & `landmarks`, and advancing `lastReviewedTs`), `./bot strategist set build '<JSON>'` (if missing or targets need updating), and `./bot strategist set loot-rules '<JSON>'` (if needed).",
    "8. Return the compact 6-pillar scorecard (`[OK|WARN|CRITICAL]` per pillar) plus directive changes, harness bugs, and owner alerts.",
  );
  return lines.join("\n");
}

/** Compact high-signal item detail projection exposed to Strategist for gear comparison. */
export interface StrategistGearDetail {
  guid: number;
  name: string;
  location: "equipped" | "backpack";
  slots?: string[];
  container?: number;
  category?: string;
  isRare?: boolean;
  appraised: boolean;
  weaponProfile: LiveApiSchemas["WeaponProfileView"] | null;
  armorProfile: unknown;
  inspection: LiveApiSchemas["ObjectInspectionView"] | null;
  keyProps: Record<string, number | string | boolean>;
}

const GEAR_KEY_INT_PROPS = [
  "Value",
  "EncumbranceVal",
  "ItemCurMana",
  "ItemMaxMana",
  "Structure",
  "MaxStructure",
  "ItemWorkmanship",
  "WieldDifficulty",
  "WieldRequirements",
  "WieldSkilltype",
  "ItemUseable",
  "ArmorLevel",
  "Damage",
] as const;

/** Project an `EntityDetail` into a compact, token-efficient summary for Strategist gear audits. */
export function projectStrategistGearDetail(
  detail: LiveApiSchemas["EntityDetail"],
  meta: {
    location: "equipped" | "backpack";
    slots?: string[];
    container?: number;
    category?: string;
    isRare?: boolean;
  },
): StrategistGearDetail {
  const keyProps: Record<string, number | string | boolean> = {};
  const ints = detail.properties?.ints ?? {};
  for (const key of GEAR_KEY_INT_PROPS) {
    const val = ints[key];
    if (typeof val === "number") {
      keyProps[key] = val;
    }
  }
  const floats = detail.properties?.floats ?? {};
  if (typeof floats.DamageVariance === "number") {
    keyProps.DamageVariance = Number(floats.DamageVariance.toFixed(3));
  }
  if (typeof floats.WeaponOffense === "number") {
    keyProps.WeaponOffense = Number(floats.WeaponOffense.toFixed(3));
  }
  if (typeof floats.WeaponDefense === "number") {
    keyProps.WeaponDefense = Number(floats.WeaponDefense.toFixed(3));
  }
  return {
    guid: detail.guid,
    name: detail.name,
    location: meta.location,
    ...(meta.slots ? { slots: meta.slots } : {}),
    ...(meta.container !== undefined ? { container: meta.container } : {}),
    ...(meta.category ? { category: meta.category } : {}),
    ...(meta.isRare !== undefined ? { isRare: meta.isRare } : {}),
    appraised: detail.inspection !== null && detail.inspection !== undefined,
    weaponProfile: detail.weaponProfile ?? null,
    armorProfile: detail.armorProfile ?? null,
    inspection: detail.inspection ?? null,
    keyProps,
  };
}

/**
 * Deterministically spend unassigned XP according to `build` by stepping rank-by-rank against
 * live `/v1/self/sheet` (using exact cumulative `nextRankXp - spentXp` and `maxRanks`).
 */
export async function executeBuildXpSpend(
  client: Pick<LiveApiClient, "getSelfSheet" | "command">,
  build: BuildDocument,
  options?: { dryRun?: boolean; maxSteps?: number; signal?: AbortSignal },
): Promise<ExecuteXpSpendResult> {
  const dryRun = options?.dryRun === true;
  const maxSteps = Math.max(1, Math.min(200, options?.maxSteps ?? 40));
  const steps: ExecuteXpSpendResult["steps"] = [];
  let spentXp = 0;

  let sheet = await client.getSelfSheet(options?.signal);
  for (let i = 0; i < maxSteps; i++) {
    const next = planNextXpSpendStep(sheet, build);
    if (!next) {
      return {
        dryRun,
        stepsExecuted: steps.length,
        spentXp,
        remainingUnassignedXp: parseUnspentXp(sheet),
        steps,
        stoppedReason: "complete",
      };
    }
    if (dryRun) {
      steps.push({
        kind: next.kind,
        name: next.name,
        fromRanks: next.currentRanks,
        toRanks: next.currentRanks + 1,
        costXp: next.costXp,
      });
      return {
        dryRun: true,
        stepsExecuted: 0,
        spentXp: 0,
        remainingUnassignedXp: parseUnspentXp(sheet),
        steps,
        stoppedReason: "dry-run",
      };
    }

    const res = await client.command(
      next.command,
      { until: "settled", timeoutMs: 12_000 },
      options?.signal,
    );
    const prog = res.outcome?.kind === "progression" ? res.outcome : null;
    if (!res.accepted || (prog !== null && !prog.succeeded) || res.timedOut) {
      return {
        dryRun: false,
        stepsExecuted: steps.length,
        spentXp,
        remainingUnassignedXp: parseUnspentXp(sheet),
        steps,
        stoppedReason: "rejected",
        error: prog?.error ?? (res.timedOut ? "Progression command timed out" : "Rejected"),
      };
    }

    spentXp += next.costXp;
    steps.push({
      kind: next.kind,
      name: next.name,
      fromRanks: next.currentRanks,
      toRanks: next.currentRanks + 1,
      costXp: next.costXp,
    });
    sheet = await client.getSelfSheet(options?.signal);
  }

  return {
    dryRun,
    stepsExecuted: steps.length,
    spentXp,
    remainingUnassignedXp: parseUnspentXp(sheet),
    steps,
    stoppedReason: "max-steps",
  };
}
