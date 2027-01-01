import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  HIGH_BURDEN_WARNING_THRESHOLD,
  LiveApiError,
  OVERBURDENED_THRESHOLD,
  PausedInterruptedError,
} from "../src/sdk/index.js";
import { PORTAL_RECALL_SPELL_IDS, type PortalTiesDocument } from "../src/sdk/portal-ties.js";
import travelTask, {
  enforceTravelBurdenGuard,
  evaluateOutdoorLongRunGate,
  loadIndoorCellTopology,
  OUTDOOR_ESTIMATED_RUN_SPEED_MPS,
  OUTDOOR_METERS_PER_CLICK,
  parseWatchPolicy,
  pickupWorldEntity,
  resolveIndoorCellDestination,
  resolveTravelEntityTarget,
  selectTownNetworkWingAnchors,
  tryCastPortalRecall,
} from "../src/tasks/travel.js";
import {
  makeContainer,
  makeEntity,
  makeInventoryItem,
  makeSelfView,
  makeTaskContext,
  makeWorldPos,
} from "./helpers.js";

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

  it("avoids known portal cells when picking cardinal Town Network wing anchors", () => {
    const mkCell = (cellId: number, x: number, y: number, neighbors: number[]) =>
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
      mkCell(0x00070100, 0, 0, [0x00070110, 0x00070111]),
      mkCell(0x00070110, 0, -40, [0x00070100, 0x00070111]),
      mkCell(0x00070111, 0, -50, [0x00070110]), // Extreme cell hosting a portal pad
    ];
    const anchors = selectTownNetworkWingAnchors(
      cells,
      makeWorldPos(0x00070100, 0, 0, 0),
      new Set([0x00070111]),
    );
    expect(anchors.map((a) => a.landblockId)).not.toContain(0x00070111);
    expect(anchors.map((a) => a.landblockId)).toContain(0x00070110);
  });

  it("stops immediately without a bogus second escalation when Town Network sweep hits unexpected-teleport", async () => {
    const mkCell = (cellId: number, x: number, y: number, neighbors: number[]) =>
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
      mkCell(0x00070133, 0, 0, [0x0007013c]),
      mkCell(0x0007013c, 0, -40, [0x00070133]),
    ];
    let pos = makeWorldPos(0x00070133, 0, 0, 0);
    let outdoorCoords: LiveApiSchemas["OutdoorCoordsView"] | null = null;
    let corrId = 0;

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: pos, outdoorCoords })),
        getWorldCells: vi.fn(async () => ({ cells })),
        getEntities: vi.fn(async () => []),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer") {
            corrId += 1;
            return { accepted: true, correlationId: corrId, latestEventSeq: 1 };
          }
          return { accepted: true, latestEventSeq: 1 };
        }),
        getEvents: vi.fn(async () => {
          // Simulate unexpectedly teleporting out to Westwatch Outpost during the wing sweep.
          pos = makeWorldPos(0x23da002c, 10, 10, 0);
          outdoorCoords = { lat: 72.7, lon: -73.4, alt: 0, label: "72.7N, 73.4W" };
          return {
            events: [
              {
                seq: 2,
                event: {
                  kind: "navigation-finished",
                  finished: { correlationId: corrId, outcome: "teleported" },
                },
              },
            ],
            nextSeq: 2,
            droppedBefore: null,
          };
        }),
      },
    });

    const result = await travelTask.run(ctx, { to: "Plateau Village" });
    expect(result.summary).toContain("unexpected teleport");
    expect(result.summary).not.toContain("No portal matching");
    expect(ctx.escalate).toHaveBeenCalledTimes(1);
    const escalateCall = vi.mocked(ctx.escalate).mock.calls[0];
    expect(escalateCall?.[0]).toContain("unexpected-teleport");
    expect(escalateCall?.[0]).not.toContain("Searched Town Network wings");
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

  it("routes pickup to a free side pack when Pack0 is full", async () => {
    const selfGuid = 0x5006d71c;
    const sackGuid = 0x816eda93;
    const command = vi.fn(async () => ({
      accepted: true,
      settled: true,
      timedOut: false,
      outcome: { kind: "inventory", settledBy: "updated" },
    }));
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ guid: selfGuid })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [
            makeContainer({
              guid: selfGuid,
              name: "Player",
              itemCapacity: 2,
              packCapacity: 7,
              usedPackSlots: 1,
              items: [
                makeInventoryItem({
                  guid: 1,
                  name: "Staff",
                  category: "weapon",
                  container: selfGuid,
                  useCapability: "unavailable",
                }),
                makeInventoryItem({
                  guid: 2,
                  name: "Wand",
                  category: "weapon",
                  container: selfGuid,
                  useCapability: "unavailable",
                }),
              ],
            }),
            makeContainer({ guid: sackGuid, name: "Sack", itemCapacity: 24 }),
          ],
        })),
        command,
      },
    });

    const res = await pickupWorldEntity(ctx, book);
    expect(command).toHaveBeenCalledWith(
      { kind: "inventory", item: 0x80000a67, target: { kind: "pickup", container: sackGuid } },
      { until: "settled", timeoutMs: 6_000 },
      ctx.signal,
    );
    expect(res).toEqual({ picked: true, container: sackGuid });
  });

  it("retries once into a free side pack on bare 'Inventory save failed' and flags inventoryFull when all bags are full", async () => {
    const selfGuid = 0x5006d71c;
    const sackGuid = 0x816eda93;
    const targets: Array<number | null> = [];
    const retryCtx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ guid: selfGuid })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [
            makeContainer({
              guid: selfGuid,
              name: "Player",
              itemCapacity: 2,
              packCapacity: 7,
              usedPackSlots: 1,
            }),
            makeContainer({ guid: sackGuid, name: "Sack", itemCapacity: 24 }),
          ],
        })),
        command: vi.fn(async (cmd: { target?: { container?: number | null } }) => {
          const c = cmd.target?.container ?? null;
          targets.push(c);
          return c === null
            ? {
                accepted: true,
                settled: true,
                timedOut: false,
                outcome: {
                  kind: "inventory",
                  settledBy: "rejected",
                  error: "Inventory save failed for 0x81A08730",
                },
              }
            : {
                accepted: true,
                settled: true,
                timedOut: false,
                outcome: { kind: "inventory", settledBy: "updated" },
              };
        }),
      },
    });

    const excluded = new Set<number>();
    expect(await pickupWorldEntity(retryCtx, book, { excludedContainers: excluded })).toEqual({
      picked: true,
      container: sackGuid,
    });
    expect(excluded.has(selfGuid)).toBe(true);
    expect(await pickupWorldEntity(retryCtx, book, { excludedContainers: excluded })).toEqual({
      picked: true,
      container: sackGuid,
    });
    expect(targets).toEqual([null, sackGuid, sackGuid]);

    const fullCtx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ guid: selfGuid })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [
            makeContainer({
              guid: selfGuid,
              name: "Player",
              itemCapacity: 1,
              packCapacity: 7,
              items: [
                makeInventoryItem({
                  guid: 1,
                  name: "Staff",
                  category: "weapon",
                  container: selfGuid,
                  useCapability: "unavailable",
                }),
              ],
            }),
          ],
        })),
        command: vi.fn(async () => ({
          accepted: true,
          settled: true,
          timedOut: false,
          outcome: {
            kind: "inventory",
            settledBy: "rejected",
            error: "Inventory save failed for 0x81A08730",
          },
        })),
      },
    });

    expect(await pickupWorldEntity(fullCtx, book)).toEqual({
      picked: false,
      error: "No open inventory slots",
      inventoryFull: true,
    });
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

describe("travel loadIndoorCellTopology", () => {
  it("escalates cleanly with current landblock when requested landblock is not resident in collision scene", async () => {
    const ctx = makeTaskContext({
      client: {
        getWorldCells: vi.fn(async () => {
          throw new LiveApiError(
            404,
            "not_found",
            "landblock 2315452415 is not currently resident in the collision scene",
          );
        }),
        getSelf: vi.fn(async () => makeSelfView({ position: makeWorldPos(0x01e30349, 10, 0, 0) })),
      },
    });

    const topo = await loadIndoorCellTopology(ctx, 0x8a02ffff, 0x8a0201dd);
    expect(topo).toBeNull();
    expect(ctx.escalate).toHaveBeenCalledWith(
      expect.stringContaining(
        "Landblock 0x8A02FFFF is not currently loaded (currently in 0x01E30000)",
      ),
    );
    expect(ctx.escalate).toHaveBeenCalledWith(expect.stringContaining("0x8A0201DD"));
  });

  it("rethrows unrelated errors instead of swallowing them", async () => {
    const ctx = makeTaskContext({
      client: {
        getWorldCells: vi.fn(async () => {
          throw new LiveApiError(500, "internal", "boom");
        }),
      },
    });
    await expect(loadIndoorCellTopology(ctx, 0x8a02ffff, 0x8a0201dd)).rejects.toThrow("boom");
    expect(ctx.escalate).not.toHaveBeenCalled();
  });
});

describe("travel parseWatchPolicy", () => {
  it("honors both --on-spot stop and --no-enter for --seek-portal", () => {
    expect(parseWatchPolicy({ "seek-portal": "Surface" })).toEqual({
      kind: "seek-portal",
      query: "Surface",
      enter: true,
    });
    expect(parseWatchPolicy({ "seek-portal": "Surface", "on-spot": "stop" })).toEqual({
      kind: "seek-portal",
      query: "Surface",
      enter: false,
    });
    expect(parseWatchPolicy({ "seek-portal": "Surface", "no-enter": true })).toEqual({
      kind: "seek-portal",
      query: "Surface",
      enter: false,
    });
  });
});

describe("travel evaluateOutdoorLongRunGate", () => {
  it("blocks outdoor runs exceeding OUTDOOR_LONG_RUN_MAX_METERS with clicks, km, and ETA", () => {
    // Same landblock row, 15 landblocks east = 15 * 192m = 2,880m (> 2,400m).
    const from = makeWorldPos(0x80800001, 0, 0, 0);
    const to = makeWorldPos(0x8f800001, 0, 0, 0);
    const res = evaluateOutdoorLongRunGate(from, to);
    expect(res.blocked).toBe(true);
    if (!res.blocked) return;
    expect(res.distanceM).toBe(2_880);
    expect(res.clicks).toBe(Number((2_880 / OUTDOOR_METERS_PER_CLICK).toFixed(1)));
    expect(res.km).toBe(2.88);
    expect(res.etaSec).toBe(Math.round(2_880 / OUTDOOR_ESTIMATED_RUN_SPEED_MPS));
    expect(res.warning).toContain("12 clicks");
    expect(res.warning).toContain("2.88 km");
    expect(res.warning).toContain("--allow-long-run");
  });

  it("allows short outdoor runs, indoor destinations, and --allow-long-run overrides", () => {
    const from = makeWorldPos(0x80800001, 0, 0, 0);
    const near = makeWorldPos(0x8a800001, 0, 0, 0); // 10 * 192m = 1,920m <= 2,400m
    const far = makeWorldPos(0x8f800001, 0, 0, 0);
    const indoor = makeWorldPos(0x8f800101, 0, 0, 0);

    expect(evaluateOutdoorLongRunGate(from, near)).toEqual({ blocked: false });
    expect(evaluateOutdoorLongRunGate(from, indoor)).toEqual({ blocked: false });
    expect(evaluateOutdoorLongRunGate(indoor, far)).toEqual({ blocked: false });
    expect(evaluateOutdoorLongRunGate(from, far, { allowLongRun: true })).toEqual({
      blocked: false,
    });
  });
});

describe("travel --to coordinate misuse guard", () => {
  it("rejects outdoor coordinates passed to --to with a --coords hint", async () => {
    const escalate = vi.fn();
    const ctx = makeTaskContext({
      escalate,
      client: {
        getSelf: vi.fn(async () => makeSelfView()),
      },
    });
    const res = await travelTask.run(ctx, { to: "5.9N, 69.0W", combat: "clear" });
    expect(res.summary).toContain("--coords");
    expect(escalate).toHaveBeenCalledWith(expect.stringContaining('Use --coords "5.9N, 69.0W"'));
  });
});
