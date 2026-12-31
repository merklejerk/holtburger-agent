import type { LiveApiSchemas } from "../protocol/types.js";
import type { LiveApiClient } from "./client.js";
import {
  forwardUnit2d,
  hasIndoorCellAt,
  isIndoorLandblock,
  resolveIndoorCellId,
  toUint32,
} from "./spatial.js";

/** Maximum markers per `hud-upsert-markers` command batch to keep payloads compact. */
export const HUD_MARKER_CHUNK_SIZE = 40;

/** Maximum concurrent 3D HUD markers retained by h3d before oldest entries are evicted. */
export const HUD_MARKER_CAPACITY = 128;

/** Maximum single-line label length accepted by h3d for entity HUD markers. */
export const HUD_MARKER_ENTITY_LABEL_MAX_CHARS = 48;

/** Normalize an entity HUD marker label to a single line within h3d's 48-character limit. */
export function sanitizeHudMarkerLabel(label: string): string | null {
  const collapsed = label.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  if (collapsed.length <= HUD_MARKER_ENTITY_LABEL_MAX_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, HUD_MARKER_ENTITY_LABEL_MAX_CHARS - 3).trimEnd()}...`;
}

/** Maximum planar step (meters) between consecutive indoor polyline vertices so traversed 10m EnvCells stay resident. */
export const INDOOR_POLYLINE_MAX_STEP_M = 5.0;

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

/** Measurement overlay mode: 1D crossbar ruler along axes, or world-integer-snapped 2D coordinate grid. */
export type MetricRulerMode = "ruler" | "grid";

/** Options for `buildMetricRulerMarkers`. */
export interface BuildMetricRulerOptions {
  origin: LiveApiSchemas["Vector3"];
  landblockId: number;
  /** Optional player rotation quaternion used to point ruler axes forward when xDir/yDir are omitted. */
  rotation?: LiveApiSchemas["Quaternion"];
  cells?: readonly LiveApiSchemas["CellTopologyView"][];
  /** Overlay mode: `"ruler"` (default crossbar axes) or `"grid"` (world-integer 2D floor grid). */
  mode?: MetricRulerMode;
  /** Axis selection: `"xy"` (default), `"x"`, or `"y"`. */
  axes?: "x" | "y" | "xy";
  /** Length of each ruler arm in meters (default `20`). */
  length?: number;
  /** Spacing between tick crossbars or grid lines in meters (default `1`). */
  step?: number;
  /** Major interval in meters (yellow, default `5`). */
  majorStep?: number;
  /** Super-major interval in meters (red, default `10`). */
  superMajorStep?: number;
  /** Direction along X (`1` = east, `-1` = west). Auto-inferred from facing / open indoor cells if omitted. */
  xDir?: 1 | -1;
  /** Direction along Y (`1` = north, `-1` = south). Auto-inferred from facing / open indoor cells if omitted. */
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
  mode: MetricRulerMode;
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
      if (geomSource.radius !== undefined) {
        throw new Error(`${label}: polyline does not support 'radius'; use 'lineWidth' instead.`);
      }
      if (!Array.isArray(geomSource.points) || geomSource.points.length < 2) {
        throw new Error(`${label}: polyline requires at least 2 points.`);
      }
      const lineWidth = geomSource.lineWidth === undefined ? 6.0 : Number(geomSource.lineWidth);
      assertPositiveFinite(lineWidth, `${label}.lineWidth`);
      const resolvedPoints = geomSource.points.map((pt, ptIdx) =>
        resolvePoint(pt, context, `${label}.points[${ptIdx}]`),
      );
      const points =
        isIndoorLandblock(toUint32(context.fallbackLandblockId)) &&
        context.cells &&
        context.cells.length > 0
          ? subdivideIndoorPolyline(resolvedPoints, context)
          : resolvedPoints;
      return {
        id,
        namespace,
        color,
        ttlMs,
        geometry: {
          shape: "polyline",
          points,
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
          label:
            typeof geomSource.label === "string" ? sanitizeHudMarkerLabel(geomSource.label) : null,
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

function subdivideIndoorPolyline(
  points: readonly LiveApiSchemas["WorldPoint"][],
  context: OverlayResolutionContext,
): LiveApiSchemas["WorldPoint"][] {
  if (points.length < 2 || !context.cells || context.cells.length === 0) {
    return [...points];
  }
  const fallback = toUint32(context.fallbackLandblockId);
  const out: LiveApiSchemas["WorldPoint"][] = [points[0] as LiveApiSchemas["WorldPoint"]];

  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1] as LiveApiSchemas["WorldPoint"];
    const next = points[i] as LiveApiSchemas["WorldPoint"];
    const segLen = Math.hypot(next.coords.x - prev.coords.x, next.coords.y - prev.coords.y);
    if (segLen > INDOOR_POLYLINE_MAX_STEP_M + 1e-6) {
      const steps = Math.ceil(segLen / INDOOR_POLYLINE_MAX_STEP_M);
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        const coords: LiveApiSchemas["Vector3"] = {
          x: Number((prev.coords.x + (next.coords.x - prev.coords.x) * t).toFixed(3)),
          y: Number((prev.coords.y + (next.coords.y - prev.coords.y) * t).toFixed(3)),
          z: Number((prev.coords.z + (next.coords.z - prev.coords.z) * t).toFixed(3)),
        };
        const resolved = resolveIndoorCellId(context.cells, coords, fallback) ?? fallback;
        out.push({ landblockId: resolved, coords });
      }
    }
    out.push(next);
  }
  return out;
}

function inferRulerAxisDir(
  origin: LiveApiSchemas["Vector3"],
  axis: "x" | "y",
  fwdComponent: number,
  cells?: readonly LiveApiSchemas["CellTopologyView"][],
): 1 | -1 {
  // Strongly aligned with player's facing direction -> honor facing.
  if (Math.abs(fwdComponent) >= 0.35) {
    return fwdComponent < 0 ? -1 : 1;
  }
  // When nearly perpendicular to the player's gaze indoors, aim toward open resident cells instead of an adjacent wall.
  if (cells && cells.length > 0) {
    let posHits = 0;
    let negHits = 0;
    for (const d of [2, 4, 6, 8, 10]) {
      if (
        hasIndoorCellAt(cells, {
          x: axis === "x" ? origin.x + d : origin.x,
          y: axis === "y" ? origin.y + d : origin.y,
          z: origin.z,
        })
      ) {
        posHits++;
      }
      if (
        hasIndoorCellAt(cells, {
          x: axis === "x" ? origin.x - d : origin.x,
          y: axis === "y" ? origin.y - d : origin.y,
          z: origin.z,
        })
      ) {
        negHits++;
      }
    }
    if (posHits !== negHits) {
      return posHits > negHits ? 1 : -1;
    }
  }
  return fwdComponent < -0.15 ? -1 : 1;
}

function isMultiple(value: number, divisor: number): boolean {
  if (divisor <= 0) return false;
  const ratio = value / divisor;
  return Math.abs(ratio - Math.round(ratio)) < 1e-4;
}

type StepTier = "super" | "major" | "minor";

function classifyStepTier(value: number, majorStep: number, superMajorStep: number): StepTier {
  if (isMultiple(value, superMajorStep)) return "super";
  if (isMultiple(value, majorStep)) return "major";
  return "minor";
}

function colorForStepTier(
  tier: StepTier,
  axis: "x" | "y",
  minorAlpha?: number,
): [number, number, number, number] {
  if (tier === "super") return [...RULER_COLORS.superMajor];
  if (tier === "major") return [...RULER_COLORS.major];
  const base = axis === "x" ? RULER_COLORS.xMinor : RULER_COLORS.yMinor;
  return [base[0], base[1], base[2], minorAlpha ?? base[3]];
}

interface RulerBuildContext {
  origin: LiveApiSchemas["Vector3"];
  activeAxes: readonly ("x" | "y")[];
  xDir: 1 | -1;
  yDir: 1 | -1;
  length: number;
  step: number;
  majorStep: number;
  superMajorStep: number;
  namespace: string;
  ttlMs: number | null;
  makeLinePoints: (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ) => LiveApiSchemas["WorldPoint"][];
}

function appendGridLines(
  markers: LiveApiSchemas["HudMarkerSpec"][],
  rc: RulerBuildContext,
): boolean {
  const minX = Math.min(rc.origin.x, rc.origin.x + rc.xDir * rc.length);
  const maxX = Math.max(rc.origin.x, rc.origin.x + rc.xDir * rc.length);
  const minY = Math.min(rc.origin.y, rc.origin.y + rc.yDir * rc.length);
  const maxY = Math.max(rc.origin.y, rc.origin.y + rc.yDir * rc.length);

  type GridCandidate = {
    priority: 0 | 1 | 2;
    spec: LiveApiSchemas["HudMarkerSpec"];
  };
  const candidates: GridCandidate[] = [];

  for (const axis of rc.activeAxes) {
    const lo = axis === "x" ? minX : minY;
    const hi = axis === "x" ? maxX : maxY;
    const startIdx = Math.ceil(lo / rc.step - 1e-6);
    const endIdx = Math.floor(hi / rc.step + 1e-6);
    for (let idx = startIdx; idx <= endIdx; idx++) {
      const coord = Number((idx * rc.step).toFixed(4));
      const tier = classifyStepTier(coord, rc.majorStep, rc.superMajorStep);
      const points =
        axis === "x"
          ? rc.makeLinePoints(coord, minY, coord, maxY)
          : rc.makeLinePoints(minX, coord, maxX, coord);
      candidates.push({
        priority: tier === "super" ? 0 : tier === "major" ? 1 : 2,
        spec: {
          id: `grid-${axis}-${coord}`,
          namespace: rc.namespace,
          ttlMs: rc.ttlMs,
          color: colorForStepTier(tier, axis, 0.55),
          geometry: {
            shape: "polyline",
            points,
            lineWidth: tier === "super" ? 5.0 : tier === "major" ? 3.5 : 2.0,
            depthTest: true,
          },
        },
      });
    }
  }

  // Emit super-major (10m) and major (5m) grid lines before minor (1m) lines so truncation keeps coarse references intact.
  candidates.sort((a, b) => a.priority - b.priority);
  for (const { spec } of candidates) {
    if (markers.length >= HUD_MARKER_CAPACITY) {
      return true;
    }
    markers.push(spec);
  }
  return false;
}

function appendRulerCrossbars(
  markers: LiveApiSchemas["HudMarkerSpec"][],
  rc: RulerBuildContext,
): boolean {
  for (const axis of rc.activeAxes) {
    const dir = axis === "x" ? rc.xDir : rc.yDir;
    const endX = axis === "x" ? rc.origin.x + dir * rc.length : rc.origin.x;
    const endY = axis === "y" ? rc.origin.y + dir * rc.length : rc.origin.y;
    markers.push({
      id: `axis-${axis}`,
      namespace: rc.namespace,
      ttlMs: rc.ttlMs,
      color: colorForStepTier("minor", axis),
      geometry: {
        shape: "polyline",
        points: rc.makeLinePoints(rc.origin.x, rc.origin.y, endX, endY),
        lineWidth: 3.0,
        depthTest: true,
      },
    });
  }

  const tickCount = Math.floor(rc.length / rc.step + 1e-6);
  for (let i = 1; i <= tickCount; i++) {
    const dist = Number((i * rc.step).toFixed(4));
    const tier = classifyStepTier(dist, rc.majorStep, rc.superMajorStep);
    const halfSpan = tier === "super" ? 1.05 : tier === "major" ? 0.65 : 0.35;
    const lineWidth = tier === "super" ? 6.5 : tier === "major" ? 4.5 : 2.5;
    for (const axis of rc.activeAxes) {
      if (markers.length >= HUD_MARKER_CAPACITY) {
        return true;
      }
      const dir = axis === "x" ? rc.xDir : rc.yDir;
      const cx = axis === "x" ? rc.origin.x + dir * dist : rc.origin.x;
      const cy = axis === "y" ? rc.origin.y + dir * dist : rc.origin.y;
      const points =
        axis === "x"
          ? rc.makeLinePoints(cx, cy - halfSpan, cx, cy + halfSpan)
          : rc.makeLinePoints(cx - halfSpan, cy, cx + halfSpan, cy);
      markers.push({
        id: `tick-${axis}-${i}`,
        namespace: rc.namespace,
        ttlMs: rc.ttlMs,
        color: colorForStepTier(tier, axis),
        geometry: {
          shape: "polyline",
          points,
          lineWidth,
          depthTest: true,
        },
      });
    }
  }
  return false;
}

/**
 * Build a world-space metric calibration overlay:
 * - `"ruler"` (default): origin ring, axis spines, and perpendicular crossbar ticks aligned to floor seams.
 * - `"grid"`: world-integer-snapped 2D coordinate grid (1m/5m/10m) for two-axis pitch and origin verification.
 */
export function buildMetricRulerMarkers(options: BuildMetricRulerOptions): MetricRulerResult {
  const mode: MetricRulerMode = options.mode ?? "ruler";
  const axes = options.axes ?? "xy";
  const length = assertPositiveFinite(options.length ?? 20, "ruler length");
  const step = assertPositiveFinite(options.step ?? 1, "ruler step");
  const majorStep = assertPositiveFinite(options.majorStep ?? 5, "ruler majorStep");
  const superMajorStep = assertPositiveFinite(options.superMajorStep ?? 10, "ruler superMajorStep");
  const zOffset = options.zOffset ?? 0.08;
  const namespace = options.namespace ?? "ruler";
  const ttlMs = options.ttlMs !== undefined ? options.ttlMs : 120_000;

  const fwd = options.rotation ? forwardUnit2d(options.rotation) : { x: 1, y: 1 };
  const xDir: 1 | -1 = options.xDir ?? inferRulerAxisDir(options.origin, "x", fwd.x, options.cells);
  const yDir: 1 | -1 = options.yDir ?? inferRulerAxisDir(options.origin, "y", fwd.y, options.cells);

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

  const makePoint = (x: number, y: number): LiveApiSchemas["WorldPoint"] =>
    resolvePoint(
      { x: Number(x.toFixed(3)), y: Number(y.toFixed(3)), z: origin.z },
      resolveCtx,
      "ruler",
    );
  const hasIndoorCells =
    isIndoorLandblock(toUint32(options.landblockId)) &&
    options.cells !== undefined &&
    options.cells.length > 0;
  const makeLinePoints = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ): LiveApiSchemas["WorldPoint"][] => {
    const endpoints = [makePoint(x0, y0), makePoint(x1, y1)];
    return hasIndoorCells ? subdivideIndoorPolyline(endpoints, resolveCtx) : endpoints;
  };

  const markers: LiveApiSchemas["HudMarkerSpec"][] = [
    {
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
    },
  ];

  const rc: RulerBuildContext = {
    origin,
    activeAxes: axes === "xy" ? ["x", "y"] : [axes],
    xDir,
    yDir,
    length,
    step,
    majorStep,
    superMajorStep,
    namespace,
    ttlMs,
    makeLinePoints,
  };
  const truncated =
    mode === "grid" ? appendGridLines(markers, rc) : appendRulerCrossbars(markers, rc);

  return {
    markers,
    mode,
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
