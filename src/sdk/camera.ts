import type { LiveApiSchemas } from "../protocol/types.js";
import type { LiveApiClient } from "./client.js";
import { toUint32 } from "./spatial.js";

/** Maximum number of rays accepted per `POST /v1/preview` (`kind: "raycast"`) batch. */
export const SCREENSHOT_RAYCAST_BATCH_SIZE = 64;

/** Default raycast reach (meters) used when unprojecting screenshot pixels into world space. */
export const DEFAULT_UNPROJECT_MAX_DISTANCE_M = 60;

/** 0-indexed image pixel coordinate from top-left (`u` = column, `v` = row). */
export interface PixelPoint {
  u: number;
  v: number;
}

/** World-space pinhole ray computed from a `ScreenshotCameraView` and a pixel coordinate. */
export interface UnprojectedRay {
  pixel: PixelPoint;
  /** Unit ray direction in AC world coordinates (`+X` east, `+Y` north, `+Z` up). */
  direction: LiveApiSchemas["Vector3"];
  /** Ready-to-send `RaycastSpec` segment (`from = camera.position`, `to = from + dir * maxDistance`). */
  ray: LiveApiSchemas["RaycastSpec"];
}

/** Forward-projected pixel coordinate and camera-space depth for a world-space point. */
export interface ProjectedPixel {
  u: number;
  v: number;
  /** Forward distance along `camera.forward` in meters (always > 0 when returned). */
  depth: number;
  /** True when the pixel falls within `[0, width) x [0, height)` and `[near, far]`. */
  inFrame: boolean;
}

/** Result of unprojecting and raycasting one screenshot pixel against static world geometry. */
export interface PixelRaycastResult {
  pixel: PixelPoint;
  direction: LiveApiSchemas["Vector3"];
  hit: boolean;
  distance: number | null;
  position: LiveApiSchemas["WorldPosition"] | null;
  normal: LiveApiSchemas["Vector3"] | null;
  entityGuid: number | null;
  uncovered: boolean;
}

/** Options for `raycastScreenshotPixels`. */
export interface RaycastScreenshotPixelsOptions {
  /** Maximum ray length in meters (default `60`). */
  maxDistance?: number;
  /** Include closed dynamic doors as ray blockers (default `false`). */
  includeDynamicDoors?: boolean;
  signal?: AbortSignal;
}

function isFiniteVector3(value: unknown): value is LiveApiSchemas["Vector3"] {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.x === "number" &&
    Number.isFinite(v.x) &&
    typeof v.y === "number" &&
    Number.isFinite(v.y) &&
    typeof v.z === "number" &&
    Number.isFinite(v.z)
  );
}

function assertValidCamera(camera: LiveApiSchemas["ScreenshotCameraView"]): void {
  if (!camera || typeof camera !== "object") {
    throw new Error("Invalid camera: expected ScreenshotCameraView object.");
  }
  if (!Number.isFinite(camera.width) || camera.width <= 0) {
    throw new Error(`Invalid camera.width (${String(camera.width)}): expected positive number.`);
  }
  if (!Number.isFinite(camera.height) || camera.height <= 0) {
    throw new Error(`Invalid camera.height (${String(camera.height)}): expected positive number.`);
  }
  if (!Number.isFinite(camera.aspect) || camera.aspect <= 0) {
    throw new Error(`Invalid camera.aspect (${String(camera.aspect)}): expected positive number.`);
  }
  if (!Number.isFinite(camera.fovYDeg) || camera.fovYDeg <= 0 || camera.fovYDeg >= 180) {
    throw new Error(`Invalid camera.fovYDeg (${String(camera.fovYDeg)}): expected (0, 180).`);
  }
  if (
    !camera.position ||
    typeof camera.position !== "object" ||
    typeof camera.position.landblockId !== "number" ||
    !Number.isFinite(camera.position.landblockId) ||
    !isFiniteVector3(camera.position.coords)
  ) {
    throw new Error("Invalid camera.position: expected { landblockId, coords: { x, y, z } }.");
  }
  if (!isFiniteVector3(camera.forward)) {
    throw new Error("Invalid camera.forward: expected finite { x, y, z }.");
  }
  if (!isFiniteVector3(camera.right)) {
    throw new Error("Invalid camera.right: expected finite { x, y, z }.");
  }
  if (!isFiniteVector3(camera.up)) {
    throw new Error("Invalid camera.up: expected finite { x, y, z }.");
  }
}

/**
 * Unproject a 0-indexed top-left pixel `(u, v)` (sampled at pixel center `(u + 0.5, v + 0.5)`)
 * into a world-space unit ray and `RaycastSpec` using h3d's exact `ScreenshotCameraView` basis.
 */
export function unprojectPixelToRay(
  camera: LiveApiSchemas["ScreenshotCameraView"],
  pixel: PixelPoint,
  maxDistance = DEFAULT_UNPROJECT_MAX_DISTANCE_M,
): UnprojectedRay {
  assertValidCamera(camera);
  if (!Number.isFinite(pixel.u) || !Number.isFinite(pixel.v)) {
    throw new Error(
      `Invalid pixel (${String(pixel.u)}, ${String(pixel.v)}): expected finite numbers.`,
    );
  }
  if (!Number.isFinite(maxDistance) || maxDistance <= 0) {
    throw new Error(
      `Invalid maxDistance (${String(maxDistance)}): expected positive finite number.`,
    );
  }

  const ndcX = ((pixel.u + 0.5) / camera.width) * 2 - 1;
  const ndcY = 1 - ((pixel.v + 0.5) / camera.height) * 2;
  const tanHalfFov = Math.tan((camera.fovYDeg * Math.PI) / 360);
  const scaleX = ndcX * tanHalfFov * camera.aspect;
  const scaleY = ndcY * tanHalfFov;

  const rx = camera.forward.x + camera.right.x * scaleX + camera.up.x * scaleY;
  const ry = camera.forward.y + camera.right.y * scaleX + camera.up.y * scaleY;
  const rz = camera.forward.z + camera.right.z * scaleX + camera.up.z * scaleY;
  const len = Math.hypot(rx, ry, rz);
  if (!Number.isFinite(len) || len < 1e-9) {
    throw new Error("Degenerate camera basis produced zero-length ray.");
  }

  const direction: LiveApiSchemas["Vector3"] = { x: rx / len, y: ry / len, z: rz / len };
  const originLandblock = toUint32(camera.position.landblockId);
  const from: LiveApiSchemas["RaycastPoint"] = {
    landblockId: originLandblock,
    coords: { ...camera.position.coords },
  };
  const to: LiveApiSchemas["RaycastPoint"] = {
    landblockId: originLandblock,
    coords: {
      x: camera.position.coords.x + direction.x * maxDistance,
      y: camera.position.coords.y + direction.y * maxDistance,
      z: camera.position.coords.z + direction.z * maxDistance,
    },
  };

  return { pixel: { u: pixel.u, v: pixel.v }, direction, ray: { from, to } };
}

/**
 * Project an AC world-space `Vector3` into 0-indexed top-left pixel coordinates matching `unprojectPixelToRay`.
 * Returns `null` when the point lies on or behind the camera plane (`depth <= 0`).
 */
export function projectWorldToPixel(
  camera: LiveApiSchemas["ScreenshotCameraView"],
  coords: LiveApiSchemas["Vector3"],
): ProjectedPixel | null {
  assertValidCamera(camera);
  const dx = coords.x - camera.position.coords.x;
  const dy = coords.y - camera.position.coords.y;
  const dz = coords.z - camera.position.coords.z;

  const depth = dx * camera.forward.x + dy * camera.forward.y + dz * camera.forward.z;
  if (!Number.isFinite(depth) || depth <= 1e-6) {
    return null;
  }

  const xCam = dx * camera.right.x + dy * camera.right.y + dz * camera.right.z;
  const yCam = dx * camera.up.x + dy * camera.up.y + dz * camera.up.z;
  const tanHalfFov = Math.tan((camera.fovYDeg * Math.PI) / 360);

  const ndcX = xCam / (depth * tanHalfFov * camera.aspect);
  const ndcY = yCam / (depth * tanHalfFov);
  const u = ((ndcX + 1) / 2) * camera.width - 0.5;
  const v = ((1 - ndcY) / 2) * camera.height - 0.5;
  const inFrame =
    u >= -0.5 &&
    u <= camera.width - 0.5 &&
    v >= -0.5 &&
    v <= camera.height - 0.5 &&
    depth >= camera.near &&
    depth <= camera.far;

  return { u, v, depth, inFrame };
}

/**
 * Unproject a list of screenshot pixels and batch-raycast them against static world geometry
 * via `POST /v1/preview` (`kind: "raycast"`, chunked in batches of `<= 64` rays).
 */
export async function raycastScreenshotPixels(
  client: Pick<LiveApiClient, "preview">,
  camera: LiveApiSchemas["ScreenshotCameraView"],
  pixels: readonly PixelPoint[],
  options?: RaycastScreenshotPixelsOptions,
): Promise<PixelRaycastResult[]> {
  if (pixels.length === 0) {
    return [];
  }
  const maxDistance = options?.maxDistance ?? DEFAULT_UNPROJECT_MAX_DISTANCE_M;
  const includeDynamicDoors = options?.includeDynamicDoors ?? false;
  const unprojected = pixels.map((pixel) => unprojectPixelToRay(camera, pixel, maxDistance));
  const results: PixelRaycastResult[] = [];

  for (let i = 0; i < unprojected.length; i += SCREENSHOT_RAYCAST_BATCH_SIZE) {
    const chunk = unprojected.slice(i, i + SCREENSHOT_RAYCAST_BATCH_SIZE);
    const previewRes = await client.preview(
      {
        kind: "raycast",
        rays: chunk.map((entry) => entry.ray),
        includeDynamicDoors,
      },
      options?.signal,
    );
    if (previewRes.kind !== "raycast") {
      throw new Error(`Unexpected preview response kind "${previewRes.kind}" for raycast.`);
    }
    if (previewRes.results.length !== chunk.length) {
      throw new Error(
        `Raycast response length mismatch: expected ${chunk.length}, got ${previewRes.results.length}.`,
      );
    }
    for (let j = 0; j < chunk.length; j++) {
      const entry = chunk[j] as UnprojectedRay;
      const hit = previewRes.results[j] as LiveApiSchemas["RaycastHitView"];
      results.push({
        pixel: entry.pixel,
        direction: entry.direction,
        hit: hit.hit,
        distance: hit.distance ?? null,
        position: hit.position ?? null,
        normal: hit.normal ?? null,
        entityGuid: hit.entityGuid ?? null,
        uncovered: hit.uncovered,
      });
    }
  }

  return results;
}
