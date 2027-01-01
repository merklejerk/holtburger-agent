import type { LiveApiSchemas } from "../protocol/types.js";

/** Coerce any number to an unsigned 32-bit integer (required for AC landblock IDs and GUIDs with bit 31 set). */
export function toUint32(value: number): number {
  return value >>> 0;
}

/** Extract the 16-bit landblock prefix (`0xXXXX0000`) as an unsigned 32-bit integer. */
export function landblockBlock(landblockId: number): number {
  return (landblockId & 0xffff0000) >>> 0;
}

/** Extract the 16-bit cell index (`0x0000XXXX`) from a landblock/cell ID. */
export function landblockCell(landblockId: number): number {
  return (landblockId & 0x0000ffff) >>> 0;
}

/** Returns true when a landblockId refers to an indoor EnvCell (`cell >= 0x0100`). */
export function isIndoorLandblock(landblockId: number): boolean {
  return landblockCell(landblockId) >= 0x0100;
}

/** Compute 3D Euclidean distance between two Vector3 points in the same coordinate frame. */
export function distance3d(a: LiveApiSchemas["Vector3"], b: LiveApiSchemas["Vector3"]): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/** Compute horizontal 2D distance between two Vector3 points. */
export function distance2d(a: LiveApiSchemas["Vector3"], b: LiveApiSchemas["Vector3"]): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  return Math.sqrt(dx * dx + dy * dy);
}

/** Size of one Asheron's Call outdoor landblock along X and Y in meters. */
export const LANDBLOCK_SIZE_M = 192;

/** Half-extent of a standard 10m x 10m indoor dungeon EnvCell around its origin (with slight seam margin). */
const INDOOR_CELL_HALF_EXTENT_M = 5.05;

/** Vertical band (meters) used to prefer same-floor indoor EnvCells over stacked upper/lower cells. */
const INDOOR_FLOOR_Z_BAND_M = 2.0;

/**
 * Compute the horizontal 2D forward unit vector (`x`, `y`) from an AC orientation quaternion.
 * AC forward is `+Y` at identity rotation `(w=1, x=0, y=0, z=0)`.
 */
export function forwardUnit2d(rotation: LiveApiSchemas["Quaternion"]): { x: number; y: number } {
  const fx = -2 * rotation.w * rotation.z;
  const fy = rotation.w * rotation.w - rotation.z * rotation.z;
  const len = Math.hypot(fx, fy);
  if (len < 1e-6) {
    return { x: 0, y: 1 };
  }
  return { x: fx / len || 0, y: fy / len || 0 };
}

/**
 * Returns true when `point` falls inside any resident indoor EnvCell's 10m x 10m planar box
 * on the same floor band (`|floorZ - point.z| <= 2m`).
 */
export function hasIndoorCellAt(
  cells: readonly LiveApiSchemas["CellTopologyView"][],
  point: LiveApiSchemas["Vector3"],
): boolean {
  for (const cell of cells) {
    const anchor = cell.floorPoint ?? cell.origin;
    if (
      Math.abs(point.x - cell.origin.x) <= INDOOR_CELL_HALF_EXTENT_M &&
      Math.abs(point.y - cell.origin.y) <= INDOOR_CELL_HALF_EXTENT_M &&
      Math.abs(point.z - anchor.z) <= INDOOR_FLOOR_Z_BAND_M
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Determine whether moving from `prevPos` to `currPos` represents an unexpected teleport.
 * Allows crossing directly between an outdoor landblock and an adjacent indoor building block
 * (e.g., exiting a mansion straddling `0xB687 -> 0xB686`) where `worldDistance` returns `null`.
 */
export function isUnexpectedTeleportTransition(
  prevPos: LiveApiSchemas["WorldPosition"],
  currPos: LiveApiSchemas["WorldPosition"],
): boolean {
  const stepFromLast = worldDistance(prevPos, currPos);
  if (stepFromLast !== null) return false;
  const prevBlock = landblockBlock(prevPos.landblockId);
  const currBlock = landblockBlock(currPos.landblockId);
  const bxPrev = (prevBlock >>> 24) & 0xff;
  const byPrev = (prevBlock >>> 16) & 0xff;
  const bxCurr = (currBlock >>> 24) & 0xff;
  const byCurr = (currBlock >>> 16) & 0xff;
  const adjacentOutdoorBuildingCrossing =
    Math.abs(bxPrev - bxCurr) <= 1 &&
    Math.abs(byPrev - byCurr) <= 1 &&
    isIndoorLandblock(prevPos.landblockId) !== isIndoorLandblock(currPos.landblockId);
  return !adjacentOutdoorBuildingCrossing;
}

/**
 * Resolve the indoor EnvCell ID containing `(point.x, point.y, point.z)` from a `/v1/world/cells` list.
 * Prefers cells whose 10m x 10m box contains `(x, y)` on the same floor band (`|floorZ - z| <= 2m`),
 * then picks the closest cell center (`floorPoint ?? origin`). Falls back to `fallbackCellId ?? null`.
 */
export function resolveIndoorCellId(
  cells: readonly LiveApiSchemas["CellTopologyView"][],
  point: LiveApiSchemas["Vector3"],
  fallbackCellId?: number,
): number | null {
  let bestCellId: number | null = null;
  let bestTier = 3;
  let bestScore = Number.POSITIVE_INFINITY;

  for (const cell of cells) {
    const anchor = cell.floorPoint ?? cell.origin;
    const inBox =
      Math.abs(point.x - cell.origin.x) <= INDOOR_CELL_HALF_EXTENT_M &&
      Math.abs(point.y - cell.origin.y) <= INDOOR_CELL_HALF_EXTENT_M;
    const dz = Math.abs(point.z - anchor.z);
    const sameFloor = dz <= INDOOR_FLOOR_Z_BAND_M;

    // Tier 0: inside cell's 10x10 box & same floor; Tier 1: same floor; Tier 2: any cell.
    const tier = inBox && sameFloor ? 0 : sameFloor ? 1 : 2;
    const dx = point.x - anchor.x;
    const dy = point.y - anchor.y;
    // Penalize vertical mismatch heavily so upper-air/ceiling cells never beat floor cells.
    const score = dx * dx + dy * dy + dz * dz * 16 + (cell.floorPoint ? 0 : 100);

    if (tier < bestTier || (tier === bestTier && score < bestScore)) {
      bestTier = tier;
      bestScore = score;
      bestCellId = toUint32(cell.cellId);
    }
  }

  if (bestCellId !== null) {
    return bestCellId;
  }
  return fallbackCellId !== undefined ? toUint32(fallbackCellId) : null;
}

/** Convert an outdoor `WorldPosition` into continuous global 2D `(x, y)` meters across landblock boundaries. */
export function outdoorGlobalXY(pos: LiveApiSchemas["WorldPosition"]): { x: number; y: number } {
  const block = landblockBlock(pos.landblockId);
  const bx = (block >>> 24) & 0xff;
  const by = (block >>> 16) & 0xff;
  return { x: bx * LANDBLOCK_SIZE_M + pos.coords.x, y: by * LANDBLOCK_SIZE_M + pos.coords.y };
}

/** Landblock ID for Town Network (4 PVS-isolated wings: Aluvian/N, Gharu'ndim/W, Sho/E, Annex/S). */
export const TOWN_NETWORK_BLOCK = 0x0007_0000;
/** Landblock ID for Facility Hub (low-level quest portal hub). */
export const FACILITY_HUB_BLOCK = 0x8a02_0000;
/** Landblock ID for Marketplace (shared player trade/portal-bot hub). */
export const MARKETPLACE_BLOCK = 0x016c_0000;
/** Known safe indoor hub landblock prefixes (zero hostile spawns). */
export const SAFE_INDOOR_HUB_BLOCKS: ReadonlySet<number> = new Set<number>([
  TOWN_NETWORK_BLOCK,
  FACILITY_HUB_BLOCK,
  MARKETPLACE_BLOCK,
]);

/**
 * Compute approximate distance between two WorldPositions.
 * Converts outdoor landblock offsets (192m per landblock) when both positions are outdoor;
 * indoor positions must share a landblock prefix to produce a meaningful distance.
 */
export function worldDistance(
  a: LiveApiSchemas["WorldPosition"],
  b: LiveApiSchemas["WorldPosition"],
): number | null {
  const d2d = worldDistance2d(a, b);
  return d2d === null ? null : Math.hypot(d2d, a.coords.z - b.coords.z);
}

/**
 * Compute horizontal XY distance between two WorldPositions, ignoring Z elevation.
 * Matches h3d's outdoor `follow-path` arrival check when `outdoor-coords` returns a
 * non-resident placeholder `coords.z` (e.g. `0.0`).
 */
export function worldDistance2d(
  a: LiveApiSchemas["WorldPosition"],
  b: LiveApiSchemas["WorldPosition"],
): number | null {
  const blockA = landblockBlock(a.landblockId);
  const blockB = landblockBlock(b.landblockId);

  if (blockA === blockB) {
    return Math.hypot(a.coords.x - b.coords.x, a.coords.y - b.coords.y);
  }

  if (isIndoorLandblock(a.landblockId) || isIndoorLandblock(b.landblockId)) {
    return null;
  }

  const ga = outdoorGlobalXY(a);
  const gb = outdoorGlobalXY(b);
  return Math.hypot(ga.x - gb.x, ga.y - gb.y);
}

/** Format an unsigned 32-bit AC identifier (landblockId, cellId, or entity GUID) as 4-byte uppercase hex (`0xXXXXXXXX`). */
export function formatHexId(value: number): string {
  return `0x${toUint32(value).toString(16).toUpperCase().padStart(8, "0")}`;
}

/**
 * Parse a decimal (`1881113587`) or 0x-prefixed hex (`0x701F83F3`) unsigned 32-bit AC identifier.
 * Returns `null` for empty, negative, out-of-range, or non-integer strings.
 */
export function parseUint32Id(value: string): number | null {
  const trimmed = value.trim();
  if (!/^(?:0[xX][0-9a-fA-F]{1,8}|\d+)$/.test(trimmed)) {
    return null;
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 0xffff_ffff) {
    return null;
  }
  return toUint32(parsed);
}

/** Format a non-zero decimal GUID as an h3d clickable entity link: `[Label](0xXXXXXXXX)`. */
export function formatEntityTag(label: string, guid: number): string {
  const unsigned = toUint32(guid);
  if (unsigned === 0) {
    return label;
  }
  const safeLabel = label.replace(/[[\]]/g, "");
  return `[${safeLabel}](${formatHexId(unsigned)})`;
}

/**
 * Return `true` when an explicit indoor ray origin punched outside its requested EnvCell
 * (signaled by Live API v3.2.0 `resolvedOrigin` moving into a different cell or outdoors).
 */
export function rayOriginPunchedOutOfCell(
  requestedFrom: LiveApiSchemas["WorldPosition"],
  hit: Pick<LiveApiSchemas["RaycastHitView"], "resolvedOrigin"> | undefined,
): boolean {
  if (!hit?.resolvedOrigin) return false;
  if (!isIndoorLandblock(requestedFrom.landblockId)) return false;
  return toUint32(hit.resolvedOrigin.landblockId) !== toUint32(requestedFrom.landblockId);
}

/** Format outdoor AC coordinates into a clickable h3d waypoint string (e.g. `42.3N, 15.8E`), matching AC truncation toward zero. */
export function formatOutdoorCoords(
  coords: Pick<LiveApiSchemas["OutdoorCoordsView"], "lat" | "lon"> & { label?: string },
): string {
  if (coords.label) {
    return coords.label;
  }
  const truncTenths = (value: number): string =>
    (Math.floor(Math.abs(value) * 10 + 1e-6) / 10).toFixed(1);
  const nsVal = truncTenths(coords.lat);
  const nsDir = coords.lat >= 0 ? "N" : "S";
  const ewVal = truncTenths(coords.lon);
  const ewDir = coords.lon >= 0 ? "E" : "W";
  return `${nsVal}${nsDir}, ${ewVal}${ewDir}`;
}
