import type { LiveApiSchemas } from "../protocol/types.js";
import {
  applyOptimisticPickup,
  assessNearbyThreats,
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
  formatHexId,
  formatInventorySlotsWarning,
  healingKitTierRank,
  type InventorySlotSummary,
  LiveApiError,
  type LootCandidateDecision,
  loadLootRules,
  loadSurvivalResources,
  navigateToEntity,
  PausedInterruptedError,
  parseNumberArg,
  recordPack0Bypass,
  runSurvivalReflex,
  type SpellCatalogEntry,
  type SurvivalResources,
  seedPack0Bypass,
  selectPickupContainerGuid,
  summarizeInventorySlots,
  type TaskContext,
  type TaskResult,
  toUint32,
  tryLoadLootRules,
  worldDistance,
} from "../sdk/index.js";

/** Minimum time a corpse loot window stays open so viewers can see it without delaying multi-item loots. */
const MIN_LOOT_WINDOW_VISIBLE_MS = 450;
/** Minimum cadence between survival `getSelf()` polls during rapid multi-item corpse pickups. */
export const LOOT_SURVIVAL_CHECK_INTERVAL_MS = 1_500;
/** HP fraction at or below which looting (including `--own` / `--match`) aborts immediately instead of reopening/staying stationary. */
export const LOOT_CRITICAL_BAIL_HP_FRACTION = 0.35;
/** HP fraction at or below which `--own` / `--match` looting aborts while HP is actively dropping. */
export const LOOT_DROP_BAIL_HP_FRACTION = 0.5;
/** Concurrent appraisal batch size when evaluating items (keeps headroom under the 3s settlement timeout). */
export const APPRAISAL_BATCH_SIZE = 2;

function hasInspectionDetails(detail: LiveApiSchemas["EntityDetail"] | null | undefined): boolean {
  return detail?.inspection?.details != null;
}

/**
 * Fetch inspection details for `guids` without redundant `request-appraisal` storms.
 * Checks cached `GET /v1/entities/{guid}?properties=true` first, then appraises only uncached
 * items in small bounded batches (`APPRAISAL_BATCH_SIZE`).
 */
export async function resolveItemDetailsBatched(
  ctx: TaskContext,
  guids: readonly number[],
): Promise<Map<number, LiveApiSchemas["EntityDetail"] | null>> {
  const results = new Map<number, LiveApiSchemas["EntityDetail"] | null>();
  const missing: number[] = [];

  if (guids.length === 0) return results;

  if (typeof ctx.client.getEntityDetail === "function") {
    const cached = await Promise.all(
      guids.map((guid) =>
        ctx.client.getEntityDetail(guid, { properties: true }, ctx.signal).catch(() => null),
      ),
    );
    for (let i = 0; i < guids.length; i++) {
      const guid = guids[i];
      if (guid === undefined) continue;
      const detail = cached[i] ?? null;
      if (hasInspectionDetails(detail)) {
        results.set(guid, detail);
      } else {
        missing.push(guid);
      }
    }
  } else {
    missing.push(...guids);
  }

  for (let i = 0; i < missing.length; i += APPRAISAL_BATCH_SIZE) {
    const batch = missing.slice(i, i + APPRAISAL_BATCH_SIZE);
    const details = await Promise.all(
      batch.map((guid) =>
        ctx.client
          .appraiseEntityProperties(guid, ctx.signal, { includeInspection: true })
          .catch(() => null),
      ),
    );
    for (let j = 0; j < batch.length; j++) {
      const guid = batch[j];
      if (guid === undefined) continue;
      results.set(guid, details[j] ?? null);
    }
  }
  return results;
}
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

/** Return true when a pickup rejection error indicates all inventory bags are completely full. */
export function isNoOpenSlotsError(errorText: string): boolean {
  return /no open inventory slots/i.test(errorText);
}

/** Return true for bare ACE `Inventory save failed` rejections that may reflect full bags. */
export function isBareInventorySaveFailedError(errorText: string): boolean {
  return /^inventory save failed\b/i.test(errorText.trim());
}

export type ImportantLootKind = "rare" | "quest" | "rule-keep" | "match";

export interface ImportantRejectedItem {
  name: string;
  kind: ImportantLootKind;
  reason?: string;
}

export interface LootRejectionSummary {
  rejectedCount?: number;
  rejectedReasons?: Record<string, number>;
  inventoryFull?: boolean;
  remainingCount?: number;
  importantRejected?: ImportantRejectedItem[];
}

function recordLootRejection(reasons: Record<string, number>, error: string): void {
  const key = error.trim() || "rejected";
  reasons[key] = (reasons[key] ?? 0) + 1;
}

/**
 * Classify whether a loot candidate is important enough to escalate loudly when rejected by full
 * inventory (`No open inventory slots`): rare drops, explicit `--match` targets, quest/key items,
 * or items matching an active `loot-rules.json` `keep` rule (e.g. `keep-summon-gear`).
 */
export function classifyImportantLootItem(
  item: Pick<LiveApiSchemas["InventoryItemView"], "name" | "category" | "isRare" | "stackCount">,
  options?: {
    matchesExplicit?: boolean;
    keepRuleId?: string;
    keepReason?: string;
    detail?: LiveApiSchemas["EntityDetail"] | null;
    ruleDoc?: ReturnType<typeof tryLoadLootRules> | null;
    nowMs?: number;
  },
): ImportantRejectedItem | null {
  if (item.isRare) {
    return { name: item.name, kind: "rare", reason: "rare" };
  }
  if (options?.matchesExplicit) {
    return { name: item.name, kind: "match", reason: "explicit match" };
  }
  const cat = item.category.toLowerCase();
  const questStr = options?.detail?.properties?.strings?.Quest;
  if (cat === "quest" || cat === "key" || (typeof questStr === "string" && questStr.length > 0)) {
    return { name: item.name, kind: "quest", reason: "quest item" };
  }
  if (options?.keepRuleId) {
    return {
      name: item.name,
      kind: "rule-keep",
      reason: options.keepReason ?? options.keepRuleId,
    };
  }
  if (options?.ruleDoc) {
    const decision = evaluateLootCandidate(item, null, {
      minValuePerBurden: options.ruleDoc.minValuePerBurden,
      bestCarriedKitRank: 0,
      rules: options.ruleDoc.rules,
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    });
    if (decision.action === "keep" && decision.ruleId) {
      return { name: item.name, kind: "rule-keep", reason: decision.reason };
    }
  }
  return null;
}

/** Format a compact callout listing important items left behind due to full bags. */
export function formatImportantRejectedSummary(
  items: readonly ImportantRejectedItem[] | undefined,
): string {
  if (!items || items.length === 0) return "";
  const preview = items
    .slice(0, 5)
    .map((entry) => `${entry.name} [${entry.kind}]`)
    .join(", ");
  const extra = items.length > 5 ? ` +${items.length - 5} more` : "";
  return `IMPORTANT LEFT: ${preview}${extra}`;
}

/**
 * Format a compact rejection suffix for loot/travel summaries
 * (e.g. `; 12 rejected: No open inventory slots` or `; 1 rejected: No open inventory slots (aborted, 16 left)`).
 */
export function formatLootRejectionSummary(stats: LootRejectionSummary): string {
  const count = stats.rejectedCount ?? 0;
  const importantNote = formatImportantRejectedSummary(stats.importantRejected);
  if (count <= 0) return importantNote ? `; ${importantNote}` : "";
  const entries = Object.entries(stats.rejectedReasons ?? {}).sort((a, b) => b[1] - a[1]);
  const reasonText =
    entries.length === 0
      ? "rejected"
      : entries.length === 1
        ? (entries[0]?.[0] ?? "rejected")
        : entries
            .slice(0, 3)
            .map(([reason, n]) => `${reason} (x${n})`)
            .join(", ");
  const abortNote =
    stats.inventoryFull && stats.remainingCount && stats.remainingCount > 0
      ? ` (aborted, ${stats.remainingCount} left)`
      : "";
  const suffix = `; ${count} rejected: ${reasonText}${abortNote}`;
  return importantNote ? `${suffix}; ${importantNote}` : suffix;
}

const OPEN_CONTAINER_MAX_BUSY_RETRIES = 3;
export const OPEN_CONTAINER_BUSY_RETRY_DELAY_MS = 800;
const OPEN_CONTAINER_BUSY_ERROR_RE = /\bcharacter is busy\b|\btoo busy\b/i;
/**
 * Cooldown after a successful corpse item pickup before opening the next world container.
 * ACE rejects `use-entity` with `"You're too busy!"` for ~1.0-1.2s after `inventory pickup`
 * settles (empirically failing at <=702ms and succeeding by ~1248ms in Falcon Clan logs).
 */
export const POST_PICKUP_CONTAINER_OPEN_COOLDOWN_MS = 1_250;
const PICKUP_BUSY_MAX_RETRIES = 3;
/**
 * Retry delay after an ACE `"You're too busy!"` inventory pickup rejection.
 * Matches `OPEN_CONTAINER_BUSY_RETRY_DELAY_MS` so retry + RTT clears ACE's ~1.0-1.2s busy window
 * in one hop (450ms retried at +629ms on 0x8159D732 and hit a second rejection).
 */
export const PICKUP_BUSY_RETRY_DELAY_MS = 800;

function isBusyRetryableOutcome(outcome: LiveApiSchemas["BusyOperationOutcome"] | null): boolean {
  if (!outcome || outcome.succeeded) return false;
  return outcome.weenieError === "YoureTooBusy" || /too busy/i.test(outcome.error ?? "");
}

/** Return true for transient HTTP 409 busy rejections (e.g. `character is busy (SpellCast)`). */
function isBusyRetryableError(err: unknown): boolean {
  return (
    err instanceof LiveApiError &&
    err.status === 409 &&
    OPEN_CONTAINER_BUSY_ERROR_RE.test(err.message) &&
    !/not (?:currently )?in (?:the )?world/i.test(err.message)
  );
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

/** Open a world container, retrying briefly on transient busy outcomes and HTTP 409 busy locks (e.g. `SpellCast`). */
async function openContainerWithBusyRetry(
  ctx: TaskContext,
  containerGuid: number,
  timeoutMs: number,
): Promise<{
  accepted: boolean;
  outcome: LiveApiSchemas["BusyOperationOutcome"] | null;
  error?: string;
  busyExhausted?: boolean;
}> {
  let openAccepted = false;
  let openOutcome: LiveApiSchemas["BusyOperationOutcome"] | null = null;
  let lastError: string | undefined;
  let busyExhausted = false;
  for (let attempt = 0; attempt <= OPEN_CONTAINER_MAX_BUSY_RETRIES; attempt++) {
    await ctx.checkpoint();
    let openRes: LiveApiSchemas["CommandResponse"] | null = null;
    try {
      openRes = await ctx.client.command(
        { kind: "use-entity", guid: containerGuid, unrestricted: false },
        { until: "settled", timeoutMs },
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
      openAccepted = false;
      openOutcome = null;
      lastError = err instanceof Error ? err.message : String(err);
      if (!isBusyRetryableError(err)) {
        break;
      }
      if (attempt === OPEN_CONTAINER_MAX_BUSY_RETRIES) {
        busyExhausted = true;
        break;
      }
      await ctx.sleep(OPEN_CONTAINER_BUSY_RETRY_DELAY_MS);
      continue;
    }
    openOutcome = openRes?.outcome?.kind === "busy" ? openRes.outcome : null;
    openAccepted = Boolean(openRes?.accepted);
    lastError = openOutcome?.error ?? undefined;
    if (openOutcome?.succeeded || (openAccepted && !isBusyRetryableOutcome(openOutcome))) {
      break;
    }
    if (!isBusyRetryableOutcome(openOutcome)) {
      break;
    }
    if (attempt === OPEN_CONTAINER_MAX_BUSY_RETRIES) {
      busyExhausted = true;
      break;
    }
    await ctx.sleep(OPEN_CONTAINER_BUSY_RETRY_DELAY_MS);
  }
  return {
    accepted: openAccepted,
    outcome: openOutcome,
    ...(lastError ? { error: lastError } : {}),
    ...(busyExhausted ? { busyExhausted: true } : {}),
  };
}

/** Delay between inventory polls while waiting for server-announced container contents to replicate. */
export const CONTAINER_REPLICATION_POLL_MS = 150;
/** Max polls waiting for `pendingItemCount === 0` after opening a world container (~1.5s). */
export const CONTAINER_REPLICATION_MAX_POLLS = 10;
/** Max polls waiting for an initially empty container (`items.length === 0`) to populate (~1.05s). */
export const EMPTY_CONTAINER_MAX_POLLS = 7;

/**
 * Poll `getInventory()` after opening a world container until all server-announced items finish
 * replicating (`pendingItemCount === 0`), or until a short grace window expires on empty corpses.
 * Avoids false "empty corpse" misses when ACE streams `CreateObject` item packets after open ack.
 */
async function waitForContainerContents(
  ctx: TaskContext,
  containerGuid: number,
  initialInv: LiveApiSchemas["InventoryView"],
): Promise<LiveApiSchemas["InventoryView"]> {
  let inv = initialInv;
  for (let poll = 0; poll < CONTAINER_REPLICATION_MAX_POLLS; poll++) {
    if (inv.openWorldContainer !== containerGuid) break;
    const container = inv.containers.find((c) => c.guid === containerGuid);
    const itemCount = container?.items.length ?? 0;
    const pending =
      typeof container?.pendingItemCount === "number" && container.pendingItemCount > 0
        ? container.pendingItemCount
        : 0;
    if (pending === 0 && (itemCount > 0 || poll >= EMPTY_CONTAINER_MAX_POLLS)) {
      break;
    }
    await ctx.sleep(CONTAINER_REPLICATION_POLL_MS);
    await ctx.checkpoint();
    inv = await ctx.client.getInventory(ctx.signal);
  }
  return inv;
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
  error?: string;
  busyExhausted?: boolean;
}> {
  await ensureCombatMode(ctx, curSelf.combatMode, "peace", 3_000);
  let inv = await ctx.client.getInventory(ctx.signal);
  let outcome: LiveApiSchemas["BusyOperationOutcome"] | null = null;
  let error: string | undefined;
  let busyExhausted = false;
  let accepted = true;
  if (inv.openWorldContainer !== containerGuid) {
    await waitForPostPickupCooldown(ctx, lastPickupAt);
    const openRes = await openContainerWithBusyRetry(ctx, containerGuid, timeoutMs);
    outcome = openRes.outcome;
    error = openRes.error;
    busyExhausted = Boolean(openRes.busyExhausted);
    accepted = openRes.accepted;
    if (accepted) {
      inv = await ctx.client.getInventory(ctx.signal);
    }
  }
  const openedAt = Date.now();
  const opened = accepted && inv.openWorldContainer === containerGuid;
  if (opened) {
    inv = await waitForContainerContents(ctx, containerGuid, inv);
  }
  return {
    opened,
    inv,
    openedAt,
    outcome,
    ...(error ? { error } : {}),
    ...(busyExhausted ? { busyExhausted: true } : {}),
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
  | {
      status: "picked";
      pickedAt: number;
      container: number | null;
      freshInv?: LiveApiSchemas["InventoryView"];
    }
  | {
      status: "skipped";
      label: string;
      rejectedReason?: string;
      abortInventoryFull?: boolean;
      freshInv?: LiveApiSchemas["InventoryView"];
    }
  | { status: "ignored" }
  | { status: "abort-container"; playerLost: boolean };

/** Pick up a single item from an open world container, routing around full or sticky-excluded Pack0 to a side pack and handling quest-timer / full-bag rejections. */
async function pickupContainerItem(
  ctx: TaskContext,
  item: Pick<LiveApiSchemas["InventoryItemView"], "guid" | "name">,
  questTimerSkipNames: Set<string>,
  selfGuid?: number | null,
  inventory?: Pick<LiveApiSchemas["InventoryView"], "containers" | "openWorldContainer"> | null,
  excludedContainers?: Set<number>,
): Promise<ItemPickupOutcome> {
  const lowerName = item.name.toLowerCase();
  if (questTimerSkipNames.has(lowerName)) {
    return { status: "skipped", label: `${item.name} (quest-timer)` };
  }
  const triedContainers = new Set<number>(excludedContainers);
  let targetContainer = selectPickupContainerGuid(inventory, selfGuid, triedContainers);
  let rejectedContainerGuid: number | null = null;
  let retriedFallbackContainer = false;
  let latestFreshInv: LiveApiSchemas["InventoryView"] | undefined;
  for (let attempt = 0; attempt <= PICKUP_BUSY_MAX_RETRIES + 1; attempt++) {
    let pickRes: Awaited<ReturnType<typeof ctx.client.command>>;
    try {
      pickRes = await ctx.client.command(
        {
          kind: "inventory",
          item: item.guid,
          target: { kind: "pickup", container: targetContainer },
        },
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
      if (isBusyRetryableError(err) && attempt < PICKUP_BUSY_MAX_RETRIES) {
        await ctx.sleep(PICKUP_BUSY_RETRY_DELAY_MS);
        continue;
      }
      if (err instanceof LiveApiError && (err.status === 409 || err.status === 404)) {
        return { status: "abort-container", playerLost: err.status === 409 };
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      return {
        status: "skipped",
        label: `${item.name} (${errMsg || "error"})`,
        rejectedReason: errMsg || "error",
        ...(latestFreshInv ? { freshInv: latestFreshInv } : {}),
      };
    }
    const invOutcome = pickRes.outcome?.kind === "inventory" ? pickRes.outcome : null;
    if (invOutcome?.settledBy === "rejected") {
      const errText = invOutcome.error ?? "";
      if (isQuestTimerRejectionError(errText)) {
        questTimerSkipNames.add(lowerName);
        return {
          status: "skipped",
          label: `${item.name} (quest-timer)`,
          rejectedReason: "quest-timer",
          ...(latestFreshInv ? { freshInv: latestFreshInv } : {}),
        };
      }
      if (isNoOpenSlotsError(errText)) {
        const reason = errText.trim() || "No open inventory slots";
        return {
          status: "skipped",
          label: `${item.name} (${reason})`,
          rejectedReason: reason,
          abortInventoryFull: true,
          ...(latestFreshInv ? { freshInv: latestFreshInv } : {}),
        };
      }
      if (/too busy/i.test(errText) && attempt < PICKUP_BUSY_MAX_RETRIES) {
        await ctx.sleep(PICKUP_BUSY_RETRY_DELAY_MS);
        continue;
      }
      // On clients that report full-bag pickups as a bare `Inventory save failed for 0x...`
      // (paired with `"Unable to put ... into container"`), refresh inventory to either spill
      // once into a free side pack or abort immediately when every bag is full.
      if (isBareInventorySaveFailedError(errText)) {
        const freshInv = await ctx.client.getInventory(ctx.signal).catch(() => null);
        if (freshInv) latestFreshInv = freshInv;
        const failedGuid =
          targetContainer !== null
            ? toUint32(targetContainer)
            : selfGuid !== null && selfGuid !== undefined
              ? toUint32(selfGuid)
              : null;
        if (failedGuid !== null) {
          triedContainers.add(failedGuid);
        }
        const fallbackContainer = selectPickupContainerGuid(freshInv, selfGuid, triedContainers);
        if (fallbackContainer !== null && !retriedFallbackContainer) {
          retriedFallbackContainer = true;
          rejectedContainerGuid = failedGuid;
          targetContainer = fallbackContainer;
          const pack0Summary = summarizeInventorySlots(freshInv, selfGuid)?.bags.find(
            (b) => b.name === "Pack0",
          );
          const pack0Raw =
            selfGuid !== null && selfGuid !== undefined
              ? freshInv?.containers.find((c) => toUint32(c.guid) === toUint32(selfGuid))?.items
                  .length
              : undefined;
          const pack0Detail = pack0Summary
            ? ` (Pack0 ${pack0Summary.used}/${pack0Summary.capacity}${pack0Raw !== undefined ? `, raw=${pack0Raw}` : ""})`
            : "";
          ctx.beat?.(
            "loot",
            `Retrying pickup of ${item.name} into side pack ${formatHexId(fallbackContainer)} after Pack0/container save failure${pack0Detail}`,
          );
          continue;
        }
        const slotSummary = summarizeInventorySlots(freshInv, selfGuid);
        if (slotSummary && slotSummary.free === 0) {
          return {
            status: "skipped",
            label: `${item.name} (No open inventory slots)`,
            rejectedReason: "No open inventory slots",
            abortInventoryFull: true,
            ...(latestFreshInv ? { freshInv: latestFreshInv } : {}),
          };
        }
      }
      const reason = errText.trim() || "rejected";
      return {
        status: "skipped",
        label: `${item.name} (${reason})`,
        rejectedReason: reason,
        ...(latestFreshInv ? { freshInv: latestFreshInv } : {}),
      };
    }
    if (pickRes.timedOut) {
      return {
        status: "skipped",
        label: `${item.name} (timeout)`,
        rejectedReason: "timeout",
        ...(latestFreshInv ? { freshInv: latestFreshInv } : {}),
      };
    }
    if (pickRes.accepted) {
      // Only sticky-exclude the rejected container once a fallback retry actually succeeds, so a
      // single bad item that fails everywhere never poisons Pack0.
      if (retriedFallbackContainer && rejectedContainerGuid !== null) {
        const isPack0 =
          selfGuid !== null &&
          selfGuid !== undefined &&
          rejectedContainerGuid === toUint32(selfGuid);
        if (isPack0 && latestFreshInv) {
          recordPack0Bypass(ctx.state, latestFreshInv, selfGuid);
        }
        if (excludedContainers) {
          const isFirstExclusion = !excludedContainers.has(rejectedContainerGuid);
          excludedContainers.add(rejectedContainerGuid);
          if (isFirstExclusion) {
            ctx.beat?.(
              "loot",
              `Routing remaining pickups in this task around ${isPack0 ? "Pack0" : formatHexId(rejectedContainerGuid)} after save failure succeeded in side pack ${formatHexId(targetContainer ?? 0)}`,
            );
          }
        }
      }
      return {
        status: "picked",
        pickedAt: Date.now(),
        container: targetContainer,
        ...(latestFreshInv ? { freshInv: latestFreshInv } : {}),
      };
    }
    return { status: "ignored" };
  }
  return {
    status: "skipped",
    label: `${item.name} (rejected)`,
    rejectedReason: "rejected",
    ...(latestFreshInv ? { freshInv: latestFreshInv } : {}),
  };
}

/** Options controlling atomic unlock and item filtering in `openAndLootWorldContainer`. */
export interface OpenAndLootOptions {
  /** Optional key item GUID used to unlock the container (in peace mode) before opening. */
  keyGuid?: number | null;
  /** Optional lowercase substring terms (from `parseLootMatchTerms`) restricting which items are picked up. */
  matchTerms?: readonly string[];
  /** Optional task-scoped set of containers to bypass after confirmed Pack0/container save failures. */
  excludedContainers?: Set<number>;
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
  options?: OpenAndLootOptions,
): Promise<{
  opened: boolean;
  itemsLooted: number;
  pickedNames: string[];
  skippedNames: string[];
  rejectedCount: number;
  rejectedReasons: Record<string, number>;
  inventoryFull?: boolean;
  remainingCount?: number;
  importantRejected?: ImportantRejectedItem[];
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
    return {
      opened: false,
      itemsLooted: 0,
      pickedNames: [],
      skippedNames: [],
      rejectedCount: 0,
      rejectedReasons: {},
    };
  }
  const normalizedMatchTerms = options?.matchTerms
    ? options.matchTerms.map((t) => t.trim().toLowerCase()).filter((t) => t.length > 0)
    : [];
  let unlockError: string | undefined;
  if (options?.keyGuid !== undefined && options.keyGuid !== null) {
    await ensureCombatMode(ctx, curSelf.combatMode, "peace");
    const unlockRes = await ctx.client
      .command(
        { kind: "use-item", source: options.keyGuid, target: containerGuid },
        { until: "settled", timeoutMs: 5_000 },
        ctx.signal,
      )
      .catch((err: unknown) => {
        if (err instanceof PausedInterruptedError || err instanceof BotPausedError) throw err;
        return { accepted: false, error: err instanceof Error ? err.message : String(err) };
      });
    if ("error" in unlockRes && unlockRes.error) {
      unlockError = unlockRes.error;
    } else if (
      "outcome" in unlockRes &&
      unlockRes.outcome?.kind === "item-use" &&
      unlockRes.outcome.completion.kind !== "completed"
    ) {
      unlockError =
        unlockRes.outcome.completion.kind === "rejected"
          ? unlockRes.outcome.completion.reason
          : unlockRes.outcome.completion.kind;
    }
  }
  const session = await openWorldContainerSession(ctx, containerGuid, curSelf, lastPickupAt, 6_000);
  if (!session.opened) {
    const errText =
      session.error ??
      session.outcome?.error ??
      (session.outcome?.locked ? unlockError : undefined);
    return {
      opened: false,
      itemsLooted: 0,
      pickedNames: [],
      skippedNames: [],
      rejectedCount: 0,
      rejectedReasons: {},
      ...(session.outcome?.locked ? { locked: true } : {}),
      ...(errText ? { error: errText } : {}),
    };
  }

  let { inv } = session;
  const slotsWarning = formatInventorySlotsWarning(summarizeInventorySlots(inv, curSelf.guid));
  if (slotsWarning) {
    ctx.beat?.("loot", slotsWarning);
  }
  const pickedNames: string[] = [];
  const skippedNames: string[] = [];
  const rejectedReasons: Record<string, number> = {};
  const importantRejected: ImportantRejectedItem[] = [];
  let rejectedCount = 0;
  let inventoryFull = false;
  let remainingCount = 0;
  const questTimerSkipNames = new Set<string>();
  const excludedContainers = options?.excludedContainers ?? new Set<number>();
  const seededBypass = seedPack0Bypass(ctx.state, inv, curSelf.guid, excludedContainers);
  if (seededBypass) {
    ctx.beat?.(
      "loot",
      `Bypassing Pack0 (using side packs) after prior save failure at ${seededBypass.failedAtUsed} (raw=${seededBypass.failedAtRaw})`,
    );
  }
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
    return {
      opened: false,
      itemsLooted: 0,
      pickedNames: [],
      skippedNames: [],
      rejectedCount: 0,
      rejectedReasons: {},
    };
  }

  // Re-poll freshly opened corpses briefly so late-replicated items (e.g. Corpse of +Chonk)
  // are picked up before closing instead of silently left behind.
  const MAX_RESCANS = 2;
  const RESCAN_DELAY_MS = 200;
  for (let pass = 0; pass <= MAX_RESCANS; pass++) {
    const openWorld = inv.containers.find((c) => c.guid === containerGuid);
    const unseenItems = (openWorld?.items ?? []).filter((item) => !attemptedGuids.has(item.guid));
    const pendingItems: typeof unseenItems = [];
    for (const item of unseenItems) {
      if (normalizedMatchTerms.length > 0) {
        const lower = item.name.toLowerCase();
        if (!normalizedMatchTerms.some((term) => lower.includes(term))) {
          attemptedGuids.add(item.guid);
          continue;
        }
      }
      pendingItems.push(item);
    }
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
      const outcome = await pickupContainerItem(
        ctx,
        item,
        questTimerSkipNames,
        curSelf.guid,
        inv,
        excludedContainers,
      );
      if (outcome.status === "abort-container") {
        pass = MAX_RESCANS + 1;
        break;
      }
      if ((outcome.status === "picked" || outcome.status === "skipped") && outcome.freshInv) {
        inv = outcome.freshInv;
      }
      if (outcome.status === "skipped") {
        skippedNames.push(outcome.label);
        if (outcome.rejectedReason) {
          rejectedCount++;
          recordLootRejection(rejectedReasons, outcome.rejectedReason);
        }
        if (outcome.abortInventoryFull) {
          inventoryFull = true;
          const remainingItems = (openWorld?.items ?? []).filter(
            (i) => !attemptedGuids.has(i.guid),
          );
          remainingCount = remainingItems.length;
          const ruleDoc = tryLoadLootRules(ctx.state);
          const nowMs = Date.now();
          for (const candidate of [item, ...remainingItems]) {
            const important = classifyImportantLootItem(candidate, { ruleDoc, nowMs });
            if (important) {
              importantRejected.push(important);
            }
          }
          if (importantRejected.length > 0) {
            const importantText = formatImportantRejectedSummary(importantRejected);
            await ctx.hud.toast(`Inventory full! ${importantText}`, "error", "alert");
          } else {
            await ctx.hud.toast("Inventory full — no open slots!", "warn", "alert");
          }
          pass = MAX_RESCANS + 1;
          break;
        }
      } else if (outcome.status === "picked") {
        pickedNames.push(item.name);
        latestPickupAt = outcome.pickedAt;
        inv = applyOptimisticPickup(inv, outcome.container, curSelf.guid);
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
    const rejectedSummary = formatLootRejectionSummary({
      rejectedCount,
      rejectedReasons,
      inventoryFull,
      remainingCount,
      importantRejected,
    });
    ctx.beat?.(
      "loot",
      `Looted ${pickedNames.length} item(s) from ${containerName}${rejectedSummary}`,
      {
        container: containerName,
        items: pickedNames.slice(0, 12),
        ...(skippedNames.length > 0 ? { skipped: skippedNames.slice(0, 12) } : {}),
        ...(rejectedCount > 0 ? { rejectedCount, rejectedReasons } : {}),
        ...(inventoryFull ? { inventoryFull: true, remainingCount } : {}),
        ...(importantRejected.length > 0 ? { importantRejected } : {}),
      },
    );
  }
  if (importantRejected.length > 0) {
    ctx.escalate(
      `Inventory full while looting ${containerName} — ${formatImportantRejectedSummary(importantRejected)}`,
      {
        container: containerName,
        containerGuid,
        inventoryFull: true,
        remainingCount,
        importantRejected,
      },
    );
  }
  return {
    opened: true,
    itemsLooted: pickedNames.length,
    pickedNames,
    skippedNames,
    rejectedCount,
    rejectedReasons,
    ...(inventoryFull ? { inventoryFull: true, remainingCount } : {}),
    ...(importantRejected.length > 0 ? { importantRejected } : {}),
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
  excludedContainers = new Set<number>(),
): Promise<{
  corpsesLooted: number;
  itemsLooted: number;
  pickedNames: string[];
  rejectedCount: number;
  rejectedReasons: Record<string, number>;
  inventoryFull?: boolean;
  remainingCount?: number;
  importantRejected?: ImportantRejectedItem[];
}> {
  const self = await ctx.client.getSelf(ctx.signal);
  const selfName = (self.name ?? "").trim().toLowerCase();
  if (!selfName) {
    return {
      corpsesLooted: 0,
      itemsLooted: 0,
      pickedNames: [],
      rejectedCount: 0,
      rejectedReasons: {},
    };
  }
  const corpses = await findNearbyCorpses(ctx, { maxRange, ownOnly: true, selfName });
  let corpsesLooted = 0;
  let itemsLooted = 0;
  let rejectedCount = 0;
  const rejectedReasons: Record<string, number> = {};
  const importantRejected: ImportantRejectedItem[] = [];
  let inventoryFull = false;
  let remainingCount = 0;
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
      const res = await openAndLootWorldContainer(ctx, corpse.guid, corpse.name, lastPickupAt, {
        excludedContainers,
      });
      if (res.lastPickupAt !== undefined) {
        lastPickupAt = res.lastPickupAt;
      }
      if (res.opened) {
        corpsesLooted++;
        itemsLooted += res.itemsLooted;
        pickedNames.push(...res.pickedNames);
        rejectedCount += res.rejectedCount;
        for (const [reason, count] of Object.entries(res.rejectedReasons)) {
          rejectedReasons[reason] = (rejectedReasons[reason] ?? 0) + count;
        }
        if (res.importantRejected?.length) {
          importantRejected.push(...res.importantRejected);
        }
        if (res.inventoryFull) {
          inventoryFull = true;
          remainingCount += res.remainingCount ?? 0;
          break;
        }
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
  return {
    corpsesLooted,
    itemsLooted,
    pickedNames,
    rejectedCount,
    rejectedReasons,
    ...(inventoryFull ? { inventoryFull: true, remainingCount } : {}),
    ...(importantRejected.length > 0 ? { importantRejected } : {}),
  };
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
    // Still bail at critical HP when healing supplies are exhausted or on cooldown.
    if (
      curSelf.healthMax > 0 &&
      curSelf.health / curSelf.healthMax <= LOOT_CRITICAL_BAIL_HP_FRACTION
    ) {
      await ctx.client
        .command(
          { kind: "close-container", guid: corpseGuid },
          { until: "settled", timeoutMs: 3_000 },
          ctx.signal,
        )
        .catch(() => {});
      return { self: curSelf, reopened: false };
    }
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
  if (
    postSelf.health <= 0 ||
    (postSelf.healthMax > 0 &&
      postSelf.health / postSelf.healthMax <= LOOT_CRITICAL_BAIL_HP_FRACTION)
  ) {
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

const ALLOWED_LOOT_FLAGS = new Set([
  "range",
  "radius",
  "match",
  "rares",
  "valuable",
  "min-ratio",
  "max-burden",
  "max-corpses",
  "own",
  "quiet",
]);

/** Parse a comma-separated `--match` filter into deduplicated lowercase substring terms. */
export function parseLootMatchTerms(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of raw.split(",")) {
    const normalized = part.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    terms.push(normalized);
  }
  return terms;
}

const lootTask = defineTask({
  name: "loot",
  description:
    "Loot nearby corpses or recover own corpse (--range 18 --match <item[,item...]> --rares | --valuable --min-ratio 10 --max-burden 0.9 --max-corpses <N> --own)",
  async run(ctx, args) {
    const unknownFlags = Object.keys(args).filter((k) => !ALLOWED_LOOT_FLAGS.has(k));
    if (unknownFlags.length > 0) {
      throw new Error(
        `Unknown loot flag(s): ${unknownFlags.map((f) => `--${f}`).join(", ")}. Supported: --range, --match, --rares, --valuable, --min-ratio, --max-burden, --max-corpses, --own, --quiet.`,
      );
    }
    return await runLootPass(ctx, args);
  },
});

async function runLootPass(
  ctx: TaskContext,
  args: Record<string, string | boolean>,
  visitedCorpseGuids?: Set<number>,
  maxCorpses?: number,
  excludedContainers = new Set<number>(),
): Promise<TaskResult> {
  const maxRange = parseNumberArg(args.range ?? args.radius, 18, 3);
  const matchTerms = parseLootMatchTerms(args.match);
  const hasMatchFilter = matchTerms.length > 0;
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

  const [self, survivalResources, spellsRes, sheetRes, equipRes, initialInventory] =
    await Promise.all([
      ctx.client.getSelf(ctx.signal),
      loadSurvivalResources(ctx),
      valuableOnly ? ctx.client.getSpells(undefined, ctx.signal).catch(() => []) : [],
      valuableOnly ? ctx.client.getSelfSheet(ctx.signal).catch(() => null) : null,
      valuableOnly ? ctx.client.getEquipment(ctx.signal).catch(() => null) : null,
      ctx.client.getInventory(ctx.signal).catch(() => null),
    ]);
  let inventorySlots: InventorySlotSummary | null = summarizeInventorySlots(
    initialInventory,
    self.guid,
  );
  const seededBypass = seedPack0Bypass(ctx.state, initialInventory, self.guid, excludedContainers);
  if (seededBypass) {
    ctx.beat?.(
      "loot",
      `Bypassing Pack0 (using side packs) after prior save failure at ${seededBypass.failedAtUsed} (raw=${seededBypass.failedAtRaw})`,
    );
  }
  const initialSlotsWarning = formatInventorySlotsWarning(inventorySlots);
  if (initialSlotsWarning) {
    ctx.beat?.("loot", initialSlotsWarning);
  }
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
      ? Array.from(
          (
            await resolveItemDetailsBatched(
              ctx,
              equipRes.items.map((eq) => eq.guid),
            )
          ).values(),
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
  const unvisitedCorpses = visitedCorpseGuids
    ? allCorpses.filter((c) => !visitedCorpseGuids.has(c.guid))
    : allCorpses;
  const effectiveMaxCorpses =
    maxCorpses ??
    (args["max-corpses"] !== undefined
      ? Math.max(1, Math.round(parseNumberArg(args["max-corpses"], 1, 1)))
      : undefined);
  const corpses =
    effectiveMaxCorpses !== undefined && effectiveMaxCorpses > 0
      ? unvisitedCorpses.slice(0, effectiveMaxCorpses)
      : unvisitedCorpses;

  if (corpses.length === 0) {
    const slotSuffix = initialSlotsWarning ? ` ${initialSlotsWarning}` : "";
    const msg = `No corpses found within ${maxRange}m.${slotSuffix}`;
    if (!quiet) await ctx.sayLocal(msg);
    return {
      summary: msg,
      data: {
        corpsesLooted: 0,
        itemsLooted: 0,
        ...(inventorySlots ? { inventorySlots } : {}),
      },
    };
  }

  let corpsesLooted = 0;
  let itemsLooted = 0;
  let rejectedCount = 0;
  const rejectedReasons: Record<string, number> = {};
  const importantRejected: ImportantRejectedItem[] = [];
  let inventoryFull = false;
  let remainingCount = 0;
  let lastPickupAt: number | null = null;
  let prevHp: number | null = self.health;
  let abortedForThreat = false;
  const raresLooted: string[] = [];
  const questTimerSkipNames = new Set<string>();

  const isThreatenedDuringLoot = async (
    knownSelf: LiveApiSchemas["SelfView"],
  ): Promise<boolean> => {
    const hpDropping = prevHp !== null && knownSelf.health < prevHp;
    prevHp = knownSelf.health;
    const hpFrac = knownSelf.healthMax > 0 ? knownSelf.health / knownSelf.healthMax : 1;
    if (ownOnly || hasMatchFilter) {
      // Allow `--own` / `--match` recovery through minor chip damage, but bail before dying if
      // HP plunges critically low or keeps dropping below half HP (e.g. failed healing kit in swarm).
      return (
        hpFrac <= LOOT_CRITICAL_BAIL_HP_FRACTION ||
        (hpDropping && hpFrac <= LOOT_DROP_BAIL_HP_FRACTION)
      );
    }
    if (hpDropping || hpFrac <= LOOT_CRITICAL_BAIL_HP_FRACTION) return true;
    const [combat, monsters] = await Promise.all([
      ctx.client.getCombat(ctx.signal).catch(() => null),
      ctx.client
        .getEntities(
          { category: "monster", maxDistance: 24, limit: 24, worldOnly: true },
          ctx.signal,
        )
        .catch(() => [] as LiveApiSchemas["EntitySummary"][]),
    ]);
    const recentAttackers = new Set(combat?.recentAttackers ?? []);
    const threats = await assessNearbyThreats(ctx.client, knownSelf.position, monsters, {
      recentAttackers,
      hpDropping,
      signal: ctx.signal,
    });
    return threats.isThreatened;
  };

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
      if (await isThreatenedDuringLoot(curSelf)) {
        abortedForThreat = true;
        ctx.beat?.("loot", "Aborted loot sweep due to immediate threat");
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
        if (session.busyExhausted) {
          ctx.beat?.(
            "loot",
            `Stopped loot sweep — client stayed busy (${session.error ?? "busy"})`,
            { corpseGuid: formatHexId(corpse.guid), error: session.error ?? null },
          );
          break;
        }
        continue;
      }
      visitedCorpseGuids?.add(corpse.guid);

      const container = session.inv.containers.find((c) => c.guid === corpse.guid);
      const containerItems = container?.items ?? [];
      const containerItemCount = containerItems.length;
      const rawCandidates: {
        item: LiveApiSchemas["InventoryItemView"];
        matchesExplicit: boolean;
      }[] = [];
      for (const item of containerItems) {
        const lowerName = item.name.toLowerCase();
        const matchesExplicit =
          hasMatchFilter && matchTerms.some((term) => lowerName.includes(term));
        if (!matchesExplicit && ((raresOnly && !item.isRare) || hasMatchFilter)) {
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
        important?: ImportantRejectedItem | null;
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

      // Pass 2: reuse cached inspection details and appraise uncached items in small bounded batches.
      const appraisedByGuid = await resolveItemDetailsBatched(
        ctx,
        needAppraisal.map((item) => item.guid),
      );

      // Pass 3: finalize keep list preserving corpse order and keep skip reasons for telemetry.
      const skipReasonByGuid = new Map<number, string>();
      for (const entry of initialDecisions) {
        if (!valuableOnly || entry.matchesExplicit) {
          const important = classifyImportantLootItem(entry.item, {
            matchesExplicit: entry.matchesExplicit,
          });
          toLoot.push({
            item: entry.item,
            weightless: true,
            ...(important ? { important } : {}),
          });
          continue;
        }
        let decision = entry.decision;
        let detail: LiveApiSchemas["EntityDetail"] | null = null;
        if (decision?.action === "appraise") {
          detail = appraisedByGuid.get(entry.item.guid) ?? null;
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
          const important = classifyImportantLootItem(entry.item, {
            ...(decision.ruleId
              ? { keepRuleId: decision.ruleId, keepReason: decision.reason }
              : {}),
            detail,
          });
          toLoot.push({
            item: entry.item,
            weightless: decision.weightless,
            ...(decision.itemBurden !== undefined ? { itemBurden: decision.itemBurden } : {}),
            ...(decision.isCantrip ? { isCantrip: true } : {}),
            ...(decision.kitRank ? { kitRank: decision.kitRank } : {}),
            ...(important ? { important } : {}),
          });
        } else if (decision) {
          skipReasonByGuid.set(
            entry.item.guid,
            decision.action === "skip" ? decision.reason : "appraisal-failed",
          );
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
        playerLost = true;
        break;
      }
      if (!initialCheck.reopened) {
        if (
          lastSelfSnapshot.healthMax > 0 &&
          lastSelfSnapshot.health / lastSelfSnapshot.healthMax <= LOOT_CRITICAL_BAIL_HP_FRACTION
        ) {
          abortedForThreat = true;
          ctx.beat?.(
            "loot",
            `Aborted ${corpse.name} due to critical HP (${lastSelfSnapshot.health}/${lastSelfSnapshot.healthMax})`,
          );
          break;
        }
        continue;
      }
      let latestInv = session.inv;
      const latestSlots = summarizeInventorySlots(latestInv, curSelf.guid);
      if (latestSlots) inventorySlots = latestSlots;
      for (let entryIdx = 0; entryIdx < toLoot.length; entryIdx++) {
        const entry = toLoot[entryIdx];
        if (!entry) continue;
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
          if (await isThreatenedDuringLoot(lastSelfSnapshot)) {
            abortedForThreat = true;
            ctx.beat?.("loot", `Closed ${corpse.name} immediately due to incoming threat`);
            await ctx.client
              .command(
                { kind: "close-container", guid: corpse.guid },
                { until: "settled", timeoutMs: 2_000 },
                ctx.signal,
              )
              .catch(() => {});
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
        const outcome = await pickupContainerItem(
          ctx,
          item,
          questTimerSkipNames,
          curSelf.guid,
          latestInv,
          excludedContainers,
        );
        if (outcome.status === "abort-container") {
          playerLost = outcome.playerLost;
          break;
        }
        if ((outcome.status === "picked" || outcome.status === "skipped") && outcome.freshInv) {
          latestInv = outcome.freshInv;
          const refreshedSlots = summarizeInventorySlots(latestInv, curSelf.guid);
          if (refreshedSlots) inventorySlots = refreshedSlots;
        }
        if (outcome.status === "skipped") {
          skippedNames.push(outcome.label);
          if (outcome.rejectedReason) {
            rejectedCount++;
            recordLootRejection(rejectedReasons, outcome.rejectedReason);
          }
          if (outcome.abortInventoryFull) {
            inventoryFull = true;
            remainingCount += toLoot.length - (entryIdx + 1);
            const fallbackRuleDoc = valuableOnly ? null : tryLoadLootRules(ctx.state);
            const fullNowMs = Date.now();
            for (const unlooted of toLoot.slice(entryIdx)) {
              const important =
                unlooted.important ??
                (fallbackRuleDoc
                  ? classifyImportantLootItem(unlooted.item, {
                      ruleDoc: fallbackRuleDoc,
                      nowMs: fullNowMs,
                    })
                  : null);
              if (important) {
                importantRejected.push(important);
              }
            }
            if (importantRejected.length > 0) {
              await ctx.hud.toast(
                `Inventory full! ${formatImportantRejectedSummary(importantRejected)}`,
                "error",
                "alert",
              );
            } else {
              await ctx.hud.toast("Inventory full — no open slots!", "warn", "alert");
            }
            break;
          }
          continue;
        }
        if (outcome.status === "picked") {
          itemsLooted++;
          lastPickupAt = outcome.pickedAt;
          latestInv = applyOptimisticPickup(latestInv, outcome.container, curSelf.guid);
          const updatedSlots = summarizeInventorySlots(latestInv, curSelf.guid);
          if (updatedSlots) inventorySlots = updatedSlots;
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
          const reason = skipReasonByGuid.get(item.guid);
          skippedNames.push(reason ? `${item.name} (${reason})` : item.name);
        }
      }
      if (pickedNames.length > 0 || rawCandidates.length > 0) {
        const preview = pickedNames.slice(0, 4).join(", ");
        const extra = pickedNames.length > 4 ? ` +${pickedNames.length - 4} more` : "";
        const skippedPreview = skippedNames.slice(0, 4).join(", ");
        const skippedExtra = skippedNames.length > 4 ? ` +${skippedNames.length - 4} more` : "";
        const skippedNote = skippedNames.length > 0 ? ` [${skippedPreview}${skippedExtra}]` : "";
        const cantripNote =
          cantripsLooted.length > 0 ? ` [cantrip: ${cantripsLooted.join(", ")}]` : "";
        const rejectedNote = formatLootRejectionSummary({
          rejectedCount,
          rejectedReasons,
          inventoryFull,
          remainingCount,
          importantRejected,
        });
        ctx.beat?.(
          "loot",
          pickedNames.length > 0
            ? `Looted ${pickedNames.length}/${rawCandidates.length} item(s) from ${corpse.name}: ${preview}${extra}${cantripNote}${rejectedNote}`
            : playerLost || abortedForThreat
              ? `Aborted ${corpse.name} before looting ${rawCandidates.length} item(s) (${playerLost ? "player lost" : "incoming threat / critical HP"})`
              : `Inspected ${corpse.name}: skipped all ${rawCandidates.length} item(s)${skippedNote}${rejectedNote}`,
          {
            corpseGuid: formatHexId(corpse.guid),
            corpse: corpse.name,
            seenCount: rawCandidates.length,
            ...(containerItemCount !== rawCandidates.length
              ? { totalItemCount: containerItemCount }
              : {}),
            count: pickedNames.length,
            items: pickedNames.slice(0, 12),
            ...(skippedNames.length > 0 ? { skipped: skippedNames.slice(0, 12) } : {}),
            ...(cantripsLooted.length > 0 ? { cantrips: cantripsLooted } : {}),
            ...(rejectedCount > 0 ? { rejectedCount, rejectedReasons } : {}),
            ...(inventoryFull ? { inventoryFull: true, remainingCount } : {}),
            ...(importantRejected.length > 0 ? { importantRejected } : {}),
          },
        );
      } else if (containerItemCount > 0) {
        const filterLabel =
          hasMatchFilter && raresOnly ? "match/rares" : hasMatchFilter ? "match" : "rares";
        ctx.beat?.(
          "loot",
          `Inspected ${corpse.name}: 0/${containerItemCount} item(s) matched (${filterLabel})`,
          {
            corpseGuid: formatHexId(corpse.guid),
            corpse: corpse.name,
            seenCount: containerItemCount,
            matchedCount: 0,
            filteredOutCount: containerItemCount,
            count: 0,
            items: [],
          },
        );
      } else {
        ctx.beat?.("loot", `Inspected ${corpse.name}: empty`, {
          corpseGuid: formatHexId(corpse.guid),
          corpse: corpse.name,
          seenCount: 0,
          count: 0,
          items: [],
        });
      }

      if (playerLost || abortedForThreat) {
        break;
      }

      await closeWorldContainerSession(ctx, corpse.guid, session.openedAt);
      corpsesLooted++;
      if (inventoryFull) {
        break;
      }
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

  const rejectedSuffix = formatLootRejectionSummary({
    rejectedCount,
    rejectedReasons,
    inventoryFull,
    remainingCount,
    importantRejected,
  });
  const finalSlotsWarning = formatInventorySlotsWarning(inventorySlots);
  const slotsSuffix = !inventoryFull && finalSlotsWarning ? ` ${finalSlotsWarning}` : "";
  const rareSuffix = raresLooted.length > 0 ? ` Rares: ${raresLooted.join(", ")}!` : "";
  const threatSuffix = abortedForThreat ? " (aborted due to immediate threat)" : "";
  const summary = `Looted ${itemsLooted} item(s) from ${corpsesLooted} corpse(s)${rejectedSuffix}.${threatSuffix}${rareSuffix}${slotsSuffix}`;
  if (importantRejected.length > 0) {
    ctx.escalate(
      `Inventory full during loot — ${formatImportantRejectedSummary(importantRejected)}`,
      {
        corpsesLooted,
        itemsLooted,
        inventoryFull: true,
        remainingCount,
        importantRejected,
      },
    );
  }
  if (!quiet) await ctx.sayLocal(summary);
  return {
    summary,
    data: {
      corpsesLooted,
      itemsLooted,
      ...(rejectedCount > 0 ? { rejectedCount, rejectedReasons } : {}),
      ...(inventoryFull ? { inventoryFull: true, remainingCount } : {}),
      ...(importantRejected.length > 0 ? { importantRejected } : {}),
      ...(inventorySlots ? { inventorySlots } : {}),
      ...(abortedForThreat ? { abortedForThreat: true } : {}),
      ...(raresLooted.length > 0 ? { raresLooted } : {}),
    },
  };
}

/** Quietly run a v2 `--valuable` loot pass over nearby corpses (used by `travel --combat clear` and `combat`). */
export async function lootValuableCorpsesNearby(
  ctx: TaskContext,
  maxRange = 18,
  visitedCorpseGuids?: Set<number>,
  maxCorpses?: number,
  excludedContainers?: Set<number>,
): Promise<TaskResult> {
  return await runLootPass(
    ctx,
    { range: String(maxRange), valuable: true, quiet: true },
    visitedCorpseGuids,
    maxCorpses,
    excludedContainers,
  );
}

export default lootTask;
