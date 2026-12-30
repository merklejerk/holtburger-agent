import type { LiveApiSchemas } from "../protocol/types.js";
import {
  BotPausedError,
  buildWornBaseArmorBySlot,
  checkBurdenLimit,
  DEFAULT_MAX_LOOT_BURDEN,
  DEFAULT_MIN_VALUE_PER_BURDEN,
  DEFAULT_SURVIVAL_CONFIG,
  defineTask,
  ensureCombatMode,
  evaluateLootCandidate,
  evaluateSurvivalReflex,
  extractMaxBurdenUnits,
  extractSkillLevels,
  healingKitTierRank,
  LiveApiError,
  type LootCandidateDecision,
  loadLootRules,
  loadSurvivalResources,
  navigateToEntity,
  PausedInterruptedError,
  parseNumberArg,
  runSurvivalReflex,
  type SpellCatalogEntry,
  type SurvivalResources,
  type TaskContext,
  worldDistance,
} from "../sdk/index.js";

/** Minimum time a corpse loot window stays open so viewers can see it without delaying multi-item loots. */
const MIN_LOOT_WINDOW_VISIBLE_MS = 450;
/** Minimum cadence between survival `getSelf()` polls during rapid multi-item corpse pickups. */
export const LOOT_SURVIVAL_CHECK_INTERVAL_MS = 1_500;
/** Concurrent appraisal batch size when evaluating corpse contents. */
const APPRAISAL_BATCH_SIZE = 6;
const MAGIC_BUFF_SCHOOLS = new Set(["LifeMagic", "CreatureEnchantment", "ItemEnchantment"]);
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

const OPEN_CONTAINER_MAX_BUSY_RETRIES = 3;
const OPEN_CONTAINER_BUSY_RETRY_DELAY_MS = 800;
/**
 * Cooldown after a successful corpse item pickup before opening the next world container.
 * ACE rejects `use-entity` with `"You're too busy!"` for ~1.0-1.2s after `inventory pickup`
 * settles (empirically failing at <=702ms and succeeding by ~1248ms in Falcon Clan logs).
 */
export const POST_PICKUP_CONTAINER_OPEN_COOLDOWN_MS = 1_250;

function isBusyRetryableOutcome(outcome: LiveApiSchemas["BusyOperationOutcome"] | null): boolean {
  if (!outcome || outcome.succeeded) return false;
  return outcome.weenieError === "YoureTooBusy" || /too busy/i.test(outcome.error ?? "");
}

/** Sleep only the remaining ACE post-pickup busy cooldown before opening the next container. */
async function waitForPostPickupCooldown(
  ctx: TaskContext,
  lastPickupAt: number | null,
): Promise<void> {
  if (lastPickupAt === null) return;
  const remainingMs = POST_PICKUP_CONTAINER_OPEN_COOLDOWN_MS - (Date.now() - lastPickupAt);
  if (remainingMs > 0) {
    await ctx.sleep(remainingMs);
  }
}

/** Open a world container, retrying briefly on transient `"You're too busy!"` responses. */
async function openContainerWithBusyRetry(
  ctx: TaskContext,
  containerGuid: number,
  timeoutMs: number,
): Promise<{
  accepted: boolean;
  outcome: LiveApiSchemas["BusyOperationOutcome"] | null;
}> {
  let openAccepted = false;
  let openOutcome: LiveApiSchemas["BusyOperationOutcome"] | null = null;
  for (let attempt = 0; attempt <= OPEN_CONTAINER_MAX_BUSY_RETRIES; attempt++) {
    await ctx.checkpoint();
    const openRes = await ctx.client
      .command(
        { kind: "use-entity", guid: containerGuid, unrestricted: false },
        { until: "settled", timeoutMs },
        ctx.signal,
      )
      .catch(() => null);
    openOutcome = openRes?.outcome?.kind === "busy" ? openRes.outcome : null;
    openAccepted = Boolean(openRes?.accepted);
    if (openOutcome?.succeeded || (openAccepted && !isBusyRetryableOutcome(openOutcome))) {
      break;
    }
    if (!isBusyRetryableOutcome(openOutcome) || attempt === OPEN_CONTAINER_MAX_BUSY_RETRIES) {
      break;
    }
    await ctx.sleep(OPEN_CONTAINER_BUSY_RETRY_DELAY_MS);
  }
  return { accepted: openAccepted, outcome: openOutcome };
}

/** Ensure peace mode, respect ACE post-pickup cooldown, open a world container, and verify open state. */
async function openWorldContainerSession(
  ctx: TaskContext,
  containerGuid: number,
  curSelf: LiveApiSchemas["SelfView"],
  lastPickupAt: number | null,
  timeoutMs: number,
): Promise<{
  opened: boolean;
  inv: LiveApiSchemas["InventoryView"];
  openedAt: number;
  outcome: LiveApiSchemas["BusyOperationOutcome"] | null;
}> {
  await ensureCombatMode(ctx, curSelf.combatMode, "peace", 3_000);
  let inv = await ctx.client.getInventory(ctx.signal);
  let outcome: LiveApiSchemas["BusyOperationOutcome"] | null = null;
  let accepted = true;
  if (inv.openWorldContainer !== containerGuid) {
    await waitForPostPickupCooldown(ctx, lastPickupAt);
    const openRes = await openContainerWithBusyRetry(ctx, containerGuid, timeoutMs);
    outcome = openRes.outcome;
    accepted = openRes.accepted;
    if (accepted) {
      inv = await ctx.client.getInventory(ctx.signal);
    }
  }
  return {
    opened: accepted && inv.openWorldContainer === containerGuid,
    inv,
    openedAt: Date.now(),
    outcome,
  };
}

/** Respect minimum visual dwell time and close an open world container. */
async function closeWorldContainerSession(
  ctx: TaskContext,
  containerGuid: number,
  openedAt: number,
): Promise<void> {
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
}

type ItemPickupOutcome =
  | { status: "picked"; pickedAt: number }
  | { status: "skipped"; label: string }
  | { status: "ignored" }
  | { status: "abort-container"; playerLost: boolean };

/** Pick up a single item from an open world container, handling quest-timer rejections and 404/409 aborts. */
async function pickupContainerItem(
  ctx: TaskContext,
  item: Pick<LiveApiSchemas["InventoryItemView"], "guid" | "name">,
  questTimerSkipNames: Set<string>,
): Promise<ItemPickupOutcome> {
  const lowerName = item.name.toLowerCase();
  if (questTimerSkipNames.has(lowerName)) {
    return { status: "skipped", label: `${item.name} (quest-timer)` };
  }
  let pickRes: Awaited<ReturnType<typeof ctx.client.command>>;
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
      return { status: "abort-container", playerLost: err.status === 409 };
    }
    return { status: "skipped", label: `${item.name} (error)` };
  }
  const invOutcome = pickRes.outcome?.kind === "inventory" ? pickRes.outcome : null;
  if (invOutcome?.settledBy === "rejected") {
    const errText = invOutcome.error ?? "";
    if (isQuestTimerRejectionError(errText)) {
      questTimerSkipNames.add(lowerName);
      return { status: "skipped", label: `${item.name} (quest-timer)` };
    }
    return { status: "skipped", label: `${item.name} (rejected)` };
  }
  return pickRes.accepted ? { status: "picked", pickedAt: Date.now() } : { status: "ignored" };
}

/**
 * Open a world container (chest/corpse) and loot its contents with pause checkpoints, survival
 * reflexes, quest-timer skip tracking, and container close cleanup.
 */
export async function openAndLootWorldContainer(
  ctx: TaskContext,
  containerGuid: number,
  containerName: string,
  lastPickupAt: number | null = null,
): Promise<{
  opened: boolean;
  itemsLooted: number;
  pickedNames: string[];
  skippedNames: string[];
  lastPickupAt?: number;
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
  const session = await openWorldContainerSession(ctx, containerGuid, curSelf, lastPickupAt, 6_000);
  if (!session.opened) {
    return {
      opened: false,
      itemsLooted: 0,
      pickedNames: [],
      skippedNames: [],
      ...(session.outcome?.locked ? { locked: true } : {}),
      ...(session.outcome?.error ? { error: session.outcome.error } : {}),
    };
  }

  let { inv } = session;
  const pickedNames: string[] = [];
  const skippedNames: string[] = [];
  const questTimerSkipNames = new Set<string>();
  const attemptedGuids = new Set<number>();
  let latestPickupAt: number | undefined;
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

  // Re-poll freshly opened corpses briefly so late-replicated items (e.g. Corpse of +Chonk)
  // are picked up before closing instead of silently left behind.
  const MAX_RESCANS = 2;
  const RESCAN_DELAY_MS = 200;
  for (let pass = 0; pass <= MAX_RESCANS; pass++) {
    const openWorld = inv.containers.find((c) => c.guid === containerGuid);
    const pendingItems = (openWorld?.items ?? []).filter((item) => !attemptedGuids.has(item.guid));
    if (pendingItems.length === 0) {
      if (pass === MAX_RESCANS || (pass > 0 && pickedNames.length === 0)) {
        break;
      }
      await ctx.sleep(RESCAN_DELAY_MS);
      inv = await ctx.client.getInventory(ctx.signal);
      if (inv.openWorldContainer !== containerGuid) break;
      continue;
    }

    for (const item of pendingItems) {
      attemptedGuids.add(item.guid);
      await ctx.checkpoint();
      if (Date.now() - lastSelfCheckAt >= LOOT_SURVIVAL_CHECK_INTERVAL_MS) {
        const check = await healAndReopenCorpseIfNeeded(ctx, survivalResources, containerGuid);
        lastSelfCheckAt = Date.now();
        if (!check.reopened || check.self.health <= 0) {
          pass = MAX_RESCANS + 1;
          break;
        }
      }
      const outcome = await pickupContainerItem(ctx, item, questTimerSkipNames);
      if (outcome.status === "abort-container") {
        pass = MAX_RESCANS + 1;
        break;
      }
      if (outcome.status === "skipped") {
        skippedNames.push(outcome.label);
      } else if (outcome.status === "picked") {
        pickedNames.push(item.name);
        latestPickupAt = outcome.pickedAt;
      }
    }

    if (pass < MAX_RESCANS) {
      await ctx.sleep(RESCAN_DELAY_MS);
      inv = await ctx.client.getInventory(ctx.signal);
      if (inv.openWorldContainer !== containerGuid) break;
    }
  }

  await closeWorldContainerSession(ctx, containerGuid, session.openedAt);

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
    ...(latestPickupAt !== undefined ? { lastPickupAt: latestPickupAt } : {}),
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
  let lastPickupAt: number | null = null;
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
      const res = await openAndLootWorldContainer(ctx, corpse.guid, corpse.name, lastPickupAt);
      if (res.lastPickupAt !== undefined) {
        lastPickupAt = res.lastPickupAt;
      }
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
  const reopenRes = await openContainerWithBusyRetry(ctx, corpseGuid, 5_000);
  const reopened = Boolean(
    reopenRes.accepted &&
      !reopenRes.outcome?.timedOut &&
      (reopenRes.outcome === null ||
        (reopenRes.outcome.succeeded && reopenRes.outcome.openedContainer !== false)),
  );
  return { self: postSelf, reopened };
}

const lootTask = defineTask({
  name: "loot",
  description:
    "Loot nearby corpses or recover own corpse (--range 18 --match <item> --rares | --valuable --min-ratio 10 --max-burden 0.9 --own)",
  async run(ctx, args) {
    return await runLootPass(ctx, args);
  },
});

async function runLootPass(
  ctx: TaskContext,
  args: Record<string, string | boolean>,
  visitedCorpseGuids?: Set<number>,
) {
  const maxRange = parseNumberArg(args.range ?? args.radius, 18, 3);
  const matchFilter = typeof args.match === "string" ? args.match.toLowerCase() : null;
  const raresOnly = args.rares === true;
  const valuableOnly = args.valuable === true;
  if (raresOnly && valuableOnly) {
    throw new Error(
      "Cannot combine --rares (rares only) with --valuable (already keeps all rares). Pass --valuable alone or --rares alone.",
    );
  }
  // Only load `loot-rules.json` when running `--valuable` so `--own` / `--rares` / `--match`
  // corpse recovery cannot fail on malformed loot rules.
  const storedRules = valuableOnly ? loadLootRules(ctx.state) : null;
  const nowMs = Date.now();
  const activeRules = storedRules
    ? storedRules.rules.filter((r) => !r.expiresAt || Date.parse(r.expiresAt) > nowMs)
    : [];
  const minValuePerBurden = parseNumberArg(
    args["min-ratio"],
    storedRules ? storedRules.minValuePerBurden : DEFAULT_MIN_VALUE_PER_BURDEN,
    1,
  );
  const maxBurden = parseNumberArg(
    args["max-burden"],
    storedRules ? storedRules.maxBurden : DEFAULT_MAX_LOOT_BURDEN,
    0.2,
  );
  const ownOnly = args.own === true;
  const quiet = args.quiet === true;

  const [self, survivalResources, spellsRes, sheetRes, equipRes] = await Promise.all([
    ctx.client.getSelf(ctx.signal),
    loadSurvivalResources(ctx),
    valuableOnly ? ctx.client.getSpells(undefined, ctx.signal).catch(() => []) : [],
    valuableOnly ? ctx.client.getSelfSheet(ctx.signal).catch(() => null) : null,
    valuableOnly ? ctx.client.getEquipment(ctx.signal).catch(() => null) : null,
  ]);
  const spellCatalog = new Map<number, SpellCatalogEntry>();
  for (const s of spellsRes) {
    spellCatalog.set(s.id, {
      name: s.name,
      school: s.school,
      isBeneficial: s.isBeneficial,
      power: s.power,
    });
  }
  const untrainedSchools = new Set<string>();
  for (const entry of sheetRes?.skills ?? []) {
    const skillType = entry.stat?.skillType;
    const training = entry.stat?.training;
    if (
      skillType &&
      MAGIC_BUFF_SCHOOLS.has(skillType) &&
      (training === "Untrained" || training === "Unusable")
    ) {
      untrainedSchools.add(skillType);
    }
  }
  const skillLevels = sheetRes ? extractSkillLevels(sheetRes) : undefined;
  const maxBurdenUnits = extractMaxBurdenUnits(sheetRes);
  const needsWornArmor =
    valuableOnly && activeRules.some((r) => r.match.minArmorDelta !== undefined);
  const equippedDetails =
    needsWornArmor && equipRes?.items?.length
      ? await Promise.all(
          equipRes.items.map((eq) =>
            ctx.client
              .appraiseEntityProperties(eq.guid, ctx.signal, { includeInspection: true })
              .catch(() => null),
          ),
        )
      : [];
  const wornBaseArmorBySlot = needsWornArmor
    ? buildWornBaseArmorBySlot(equippedDetails)
    : undefined;
  const selfName = (self.name ?? "").toLowerCase();
  // `loadSurvivalResources` already picked the highest-tier carried kit from inventory.
  let bestCarriedKitRank = survivalResources.healingKit
    ? healingKitTierRank(survivalResources.healingKit.name)
    : 0;

  const allCorpses = await findNearbyCorpses(ctx, { maxRange, ownOnly, selfName });
  const corpses = visitedCorpseGuids
    ? allCorpses.filter((c) => !visitedCorpseGuids.has(c.guid))
    : allCorpses;

  if (corpses.length === 0) {
    const msg = `No corpses found within ${maxRange}m.`;
    if (!quiet) await ctx.sayLocal(msg);
    return { summary: msg, data: { corpsesLooted: 0, itemsLooted: 0 } };
  }

  let corpsesLooted = 0;
  let itemsLooted = 0;
  let lastPickupAt: number | null = null;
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
      const session = await openWorldContainerSession(
        ctx,
        corpse.guid,
        curSelf,
        lastPickupAt,
        5_000,
      );
      if (!session.opened) {
        continue;
      }
      visitedCorpseGuids?.add(corpse.guid);

      const container = session.inv.containers.find((c) => c.guid === corpse.guid);
      const rawCandidates: {
        item: LiveApiSchemas["InventoryItemView"];
        matchesExplicit: boolean;
      }[] = [];
      for (const item of container?.items ?? []) {
        const matchesExplicit =
          matchFilter !== null && item.name.toLowerCase().includes(matchFilter);
        if (!matchesExplicit && ((raresOnly && !item.isRare) || matchFilter !== null)) {
          continue;
        }
        rawCandidates.push({ item, matchesExplicit });
      }

      const toLoot: {
        item: LiveApiSchemas["InventoryItemView"];
        weightless: boolean;
        itemBurden?: number;
        isCantrip?: boolean;
        kitRank?: number;
      }[] = [];
      let bestCorpseKitRank = bestCarriedKitRank;

      // Pass 1: fast-path classification + collect items needing server appraisal.
      const initialDecisions: {
        item: LiveApiSchemas["InventoryItemView"];
        matchesExplicit: boolean;
        decision: LootCandidateDecision | null;
      }[] = [];
      const needAppraisal: LiveApiSchemas["InventoryItemView"][] = [];

      for (const { item, matchesExplicit } of rawCandidates) {
        if (!valuableOnly || matchesExplicit) {
          initialDecisions.push({ item, matchesExplicit, decision: null });
          continue;
        }
        const decision = evaluateLootCandidate(item, null, {
          minValuePerBurden,
          bestCarriedKitRank: bestCorpseKitRank,
          rules: activeRules,
          nowMs,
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
          decision = evaluateLootCandidate(entry.item, detail, {
            minValuePerBurden,
            bestCarriedKitRank: bestCorpseKitRank,
            rules: activeRules,
            nowMs,
            spellCatalog,
            untrainedSchools,
            ...(wornBaseArmorBySlot ? { wornBaseArmorBySlot } : {}),
            ...(skillLevels ? { skillLevels } : {}),
          });
        }
        if (decision?.action === "keep") {
          if (decision.kitRank && decision.kitRank > bestCorpseKitRank) {
            bestCorpseKitRank = decision.kitRank;
          }
          toLoot.push({
            item: entry.item,
            weightless: decision.weightless,
            ...(decision.itemBurden !== undefined ? { itemBurden: decision.itemBurden } : {}),
            ...(decision.isCantrip ? { isCantrip: true } : {}),
            ...(decision.kitRank ? { kitRank: decision.kitRank } : {}),
          });
        }
      }

      const pickedNames: string[] = [];
      const skippedNames: string[] = [];
      const cantripsLooted: string[] = [];
      const pickedGuids = new Set<number>();
      let playerLost = false;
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
      if (lastSelfSnapshot.health <= 0) {
        break;
      }
      if (!initialCheck.reopened) {
        continue;
      }
      for (const entry of toLoot) {
        const { item } = entry;
        await ctx.checkpoint();
        const needsBurdenCheck = valuableOnly && !entry.weightless;
        if (needsBurdenCheck || Date.now() - lastSelfCheckAt >= LOOT_SURVIVAL_CHECK_INTERVAL_MS) {
          const check = await healAndReopenCorpseIfNeeded(ctx, survivalResources, corpse.guid);
          lastSelfSnapshot = check.self;
          lastSelfCheckAt = Date.now();
          if (lastSelfSnapshot.health <= 0) {
            playerLost = true;
            break;
          }
          if (!check.reopened) {
            break;
          }
        }
        if (needsBurdenCheck) {
          const curBurden = lastSelfSnapshot.burden ?? 0;
          const burdenCheck = checkBurdenLimit(
            curBurden,
            entry.itemBurden,
            maxBurdenUnits,
            maxBurden,
          );
          if (burdenCheck.exceeds) {
            const label =
              curBurden >= maxBurden
                ? `${item.name} (burden)`
                : `${item.name} (burden ${Math.round(burdenCheck.projectedBurden * 100)}%>${Math.round(maxBurden * 100)}%)`;
            skippedNames.push(label);
            continue;
          }
        }
        const outcome = await pickupContainerItem(ctx, item, questTimerSkipNames);
        if (outcome.status === "abort-container") {
          playerLost = outcome.playerLost;
          break;
        }
        if (outcome.status === "skipped") {
          skippedNames.push(outcome.label);
          continue;
        }
        if (outcome.status === "picked") {
          itemsLooted++;
          lastPickupAt = outcome.pickedAt;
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
      const toLootGuids = new Set(toLoot.map((e) => e.item.guid));
      for (const { item } of rawCandidates) {
        if (!pickedGuids.has(item.guid) && !toLootGuids.has(item.guid)) {
          skippedNames.push(item.name);
        }
      }
      if (pickedNames.length > 0 || rawCandidates.length > 0) {
        const preview = pickedNames.slice(0, 4).join(", ");
        const extra = pickedNames.length > 4 ? ` +${pickedNames.length - 4} more` : "";
        const cantripNote =
          cantripsLooted.length > 0 ? ` [cantrip: ${cantripsLooted.join(", ")}]` : "";
        ctx.beat?.(
          "loot",
          pickedNames.length > 0
            ? `Looted ${pickedNames.length}/${rawCandidates.length} item(s) from ${corpse.name}: ${preview}${extra}${cantripNote}`
            : `Inspected ${corpse.name}: skipped all ${rawCandidates.length} item(s)`,
          {
            corpse: corpse.name,
            seenCount: rawCandidates.length,
            count: pickedNames.length,
            items: pickedNames.slice(0, 12),
            ...(skippedNames.length > 0 ? { skipped: skippedNames.slice(0, 12) } : {}),
            ...(cantripsLooted.length > 0 ? { cantrips: cantripsLooted } : {}),
          },
        );
      }

      if (playerLost) {
        break;
      }

      await closeWorldContainerSession(ctx, corpse.guid, session.openedAt);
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
  if (!quiet) await ctx.sayLocal(summary);
  return {
    summary,
    data: {
      corpsesLooted,
      itemsLooted,
      ...(raresLooted.length > 0 ? { raresLooted } : {}),
    },
  };
}

/** Quietly run a v2 `--valuable` loot pass over nearby corpses (used by `travel --combat clear`). */
export async function lootValuableCorpsesNearby(
  ctx: TaskContext,
  maxRange = 18,
  visitedCorpseGuids?: Set<number>,
): Promise<void> {
  await runLootPass(
    ctx,
    { range: String(maxRange), valuable: true, quiet: true },
    visitedCorpseGuids,
  );
}

export default lootTask;
