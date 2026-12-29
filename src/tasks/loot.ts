import type { LiveApiSchemas } from "../protocol/types.js";
import {
  BotPausedError,
  DEFAULT_LOOT_RULES,
  DEFAULT_SURVIVAL_CONFIG,
  defineTask,
  ensureCombatMode,
  evaluateSurvivalReflex,
  healingKitTierRank,
  LiveApiError,
  type LootRulesDocument,
  loadLootRules,
  loadSurvivalResources,
  navigateToEntity,
  PausedInterruptedError,
  parseNumberArg,
  runSurvivalReflex,
  type SurvivalResources,
  type TaskContext,
  worldDistance,
} from "../sdk/index.js";

/** Minimum time a corpse loot window stays open so viewers can see it without delaying multi-item loots. */
const MIN_LOOT_WINDOW_VISIBLE_MS = 450;
/** Minimum cadence between survival `getSelf()` polls during rapid multi-item corpse pickups. */
export const LOOT_SURVIVAL_CHECK_INTERVAL_MS = 1_500;
/** Default minimum pyreal-value-per-burden ratio for `--valuable` looting (skips heavy junk). */
export const DEFAULT_MIN_VALUE_PER_BURDEN = 10;
/** Default burden ceiling above which `--valuable` skips non-weightless pickups. */
export const DEFAULT_MAX_LOOT_BURDEN = 0.9;
/** Minimum healing-kit tier auto-picked when the player carries no healing kit at all. */
export const MIN_AUTO_PICKUP_KIT_RANK = healingKitTierRank("Handy Healing Kit");
const CANTRIP_SPELL_RE = /\b(minor|moderate|major|epic|legendary)\b/i;

export interface ValuableLootOptions {
  /** Minimum `value / max(1, burden)` ratio to loot appraised items. */
  minValuePerBurden: number;
  /** Highest healing-kit tier currently carried by the player (`0` if none). */
  bestCarriedKitRank: number;
  /** Optional declarative loot-rule overrides loaded from `character/loot-rules.json`. */
  rules?: Partial<
    Pick<
      LootRulesDocument,
      "keepCloaks" | "keepSummonGear" | "keepCantrips" | "keepPatterns" | "skipPatterns"
    >
  >;
}

export type ValuableLootDecision =
  | {
      action: "keep";
      reason: string;
      /** True for rares, currency/Trade Notes, and 0-burden valuables that ignore `--max-burden`. */
      weightless: boolean;
      isCantrip?: boolean;
      kitRank?: number;
    }
  | { action: "appraise" }
  | { action: "skip"; reason: string; kitRank?: number };

function extractInspectionSpells(rawDetails: unknown): unknown[] {
  if (!rawDetails || typeof rawDetails !== "object") return [];
  const obj = rawDetails as Record<string, unknown>;
  if (Array.isArray(obj.spells)) return obj.spells;
  for (const nestedKey of ["magic", "enchantment"] as const) {
    const nested = obj[nestedKey];
    if (nested && typeof nested === "object" && "spells" in nested) {
      const spells = (nested as { spells?: unknown }).spells;
      if (Array.isArray(spells)) return spells;
    }
  }
  return [];
}

function hasCantripSpell(detail: LiveApiSchemas["EntityDetail"] | null | undefined): boolean {
  const spells = extractInspectionSpells(detail?.inspection?.details);
  return spells.some((s) => {
    if (typeof s === "string") return CANTRIP_SPELL_RE.test(s);
    if (
      s &&
      typeof s === "object" &&
      "name" in s &&
      typeof (s as { name?: unknown }).name === "string"
    ) {
      return CANTRIP_SPELL_RE.test((s as { name: string }).name);
    }
    return false;
  });
}

/** Concurrent appraisal batch size when evaluating corpse contents. */
const APPRAISAL_BATCH_SIZE = 6;

function matchesAnyPattern(nameLower: string, patterns: readonly string[] | undefined): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((p) => p.length > 0 && nameLower.includes(p.toLowerCase()));
}

/**
 * Pure value-per-burden and upgrade classifier for `--valuable` corpse looting.
 * When called with `detail = null`, returns `{ action: "keep", ... }` for zero-appraisal fast-path
 * winners (rares, pyreals/trade notes, cloaks, Encapsulated Spirits, summoning essences, healing
 * kit upgrades, declarative `keepPatterns`) or `{ action: "appraise" }` when server appraisal is
 * required to check value/burden ratio and cantrips.
 */
export function evaluateValuableLootCandidate(
  item: Pick<LiveApiSchemas["InventoryItemView"], "name" | "category" | "isRare" | "stackCount">,
  detail: LiveApiSchemas["EntityDetail"] | null,
  options: ValuableLootOptions,
): ValuableLootDecision {
  const rules = options.rules;
  const keepCloaks = rules?.keepCloaks ?? DEFAULT_LOOT_RULES.keepCloaks;
  const keepSummonGear = rules?.keepSummonGear ?? DEFAULT_LOOT_RULES.keepSummonGear;
  const keepCantrips = rules?.keepCantrips ?? DEFAULT_LOOT_RULES.keepCantrips;
  const nameLower = item.name.toLowerCase();

  if (matchesAnyPattern(nameLower, rules?.skipPatterns)) {
    return { action: "skip", reason: "rule-skip" };
  }
  if (item.isRare) {
    return { action: "keep", reason: "rare", weightless: true };
  }
  if (item.category === "money" || /\btrade note\b|\bpyreal\b/i.test(item.name)) {
    return { action: "keep", reason: "currency", weightless: true };
  }
  if (matchesAnyPattern(nameLower, rules?.keepPatterns)) {
    return { action: "keep", reason: "rule-keep", weightless: false };
  }
  if (keepSummonGear && /^encapsulated spirit$/i.test(item.name.trim())) {
    return { action: "keep", reason: "encapsulated-spirit", weightless: true };
  }
  if (keepSummonGear && /\bessence\b/i.test(item.name)) {
    return { action: "keep", reason: "summon-essence", weightless: false };
  }
  if (keepCloaks && /\bcloak\b/i.test(item.name)) {
    return { action: "keep", reason: "cloak", weightless: false };
  }
  const kitRank = healingKitTierRank(item.name);
  if (kitRank > 0) {
    if (
      kitRank > options.bestCarriedKitRank ||
      (options.bestCarriedKitRank === 0 && kitRank >= MIN_AUTO_PICKUP_KIT_RANK)
    ) {
      return { action: "keep", reason: "kit-upgrade", weightless: false, kitRank };
    }
    return { action: "skip", reason: "inferior-kit", kitRank };
  }
  if (!detail) {
    return { action: "appraise" };
  }

  const ints = detail.properties?.ints ?? {};
  const value = typeof ints.Value === "number" ? ints.Value : 0;
  const burden = typeof ints.EncumbranceVal === "number" ? ints.EncumbranceVal : 0;
  const cantrip = keepCantrips && hasCantripSpell(detail);
  if (cantrip) {
    return { action: "keep", reason: "cantrip", weightless: burden === 0, isCantrip: true };
  }
  if (value <= 0) {
    return { action: "skip", reason: "no-value" };
  }
  if (burden === 0) {
    return { action: "keep", reason: "weightless-valuable", weightless: true };
  }
  const ratio = value / Math.max(1, burden);
  if (ratio >= options.minValuePerBurden) {
    return { action: "keep", reason: `value/bu=${Math.round(ratio)}`, weightless: false };
  }
  return { action: "skip", reason: `low-ratio(${Math.round(ratio)})` };
}
/**
 * Grace window to wait for a freshly killed mob's death animation to spawn its corpse entity
 * when `loot` is invoked immediately after `combat` finishes. Zero delay when a corpse is already present.
 */
export const CORPSE_SPAWN_GRACE_MS = 1_500;
/** Poll cadence during `CORPSE_SPAWN_GRACE_MS`. */
export const CORPSE_SPAWN_POLL_INTERVAL_MS = 250;

/** Scan nearby corpses, polling briefly if none are present yet so post-combat death animations can settle. */
export async function findNearbyCorpses(
  ctx: TaskContext,
  options: {
    maxRange: number;
    ownOnly: boolean;
    selfName: string;
    graceMs?: number;
    pollIntervalMs?: number;
  },
): Promise<LiveApiSchemas["EntitySummary"][]> {
  const graceMs = options.graceMs ?? CORPSE_SPAWN_GRACE_MS;
  const pollIntervalMs = options.pollIntervalMs ?? CORPSE_SPAWN_POLL_INTERVAL_MS;
  const deadline = Date.now() + Math.max(0, graceMs);

  while (!ctx.signal.aborted) {
    await ctx.checkpoint();
    const entities = await ctx.client.getEntities(
      { category: "corpse", maxDistance: options.maxRange, limit: 60, worldOnly: true },
      ctx.signal,
    );
    const corpses = entities.filter((e) => {
      if (e.category !== "corpse") return false;
      if (options.ownOnly && options.selfName) {
        return e.name.toLowerCase().includes(options.selfName);
      }
      return true;
    });
    if (corpses.length > 0) return corpses;

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return [];
    await ctx.sleep(Math.min(pollIntervalMs, remainingMs));
  }
  return [];
}

/** Return true when a pickup rejection error indicates an AC quest-item pickup cooldown/limit. */
export function isQuestTimerRejectionError(errorText: string): boolean {
  return /solved this quest too (?:recently|many times)/i.test(errorText);
}

/**
 * Open a world container (chest/corpse) and loot its contents with pause checkpoints, survival
 * reflexes, quest-timer skip tracking, and container close cleanup.
 */
export async function openAndLootWorldContainer(
  ctx: TaskContext,
  containerGuid: number,
  containerName: string,
): Promise<{
  opened: boolean;
  itemsLooted: number;
  pickedNames: string[];
  skippedNames: string[];
  locked?: boolean;
  error?: string;
}> {
  await ctx.checkpoint();
  const [curSelf, survivalResources] = await Promise.all([
    ctx.client.getSelf(ctx.signal),
    loadSurvivalResources(ctx),
  ]);
  if (curSelf.health <= 0) {
    return { opened: false, itemsLooted: 0, pickedNames: [], skippedNames: [] };
  }
  await ensureCombatMode(ctx, curSelf.combatMode, "peace", 3_000);
  let inv = await ctx.client.getInventory(ctx.signal);
  let openOutcome: LiveApiSchemas["BusyOperationOutcome"] | null = null;
  let openAccepted = true;
  if (inv.openWorldContainer !== containerGuid) {
    const openRes = await ctx.client
      .command(
        { kind: "use-entity", guid: containerGuid, unrestricted: false },
        { until: "settled", timeoutMs: 6_000 },
        ctx.signal,
      )
      .catch(() => null);
    if (openRes?.outcome?.kind === "busy") {
      openOutcome = openRes.outcome;
    }
    openAccepted = Boolean(openRes?.accepted);
    if (openAccepted) {
      inv = await ctx.client.getInventory(ctx.signal);
    }
  }
  if (!openAccepted || inv.openWorldContainer !== containerGuid) {
    return {
      opened: false,
      itemsLooted: 0,
      pickedNames: [],
      skippedNames: [],
      ...(openOutcome?.locked ? { locked: true } : {}),
      ...(openOutcome?.error ? { error: openOutcome.error } : {}),
    };
  }

  const openedAt = Date.now();
  const openWorld = inv.containers.find((c) => c.guid === containerGuid);
  const pickedNames: string[] = [];
  const skippedNames: string[] = [];
  const questTimerSkipNames = new Set<string>();
  let lastSelfCheckAt = Date.now();
  const initialCheck = await healAndReopenCorpseIfNeeded(
    ctx,
    survivalResources,
    containerGuid,
    curSelf,
  );
  if (!initialCheck.reopened || initialCheck.self.health <= 0) {
    return { opened: false, itemsLooted: 0, pickedNames: [], skippedNames: [] };
  }

  for (const item of openWorld?.items ?? []) {
    await ctx.checkpoint();
    const lowerName = item.name.toLowerCase();
    if (questTimerSkipNames.has(lowerName)) {
      skippedNames.push(`${item.name} (quest-timer)`);
      continue;
    }
    const now = Date.now();
    if (now - lastSelfCheckAt >= LOOT_SURVIVAL_CHECK_INTERVAL_MS) {
      const check = await healAndReopenCorpseIfNeeded(ctx, survivalResources, containerGuid);
      lastSelfCheckAt = Date.now();
      if (!check.reopened || check.self.health <= 0) {
        break;
      }
    }
    let pickRes: Awaited<ReturnType<typeof ctx.client.command>> | null = null;
    try {
      pickRes = await ctx.client.command(
        { kind: "inventory", item: item.guid, target: { kind: "pickup", container: null } },
        { until: "settled", timeoutMs: 4_000 },
        ctx.signal,
      );
    } catch (err) {
      if (
        err instanceof PausedInterruptedError ||
        err instanceof BotPausedError ||
        ctx.signal.aborted
      ) {
        throw err;
      }
      // Abort corpse pickup immediately if player died/zoned or item vanished with the container.
      if (err instanceof LiveApiError && (err.status === 409 || err.status === 404)) {
        break;
      }
      continue;
    }
    const invOutcome = pickRes?.outcome?.kind === "inventory" ? pickRes.outcome : null;
    if (invOutcome?.settledBy === "rejected") {
      const errText = invOutcome.error ?? "";
      if (isQuestTimerRejectionError(errText)) {
        questTimerSkipNames.add(lowerName);
        skippedNames.push(`${item.name} (quest-timer)`);
      } else {
        skippedNames.push(`${item.name} (rejected)`);
      }
      continue;
    }
    if (pickRes?.accepted) {
      pickedNames.push(item.name);
    }
  }

  const remainingVisibleMs = MIN_LOOT_WINDOW_VISIBLE_MS - (Date.now() - openedAt);
  if (remainingVisibleMs > 0) {
    await ctx.sleep(remainingVisibleMs);
  }
  await ctx.client
    .command(
      { kind: "close-container", guid: containerGuid },
      { until: "settled", timeoutMs: 3_000 },
      ctx.signal,
    )
    .catch(() => {});

  if (pickedNames.length > 0 || skippedNames.length > 0) {
    ctx.beat?.("loot", `Looted ${pickedNames.length} item(s) from ${containerName}`, {
      container: containerName,
      items: pickedNames.slice(0, 12),
      ...(skippedNames.length > 0 ? { skipped: skippedNames.slice(0, 12) } : {}),
    });
  }
  return {
    opened: true,
    itemsLooted: pickedNames.length,
    pickedNames,
    skippedNames,
  };
}

/**
 * Atomically locate and loot all own corpses within `maxRange` (used by `travel --then loot-own`
 * so there is zero standby pause between reaching a corpse room and looting).
 */
export async function lootOwnCorpsesNearby(
  ctx: TaskContext,
  maxRange = 25,
): Promise<{ corpsesLooted: number; itemsLooted: number; pickedNames: string[] }> {
  const self = await ctx.client.getSelf(ctx.signal);
  const selfName = (self.name ?? "").trim().toLowerCase();
  if (!selfName) {
    return { corpsesLooted: 0, itemsLooted: 0, pickedNames: [] };
  }
  const corpses = await findNearbyCorpses(ctx, { maxRange, ownOnly: true, selfName });
  let corpsesLooted = 0;
  let itemsLooted = 0;
  const pickedNames: string[] = [];

  for (let i = 0; i < corpses.length; i++) {
    const corpse = corpses[i] as LiveApiSchemas["EntitySummary"];
    await ctx.checkpoint();
    let dist = corpse.distanceToSelf ?? Number.POSITIVE_INFINITY;
    if (i > 0) {
      const curSelf = await ctx.client.getSelf(ctx.signal).catch(() => null);
      if (!curSelf || curSelf.health <= 0) break;
      dist =
        corpse.position && curSelf.position
          ? (worldDistance(curSelf.position, corpse.position) ?? Number.POSITIVE_INFINITY)
          : Number.POSITIVE_INFINITY;
    }
    if (dist > 3.5) {
      const nav = await navigateToEntity(ctx, corpse.guid, {
        arrivalDistance: 2.5,
        maxSteps: 10,
        doorPolicy: "open-only",
      });
      if (!nav.reached) continue;
    }
    try {
      const res = await openAndLootWorldContainer(ctx, corpse.guid, corpse.name);
      if (res.opened) {
        corpsesLooted++;
        itemsLooted += res.itemsLooted;
        pickedNames.push(...res.pickedNames);
      }
    } catch (err) {
      if (
        err instanceof PausedInterruptedError ||
        err instanceof BotPausedError ||
        ctx.signal.aborted
      ) {
        throw err;
      }
      if (err instanceof LiveApiError && err.status === 409) {
        break;
      }
      if (err instanceof LiveApiError && (err.status === 400 || err.status === 404)) {
        continue;
      }
      throw err;
    }
  }
  return { corpsesLooted, itemsLooted, pickedNames };
}

/**
 * Run survival reflexes if vitals are low while looting a corpse, closing the world container
 * beforehand (ACE rejects casts with "You're too busy!" while a container is open) and restoring
 * peace mode + reopening the corpse afterward so pickup continues cleanly. Returns the latest
 * `SelfView` so callers can reuse it for burden checks without an extra RTT.
 */
async function healAndReopenCorpseIfNeeded(
  ctx: TaskContext,
  resources: SurvivalResources,
  corpseGuid: number,
  knownSelf?: LiveApiSchemas["SelfView"] | null,
): Promise<{ self: LiveApiSchemas["SelfView"]; reopened: boolean }> {
  const curSelf = knownSelf ?? (await ctx.client.getSelf(ctx.signal));
  if (curSelf.health <= 0) {
    return { self: curSelf, reopened: false };
  }
  const decision = evaluateSurvivalReflex(curSelf, resources, DEFAULT_SURVIVAL_CONFIG);
  if (decision.kind === "none") {
    return { self: curSelf, reopened: true };
  }
  await ctx.client
    .command(
      { kind: "close-container", guid: corpseGuid },
      { until: "settled", timeoutMs: 3_000 },
      ctx.signal,
    )
    .catch(() => {});
  await runSurvivalReflex(ctx, curSelf, resources, DEFAULT_SURVIVAL_CONFIG);
  const postSelf = await ctx.client.getSelf(ctx.signal);
  if (postSelf.health <= 0) {
    return { self: postSelf, reopened: false };
  }
  await ensureCombatMode(ctx, postSelf.combatMode, "peace", 3_000);
  const reopenRes = await ctx.client
    .command(
      { kind: "use-entity", guid: corpseGuid, unrestricted: false },
      { until: "settled", timeoutMs: 5_000 },
      ctx.signal,
    )
    .catch(() => null);
  const reopened = Boolean(
    reopenRes?.accepted &&
      !reopenRes.timedOut &&
      (reopenRes.outcome?.kind !== "busy" ||
        (reopenRes.outcome.succeeded && reopenRes.outcome.openedContainer !== false)),
  );
  return { self: postSelf, reopened };
}

export default defineTask({
  name: "loot",
  description:
    "Loot nearby corpses or recover own corpse (--range 18 --match <item> --rares --valuable --min-ratio 10 --max-burden 0.9 --own)",
  async run(ctx, args) {
    const storedRules = loadLootRules(ctx.state);
    const maxRange = parseNumberArg(args.range ?? args.radius, 18, 3);
    const matchFilter = typeof args.match === "string" ? args.match.toLowerCase() : null;
    const raresOnly = args.rares === true;
    const valuableOnly = args.valuable === true;
    const minValuePerBurden = parseNumberArg(
      args["min-ratio"],
      storedRules.minValuePerBurden ?? DEFAULT_MIN_VALUE_PER_BURDEN,
      1,
    );
    const maxBurden = parseNumberArg(
      args["max-burden"],
      storedRules.maxBurden ?? DEFAULT_MAX_LOOT_BURDEN,
      0.2,
    );
    const ownOnly = args.own === true;

    const [self, survivalResources] = await Promise.all([
      ctx.client.getSelf(ctx.signal),
      loadSurvivalResources(ctx),
    ]);
    const selfName = (self.name ?? "").toLowerCase();
    // `loadSurvivalResources` already picked the highest-tier carried kit from inventory.
    let bestCarriedKitRank = survivalResources.healingKit
      ? healingKitTierRank(survivalResources.healingKit.name)
      : 0;

    const corpses = await findNearbyCorpses(ctx, { maxRange, ownOnly, selfName });

    if (corpses.length === 0) {
      const msg = `No corpses found within ${maxRange}m.`;
      await ctx.sayLocal(msg);
      return { summary: msg, data: { corpsesLooted: 0, itemsLooted: 0 } };
    }

    let corpsesLooted = 0;
    let itemsLooted = 0;
    const raresLooted: string[] = [];
    const questTimerSkipNames = new Set<string>();

    for (let idx = 0; idx < corpses.length; idx++) {
      await ctx.checkpoint();
      const corpse = corpses[idx];
      if (!corpse) continue;

      ctx.hud.setProgress([
        `Looting corpse **${idx + 1}/${corpses.length}**: ${corpse.name}`,
        `Items looted: **${itemsLooted}**`,
      ]);

      try {
        if ((corpse.distanceToSelf ?? 0) > 3.5) {
          const nav = await navigateToEntity(ctx, corpse.guid, {
            arrivalDistance: 2.5,
            maxSteps: 10,
            doorPolicy: "open-only",
          });
          if (!nav.reached) {
            continue;
          }
        }

        const curSelf = await ctx.client.getSelf(ctx.signal);
        if (curSelf.health <= 0) {
          break;
        }
        await ensureCombatMode(ctx, curSelf.combatMode, "peace", 3_000);
        let inv = await ctx.client.getInventory(ctx.signal);
        if (inv.openWorldContainer !== corpse.guid) {
          await ctx.client.command(
            { kind: "use-entity", guid: corpse.guid, unrestricted: false },
            { until: "settled", timeoutMs: 5_000 },
            ctx.signal,
          );
          inv = await ctx.client.getInventory(ctx.signal);
        }

        if (inv.openWorldContainer !== corpse.guid) {
          continue;
        }
        const openedAt = Date.now();

        const container = inv.containers.find((c) => c.guid === corpse.guid);
        const rawItems = (container?.items ?? []).filter((item) => {
          const matchesExplicit =
            matchFilter !== null && item.name.toLowerCase().includes(matchFilter);
          if (matchesExplicit) return true;
          if (raresOnly && !item.isRare) return false;
          if (matchFilter && !matchesExplicit) return false;
          return true;
        });

        const toLoot: {
          item: LiveApiSchemas["InventoryItemView"];
          weightless: boolean;
          isCantrip?: boolean;
          kitRank?: number;
        }[] = [];
        let bestCorpseKitRank = bestCarriedKitRank;

        // Pass 1: fast-path classification + collect items needing server appraisal.
        const initialDecisions: {
          item: LiveApiSchemas["InventoryItemView"];
          matchesExplicit: boolean;
          decision: ValuableLootDecision | null;
        }[] = [];
        const needAppraisal: LiveApiSchemas["InventoryItemView"][] = [];

        for (const item of rawItems) {
          const matchesExplicit =
            matchFilter !== null && item.name.toLowerCase().includes(matchFilter);
          if (!valuableOnly || matchesExplicit) {
            initialDecisions.push({ item, matchesExplicit, decision: null });
            continue;
          }
          const decision = evaluateValuableLootCandidate(item, null, {
            minValuePerBurden,
            bestCarriedKitRank: bestCorpseKitRank,
            rules: storedRules,
          });
          if (
            decision.action === "keep" &&
            decision.kitRank &&
            decision.kitRank > bestCorpseKitRank
          ) {
            bestCorpseKitRank = decision.kitRank;
          }
          if (decision.action === "appraise") {
            needAppraisal.push(item);
          }
          initialDecisions.push({ item, matchesExplicit, decision });
        }

        // Pass 2: pipeline appraisals concurrently in bounded batches instead of serial RTTs.
        const appraisedByGuid = new Map<number, LiveApiSchemas["EntityDetail"] | null>();
        for (let i = 0; i < needAppraisal.length; i += APPRAISAL_BATCH_SIZE) {
          const batch = needAppraisal.slice(i, i + APPRAISAL_BATCH_SIZE);
          const details = await Promise.all(
            batch.map((item) =>
              ctx.client
                .appraiseEntityProperties(item.guid, ctx.signal, { includeInspection: true })
                .catch(() => null),
            ),
          );
          for (let j = 0; j < batch.length; j++) {
            const batchItem = batch[j];
            if (batchItem) {
              appraisedByGuid.set(batchItem.guid, details[j] ?? null);
            }
          }
        }

        // Pass 3: finalize keep list preserving corpse order.
        for (const entry of initialDecisions) {
          if (!valuableOnly || entry.matchesExplicit) {
            toLoot.push({ item: entry.item, weightless: true });
            continue;
          }
          let decision = entry.decision;
          if (decision?.action === "appraise") {
            const detail = appraisedByGuid.get(entry.item.guid) ?? null;
            decision = evaluateValuableLootCandidate(entry.item, detail, {
              minValuePerBurden,
              bestCarriedKitRank: bestCorpseKitRank,
              rules: storedRules,
            });
          }
          if (decision?.action === "keep") {
            if (decision.kitRank && decision.kitRank > bestCorpseKitRank) {
              bestCorpseKitRank = decision.kitRank;
            }
            toLoot.push({
              item: entry.item,
              weightless: decision.weightless,
              ...(decision.isCantrip ? { isCantrip: true } : {}),
              ...(decision.kitRank ? { kitRank: decision.kitRank } : {}),
            });
          }
        }

        const pickedNames: string[] = [];
        const skippedNames: string[] = [];
        const cantripsLooted: string[] = [];
        const pickedGuids = new Set<number>();
        // Track last survival snapshot so fast corpse recovery (`--own` / `--match`) avoids a
        // redundant `getSelf()` RTT before every single item while staying protected under fire.
        let lastSelfSnapshot: LiveApiSchemas["SelfView"] = curSelf;
        let lastSelfCheckAt = Date.now();
        // Check survival once up front with the already-fetched `curSelf` (zero extra RTT when healthy).
        const initialCheck = await healAndReopenCorpseIfNeeded(
          ctx,
          survivalResources,
          corpse.guid,
          lastSelfSnapshot,
        );
        lastSelfSnapshot = initialCheck.self;
        if (!initialCheck.reopened || lastSelfSnapshot.health <= 0) {
          continue;
        }
        for (const entry of toLoot) {
          const { item } = entry;
          const lowerName = item.name.toLowerCase();
          if (questTimerSkipNames.has(lowerName)) {
            skippedNames.push(`${item.name} (quest-timer)`);
            continue;
          }
          await ctx.checkpoint();
          const needsBurdenCheck = valuableOnly && !entry.weightless;
          const now = Date.now();
          if (needsBurdenCheck || now - lastSelfCheckAt >= LOOT_SURVIVAL_CHECK_INTERVAL_MS) {
            const check = await healAndReopenCorpseIfNeeded(ctx, survivalResources, corpse.guid);
            lastSelfSnapshot = check.self;
            lastSelfCheckAt = Date.now();
            if (!check.reopened || lastSelfSnapshot.health <= 0) {
              break;
            }
          }
          if (needsBurdenCheck && (lastSelfSnapshot.burden ?? 0) >= maxBurden) {
            skippedNames.push(`${item.name} (burden)`);
            continue;
          }
          let pickRes: Awaited<ReturnType<typeof ctx.client.command>> | null = null;
          try {
            pickRes = await ctx.client.command(
              { kind: "inventory", item: item.guid, target: { kind: "pickup", container: null } },
              { until: "settled", timeoutMs: 4_000 },
              ctx.signal,
            );
          } catch (err) {
            if (
              err instanceof PausedInterruptedError ||
              err instanceof BotPausedError ||
              ctx.signal.aborted
            ) {
              throw err;
            }
            if (err instanceof LiveApiError && (err.status === 409 || err.status === 404)) {
              break;
            }
            continue;
          }
          const invOutcome = pickRes?.outcome?.kind === "inventory" ? pickRes.outcome : null;
          if (invOutcome?.settledBy === "rejected") {
            const errText = invOutcome.error ?? "";
            if (isQuestTimerRejectionError(errText)) {
              questTimerSkipNames.add(lowerName);
              skippedNames.push(`${item.name} (quest-timer)`);
            } else {
              skippedNames.push(`${item.name} (rejected)`);
            }
            continue;
          }
          if (pickRes.accepted) {
            itemsLooted++;
            pickedGuids.add(item.guid);
            pickedNames.push(item.name);
            if (entry.kitRank && entry.kitRank > bestCarriedKitRank) {
              bestCarriedKitRank = entry.kitRank;
            }
            if (entry.isCantrip) {
              cantripsLooted.push(item.name);
            }
            if (item.isRare) {
              raresLooted.push(item.name);
              await ctx.hud.toast(`Looted RARE: ${item.name}!`, "success", "alert");
            }
          }
        }
        for (const raw of rawItems) {
          if (!pickedGuids.has(raw.guid) && !toLoot.some((e) => e.item.guid === raw.guid)) {
            skippedNames.push(raw.name);
          }
        }
        if (pickedNames.length > 0 || rawItems.length > 0) {
          const preview = pickedNames.slice(0, 4).join(", ");
          const extra = pickedNames.length > 4 ? ` +${pickedNames.length - 4} more` : "";
          const cantripNote =
            cantripsLooted.length > 0 ? ` [cantrip: ${cantripsLooted.join(", ")}]` : "";
          ctx.beat?.(
            "loot",
            pickedNames.length > 0
              ? `Looted ${pickedNames.length}/${rawItems.length} item(s) from ${corpse.name}: ${preview}${extra}${cantripNote}`
              : `Inspected ${corpse.name}: skipped all ${rawItems.length} item(s)`,
            {
              corpse: corpse.name,
              seenCount: rawItems.length,
              count: pickedNames.length,
              items: pickedNames.slice(0, 12),
              ...(skippedNames.length > 0 ? { skipped: skippedNames.slice(0, 12) } : {}),
              ...(cantripsLooted.length > 0 ? { cantrips: cantripsLooted } : {}),
            },
          );
        }

        const remainingVisibleMs = MIN_LOOT_WINDOW_VISIBLE_MS - (Date.now() - openedAt);
        if (remainingVisibleMs > 0) {
          await ctx.sleep(remainingVisibleMs);
        }

        await ctx.client
          .command(
            { kind: "close-container", guid: corpse.guid },
            { until: "settled", timeoutMs: 3_000 },
            ctx.signal,
          )
          .catch(() => {});
        corpsesLooted++;
      } catch (err) {
        if (err instanceof PausedInterruptedError) {
          idx--;
          continue;
        }
        // Skip corpses that decayed or left PVS while iterating.
        if (
          err instanceof LiveApiError &&
          !(err instanceof BotPausedError) &&
          (err.status === 400 || err.status === 404)
        ) {
          continue;
        }
        throw err;
      }
    }

    const rareSuffix = raresLooted.length > 0 ? ` Rares: ${raresLooted.join(", ")}!` : "";
    const summary = `Looted ${itemsLooted} item(s) from ${corpsesLooted} corpse(s).${rareSuffix}`;
    await ctx.sayLocal(summary);
    return {
      summary,
      data: {
        corpsesLooted,
        itemsLooted,
        ...(raresLooted.length > 0 ? { raresLooted } : {}),
      },
    };
  },
});
