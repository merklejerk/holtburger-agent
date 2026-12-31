import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  HIGH_BURDEN_WARNING_THRESHOLD,
  OVERBURDENED_THRESHOLD,
  PausedInterruptedError,
} from "../src/sdk/index.js";
import { PORTAL_RECALL_SPELL_IDS, type PortalTiesDocument } from "../src/sdk/portal-ties.js";
import {
  enforceTravelBurdenGuard,
  pickupWorldEntity,
  resolveIndoorCellDestination,
  resolveTravelEntityTarget,
  selectTownNetworkWingAnchors,
  tryCastPortalRecall,
} from "../src/tasks/travel.js";
import { makeEntity, makeSelfView, makeTaskContext, makeWorldPos } from "./helpers.js";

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

describe("resolveIndoorCellDestination", () => {
  it("rejects upper-air/ceiling cells with null floorPoint and suggests walkable neighbors", () => {
    const ceilingCell = {
      cellId: 0x0165013b,
      origin: { x: 10, y: 10, z: -6 },
      floorPoint: null,
      portals: [
        { otherCellId: 0x0165011f, walkable: true, traversal: "walk" },
        { otherCellId: 0x0165013c, walkable: true, traversal: "walk" },
        { otherCellId: 0x01650199, walkable: false, traversal: "none" },
      ],
    } as unknown as LiveApiSchemas["CellTopologyView"];
    const floorCell = {
      cellId: 0x0165011f,
      origin: { x: 10, y: 10, z: -12 },
      floorPoint: { x: 10, y: 10, z: -12 },
      portals: [],
    } as unknown as LiveApiSchemas["CellTopologyView"];
    const nonWalkableFloorCell = {
      cellId: 0x01650199,
      origin: { x: 20, y: 10, z: -12 },
      floorPoint: { x: 20, y: 10, z: -12 },
      portals: [],
    } as unknown as LiveApiSchemas["CellTopologyView"];
    const alsoCeiling = {
      cellId: 0x0165013c,
      origin: { x: 10, y: 20, z: -6 },
      floorPoint: null,
      portals: [],
    } as unknown as LiveApiSchemas["CellTopologyView"];

    const res = resolveIndoorCellDestination(ceilingCell, [
      ceilingCell,
      floorCell,
      nonWalkableFloorCell,
      alsoCeiling,
    ]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.walkableNeighbors).toEqual(["0x0165011F"]);
      expect(res.reason).toContain("floorPoint is null");
      expect(res.reason).toContain("0x0165011F");
    }

    const okRes = resolveIndoorCellDestination(floorCell, [ceilingCell, floorCell]);
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.position.landblockId).toBe(0x0165011f);
      expect(okRes.position.coords).toEqual({ x: 10, y: 10, z: -12 });
    }
  });

  it("suggests multi-hop/non-walkable portal floor cells and falls back to same-column floor cells", () => {
    const upperAir = {
      cellId: 0x027d015d,
      origin: { x: 20, y: 20, z: 12 },
      floorPoint: null,
      portals: [{ otherCellId: 0x027d015e, walkable: false, traversal: "none" }],
    } as unknown as LiveApiSchemas["CellTopologyView"];
    const midAir = {
      cellId: 0x027d015e,
      origin: { x: 20, y: 20, z: 6 },
      floorPoint: null,
      portals: [{ otherCellId: 0x027d010e, walkable: false, traversal: "drop" }],
    } as unknown as LiveApiSchemas["CellTopologyView"];
    const roomFloor = {
      cellId: 0x027d010e,
      origin: { x: 20, y: 20, z: 0 },
      floorPoint: { x: 20, y: 20, z: 0 },
      portals: [],
    } as unknown as LiveApiSchemas["CellTopologyView"];

    const bfsRes = resolveIndoorCellDestination(upperAir, [upperAir, midAir, roomFloor]);
    expect(bfsRes.ok).toBe(false);
    if (!bfsRes.ok) {
      expect(bfsRes.walkableNeighbors).toEqual([]);
      expect(bfsRes.nearbyFloorCells).toEqual(["0x027D010E"]);
      expect(bfsRes.reason).toContain("vertical/stacked portals: 0x027D010E");
    }

    const isolatedAir = {
      cellId: 0x027d015a,
      origin: { x: 20, y: 21, z: 12 },
      floorPoint: null,
      portals: [],
    } as unknown as LiveApiSchemas["CellTopologyView"];
    const colRes = resolveIndoorCellDestination(isolatedAir, [isolatedAir, roomFloor]);
    expect(colRes.ok).toBe(false);
    if (!colRes.ok) {
      expect(colRes.walkableNeighbors).toEqual([]);
      expect(colRes.nearbyFloorCells).toEqual(["0x027D010E"]);
      expect(colRes.reason).toContain("near origin: 0x027D010E");
    }
  });
});

describe("tryCastPortalRecall", () => {
  const ties: PortalTiesDocument = {
    version: 1,
    primary: {
      label: "Portal to Town Network",
      landblockId: "0x00070156",
      outdoorCoords: null,
      recordedAt: Date.parse("2026-12-29T22:00:00Z"),
      source: "spell",
    },
    secondary: null,
    lifestone: null,
    lastRecallablePortal: null,
  };

  it("aborts immediately on fizzle without sleeping 8 seconds", async () => {
    const startSelf = makeSelfView({
      combatMode: "magic",
      position: makeWorldPos(0xa9b4001e, 10, 10, 0),
    });
    const sleepSpy = vi.fn(async () => {});
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => startSelf),
        command: vi.fn(async () => ({
          accepted: true,
          settled: true,
          timedOut: false,
          outcome: {
            kind: "busy",
            operation: "cast-spell",
            succeeded: false,
            error: "Fizzled",
            timedOut: false,
          },
        })),
      },
    });
    ctx.sleep = sleepSpy;

    const res = await tryCastPortalRecall(
      ctx,
      startSelf,
      ties,
      "town network",
      new Set([PORTAL_RECALL_SPELL_IDS.primary]),
    );
    expect(res).toEqual({ recalled: false });
    expect(sleepSpy).not.toHaveBeenCalled();
  });

  it("returns recalled with target landblockId once in-world in a different landblock", async () => {
    const startSelf = makeSelfView({
      combatMode: "magic",
      position: makeWorldPos(0xa9b4001e, 10, 10, 0),
    });
    const arrivedSelf = makeSelfView({
      combatMode: "magic",
      position: makeWorldPos(0x00070156, 1, 2, 0),
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => arrivedSelf),
        command: vi.fn(async () => ({
          accepted: true,
          settled: true,
          timedOut: false,
          outcome: {
            kind: "busy",
            operation: "cast-spell",
            succeeded: true,
            error: null,
            timedOut: false,
          },
        })),
      },
    });

    const res = await tryCastPortalRecall(
      ctx,
      startSelf,
      ties,
      "town network",
      new Set([PORTAL_RECALL_SPELL_IDS.primary]),
    );
    expect(res).toMatchObject({
      recalled: true,
      label: "Portal to Town Network",
      landblockId: 0x00070156,
    });
  });
});

describe("pickupWorldEntity", () => {
  const book = { guid: 0x80000a67 };

  it("sends inventory pickup with null container and reports success", async () => {
    const command = vi.fn(async () => ({
      accepted: true,
      settled: true,
      timedOut: false,
      outcome: { kind: "inventory", settledBy: "updated" },
    }));
    const ctx = makeTaskContext({ client: { command } });

    const res = await pickupWorldEntity(ctx, book);
    expect(command).toHaveBeenCalledWith(
      { kind: "inventory", item: 0x80000a67, target: { kind: "pickup", container: null } },
      { until: "settled", timeoutMs: 6_000 },
      ctx.signal,
    );
    expect(res).toEqual({ picked: true });
  });

  it("reports server rejection, timeout, and command errors without swallowing them", async () => {
    const rejectedCtx = makeTaskContext({
      client: {
        command: vi.fn(async () => ({
          accepted: true,
          settled: true,
          timedOut: false,
          outcome: { kind: "inventory", settledBy: "rejected", error: "Too heavy" },
        })),
      },
    });
    expect(await pickupWorldEntity(rejectedCtx, book)).toEqual({
      picked: false,
      error: "Too heavy",
    });

    const timeoutCtx = makeTaskContext({
      client: {
        command: vi.fn(async () => ({
          accepted: true,
          settled: false,
          timedOut: true,
          outcome: null,
        })),
      },
    });
    expect(await pickupWorldEntity(timeoutCtx, book)).toEqual({
      picked: false,
      error: "timed out",
    });

    const errorCtx = makeTaskContext({
      client: {
        command: vi.fn(async () => {
          throw new Error("404 entity not found");
        }),
      },
    });
    expect(await pickupWorldEntity(errorCtx, book)).toEqual({
      picked: false,
      error: "404 entity not found",
    });
  });

  it("rethrows PausedInterruptedError so task loops can re-evaluate after resume", async () => {
    const pausedCtx = makeTaskContext({
      client: {
        command: vi.fn(async () => {
          throw new PausedInterruptedError(["user-command"]);
        }),
      },
    });
    await expect(pickupWorldEntity(pausedCtx, book)).rejects.toBeInstanceOf(PausedInterruptedError);
  });
});

describe("enforceTravelBurdenGuard", () => {
  it("proceeds silently below high-burden threshold", async () => {
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ burden: HIGH_BURDEN_WARNING_THRESHOLD - 0.05 })),
      },
    });
    const res = await enforceTravelBurdenGuard(ctx, { allowOverburdened: false, fleeMode: false });
    expect(res).toBeNull();
    expect(ctx.hud.toast).not.toHaveBeenCalled();
    expect(ctx.escalate).not.toHaveBeenCalled();
  });

  it("warns with a HUD toast at high burden without blocking travel", async () => {
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ burden: HIGH_BURDEN_WARNING_THRESHOLD })),
      },
    });
    const res = await enforceTravelBurdenGuard(ctx, { allowOverburdened: false, fleeMode: false });
    expect(res).toBeNull();
    expect(ctx.hud.toast).toHaveBeenCalledWith(expect.stringContaining("High burden:"), "warn");
    expect(ctx.escalate).not.toHaveBeenCalled();
  });

  it("refuses and escalates when overburdened unless --allow-overburdened or --flee is set", async () => {
    const blockedCtx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ burden: OVERBURDENED_THRESHOLD + 0.24 })),
      },
    });
    const blocked = await enforceTravelBurdenGuard(blockedCtx, {
      allowOverburdened: false,
      fleeMode: false,
    });
    expect(blocked).not.toBeNull();
    expect(blocked?.data).toMatchObject({ overburdened: true });
    expect(blockedCtx.hud.toast).toHaveBeenCalledWith(
      expect.stringContaining("OVERBURDENED:"),
      "error",
    );
    expect(blockedCtx.escalate).toHaveBeenCalledOnce();

    const allowedCtx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ burden: OVERBURDENED_THRESHOLD + 0.24 })),
      },
    });
    expect(
      await enforceTravelBurdenGuard(allowedCtx, { allowOverburdened: true, fleeMode: false }),
    ).toBeNull();
    expect(allowedCtx.hud.toast).toHaveBeenCalledWith(
      expect.stringContaining("OVERBURDENED:"),
      "warn",
    );
    expect(allowedCtx.escalate).not.toHaveBeenCalled();

    const fleeCtx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ burden: OVERBURDENED_THRESHOLD + 0.24 })),
      },
    });
    expect(
      await enforceTravelBurdenGuard(fleeCtx, { allowOverburdened: false, fleeMode: true }),
    ).toBeNull();
    expect(fleeCtx.hud.toast).toHaveBeenCalledWith(
      expect.stringContaining("OVERBURDENED:"),
      "warn",
    );
    expect(fleeCtx.escalate).not.toHaveBeenCalled();
  });
});
