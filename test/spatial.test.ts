import { describe, expect, it } from "vitest";
import {
  distance2d,
  distance3d,
  formatEntityTag,
  formatOutdoorCoords,
  isIndoorLandblock,
  landblockBlock,
  landblockCell,
  toUint32,
  worldDistance,
} from "../src/sdk/spatial.js";

describe("spatial helpers", () => {
  it("handles high-bit unsigned u32 landblock IDs without sign corruption", () => {
    const highIndoor = 0xc7210104;
    expect(toUint32(highIndoor)).toBe(3_340_828_932);
    expect(landblockBlock(highIndoor)).toBe(0xc7210000);
    expect(landblockCell(highIndoor)).toBe(0x0104);
    expect(isIndoorLandblock(highIndoor)).toBe(true);

    const highOutdoor = 0xc7210012;
    expect(landblockBlock(highOutdoor)).toBe(0xc7210000);
    expect(landblockCell(highOutdoor)).toBe(0x0012);
    expect(isIndoorLandblock(highOutdoor)).toBe(false);
  });

  it("computes 2D, 3D, and cross-landblock outdoor distances accurately", () => {
    expect(distance2d({ x: 0, y: 0, z: 10 }, { x: 3, y: 4, z: 99 })).toBeCloseTo(5);
    expect(distance3d({ x: 0, y: 0, z: 0 }, { x: 2, y: 3, z: 6 })).toBeCloseTo(7);

    const rot = { w: 1, x: 0, y: 0, z: 0 };
    const posA = { landblockId: 0x80800001, coords: { x: 10, y: 20, z: 0 }, rotation: rot };
    const posB = { landblockId: 0x81800001, coords: { x: 10, y: 20, z: 0 }, rotation: rot };
    expect(worldDistance(posA, posB)).toBeCloseTo(192);

    const indoorA = { landblockId: 0x02910101, coords: { x: 0, y: 0, z: 0 }, rotation: rot };
    const indoorB = { landblockId: 0x02920101, coords: { x: 0, y: 0, z: 0 }, rotation: rot };
    expect(worldDistance(indoorA, indoorB)).toBeNull();
  });

  it("formats clickable h3d entity tags and outdoor coordinates", () => {
    expect(formatEntityTag("Tusker Guard", 0x50000007)).toBe("[Tusker Guard](0x50000007)");
    expect(formatEntityTag("High [Bit]", 0x80000001)).toBe("[High Bit](0x80000001)");
    expect(formatEntityTag("None", 0)).toBe("None");

    expect(formatOutdoorCoords({ lat: 42.34, lon: 15.81 })).toBe("42.3N, 15.8E");
    expect(formatOutdoorCoords({ lat: -12.5, lon: -88.04 })).toBe("12.5S, 88.0W");
  });
});
