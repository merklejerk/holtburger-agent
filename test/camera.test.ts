import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  DEFAULT_UNPROJECT_MAX_DISTANCE_M,
  projectWorldToPixel,
  raycastScreenshotPixels,
  SCREENSHOT_RAYCAST_BATCH_SIZE,
  unprojectPixelToRay,
} from "../src/sdk/camera.js";

function makeSampleCamera(
  overrides?: Partial<LiveApiSchemas["ScreenshotCameraView"]>,
): LiveApiSchemas["ScreenshotCameraView"] {
  // Pitched-down camera looking roughly +X / -Y in AC Z-up space.
  const yaw = -Math.PI / 6;
  const pitch = -Math.PI / 8;
  const forward = {
    x: Math.cos(pitch) * Math.cos(yaw),
    y: Math.cos(pitch) * Math.sin(yaw),
    z: Math.sin(pitch),
  };
  const right = { x: Math.sin(yaw), y: -Math.cos(yaw), z: 0 };
  const up = {
    x: -Math.sin(pitch) * Math.cos(yaw),
    y: -Math.sin(pitch) * Math.sin(yaw),
    z: Math.cos(pitch),
  };

  return {
    width: 960,
    height: 540,
    position: {
      landblockId: 0x880202c0,
      coords: { x: 239.2, y: -16.25, z: 2.4 },
    },
    forward,
    right,
    up,
    fovYDeg: 75,
    // Deliberately slightly different from width/height to verify exact aspect is used.
    aspect: 1.7785,
    near: 0.1,
    far: 2000,
    ...overrides,
  };
}

describe("camera unproject and projection helpers", () => {
  it("unprojects center pixel straight along camera.forward and round-trips arbitrary pixels", () => {
    const cam = makeSampleCamera();

    // Center of a 960x540 image is (479.5, 269.5) with (u + 0.5, v + 0.5) pixel centers.
    const center = unprojectPixelToRay(cam, { u: 479.5, v: 269.5 }, 20);
    expect(center.direction.x).toBeCloseTo(cam.forward.x, 6);
    expect(center.direction.y).toBeCloseTo(cam.forward.y, 6);
    expect(center.direction.z).toBeCloseTo(cam.forward.z, 6);
    expect(center.ray.from).toEqual(cam.position);
    expect(center.ray.to.landblockId).toBe(cam.position.landblockId);

    const samplePixels = [
      { u: 0, v: 0 },
      { u: 959, v: 0 },
      { u: 0, v: 539 },
      { u: 959, v: 539 },
      { u: 312, v: 418 },
    ];
    for (const px of samplePixels) {
      const { direction } = unprojectPixelToRay(cam, px, DEFAULT_UNPROJECT_MAX_DISTANCE_M);
      const dist = 12.5;
      const worldPt = {
        x: cam.position.coords.x + direction.x * dist,
        y: cam.position.coords.y + direction.y * dist,
        z: cam.position.coords.z + direction.z * dist,
      };
      const projected = projectWorldToPixel(cam, worldPt);
      expect(projected).not.toBeNull();
      expect(projected?.u).toBeCloseTo(px.u, 5);
      expect(projected?.v).toBeCloseTo(px.v, 5);
      expect(projected?.inFrame).toBe(true);
    }

    // Point behind the camera returns null.
    const behind = {
      x: cam.position.coords.x - cam.forward.x * 5,
      y: cam.position.coords.y - cam.forward.y * 5,
      z: cam.position.coords.z - cam.forward.z * 5,
    };
    expect(projectWorldToPixel(cam, behind)).toBeNull();
  });

  it("batches screenshot pixel raycasts in chunks of <= 64 rays and preserves order", async () => {
    const cam = makeSampleCamera();
    const total = SCREENSHOT_RAYCAST_BATCH_SIZE + 7;
    const pixels = Array.from({ length: total }, (_, idx) => ({ u: idx * 5, v: 300 }));
    const batchSizes: number[] = [];

    const fakeClient = {
      preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
        if (req.kind !== "raycast") throw new Error("expected raycast");
        batchSizes.push(req.rays.length);
        return {
          kind: "raycast" as const,
          results: req.rays.map((r, i) => ({
            hit: true,
            distance: 5 + i,
            position: {
              landblockId: 0x880202ac,
              coords: r.to.coords,
              rotation: { w: 1, x: 0, y: 0, z: 0 },
            },
            normal: { x: 0, y: 0, z: 1 },
            entityGuid: null,
            uncovered: false,
          })),
        };
      }),
    };

    const hits = await raycastScreenshotPixels(fakeClient, cam, pixels, { maxDistance: 25 });
    expect(batchSizes).toEqual([SCREENSHOT_RAYCAST_BATCH_SIZE, 7]);
    expect(hits).toHaveLength(total);
    expect(hits[0]?.pixel).toEqual({ u: 0, v: 300 });
    expect(hits.at(-1)?.pixel).toEqual({ u: (total - 1) * 5, v: 300 });
    expect(hits[0]?.hit).toBe(true);
    expect(hits[0]?.position?.landblockId).toBe(0x880202ac);
  });

  it("fails loudly on invalid camera or pixel inputs", () => {
    const cam = makeSampleCamera();
    expect(() => unprojectPixelToRay(cam, { u: Number.NaN, v: 10 })).toThrow(/Invalid pixel/);
    expect(() => unprojectPixelToRay(cam, { u: 10, v: 10 }, 0)).toThrow(/Invalid maxDistance/);
    expect(() => unprojectPixelToRay({ ...cam, fovYDeg: 0 }, { u: 10, v: 10 })).toThrow(
      /Invalid camera\.fovYDeg/,
    );
    expect(() =>
      unprojectPixelToRay(
        { ...cam, right: undefined as unknown as LiveApiSchemas["Vector3"] },
        { u: 10, v: 10 },
      ),
    ).toThrow(/Invalid camera\.right/);
  });
});
