import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HudController } from "../src/daemon/hud.js";
import { InboxQueue } from "../src/daemon/inbox.js";
import { createDaemonServer } from "../src/daemon/server.js";
import { TaskSupervisor } from "../src/daemon/supervisor.js";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { LiveApiClient } from "../src/sdk/client.js";
import {
  buildMetricRulerMarkers,
  HUD_MARKER_CAPACITY,
  HUD_MARKER_CHUNK_SIZE,
  HUD_MARKER_ENTITY_LABEL_MAX_CHARS,
  INDOOR_POLYLINE_MAX_STEP_M,
  type OverlayMarkerInput,
  RULER_COLORS,
  resolveOverlayMarkers,
  sanitizeHudMarkerLabel,
  upsertWorldMarkers,
} from "../src/sdk/hud-overlay.js";

function makeCell(
  cellId: number,
  origin: { x: number; y: number; z: number },
  floorPoint = origin,
): LiveApiSchemas["CellTopologyView"] {
  return {
    cellId,
    origin,
    floorPoint,
    seenOutside: false,
    visibleCells: [],
    portals: [],
  };
}

describe("HUD overlay helpers", () => {
  it("resolves ergonomic overlay markers with per-point indoor EnvCell IDs and auto-subdivides long indoor polylines", () => {
    const cells = [
      makeCell(0x880202c0, { x: 240, y: -20, z: 0 }, { x: 237.6, y: -17.4, z: 0 }),
      makeCell(0x880202b3, { x: 230, y: -20, z: 0 }, { x: 230, y: -17.4, z: 0 }),
      makeCell(0x880202ac, { x: 220, y: -20, z: 0 }, { x: 220, y: -20, z: 0 }),
    ];

    const resolved = resolveOverlayMarkers(
      [
        {
          id: "path-1",
          shape: "polyline",
          points: [
            { x: 239.0, y: -16.5, z: 0.14 },
            { x: 221.0, y: -19.5, z: 0.14 },
          ],
        },
        {
          id: "tile-0",
          shape: "ring",
          position: { x: 239.0, y: -16.5, z: 0.08 },
          spin: true,
        },
      ],
      {
        namespace: "roost",
        fallbackLandblockId: 0x880202c0,
        cells,
      },
    );

    expect(resolved).toHaveLength(2);
    const poly = resolved[0];
    expect(poly?.namespace).toBe("roost");
    expect(poly?.ttlMs).toBeNull();
    if (poly?.geometry.shape !== "polyline") throw new Error("expected polyline");
    // 18.2m indoor segment subdivides at <= INDOOR_POLYLINE_MAX_STEP_M so intermediate EnvCell 0x880202B3 stays resident.
    expect(poly.geometry.points.length).toBeGreaterThanOrEqual(
      Math.ceil(18 / INDOOR_POLYLINE_MAX_STEP_M) + 1,
    );
    expect(poly.geometry.points[0]?.landblockId).toBe(0x880202c0);
    expect(poly.geometry.points.some((p) => p.landblockId === 0x880202b3)).toBe(true);
    expect(poly.geometry.points.at(-1)?.landblockId).toBe(0x880202ac);

    const ring = resolved[1];
    if (ring?.geometry.shape !== "ring") throw new Error("expected ring");
    expect(ring.geometry.position.landblockId).toBe(0x880202c0);
    expect(ring.geometry.spin).toBe(true);
    expect(ring.geometry.depthTest).toBe(true);
  });

  it("builds crossbar metric ruler with wall-aware axis direction and respects capacity", () => {
    const cells = [
      makeCell(0x880202c0, { x: 240, y: -20, z: 0 }),
      makeCell(0x880202c5, { x: 240, y: -30, z: 0 }),
      makeCell(0x880202b3, { x: 230, y: -20, z: 0 }),
    ];
    // Facing -X (west): w = cos(45deg), z = sin(45deg) -> forward (-1, 0), wall to +Y, open cells to -Y.
    const built = buildMetricRulerMarkers({
      origin: { x: 239.0, y: -16.5, z: 0 },
      landblockId: 0x880202c0,
      rotation: { w: Math.SQRT1_2, x: 0, y: 0, z: Math.SQRT1_2 },
      cells,
      axes: "xy",
      length: 10,
      step: 1,
      majorStep: 5,
      superMajorStep: 10,
    });

    expect(built.mode).toBe("ruler");
    expect(built.xDir).toBe(-1);
    expect(built.yDir).toBe(-1);
    expect(built.truncated).toBe(false);
    // 1 origin + 2 spines + 20 crossbar ticks
    expect(built.markers).toHaveLength(23);

    const tick5 = built.markers.find((m) => m.id === "tick-x-5");
    const tick10 = built.markers.find((m) => m.id === "tick-x-10");
    expect(tick5?.color).toEqual(RULER_COLORS.major);
    expect(tick10?.color).toEqual(RULER_COLORS.superMajor);
    if (tick10?.geometry.shape !== "polyline") throw new Error("expected crossbar polyline");
    expect(tick10.geometry.points).toHaveLength(2);
    const [p0, p1] = tick10.geometry.points;
    if (!p0 || !p1) throw new Error("expected 2 crossbar endpoints");
    expect(p0.coords.x).toBeCloseTo(229.0, 3);
    expect(p1.coords.x).toBeCloseTo(229.0, 3);
    expect(p1.coords.y - p0.coords.y).toBeGreaterThan(1.5);

    // Oversized ruler truncates cleanly at HUD_MARKER_CAPACITY instead of overflowing.
    const huge = buildMetricRulerMarkers({
      origin: { x: 0, y: 0, z: 0 },
      landblockId: 0x880202c0,
      axes: "xy",
      length: 100,
      step: 1,
    });
    expect(huge.truncated).toBe(true);
    expect(huge.markers).toHaveLength(HUD_MARKER_CAPACITY);
  });

  it("builds a world-integer-snapped 2D floor grid and preserves coarse lines when truncated", () => {
    const grid = buildMetricRulerMarkers({
      origin: { x: 239.2, y: -16.3, z: 0 },
      landblockId: 0x880202c0,
      mode: "grid",
      axes: "xy",
      xDir: -1,
      yDir: -1,
      length: 10,
      step: 1,
      majorStep: 5,
      superMajorStep: 10,
    });

    expect(grid.mode).toBe("grid");
    expect(grid.truncated).toBe(false);
    const x230 = grid.markers.find((m) => m.id === "grid-x-230");
    const y20 = grid.markers.find((m) => m.id === "grid-y--20");
    const y25 = grid.markers.find((m) => m.id === "grid-y--25");
    expect(x230?.color).toEqual(RULER_COLORS.superMajor);
    expect(y20?.color).toEqual(RULER_COLORS.superMajor);
    expect(y25?.color).toEqual(RULER_COLORS.major);

    // Oversized grid truncates at HUD_MARKER_CAPACITY while keeping 10m super-major lines first.
    const hugeGrid = buildMetricRulerMarkers({
      origin: { x: 0, y: 0, z: 0 },
      landblockId: 0x880202c0,
      mode: "grid",
      axes: "xy",
      length: 100,
      step: 1,
    });
    expect(hugeGrid.truncated).toBe(true);
    expect(hugeGrid.markers).toHaveLength(HUD_MARKER_CAPACITY);
    expect(hugeGrid.markers.some((m) => m.id === "grid-x-100")).toBe(true);
    expect(hugeGrid.markers.some((m) => m.id === "grid-y-100")).toBe(true);
  });

  it("chunks bulk upserts and reports residency status", async () => {
    const batches: number[] = [];
    const total = HUD_MARKER_CHUNK_SIZE + 5;
    const markers = Array.from({ length: total }, (_, idx) => ({
      id: `m-${idx}`,
      namespace: "test",
      color: [0, 1, 0, 1],
      ttlMs: null,
      geometry: {
        shape: "ring" as const,
        position: { landblockId: 0x880202c0, coords: { x: idx, y: 0, z: 0 } },
        radius: 0.5,
        spin: false,
        depthTest: true,
      },
    }));

    const fakeClient = {
      hudUpsertMarkers: vi.fn(async (batch: LiveApiSchemas["HudMarkerSpec"][]) => {
        batches.push(batch.length);
        return {
          accepted: true,
          correlationId: null,
          settled: true,
          timedOut: false,
          latestEventSeq: 1,
        };
      }),
      getHudMarkers: vi.fn(async () => ({
        capacity: HUD_MARKER_CAPACITY,
        markers: markers.map((m, i) => ({
          id: m.id,
          namespace: m.namespace,
          color: m.color,
          geometry: m.geometry,
          renderScopes: ["0x880202C0"],
          resident: i !== 0,
        })),
      })),
    };

    const res = await upsertWorldMarkers(fakeClient, markers);
    expect(batches).toEqual([HUD_MARKER_CHUNK_SIZE, 5]);
    expect(res.upserted).toBe(total);
    expect(res.chunks).toBe(2);
    expect(res.activeCount).toBe(total);
    expect(res.nonResidentCount).toBe(1);
    expect(res.overCapacity).toBe(false);
  });
});

describe("HudController sticky markers", () => {
  it("re-applies cached indoor overlays on same-landblock teleport and evicts on dungeon exit", async () => {
    const upserted: LiveApiSchemas["HudMarkerSpec"][][] = [];
    const cleared: Array<string | null> = [];
    const fakeClient = {
      hudUpsertMarkers: vi.fn(async (batch: LiveApiSchemas["HudMarkerSpec"][]) => {
        upserted.push(batch);
        return {
          accepted: true,
          correlationId: null,
          settled: true,
          timedOut: false,
          latestEventSeq: 1,
        };
      }),
      hudClearMarkers: vi.fn(async (ns?: string | null) => {
        cleared.push(ns ?? null);
        return {
          accepted: true,
          correlationId: null,
          settled: true,
          timedOut: false,
          latestEventSeq: 1,
        };
      }),
      getHudMarkers: vi.fn(),
    } as unknown as LiveApiClient;

    const hud = new HudController(fakeClient);
    hud.setCapabilities(["h3d.hud"]);

    const sampleMarkers: LiveApiSchemas["HudMarkerSpec"][] = [
      {
        id: "seg-1",
        namespace: "roost-puzzle",
        color: [0, 1, 0, 1],
        ttlMs: null,
        geometry: {
          shape: "ring",
          position: { landblockId: 0x880202c0, coords: { x: 239, y: -16.5, z: 0.08 } },
          radius: 0.6,
          spin: false,
          depthTest: true,
        },
      },
    ];

    hud.setStickyMarkers("roost-puzzle", sampleMarkers, 0x880202c0);
    expect(hud.getStickyMarkerSummary()).toEqual([
      { namespace: "roost-puzzle", count: 1, landblockPrefix: "0x88020000" },
    ]);

    // Same dungeon landblock (teleported back to start cell 0x880202CD) -> re-applied!
    const sameDungeon = await hud.syncStickyMarkersForLocation(0x880202cd);
    expect(sameDungeon).toEqual({ reappliedNamespaces: ["roost-puzzle"], evictedNamespaces: [] });
    expect(upserted).toHaveLength(1);
    expect(upserted[0]?.[0]?.namespace).toBe("roost-puzzle");

    // Transient null location (e.g. refreshSelf failed) preserves indoor sticky overlays instead of evicting.
    const transientNull = await hud.syncStickyMarkersForLocation(null);
    expect(transientNull).toEqual({ reappliedNamespaces: ["roost-puzzle"], evictedNamespaces: [] });
    expect(hud.hasStickyMarkers()).toBe(true);

    // Different dungeon landblock -> auto-evicted!
    const leftDungeon = await hud.syncStickyMarkersForLocation(0x019a0101);
    expect(leftDungeon).toEqual({ reappliedNamespaces: [], evictedNamespaces: ["roost-puzzle"] });
    expect(hud.hasStickyMarkers()).toBe(false);

    // Explicit clearMarkers clears sticky cache too.
    hud.setStickyMarkers("another", sampleMarkers, 0x019a0101);
    await hud.clearMarkers("another");
    expect(hud.hasStickyMarkers()).toBe(false);
    expect(cleared).toEqual(["another"]);
  });

  it("fails loudly on malformed overlay inputs and invalid ruler options", () => {
    const ctx = { namespace: "roost", fallbackLandblockId: 0x880202c0 };

    expect(() =>
      resolveOverlayMarkers([{ id: "", shape: "ring", position: { x: 0, y: 0, z: 0 } }], ctx),
    ).toThrow(/non-empty string 'id'/);

    expect(() =>
      resolveOverlayMarkers(
        [{ id: "bad-shape", shape: "cube" } as unknown as OverlayMarkerInput],
        ctx,
      ),
    ).toThrow(/unsupported shape/);

    expect(() =>
      resolveOverlayMarkers(
        [{ id: "short-poly", shape: "polyline", points: [{ x: 0, y: 0, z: 0 }] }],
        ctx,
      ),
    ).toThrow(/at least 2 points/);

    expect(() =>
      resolveOverlayMarkers(
        [
          {
            id: "poly-radius",
            shape: "polyline",
            points: [
              { x: 0, y: 0, z: 0 },
              { x: 1, y: 0, z: 0 },
            ],
            radius: 0.1,
          } as unknown as OverlayMarkerInput,
        ],
        ctx,
      ),
    ).toThrow(/use 'lineWidth' instead/);

    expect(() =>
      resolveOverlayMarkers(
        [{ id: "bad-color", shape: "ring", color: [1, 0, 0], position: { x: 0, y: 0, z: 0 } }],
        ctx,
      ),
    ).toThrow(/4-element RGBA/);

    expect(() =>
      buildMetricRulerMarkers({
        origin: { x: 0, y: 0, z: 0 },
        landblockId: 0x880202c0,
        length: 0,
      }),
    ).toThrow(/positive finite/);

    // Explicit forceNamespace overrides per-item namespace (including raw HudMarkerSpec with null namespace).
    const forced = resolveOverlayMarkers(
      [
        {
          id: "raw-1",
          namespace: null,
          color: [1, 1, 1, 1],
          ttlMs: null,
          geometry: {
            shape: "ring",
            position: { landblockId: 0x880202c0, coords: { x: 1, y: 2, z: 0 } },
            radius: 0.5,
            spin: false,
            depthTest: true,
          },
        },
      ],
      { namespace: "roost", forceNamespace: true, fallbackLandblockId: 0x880202c0 },
    );
    expect(forced[0]?.namespace).toBe("roost");
  });
});

describe("daemon sticky-markers HTTP seam", () => {
  const servers: http.Server[] = [];

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  });

  it("registers sticky markers via POST /daemon/hud/sticky-markers and clears cache on proxied hud-clear-markers", async () => {
    const activeMarkers: LiveApiSchemas["HudMarkerSpec"][] = [];
    const mockH3d = http.createServer(async (req, res) => {
      if (req.url === "/v1/hud/markers" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            capacity: HUD_MARKER_CAPACITY,
            markers: activeMarkers.map((m) => ({
              ...m,
              renderScopes: ["0x880202C0"],
              resident: true,
            })),
          }),
        );
        return;
      }
      if (req.url === "/v1/command" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          command: {
            kind: string;
            markers?: LiveApiSchemas["HudMarkerSpec"][];
            namespace?: string | null;
          };
        };
        if (body.command.kind === "hud-upsert-markers" && body.command.markers) {
          activeMarkers.push(...body.command.markers);
        } else if (body.command.kind === "hud-clear-markers") {
          const ns = body.command.namespace ?? null;
          for (let i = activeMarkers.length - 1; i >= 0; i--) {
            if (ns === null || activeMarkers[i]?.namespace === ns) {
              activeMarkers.splice(i, 1);
            }
          }
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            accepted: true,
            correlationId: null,
            settled: true,
            timedOut: false,
            latestEventSeq: 1,
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    servers.push(mockH3d);

    const mockPort = await new Promise<number>((resolve) => {
      mockH3d.listen(0, "127.0.0.1", () => {
        const addr = mockH3d.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    const apiUrl = `http://127.0.0.1:${mockPort}`;
    const daemonClient = new LiveApiClient({ baseUrl: apiUrl, caller: "daemon" });
    const hud = new HudController(daemonClient);
    hud.setCapabilities(["h3d.hud"]);
    const inbox = new InboxQueue();
    const supervisor = new TaskSupervisor({
      rootDir: process.cwd(),
      inbox,
      hud,
      stopInGame: async () => {},
    });
    const daemon = createDaemonServer({
      apiUrl,
      startedAt: Date.now(),
      client: daemonClient,
      bridge: {
        connected: true,
        info: null,
        latestEventSeq: 1,
        getSelfSummary: () => null,
        refreshSelf: async () => {},
      },
      inbox,
      supervisor,
      hud,
      onShutdown: async () => {},
    });
    servers.push(daemon.server);
    const daemonPort = await daemon.listen(0);
    const daemonUrl = `http://127.0.0.1:${daemonPort}`;

    const postRes = await fetch(`${daemonUrl}/daemon/hud/sticky-markers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        namespace: "roost-puzzle",
        landblockId: 0x880202c0,
        markers: [
          {
            id: "tile-1",
            namespace: null,
            color: [0, 1, 0, 1],
            ttlMs: null,
            geometry: {
              shape: "ring",
              position: { landblockId: 0x880202c0, coords: { x: 239, y: -16.5, z: 0.08 } },
              radius: 0.6,
              spin: false,
              depthTest: true,
            },
          },
        ],
      }),
    });
    expect(postRes.status).toBe(200);
    const postJson = (await postRes.json()) as {
      ok: boolean;
      sticky: boolean;
      activeCount: number;
      landblockPrefix: string;
    };
    expect(postJson).toMatchObject({
      ok: true,
      sticky: true,
      activeCount: 1,
      landblockPrefix: "0x88020000",
    });

    const listRes = await fetch(`${daemonUrl}/daemon/hud/sticky-markers`);
    expect(await listRes.json()).toEqual({
      groups: [{ namespace: "roost-puzzle", count: 1, landblockPrefix: "0x88020000" }],
    });

    // Clearing markers via normal proxied /v1/command removes the daemon sticky cache too.
    const cliClient = new LiveApiClient({ baseUrl: daemonUrl, caller: "cli" });
    await cliClient.hudClearMarkers("roost-puzzle");
    const listAfter = await fetch(`${daemonUrl}/daemon/hud/sticky-markers`);
    expect(await listAfter.json()).toEqual({ groups: [] });
  });

  it("sanitizes entity HUD marker labels to single-line <= 48 chars in overlay resolution and client wire sends", async () => {
    expect(sanitizeHudMarkerLabel("   \n\t  ")).toBeNull();
    expect(sanitizeHudMarkerLabel("Target:\n  Copper   Golem")).toBe("Target: Copper Golem");

    const longLabel = "Destination: Guardian of the Temple of Enlightenment";
    const sanitized = sanitizeHudMarkerLabel(longLabel);
    expect(sanitized).not.toBeNull();
    expect(sanitized?.length).toBeLessThanOrEqual(HUD_MARKER_ENTITY_LABEL_MAX_CHARS);
    expect(sanitized?.endsWith("...")).toBe(true);

    const resolved = resolveOverlayMarkers(
      [{ id: "dest", shape: "entity", guid: 0x811256e8, label: longLabel }],
      { fallbackLandblockId: 0x7f15002e },
    );
    expect(resolved[0]?.geometry.shape).toBe("entity");
    if (resolved[0]?.geometry.shape === "entity") {
      expect(resolved[0].geometry.label).toBe(sanitized);
    }

    let sentLabel: string | null | undefined;
    const mockServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        command: { markers: LiveApiSchemas["HudMarkerSpec"][] };
      };
      const geom = body.command.markers[0]?.geometry;
      sentLabel = geom?.shape === "entity" ? geom.label : undefined;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          accepted: true,
          correlationId: null,
          settled: true,
          timedOut: false,
          latestEventSeq: 1,
        }),
      );
    });
    servers.push(mockServer);
    const port = await new Promise<number>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => {
        const addr = mockServer.address();
        resolve(typeof addr === "object" && addr ? addr.port : 0);
      });
    });

    const client = new LiveApiClient({ baseUrl: `http://127.0.0.1:${port}`, caller: "worker" });
    await client.hudUpsertMarkers([
      {
        id: "travel-target",
        namespace: "travel",
        ttlMs: 15_000,
        color: [0.22, 0.74, 0.97, 0.95],
        geometry: {
          shape: "entity",
          beacon: true,
          throughWall: true,
          guid: 0x811256e8,
          label: longLabel,
        },
      },
    ]);
    expect(sentLabel).toBe(sanitized);
  });
});
