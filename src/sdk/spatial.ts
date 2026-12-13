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

/** Convert an outdoor `WorldPosition` into continuous global 2D `(x, y)` meters across landblock boundaries. */
export function outdoorGlobalXY(pos: LiveApiSchemas["WorldPosition"]): { x: number; y: number } {
  const block = landblockBlock(pos.landblockId);
  const bx = (block >>> 24) & 0xff;
  const by = (block >>> 16) & 0xff;
  return { x: bx * LANDBLOCK_SIZE_M + pos.coords.x, y: by * LANDBLOCK_SIZE_M + pos.coords.y };
}

/**
 * Compute approximate distance between two WorldPositions.
 * Converts outdoor landblock offsets (192m per landblock) when both positions are outdoor;
 * indoor positions must share a landblock prefix to produce a meaningful distance.
 */
export function worldDistance(
  a: LiveApiSchemas["WorldPosition"],
  b: LiveApiSchemas["WorldPosition"],
): number | null {
  const blockA = landblockBlock(a.landblockId);
  const blockB = landblockBlock(b.landblockId);

  if (blockA === blockB) {
    return distance3d(a.coords, b.coords);
  }

  if (isIndoorLandblock(a.landblockId) || isIndoorLandblock(b.landblockId)) {
    return null;
  }

  const ga = outdoorGlobalXY(a);
  const gb = outdoorGlobalXY(b);
  const dx = ga.x - gb.x;
  const dy = ga.y - gb.y;
  const dz = a.coords.z - b.coords.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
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

/** Format outdoor AC coordinates into a clickable h3d waypoint string (e.g. `42.3N, 15.8E`). */
export function formatOutdoorCoords(
  coords: Pick<LiveApiSchemas["OutdoorCoordsView"], "lat" | "lon">,
): string {
  const nsVal = Math.abs(coords.lat).toFixed(1);
  const nsDir = coords.lat >= 0 ? "N" : "S";
  const ewVal = Math.abs(coords.lon).toFixed(1);
  const ewDir = coords.lon >= 0 ? "E" : "W";
  return `${nsVal}${nsDir}, ${ewVal}${ewDir}`;
}
