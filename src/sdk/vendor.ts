import type { StateStore } from "./state.js";
import type { TaskContext } from "./task-runtime.js";

/** World-scoped namespace storing per-vendor rejected item names so sells never thrash. */
export const VENDOR_REJECTIONS_NAMESPACE = "vendor-rejections";

export interface VendorRejectionsDocument {
  version: 1;
  /** Map of normalized vendor key (lowercased name or hex GUID) -> rejected item names. */
  byVendor: Record<string, string[]>;
}

const PERMANENT_SELL_REJECTION_RE =
  /^(.+?):\s*(?:this vendor does not buy that item type|this item has no unit value|this item cannot be sold)\.?$/i;
const TRANSIENT_SELL_REJECTION_RE = /^(.+?):\s*item value is not available\.?$/i;

/**
 * Parse the rejected item name from an ACE/Live API `vendor-trade` selling failure message,
 * e.g. `"Carnelian: This vendor does not buy that item type"`. Returns `null` for non-item errors.
 */
export function parseVendorSellRejection(message: string | null | undefined): string | null {
  if (!message) return null;
  const trimmed = message.trim();
  const match =
    PERMANENT_SELL_REJECTION_RE.exec(trimmed) ?? TRANSIENT_SELL_REJECTION_RE.exec(trimmed);
  const itemName = match?.[1]?.trim();
  return itemName && itemName.length > 0 ? itemName : null;
}

function isTransientSellRejection(message: string | null | undefined): boolean {
  return Boolean(message && TRANSIENT_SELL_REJECTION_RE.test(message.trim()));
}

export function normalizeVendorKey(vendorNameOrGuid: string | number): string {
  return String(vendorNameOrGuid).trim().toLowerCase();
}

export function loadVendorRejections(state: StateStore): VendorRejectionsDocument {
  if (!state.hasScope("world")) {
    return { version: 1, byVendor: {} };
  }
  const raw = state.get<VendorRejectionsDocument>("world", VENDOR_REJECTIONS_NAMESPACE);
  if (raw?.version !== 1 || !raw.byVendor || typeof raw.byVendor !== "object") {
    return { version: 1, byVendor: {} };
  }
  return { version: 1, byVendor: { ...raw.byVendor } };
}

export function recordVendorRejection(
  state: StateStore,
  vendorKey: string,
  itemName: string,
): void {
  if (!state.hasScope("world")) return;
  const key = normalizeVendorKey(vendorKey);
  const nameKey = itemName.trim().toLowerCase();
  if (!key || !nameKey) return;
  const doc = loadVendorRejections(state);
  const existing = new Set((doc.byVendor[key] ?? []).map((n) => n.toLowerCase()));
  if (existing.has(nameKey)) return;
  doc.byVendor[key] = [...(doc.byVendor[key] ?? []), itemName.trim()];
  state.set("world", VENDOR_REJECTIONS_NAMESPACE, doc);
}

export interface SellableCandidate {
  guid: number;
  name: string;
}

/**
 * Remove items whose names were previously rejected by `vendorKey` so whole `vendor-trade`
 * batches never fail repeatedly on known bad item types.
 */
export function filterKnownVendorRejections<T extends SellableCandidate>(
  items: readonly T[],
  doc: VendorRejectionsDocument,
  vendorKey: string,
): { allowed: T[]; skipped: T[] } {
  const key = normalizeVendorKey(vendorKey);
  const rejectedSet = new Set((doc.byVendor[key] ?? []).map((n) => n.toLowerCase()));
  const allowed: T[] = [];
  const skipped: T[] = [];
  for (const item of items) {
    if (rejectedSet.has(item.name.trim().toLowerCase())) {
      skipped.push(item);
    } else {
      allowed.push(item);
    }
  }
  return { allowed, skipped };
}

export interface SellItemsAtVendorResult {
  soldGuids: number[];
  skipped: SellableCandidate[];
  newlyRejected: string[];
  attempts: number;
  error: string | null;
}

/**
 * Sell `items` to an already-opened vendor in bounded retry passes. Whenever ACE rejects a whole
 * batch on a single refused item name, records the rejection under `vendorKey` in `world` state,
 * strips all items sharing that name, and immediately retries the remaining batch.
 */
export async function sellItemsAtVendor(
  ctx: TaskContext,
  vendorGuid: number,
  vendorKey: string,
  items: readonly SellableCandidate[],
  options?: { maxAttempts?: number },
): Promise<SellItemsAtVendorResult> {
  const doc = loadVendorRejections(ctx.state);
  const { allowed, skipped } = filterKnownVendorRejections(items, doc, vendorKey);
  let remaining = allowed;
  const soldGuids: number[] = [];
  const newlyRejected: string[] = [];
  const maxAttempts = options?.maxAttempts ?? Math.max(1, allowed.length + 1);
  let attempts = 0;
  let error: string | null = null;

  while (remaining.length > 0 && attempts < maxAttempts) {
    await ctx.checkpoint();
    attempts++;
    const res = await ctx.client.command(
      {
        kind: "vendor-trade",
        vendor: vendorGuid,
        buys: [],
        sells: remaining.map((i) => i.guid),
      },
      { until: "settled", timeoutMs: 8_000 },
      ctx.signal,
    );
    const outcome = res.outcome?.kind === "vendor-trade" ? res.outcome : null;
    if (outcome?.sold?.length) {
      soldGuids.push(...outcome.sold);
      const soldSet = new Set(outcome.sold);
      remaining = remaining.filter((i) => !soldSet.has(i.guid));
    }
    if (!res.accepted) {
      error = "vendor-trade command was not accepted";
      break;
    }
    if (res.timedOut) {
      error = "vendor-trade timed out waiting to settle";
      break;
    }
    if (!outcome) {
      error = "vendor-trade settled without a vendor-trade outcome";
      break;
    }
    if (outcome.outcome.kind === "completed") {
      if (outcome.saleIssue) {
        error = outcome.saleIssue;
      }
      break;
    }
    const rejectedName = parseVendorSellRejection(outcome.outcome.message);
    if (!rejectedName) {
      error = outcome.outcome.message;
      break;
    }
    // Persist permanent vendor/item rejections, but only strip transient unappraised-value errors
    // from the current batch so we never permanently blacklist valid loot.
    if (!isTransientSellRejection(outcome.outcome.message)) {
      recordVendorRejection(ctx.state, vendorKey, rejectedName);
    }
    newlyRejected.push(rejectedName);
    const rejectedKey = rejectedName.toLowerCase();
    const removed = remaining.filter((i) => i.name.trim().toLowerCase() === rejectedKey);
    if (removed.length === 0) {
      error = outcome.outcome.message;
      break;
    }
    skipped.push(...removed);
    remaining = remaining.filter((i) => i.name.trim().toLowerCase() !== rejectedKey);
  }

  if (error === null && remaining.length > 0 && attempts >= maxAttempts) {
    error = `Stopped after ${attempts} sell attempt(s) with ${remaining.length} unsold item(s) remaining`;
  }

  return { soldGuids, skipped, newlyRejected, attempts, error };
}
