import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { resolveTravelEntityTarget, selectTownNetworkWingAnchors } from "../src/tasks/travel.js";
import { makeEntity, makeTaskContext } from "./helpers.js";

describe("travel resolveTravelEntityTarget", () => {
  it("resolves numeric GUIDs directly via getEntityDetail without crowded-town truncation", async () => {
    const chest = makeEntity({ guid: 1880522762, name: "Chest", distanceToSelf: 45 });
    const getEntityDetail = vi.fn(async () => chest);
    const getEntities = vi.fn(async () => []);
    const ctx = makeTaskContext({ client: { getEntityDetail, getEntities } });

    const res = await resolveTravelEntityTarget(ctx, "1880522762");
    expect(res).toEqual({ ok: true, entity: chest });
    expect(getEntityDetail).toHaveBeenCalledWith(1880522762, undefined, ctx.signal);
    expect(getEntities).not.toHaveBeenCalled();
  });

  it("distinguishes contained/equipped GUIDs from out-of-PVS GUIDs", async () => {
    const key = makeEntity({ guid: 0x8133e003, name: "Key from Aleval", container: 12345 });
    const ctxContained = makeTaskContext({
      client: { getEntityDetail: vi.fn(async () => key) },
    });
    const contained = await resolveTravelEntityTarget(ctxContained, "0x8133E003");
    expect(contained.ok).toBe(false);
    if (!contained.ok) {
      expect(contained.reason).toContain("inventory or equipped");
    }

    const ctxMissing = makeTaskContext({
      client: {
        getEntityDetail: vi.fn(async () => {
          throw new Error("404");
        }),
        getEntities: vi.fn(async () => []),
      },
    });
    const missing = await resolveTravelEntityTarget(ctxMissing, "2160836220");
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.reason).toContain("not currently in PVS");
    }
  });

  it("uses server-side name filtering for string entity queries", async () => {
    const npc = makeEntity({ guid: 0x81001234, name: "Geomancer Asenala", distanceToSelf: 85 });
    const getEntities = vi.fn(async () => [npc]);
    const ctx = makeTaskContext({ client: { getEntities } });

    const res = await resolveTravelEntityTarget(ctx, "Asenala");
    expect(res).toEqual({ ok: true, entity: npc });
    expect(getEntities).toHaveBeenCalledWith(
      { name: "Asenala", limit: 50, worldOnly: true },
      ctx.signal,
    );
  });
});

describe("selectTownNetworkWingAnchors", () => {
  it("selects 4 reachable cardinal wing tips, skips disconnected cells, and defers arrival wing to last", () => {
    const mkCell = (
      cellId: number,
      x: number,
      y: number,
      neighbors: number[],
    ): LiveApiSchemas["CellTopologyView"] =>
      ({
        cellId,
        origin: { x, y, z: 0 },
        floorPoint: { x, y, z: 0 },
        portals: neighbors.map((otherCellId) => ({
          otherCellId,
          traversal: "walk",
          walkable: true,
        })),
      }) as unknown as LiveApiSchemas["CellTopologyView"];

    const cells = [
      mkCell(0x00070156, 0, 50, [0x00070100]), // North (Aluvian) - arrival wing
      mkCell(0x00070100, 0, 0, [0x00070156, 0x00070110, 0x00070120, 0x00070130]), // Hub
      mkCell(0x00070110, 0, -50, [0x00070100]), // South (Annex / Sanamar)
      mkCell(0x00070120, 50, 0, [0x00070100]), // East (Sho)
      mkCell(0x00070130, -50, 0, [0x00070100]), // West (Gharu'ndim)
      mkCell(0x000701ff, 0, 200, []), // Disconnected extreme cell must be excluded
    ];
    const fromNorth = {
      landblockId: 0x00070156,
      coords: { x: 0, y: 48, z: 0 },
      rotation: { w: 1, x: 0, y: 0, z: 0 },
    };

    const anchors = selectTownNetworkWingAnchors(cells, fromNorth);
    expect(anchors).toHaveLength(4);
    expect(anchors.map((a) => a.landblockId)).not.toContain(0x000701ff);
    // Arrival wing (North) is deferred to the end so unexplored wings are swept first.
    expect(anchors[anchors.length - 1]?.landblockId).toBe(0x00070156);
    expect(anchors.map((a) => a.landblockId)).toContain(0x00070110);
  });
});
