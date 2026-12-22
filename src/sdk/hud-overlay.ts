import type { LiveApiSchemas } from "../protocol/types.js";
import type { LiveApiClient } from "./client.js";
import { forwardUnit2d, isIndoorLandblock, resolveIndoorCellId, toUint32 } from "./spatial.js";

/** Maximum markers per `hud-upsert-markers` command batch to keep payloads compact. */
export const HUD_MARKER_CHUNK_SIZE = 40;

/** Maximum concurrent 3D HUD markers retained by h3d before oldest entries are evicted. */
export const HUD_MARKER_CAPACITY = 128;

const DEFAULT_OVERLAY_COLOR: readonly [number, number, number, number] = [0.2, 0.85, 1.0, 0.9];

/** Ruler tick colors: origin, X minor, Y minor, major (5m), super-major (10m). */
export const RULER_COLORS = {
  origin: [1.0, 1.0, 1.0, 1.0] as [number, number, number, number],
  xMinor: [0.1, 0.9, 1.0, 0.95] as [number, number, number, number],
  yMinor: [0.15, 1.0, 0.4, 0.95] as [number, number, number, number],
  major: [1.0, 0.9, 0.1, 1.0] as [number, number, number, number],
  superMajor: [1.0, 0.2, 0.2, 1.0] as [number, number, number, number],
} as const;

/** World-space point with optional `landblockId` (auto-resolved when omitted). */
export interface OverlayPointInput {
  x: number;
  y: number;
  z: number;
  landblockId?: number;
}

/** Ergonomic marker input accepted by `resolveOverlayMarkers` and `./bot hud markers`. */
export type OverlayMarkerInput =
  | {
      id: string;
      namespace?: string | null;
      color?: readonly number[];
      ttlMs?: number | null;
      shape: "ring";
      position: OverlayPointInput | LiveApiSchemas["WorldPoint"];
      radius?: number;
      lineWidth?: number | null;
      spin?: boolean;
      depthTest?: boolean;
    }
  | {
      id: string;
      namespace?: string | null;
      color?: readonly number[];
      ttlMs?: number | null;
      shape: "polyline";
      points: readonly (OverlayPointInput | LiveApiSchemas["WorldPoint"])[];
      lineWidth?: number;
      depthTest?: boolean;
    }
  | {
      id: string;
      namespace?: string | null;
      color?: readonly number[];
      ttlMs?: number | null;
      shape: "entity";
      guid: number;
      label?: string | null;
      beacon?: boolean;
      throughWall?: boolean;
    }
  | LiveApiSchemas["HudMarkerSpec"];

/** Context used to convert plain `{ x, y, z }` overlay inputs into `WorldPoint`s. */
export interface OverlayResolutionContext {
  /** Default namespace applied to markers whose `namespace` is omitted or `null`. */
  namespace?: string | null;
  /** When `true`, forces every resolved marker to use `namespace` (used by `--namespace` / `--sticky`). */
  forceNamespace?: boolean;
  /** Default landblock/cell ID used outdoors or when no indoor cell list is supplied. */
  fallbackLandblockId: number;
  /** Optional `/v1/world/cells` list used to resolve each indoor point to its containing EnvCell. */
  cells?: readonly LiveApiSchemas["CellTopologyView"][];
}

/** Options for `buildMetricRulerMarkers`. */
export interface BuildMetricRulerOptions {
  origin: LiveApiSchemas["Vector3"];
  landblockId: number;
  /** Optional player rotation quaternion used to point ruler axes forward when xDir/yDir are omitted. */
  rotation?: LiveApiSchemas["Quaternion"];
  cells?: readonly LiveApiSchemas["CellTopologyView"][];
  /** Axis selection: `"xy"` (default), `"x"`, or `"y"`. */
  axes?: "x" | "y" | "xy";
  /** Length of each ruler arm in meters (default `20`). */
  length?: number;
  /** Spacing between tick rings in meters (default `1`). */
  step?: number;
  /** Major tick interval in meters (yellow, default `5`). */
  majorStep?: number;
  /** Super-major tick interval in meters (red, default `10`). */
  superMajorStep?: number;
  /** Direction along X (`1` = east, `-1` = west). Auto-inferred from `rotation` if omitted. */
  xDir?: 1 | -1;
  /** Direction along Y (`1` = north, `-1` = south). Auto-inferred from `rotation` if omitted. */
  yDir?: 1 | -1;
  /** Height lift above `origin.z` in meters (default `0.08`). */
  zOffset?: number;
  /** Marker namespace (default `"ruler"`). */
  namespace?: string;
  /** Marker TTL in ms, or `null` for persistent (default `120_000`). */
  ttlMs?: number | null;
}

/** Result returned by `buildMetricRulerMarkers`. */
export interface MetricRulerResult {
  markers: LiveApiSchemas["HudMarkerSpec"][];
  origin: LiveApiSchemas["Vector3"];
  axes: "x" | "y" | "xy";
  xDir: 1 | -1;
  yDir: 1 | -1;
  length: number;
  step: number;
  majorStep: number;
  superMajorStep: number;
  truncated: boolean;
}

/** Summary returned by `upsertWorldMarkers`. */
export interface UpsertWorldMarkersResult {
  upserted: number;
  chunks: number;
  activeCount: number | null;
  capacity: number;
  nonResidentCount: number | null;
  overCapacity: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertPositiveFinite(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive finite number (got ${String(value)}).`);
  }
  return value;
}

function resolvePoint(
  raw: unknown,
  context: OverlayResolutionContext,
  label: string,
): LiveApiSchemas["WorldPoint"] {
  if (!isRecord(raw)) {
    throw new Error(`${label}: expected point object with { x, y, z } or { coords: { x, y, z } }.`);
  }
  const coordsObj = isRecord(raw.coords) ? raw.coords : raw;
  const x = coordsObj.x;
  const y = coordsObj.y;
  const z = coordsObj.z;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof z !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(z)
  ) {
    throw new Error(`${label}: coordinates x, y, z must be finite numbers.`);
  }
  const coords: LiveApiSchemas["Vector3"] = { x, y, z };

  const explicitId = raw.landblockId;
  if (explicitId !== undefined) {
    if (typeof explicitId !== "number" || !Number.isFinite(explicitId) || explicitId < 0) {
      throw new Error(`${label}: landblockId must be a non-negative finite number.`);
    }
    if (explicitId > 0) {
      return { landblockId: toUint32(explicitId), coords };
    }
  }

  const fallback = toUint32(context.fallbackLandblockId);
  if (isIndoorLandblock(fallback) && context.cells && context.cells.length > 0) {
    const resolved = resolveIndoorCellId(context.cells, coords, fallback) ?? fallback;
    return { landblockId: resolved, coords };
  }
  return { landblockId: fallback, coords };
}

function validateColor(color: unknown, label: string): number[] {
  if (color === undefined) {
    return [...DEFAULT_OVERLAY_COLOR];
  }
  if (
    !Array.isArray(color) ||
    color.length !== 4 ||
    color.some((c) => typeof c !== "number" || !Number.isFinite(c) || c < 0 || c > 1)
  ) {
    throw new Error(`${label}: color must be a 4-element RGBA array with values in [0, 1].`);
  }
  return [color[0], color[1], color[2], color[3]];
}

function resolveMarkerNamespace(
  itemNamespace: unknown,
  context: OverlayResolutionContext,
): string | null {
  const defaultNs = context.namespace ?? null;
  if (context.forceNamespace) {
    return defaultNs;
  }
  if (typeof itemNamespace === "string" && itemNamespace.trim().length > 0) {
    return itemNamespace.trim();
  }
  return defaultNs;
}

/**
 * Validate and convert ergonomic overlay inputs (with optional `landblockId` and defaults)
 * or raw `HudMarkerSpec` entries into strict `HudMarkerSpec[]` ready for `hud-upsert-markers`.
 */
export function resolveOverlayMarkers(
  inputs: readonly OverlayMarkerInput[],
  context: OverlayResolutionContext,
): LiveApiSchemas["HudMarkerSpec"][] {
  return inputs.map((input, index) => {
    const label = `marker[${index}]`;
    const raw: unknown = input;
    if (!isRecord(raw)) {
      throw new Error(`${label}: expected marker object.`);
    }
    if (typeof raw.id !== "string" || raw.id.trim().length === 0) {
      throw new Error(`${label}: missing required non-empty string 'id'.`);
    }

    const id = raw.id.trim();
    const namespace = resolveMarkerNamespace(raw.namespace, context);
    const color = validateColor(raw.color, label);
    const ttlMs = raw.ttlMs === undefined ? null : raw.ttlMs === null ? null : Number(raw.ttlMs);
    if (ttlMs !== null && (!Number.isFinite(ttlMs) || ttlMs < 250)) {
      throw new Error(`${label}: ttlMs must be null or >= 250 ms.`);
    }

    const geomSource: Record<string, unknown> = isRecord(raw.geometry) ? raw.geometry : raw;
    const shape = geomSource.shape;

    if (shape === "ring") {
      const radius = geomSource.radius === undefined ? 0.6 : Number(geomSource.radius);
      assertPositiveFinite(radius, `${label}.radius`);
      const lineWidth =
        geomSource.lineWidth === undefined || geomSource.lineWidth === null
          ? null
          : assertPositiveFinite(Number(geomSource.lineWidth), `${label}.lineWidth`);
      return {
        id,
        namespace,
        color,
        ttlMs,
        geometry: {
          shape: "ring",
          position: resolvePoint(geomSource.position, context, `${label}.position`),
          radius,
          lineWidth,
          spin: geomSource.spin === true,
          depthTest: geomSource.depthTest !== false,
        },
      };
    }

    if (shape === "polyline") {
      if (!Array.isArray(geomSource.points) || geomSource.points.length < 2) {
        throw new Error(`${label}: polyline requires at least 2 points.`);
      }
      const lineWidth = geomSource.lineWidth === undefined ? 6.0 : Number(geomSource.lineWidth);
      assertPositiveFinite(lineWidth, `${label}.lineWidth`);
      return {
        id,
        namespace,
        color,
        ttlMs,
        geometry: {
          shape: "polyline",
          points: geomSource.points.map((pt, ptIdx) =>
            resolvePoint(pt, context, `${label}.points[${ptIdx}]`),
          ),
          lineWidth,
          depthTest: geomSource.depthTest !== false,
        },
      };
    }

    if (shape === "entity") {
      const guid = geomSource.guid;
      if (typeof guid !== "number" || !Number.isFinite(guid) || guid <= 0) {
        throw new Error(`${label}: entity marker requires a positive numeric guid.`);
      }
      return {
        id,
        namespace,
        color,
        ttlMs,
        geometry: {
          shape: "entity",
          guid: toUint32(guid),
          label: typeof geomSource.label === "string" ? geomSource.label : null,
          beacon: geomSource.beacon !== false,
          throughWall: geomSource.throughWall !== false,
        },
      };
    }

    throw new Error(
      `${label}: unsupported shape "${String(shape)}". Expected "ring", "polyline", or "entity".`,
    );
  });
}

function isMultiple(value: number, divisor: number): boolean {
  if (divisor <= 0) return false;
  const ratio = value / divisor;
  return Math.abs(ratio - Math.round(ratio)) < 1e-4;
}

/**
 * Build a world-space metric calibration ruler (origin ring, axis spines, and color-coded tick rings)
 * so floor-tile pitch, grid origins, or jump gaps can be read off a single screenshot.
 */
export function buildMetricRulerMarkers(options: BuildMetricRulerOptions): MetricRulerResult {
  const axes = options.axes ?? "xy";
  const length = assertPositiveFinite(options.length ?? 20, "ruler length");
  const step = assertPositiveFinite(options.step ?? 1, "ruler step");
  const majorStep = assertPositiveFinite(options.majorStep ?? 5, "ruler majorStep");
  const superMajorStep = assertPositiveFinite(options.superMajorStep ?? 10, "ruler superMajorStep");
  const zOffset = options.zOffset ?? 0.08;
  const namespace = options.namespace ?? "ruler";
  const ttlMs = options.ttlMs !== undefined ? options.ttlMs : 120_000;

  const fwd = options.rotation ? forwardUnit2d(options.rotation) : { x: 1, y: 1 };
  const xDir: 1 | -1 = options.xDir ?? (fwd.x < -0.15 ? -1 : 1);
  const yDir: 1 | -1 = options.yDir ?? (fwd.y < -0.15 ? -1 : 1);

  const origin: LiveApiSchemas["Vector3"] = {
    x: Number(options.origin.x.toFixed(3)),
    y: Number(options.origin.y.toFixed(3)),
    z: Number((options.origin.z + zOffset).toFixed(3)),
  };

  const resolveCtx: OverlayResolutionContext = {
    namespace,
    fallbackLandblockId: options.landblockId,
    ...(options.cells ? { cells: options.cells } : {}),
  };

  const markers: LiveApiSchemas["HudMarkerSpec"][] = [];
  const makePoint = (x: number, y: number): LiveApiSchemas["WorldPoint"] =>
    resolvePoint(
      { x: Number(x.toFixed(3)), y: Number(y.toFixed(3)), z: origin.z },
      resolveCtx,
      "ruler",
    );

  // Origin ring (spinning white beacon at 0m).
  markers.push({
    id: "origin",
    namespace,
    ttlMs,
    color: [...RULER_COLORS.origin],
    geometry: {
      shape: "ring",
      position: makePoint(origin.x, origin.y),
      radius: 0.34,
      lineWidth: 0.1,
      spin: true,
      depthTest: true,
    },
  });

  const activeAxes: Array<"x" | "y"> = axes === "xy" ? ["x", "y"] : [axes];
  const tickCount = Math.floor(length / step + 1e-6);
  let truncated = false;

  // Sample spine vertices every <= 5m so h3d registers every traversed 10m indoor EnvCell in renderScopes.
  const spineStep = Math.min(5, Math.max(step, 2));
  for (const axis of activeAxes) {
    const dir = axis === "x" ? xDir : yDir;
    const spinePoints: LiveApiSchemas["WorldPoint"][] = [];
    for (let d = 0; d < length - 1e-6; d += spineStep) {
      const px = axis === "x" ? origin.x + dir * d : origin.x;
      const py = axis === "y" ? origin.y + dir * d : origin.y;
      spinePoints.push(makePoint(px, py));
    }
    spinePoints.push(
      makePoint(
        axis === "x" ? origin.x + dir * length : origin.x,
        axis === "y" ? origin.y + dir * length : origin.y,
      ),
    );

    markers.push({
      id: `axis-${axis}`,
      namespace,
      ttlMs,
      color: axis === "x" ? [...RULER_COLORS.xMinor] : [...RULER_COLORS.yMinor],
      geometry: {
        shape: "polyline",
        points: spinePoints,
        lineWidth: 3.0,
        depthTest: true,
      },
    });
  }

  for (let i = 1; i <= tickCount; i++) {
    const dist = Number((i * step).toFixed(4));
    for (const axis of activeAxes) {
      if (markers.length >= HUD_MARKER_CAPACITY) {
        truncated = true;
        break;
      }
      const dir = axis === "x" ? xDir : yDir;
      const px = axis === "x" ? origin.x + dir * dist : origin.x;
      const py = axis === "y" ? origin.y + dir * dist : origin.y;
      const isSuper = isMultiple(dist, superMajorStep);
      const isMajor = !isSuper && isMultiple(dist, majorStep);
      const color = isSuper
        ? RULER_COLORS.superMajor
        : isMajor
          ? RULER_COLORS.major
          : axis === "x"
            ? RULER_COLORS.xMinor
            : RULER_COLORS.yMinor;

      markers.push({
        id: `tick-${axis}-${i}`,
        namespace,
        ttlMs,
        color: [...color],
        geometry: {
          shape: "ring",
          position: makePoint(px, py),
          radius: isSuper ? 0.32 : isMajor ? 0.23 : 0.14,
          lineWidth: isSuper ? 0.1 : isMajor ? 0.08 : 0.05,
          spin: false,
          depthTest: true,
        },
      });
    }
    if (truncated) break;
  }

  return {
    markers,
    origin,
    axes,
    xDir,
    yDir,
    length,
    step,
    majorStep,
    superMajorStep,
    truncated,
  };
}

/**
 * Upsert an arbitrary list of 3D HUD markers in chunked batches and optionally verify residency
 * via `GET /v1/hud/markers`.
 */
export async function upsertWorldMarkers(
  client: Pick<LiveApiClient, "hudUpsertMarkers" | "getHudMarkers">,
  markers: readonly LiveApiSchemas["HudMarkerSpec"][],
  options?: { chunkSize?: number; verify?: boolean; signal?: AbortSignal },
): Promise<UpsertWorldMarkersResult> {
  const chunkSize = Math.max(1, options?.chunkSize ?? HUD_MARKER_CHUNK_SIZE);
  let chunks = 0;

  for (let i = 0; i < markers.length; i += chunkSize) {
    const slice = markers.slice(i, i + chunkSize);
    await client.hudUpsertMarkers(slice, options?.signal);
    chunks++;
  }

  let activeCount: number | null = null;
  let capacity = HUD_MARKER_CAPACITY;
  let nonResidentCount: number | null = null;

  if (options?.verify !== false) {
    const view = await client.getHudMarkers(options?.signal).catch(() => null);
    if (view) {
      activeCount = view.markers.length;
      capacity = view.capacity;
      nonResidentCount = view.markers.filter((m) => !m.resident).length;
    }
  }

  return {
    upserted: markers.length,
    chunks,
    activeCount,
    capacity,
    nonResidentCount,
    overCapacity: markers.length > capacity,
  };
}
