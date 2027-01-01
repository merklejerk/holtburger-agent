import type { LiveApiSchemas } from "../protocol/types.js";
import { formatHexId, formatOutdoorCoords } from "./spatial.js";
import type { StateStore } from "./state.js";

/** Return `true` when an appraised entity explicitly forbids Portal Recall / Tie. */
export function hasNoRecallOrTieRestriction(
  detail: Pick<LiveApiSchemas["EntityDetail"], "inspection"> | null | undefined,
): boolean {
  const details = detail?.inspection?.details;
  if (!details || typeof details !== "object") return false;
  const restrictions = (details as { portalRestrictions?: unknown }).portalRestrictions;
  return Array.isArray(restrictions) && restrictions.includes("no-recall-or-tie");
}

export const PORTAL_TIES_NAMESPACE = "portal-ties";

/** Mutable/tracked bind slots owned by the game server and mirrored per character. */
export type PortalTieSlot = "lifestone" | "primary" | "secondary" | "lastRecallablePortal";

/** Durable record of a server-owned portal or lifestone tie/recall anchor. */
export interface PortalTieEntry {
  /** Human-readable entity or destination name captured when the tie/portal occurred. */
  label: string;
  /** Zero-padded 4-byte hex cell/landblock ID (`0xXXXXXXXX`). */
  landblockId: string;
  /** Outdoor coordinates (e.g. `42.0N, 33.5E`) when tied outdoors. */
  outdoorCoords: string | null;
  /** Epoch milliseconds when this tie was recorded. */
  recordedAt: number;
  /** How the entry was captured (`spell`, `portal`, or `manual`). */
  source: "spell" | "portal" | "manual";
}

/** Durable per-character snapshot stored in `character/portal-ties.json`. */
export interface PortalTiesDocument {
  version: 1;
  lifestone: PortalTieEntry | null;
  primary: PortalTieEntry | null;
  secondary: PortalTieEntry | null;
  lastRecallablePortal: PortalTieEntry | null;
}

/** Verified End-of-Retail Item Enchantment tie spell IDs mapped to their tracked slot. */
export const PORTAL_TIE_SPELL_SLOTS: Readonly<
  Record<number, Exclude<PortalTieSlot, "lastRecallablePortal">>
> = {
  47: "primary",
  2644: "lifestone",
  2646: "secondary",
};

/** Verified End-of-Retail Item Enchantment recall spell IDs mapped by tracked slot. */
export const PORTAL_RECALL_SPELL_IDS: Readonly<Record<PortalTieSlot, number>> = {
  primary: 48,
  secondary: 2647,
  lastRecallablePortal: 2645,
  lifestone: 1635,
};

/**
 * Find the best recorded portal-tie slot matching `query` (case-insensitive substring of `label`)
 * whose corresponding Item Enchantment recall spell is both known and has components.
 * Checks direct `query` matches first, returning `null` if no usable tie exists.
 */
export function selectMatchingPortalRecall(
  ties: PortalTiesDocument | null,
  query: string,
  knownSpellIdsWithComponents: ReadonlySet<number>,
): { slot: PortalTieSlot; spellId: number; entry: PortalTieEntry } | null {
  if (!ties) return null;
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const order: readonly PortalTieSlot[] = ["primary", "secondary", "lastRecallablePortal"];
  for (const slot of order) {
    const entry = ties[slot];
    if (!entry) continue;
    if (!entry.label.toLowerCase().includes(needle)) continue;
    const spellId = PORTAL_RECALL_SPELL_IDS[slot];
    if (!knownSpellIdsWithComponents.has(spellId)) continue;
    return { slot, spellId, entry };
  }
  return null;
}

export function createEmptyPortalTies(): PortalTiesDocument {
  return {
    version: 1,
    lifestone: null,
    primary: null,
    secondary: null,
    lastRecallablePortal: null,
  };
}

function isPortalTieEntry(value: unknown): value is PortalTieEntry {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.label === "string" &&
    typeof obj.landblockId === "string" &&
    (obj.outdoorCoords === null ||
      obj.outdoorCoords === undefined ||
      typeof obj.outdoorCoords === "string") &&
    typeof obj.recordedAt === "number" &&
    (obj.source === "spell" || obj.source === "portal" || obj.source === "manual")
  );
}

/** Load durable `character/portal-ties` if present, normalizing missing fields safely. */
export function loadPortalTies(store: StateStore): PortalTiesDocument | null {
  if (!store.hasScope("character")) return null;
  const raw = store.get<unknown>("character", PORTAL_TIES_NAMESPACE);
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  return {
    version: 1,
    lifestone: isPortalTieEntry(obj.lifestone) ? obj.lifestone : null,
    primary: isPortalTieEntry(obj.primary) ? obj.primary : null,
    secondary: isPortalTieEntry(obj.secondary) ? obj.secondary : null,
    lastRecallablePortal: isPortalTieEntry(obj.lastRecallablePortal)
      ? obj.lastRecallablePortal
      : null,
  };
}

/** True if at least one tie slot has been recorded. */
export function hasAnyPortalTie(doc: PortalTiesDocument | null): doc is PortalTiesDocument {
  return Boolean(
    doc && (doc.lifestone || doc.primary || doc.secondary || doc.lastRecallablePortal),
  );
}

/** Persist one updated tie slot into `character/portal-ties`. */
export function recordPortalTie(
  store: StateStore,
  slot: PortalTieSlot,
  input: {
    label: string;
    landblockId: number | string;
    outdoorCoords?: { lat: number; lon: number; label?: string } | string | null;
    source: PortalTieEntry["source"];
    recordedAt?: number;
  },
): PortalTiesDocument | null {
  if (!store.hasScope("character")) return null;
  const current = loadPortalTies(store) ?? createEmptyPortalTies();
  const formattedCoords =
    typeof input.outdoorCoords === "string"
      ? input.outdoorCoords
      : input.outdoorCoords
        ? (input.outdoorCoords.label ?? formatOutdoorCoords(input.outdoorCoords))
        : null;
  const next: PortalTiesDocument = {
    ...current,
    [slot]: {
      label: input.label,
      landblockId:
        typeof input.landblockId === "string" ? input.landblockId : formatHexId(input.landblockId),
      outdoorCoords: formattedCoords,
      recordedAt: input.recordedAt ?? Date.now(),
      source: input.source,
    },
  };
  store.set("character", PORTAL_TIES_NAMESPACE, next);
  return next;
}
