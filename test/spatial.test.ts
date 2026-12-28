import { describe, expect, it } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  distance2d,
  distance3d,
  formatEntityTag,
  formatHexId,
  formatOutdoorCoords,
  forwardUnit2d,
  isIndoorLandblock,
  isUnexpectedTeleportTransition,
  landblockBlock,
  landblockCell,
  parseUint32Id,
  resolveIndoorCellId,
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

  it("formats clickable h3d entity tags, 4-byte hex IDs, and outdoor coordinates", () => {
    expect(formatHexId(0x00070143)).toBe("0x00070143");
    expect(formatHexId(0x01ae0221)).toBe("0x01AE0221");
    expect(formatHexId(0x80000001)).toBe("0x80000001");
    expect(formatHexId(-1)).toBe("0xFFFFFFFF");

    expect(parseUint32Id("0x701F83F3")).toBe(0x701f83f3);
    expect(parseUint32Id("0x01ae0221")).toBe(0x01ae0221);
    expect(parseUint32Id("1881113587")).toBe(0x701f83f3);
    expect(parseUint32Id("not-an-id")).toBeNull();
    expect(parseUint32Id("-5")).toBeNull();
    expect(parseUint32Id("0x100000000")).toBeNull();

    expect(formatEntityTag("Tusker Guard", 0x50000007)).toBe("[Tusker Guard](0x50000007)");
    expect(formatEntityTag("Low Cell", 0x00070143)).toBe("[Low Cell](0x00070143)");
    expect(formatEntityTag("High [Bit]", 0x80000001)).toBe("[High Bit](0x80000001)");
    expect(formatEntityTag("None", 0)).toBe("None");

    expect(formatOutdoorCoords({ lat: 42.34, lon: 15.81 })).toBe("42.3N, 15.8E");
    expect(formatOutdoorCoords({ lat: -12.5, lon: -88.04 })).toBe("12.5S, 88.0W");
    // Truncates toward zero like AC radar labels instead of rounding up on >= 0.05.
    expect(formatOutdoorCoords({ lat: -61.8919, lon: 82.1655 })).toBe("61.8S, 82.1E");
    expect(formatOutdoorCoords({ lat: -61.95, lon: 82.15, label: "61.9S, 82.1E" })).toBe(
      "61.9S, 82.1E",
    );
  });

  it("extracts horizontal forward vectors from AC quaternions", () => {
    // Identity quaternion faces +Y (north).
    expect(forwardUnit2d({ w: 1, x: 0, y: 0, z: 0 })).toEqual({ x: 0, y: 1 });
    // +90 deg CCW around Z faces -X (west).
    const west = forwardUnit2d({ w: Math.SQRT1_2, x: 0, y: 0, z: Math.SQRT1_2 });
    expect(west.x).toBeCloseTo(-1, 5);
    expect(west.y).toBeCloseTo(0, 5);
    // -90 deg around Z faces +X (east).
    const east = forwardUnit2d({ w: Math.SQRT1_2, x: 0, y: 0, z: -Math.SQRT1_2 });
    expect(east.x).toBeCloseTo(1, 5);
    expect(east.y).toBeCloseTo(0, 5);
  });

  it("resolves containing indoor EnvCells across split sub-cells and stacked floors", () => {
    const makeCell = (
      cellId: number,
      origin: { x: number; y: number; z: number },
      floorPoint?: { x: number; y: number; z: number },
    ): LiveApiSchemas["CellTopologyView"] => ({
      cellId,
      origin,
      ...(floorPoint ? { floorPoint } : {}),
      seenOutside: false,
      visibleCells: [],
      portals: [],
    });

    const cells = [
      // Split sub-cells sharing (240, -20, 0)
      makeCell(0x880202bf, { x: 240, y: -20, z: 0 }, { x: 242.6, y: -20.8, z: 0 }),
      makeCell(0x880202c0, { x: 240, y: -20, z: 0 }, { x: 237.6, y: -17.4, z: 0 }),
      // Upper-air / second-story cell directly above (240, -20, 6)
      makeCell(0x8802032b, { x: 240, y: -20, z: 6 }, { x: 237.6, y: -17.4, z: 6 }),
      // Adjacent wide-room cell
      makeCell(0x880202ac, { x: 220, y: -20, z: 0 }, { x: 220, y: -20, z: 0 }),
    ];

    // Prefers sub-cell 0x880202C0 on ground floor rather than ceiling cell at z=6.
    expect(resolveIndoorCellId(cells, { x: 238.9, y: -16.5, z: 0.1 })).toBe(0x880202c0);
    // Resolves upper floor cell when query z=6.1.
    expect(resolveIndoorCellId(cells, { x: 238.9, y: -16.5, z: 6.1 })).toBe(0x8802032b);
    // Resolves adjacent room cleanly.
    expect(resolveIndoorCellId(cells, { x: 222.0, y: -19.5, z: 0.1 })).toBe(0x880202ac);
    // Falls back cleanly when cell list is empty.
    expect(resolveIndoorCellId([], { x: 0, y: 0, z: 0 }, 0x880202c0)).toBe(0x880202c0);
    expect(resolveIndoorCellId([], { x: 0, y: 0, z: 0 })).toBeNull();
  });

  it("allows adjacent indoor-outdoor building crossings without triggering unexpected teleport", () => {
    const rot = { w: 1, x: 0, y: 0, z: 0 };
    // Exiting Frest Greelving Mansion indoor cell in 0xB687 to adjacent outdoor block 0xB686.
    const indoorMansion = {
      landblockId: 0xb6870101,
      coords: { x: 10, y: 10, z: 80 },
      rotation: rot,
    };
    const outdoorAdjacent = {
      landblockId: 0xb686003f,
      coords: { x: 10, y: 188, z: 80 },
      rotation: rot,
    };
    expect(isUnexpectedTeleportTransition(indoorMansion, outdoorAdjacent)).toBe(false);
    expect(isUnexpectedTeleportTransition(outdoorAdjacent, indoorMansion)).toBe(false);

    // Jumping to a distant indoor dungeon block IS an unexpected teleport.
    const distantDungeon = { landblockId: 0x01640101, coords: { x: 0, y: 0, z: 0 }, rotation: rot };
    expect(isUnexpectedTeleportTransition(indoorMansion, distantDungeon)).toBe(true);
    // Jumping to a distant outdoor block from indoors IS an unexpected teleport.
    const distantOutdoor = {
      landblockId: 0xa9b40029,
      coords: { x: 10, y: 10, z: 90 },
      rotation: rot,
    };
    expect(isUnexpectedTeleportTransition(indoorMansion, distantOutdoor)).toBe(true);
  });
});
