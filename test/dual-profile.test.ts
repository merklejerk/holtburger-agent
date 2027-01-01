import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionRecorder } from "../src/daemon/session-log.js";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import type { LiveApiClient } from "../src/sdk/client.js";
import { checkTargetsLineOfSight } from "../src/sdk/combat-threats.js";
import { executeJumpChain, planJumpChain } from "../src/sdk/jump-nav.js";
import { resolveEffectiveCombatLoadout } from "../src/sdk/loadout.js";
import {
  computeOutdoorStepTarget,
  computePortalDetourWaypoint,
  NOCLIP_OUTDOOR_MAX_STEP_M,
  navigateToPosition,
} from "../src/sdk/nav.js";
import {
  escapeSteepSlopeDownhill,
  findIndoorWalkableWaypoints,
  jumpOffDropLip,
  NOCLIP_OUTDOOR_PORTAL_CLEARANCE_M,
} from "../src/sdk/nav-primitives.js";
import { isIndoorLandblock, outdoorGlobalXY } from "../src/sdk/spatial.js";
import {
  type ClientProfilePreset,
  createMemoryStateStore,
  createStrictMockClient,
  makeEntity,
  makeSelfView,
  makeTaskContext,
  makeWorldPos,
  profileForPreset,
} from "./helpers.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("TUI direct noclip pure leg helpers", () => {
  it("slices outdoor legs > 300m along bearing and leaves shorter/indoor legs intact", () => {
    const start = makeWorldPos(0xa9b40001, 10, 10, 20);
    const farEast = makeWorldPos(0xad000001, 10, 10, 25);
    const step = computeOutdoorStepTarget(start, farEast, NOCLIP_OUTDOOR_MAX_STEP_M);
    expect(step.isIntermediate).toBe(true);
    const a = outdoorGlobalXY(start);
    const b = outdoorGlobalXY(step.target);
    expect(Math.hypot(b.x - a.x, b.y - a.y)).toBeCloseTo(NOCLIP_OUTDOOR_MAX_STEP_M, 1);

    const nearby = makeWorldPos(0xa9b40001, 100, 10, 20);
    expect(computeOutdoorStepTarget(start, nearby).isIntermediate).toBe(false);

    const indoorA = makeWorldPos(0x01f50101, 0, 0, 0);
    const indoorB = makeWorldPos(0x01f50109, 500, 0, 0);
    expect(computeOutdoorStepTarget(indoorA, indoorB).isIntermediate).toBe(false);

    // Indoor town building (Ivory Crafter landblock 0xBC9F) -> distant outdoor coordinate (0xBAA0, ~428m)
    // must still slice <= NOCLIP_OUTDOOR_MAX_STEP_M so `steer` never rejects with >384m range.
    const buildingStart = makeWorldPos(0xbc9f0105, 96, 120, 20);
    const distantOutdoor = makeWorldPos(0xbaa00011, 60, 12, 55);
    const exitStep = computeOutdoorStepTarget(
      buildingStart,
      distantOutdoor,
      NOCLIP_OUTDOOR_MAX_STEP_M,
    );
    expect(exitStep.isIntermediate).toBe(true);
    expect(isIndoorLandblock(exitStep.target.landblockId)).toBe(false);
    const ba = outdoorGlobalXY(buildingStart);
    const bb = outdoorGlobalXY(exitStep.target);
    expect(Math.hypot(bb.x - ba.x, bb.y - ba.y)).toBeCloseTo(NOCLIP_OUTDOOR_MAX_STEP_M, 1);
  });

  it("detours laterally around stray portals on the chord and exempts target or other-floor portals", () => {
    const from = makeWorldPos(0x01f50101, 0, 0, 0);
    const to = makeWorldPos(0x01f50105, 30, 0, 0);

    const strayPortal = makeEntity({
      guid: 0x70000001,
      name: "Stray Portal",
      category: "portal",
      isHostile: false,
      position: makeWorldPos(0x01f50102, 15, 0.5, 0),
    });
    const detour = computePortalDetourWaypoint(from, to, [strayPortal]);
    expect(detour).not.toBeNull();
    expect(detour?.coords.x).toBeCloseTo(15, 1);
    expect(Math.abs((detour?.coords.y ?? 0) - 0.5)).toBeGreaterThanOrEqual(3.5);

    // Exempting the target portal yields no detour.
    expect(
      computePortalDetourWaypoint(from, to, [strayPortal], { excludePortalGuid: 0x70000001 }),
    ).toBeNull();

    // Portal on a different dungeon floor (> 4m vertical delta) does not block.
    const upperPortal = makeEntity({
      guid: 0x70000002,
      name: "Upper Portal",
      category: "portal",
      isHostile: false,
      position: makeWorldPos(0x01f50102, 15, 0, 8),
    });
    expect(computePortalDetourWaypoint(from, to, [upperPortal])).toBeNull();
  });

  it("snaps indoor wall-portal detours to verified hallway floorPoints (never into the void)", () => {
    // Models Town Network north wing: west-wall portals at x≈53.5, open hallway cells at x=60..70,
    // and void west of x=53.
    const from = makeWorldPos(0x00070131, 53.5, -45.0, 0);
    const to = makeWorldPos(0x00070121, 53.5, -10.0, 0);
    const portals = [
      makeEntity({
        guid: 0x70007028,
        name: "Portal to Holtburg",
        category: "portal",
        isHostile: false,
        position: makeWorldPos(0x00070124, 53.9, -40.0, -0.06),
      }),
      makeEntity({
        guid: 0x70007027,
        name: "Portal to Cragstone",
        category: "portal",
        isHostile: false,
        position: makeWorldPos(0x00070123, 53.4, -30.0, -0.06),
      }),
      makeEntity({
        guid: 0x70007026,
        name: "Lytelthorpe Portal",
        category: "portal",
        isHostile: false,
        position: makeWorldPos(0x00070122, 53.4, -20.0, -0.06),
      }),
    ];
    const worldCells: LiveApiSchemas["CellTopologyView"][] = [
      {
        // Grazing cell: chord from (53.5, -45) to (60, -30) passes within 1.77m of Holtburg portal!
        cellId: 0x00070130,
        origin: { x: 60, y: -30, z: 0 },
        floorPoint: { x: 60, y: -30, z: 0 },
        portals: [],
        seenOutside: false,
        visibleCells: [],
      },
      {
        // Safe hallway cell beside Holtburg (clears Holtburg by 6.1m, and clears Cragstone/Lytelthorpe to goal).
        cellId: 0x00070132,
        origin: { x: 62, y: -40, z: 0 },
        floorPoint: { x: 62, y: -40, z: 0 },
        portals: [],
        seenOutside: false,
        visibleCells: [],
      },
      {
        // Wider safe hallway cell.
        cellId: 0x00070133,
        origin: { x: 70, y: -30, z: 0 },
        floorPoint: { x: 70, y: -30, z: 0 },
        portals: [],
        seenOutside: false,
        visibleCells: [],
      },
    ];

    const detour = computePortalDetourWaypoint(from, to, portals, { worldCells });
    expect(detour).not.toBeNull();
    // Must reject the west-wall void AND the 1.77m grazing cell (0x00070130), picking a safe east hallway cell.
    expect(detour?.landblockId).not.toBe(0x00070130);
    expect(detour?.landblockId).toBe(0x00070132);
    expect(detour?.coords.x).toBe(62);

    // Excluding the first safe hallway cell falls back cleanly to the next valid hallway cell.
    const nextDetour = computePortalDetourWaypoint(from, to, portals, {
      worldCells,
      avoidCellIds: new Set([0x00070132]),
    });
    expect(nextDetour?.landblockId).toBe(0x00070133);
    expect(nextDetour?.coords.x).toBe(70);
  });

  it("flips sides when a neighboring portal occupies the preferred lateral detour spot", () => {
    const from = makeWorldPos(0xa9b40001, 10, 60, 0);
    const to = makeWorldPos(0xa9b40001, 60, 60, 0);
    // Primary portal slightly right (y = 59.5 -> preferred detour is +Y).
    // Neighbor portal sits right at that +Y spot, forcing a flip to -Y.
    const portals = [
      makeEntity({
        guid: 0x70000101,
        name: "Primary Portal",
        category: "portal",
        isHostile: false,
        position: makeWorldPos(0xa9b40001, 30, 59.5, 0),
      }),
      makeEntity({
        guid: 0x70000102,
        name: "Neighbor Portal",
        category: "portal",
        isHostile: false,
        position: makeWorldPos(0xa9b40001, 30, 59.5 + NOCLIP_OUTDOOR_PORTAL_CLEARANCE_M + 2.5, 0),
      }),
    ];

    const detour = computePortalDetourWaypoint(from, to, portals);
    expect(detour).not.toBeNull();
    expect(detour?.coords.y).toBeLessThanOrEqual(59.5 - NOCLIP_OUTDOOR_PORTAL_CLEARANCE_M);
  });

  it("avoids neighboring non-target portals even within 7.5m of the destination portal", () => {
    const from = makeWorldPos(0x95210038, 10, 60, 0);
    const to = makeWorldPos(0x95210038, 30, 60, 0);
    // Target portal sits at x=30 (excluded); neighbor sits at x=25.5 (4.5m before target, inside 7.5m).
    const portals = [
      makeEntity({
        guid: 0x79520001,
        name: "Land Bridge Villas Portal",
        category: "portal",
        isHostile: false,
        position: to,
      }),
      makeEntity({
        guid: 0x79520002,
        name: "Neighbor Settlement Portal",
        category: "portal",
        isHostile: false,
        position: makeWorldPos(0x95210038, 25.5, 60, 0),
      }),
    ];

    const detour = computePortalDetourWaypoint(from, to, portals, {
      excludePortalGuid: 0x79520001,
    });
    expect(detour).not.toBeNull();
    expect(Math.abs((detour?.coords.y ?? 60) - 60)).toBeGreaterThanOrEqual(
      NOCLIP_OUTDOOR_PORTAL_CLEARANCE_M,
    );
  });

  it("falls back to safe >=4.0m ring clearance when wide lateral offsets are blocked by neighbor portals", () => {
    const from = makeWorldPos(0x95210038, 10, 60, 0);
    const to = makeWorldPos(0x95210038, 60, 60, 0);
    // Block the chord at x=30, and wall off wide lateral offsets on both sides at +/-10, +/-12.5, +/-16.
    const portals = [
      makeEntity({
        guid: 0x79520010,
        name: "Center Portal",
        category: "portal",
        isHostile: false,
        position: makeWorldPos(0x95210038, 30, 60, 0),
      }),
      ...[10, -10, 12.5, -12.5, 16, -16].map((dy, idx) =>
        makeEntity({
          guid: 0x79520020 + idx,
          name: `Ring Portal ${idx}`,
          category: "portal",
          isHostile: false,
          position: makeWorldPos(0x95210038, 30, 60 + dy, 0),
        }),
      ),
    ];

    const detour = computePortalDetourWaypoint(from, to, portals);
    expect(detour).not.toBeNull();
    const dy = Math.abs((detour?.coords.y ?? 60) - 60);
    expect(dy).toBeGreaterThanOrEqual(4.0);
    expect(dy).toBeLessThan(8.0);
  });

  it("steps laterally from `from` (not diagonally across the portal) when close in front of an outdoor portal line", () => {
    // Models Land Bridge Villas settlement line: player starts 5m north of Azaroth Cottages Portal,
    // heading south along a north-south portal line toward Land Bridge Villas Portal.
    const from = makeWorldPos(0x95210038, 175, 190, 122);
    const to = makeWorldPos(0x95210037, 175, 155, 122);
    const blockerPos = makeWorldPos(0x95210038, 175, 185, 122);
    const blockingPortal = makeEntity({
      guid: 0x79521002,
      name: "Azaroth Cottages Portal",
      category: "portal",
      isHostile: false,
      position: blockerPos,
    });
    const midPortal = makeEntity({
      guid: 0x79521003,
      name: "Mid Settlement Portal",
      category: "portal",
      isHostile: false,
      position: makeWorldPos(0x95210038, 175, 175, 122),
    });
    const targetPortal = makeEntity({
      guid: 0x79521009,
      name: "Land Bridge Villas Portal",
      category: "portal",
      isHostile: false,
      position: to,
    });

    const detour = computePortalDetourWaypoint(
      from,
      to,
      [blockingPortal, midPortal, targetPortal],
      { excludePortalGuid: 0x79521009 },
    );
    expect(detour).not.toBeNull();
    if (!detour) return;
    const fromG = outdoorGlobalXY(from);
    const detourG = outdoorGlobalXY(detour);
    const blockerG = outdoorGlobalXY(blockerPos);
    const dx = detourG.x - fromG.x;
    const dy = detourG.y - fromG.y;
    const segLen = Math.hypot(dx, dy);
    // Compute closest distance along `from -> detour` to blockingPortal.
    const t = Math.max(
      0,
      Math.min(1, ((blockerG.x - fromG.x) * dx + (blockerG.y - fromG.y) * dy) / (segLen * segLen)),
    );
    const closestX = fromG.x + dx * t;
    const closestY = fromG.y + dy * t;
    const minDistToBlocker = Math.hypot(closestX - blockerG.x, closestY - blockerG.y);
    expect(minDistToBlocker).toBeGreaterThanOrEqual(5.0);
    // Must step clear laterally off the portal line (not forward toward blockerY).
    expect(Math.abs(detourG.x - fromG.x)).toBeGreaterThanOrEqual(
      NOCLIP_OUTDOOR_PORTAL_CLEARANCE_M - 0.1,
    );
    expect(detourG.y).toBeGreaterThanOrEqual(fromG.y - 0.1);
  });

  it("routes findIndoorWalkableWaypoints around indoor exit portal cells when an alternate path exists", () => {
    const startCell = 0x02840187;
    const portalCell = 0x02840190;
    const sideCell = 0x02840191;
    const goalCell = 0x02840150;
    const link = (otherCellId: number): LiveApiSchemas["CellPortalView"] => ({
      otherCellId,
      isOutdoor: false,
      walkable: true,
      traversal: "walk",
      center: { x: 0, y: 0, z: 0 },
      floorCenter: { x: 0, y: 0, z: 0 },
      height: 3,
      width: 3,
      minZ: 0,
      vertices: [],
    });
    const cells: LiveApiSchemas["CellTopologyView"][] = [
      {
        cellId: startCell,
        origin: { x: 0, y: 0, z: 0 },
        floorPoint: { x: 0, y: 0, z: 0 },
        portals: [link(portalCell), link(sideCell)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        cellId: portalCell,
        origin: { x: 10, y: 0, z: -2 },
        floorPoint: { x: 10, y: 0, z: -2 },
        portals: [link(startCell), link(goalCell)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        cellId: sideCell,
        origin: { x: 10, y: 10, z: -2 },
        floorPoint: { x: 10, y: 10, z: -2 },
        portals: [link(startCell), link(goalCell)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        cellId: goalCell,
        origin: { x: 20, y: 0, z: -4 },
        floorPoint: { x: 20, y: 0, z: -4 },
        portals: [link(portalCell), link(sideCell)],
        seenOutside: false,
        visibleCells: [],
      },
    ];
    const from = makeWorldPos(startCell, 0, 0, 0);
    const to = makeWorldPos(goalCell, 20, 0, -4);

    const wps = findIndoorWalkableWaypoints(cells, from, to, {
      avoidCellIds: new Set([portalCell]),
    });
    expect(wps.map((w) => w.landblockId)).toEqual([sideCell]);
  });
});

describe.each(["h3d", "tui"] as const)(
  "dual-profile contract (%s)",
  (preset: ClientProfilePreset) => {
    it("navigates indoors via preview path on h3d and direct MoveTo (0 path previews) on tui", async () => {
      let selfPos = makeWorldPos(0x01f50101, 0, 0, 0);
      const dest = makeWorldPos(0x01f50105, 20, 0, 0);
      const previewKinds: string[] = [];
      const steerGoals: Array<LiveApiSchemas["LocalSteeringGoal"]> = [];

      const ctx = makeTaskContext({
        preset,
        client: {
          getSelf: vi.fn(async () => makeSelfView({ position: selfPos })),
          getWorldCells: vi.fn(async () => ({ cells: [] })),
          getEntities: vi.fn(async () => []),
          preview: vi.fn(async (req: { kind: string }) => {
            previewKinds.push(req.kind);
            if (req.kind === "path") {
              return {
                kind: "path",
                reachable: true,
                reachedGoal: true,
                waypoints: [makeWorldPos(0x01f50102, 10, 0, 0), dest],
                dropWaypointIndices: [],
                totalDistance: 20,
                macroRemainingDistance: null,
                blockedByDoor: null,
                failureReason: null,
              };
            }
            return { kind: "raycast", results: [] };
          }),
          command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
            if (cmd.kind === "steer") {
              steerGoals.push(cmd.goal);
              selfPos = dest;
              return { accepted: true, correlationId: 1, latestEventSeq: 1 };
            }
            return { accepted: true, latestEventSeq: 1 };
          }),
          getEvents: vi.fn(async () => ({
            events: [
              {
                seq: 2,
                event: {
                  kind: "navigation-finished",
                  finished: { correlationId: 1, outcome: "arrived" },
                },
              },
            ],
            nextSeq: 2,
            droppedBefore: null,
          })),
        },
      });

      const result = await navigateToPosition(ctx, dest, { arrivalDistance: 2.0 });
      expect(result.reached).toBe(true);
      expect(result.reason).toBe("arrived");

      if (preset === "tui") {
        expect(previewKinds).not.toContain("path");
        expect(steerGoals.some((g) => g.kind === "move-to")).toBe(true);
      } else {
        expect(previewKinds).toContain("path");
        expect(steerGoals.some((g) => g.kind === "follow-path")).toBe(true);
      }
    });

    it("gates HUD bars cleanly in resolveEffectiveCombatLoadout without throwing on tui", async () => {
      const profile = profileForPreset(preset);
      const client = createStrictMockClient(preset);
      const state = createMemoryStateStore();
      const loadout = await resolveEffectiveCombatLoadout(
        client as unknown as LiveApiClient,
        state,
        undefined,
        profile,
      );
      expect(loadout.weapons).toEqual([]);
      if (preset === "tui") {
        expect(client.getHudBars).not.toHaveBeenCalled();
      } else {
        expect(client.getHudBars).toHaveBeenCalledTimes(1);
      }
    });

    it("keeps combat LoS raycasts honest (includeDynamicDoors: true) on both profiles", async () => {
      const seenDynamicDoorFlags: boolean[] = [];
      const ctx = makeTaskContext({
        preset,
        client: {
          preview: vi.fn(async (req: { kind: string; includeDynamicDoors?: boolean }) => {
            if (req.kind === "raycast") {
              seenDynamicDoorFlags.push(Boolean(req.includeDynamicDoors));
              return {
                kind: "raycast",
                results: [{ hit: false, distance: null, position: null, normal: null }],
              };
            }
            return { kind: "raycast", results: [] };
          }),
        },
      });

      const target = makeEntity({
        guid: 0x80000010,
        position: makeWorldPos(0x01f50111, 20, 0, 0),
      });
      const los = await checkTargetsLineOfSight(ctx, [target], makeWorldPos(0x01f50111, 10, 0, 0));
      expect(los.get(0x80000010)).toBe(true);
      expect(seenDynamicDoorFlags).toEqual([true]);
    });
  },
);

describe("TUI strict capability gating (zero forbidden calls)", () => {
  it("never calls jump-to or walkable-surfaces jump checks under tui profile", async () => {
    const ctx = makeTaskContext({ preset: "tui" });
    const target = makeWorldPos(0x01f50105, 10, 0, -4);

    expect(await jumpOffDropLip(ctx, target)).toBe("failed");
    expect(await escapeSteepSlopeDownhill(ctx, makeWorldPos(0xa9b40001, 10, 10, 5))).toBe(false);
    expect(
      await planJumpChain(ctx, makeWorldPos(0x01f50101, 0, 0, 0), {
        kind: "position",
        position: target,
        radius: 2,
      }),
    ).toBeNull();
    expect(
      await executeJumpChain(ctx, { kind: "position", position: target, radius: 2 }),
    ).toMatchObject({ reached: false, reason: "no-path" });
  });

  it("samples terrain elevation on >300m outdoor tui hops without calling preview path", async () => {
    const start = makeWorldPos(0xa9b40001, 10, 10, 20);
    const farGoal = makeWorldPos(0xadb40001, 10, 10, 35);
    let selfPos = start;
    const previewKinds: string[] = [];

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: selfPos })),
        getEntities: vi.fn(async () => []),
        preview: vi.fn(
          async (req: { kind: string; position?: LiveApiSchemas["WorldPosition"] }) => {
            previewKinds.push(req.kind);
            if (req.kind === "outdoor-coords" && req.position) {
              return {
                kind: "outdoor-coords",
                position: {
                  ...req.position,
                  coords: { ...req.position.coords, z: 42 },
                },
                coords: "42.0N, 35.0E",
                terrainResident: true,
              };
            }
            throw new Error(`Unexpected preview kind ${req.kind}`);
          },
        ),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer" && cmd.goal.kind === "move-to") {
            selfPos = cmd.goal.destination;
            return { accepted: true, correlationId: 1, latestEventSeq: 1 };
          }
          return { accepted: true, latestEventSeq: 1 };
        }),
        getEvents: vi.fn(async () => ({
          events: [
            {
              seq: 2,
              event: {
                kind: "navigation-finished",
                finished: { correlationId: 1, outcome: "arrived" },
              },
            },
          ],
          nextSeq: 2,
          droppedBefore: null,
        })),
      },
    });

    const result = await navigateToPosition(ctx, farGoal, { arrivalDistance: 12.0 });
    expect(result.reached).toBe(true);
    expect(previewKinds).toContain("outdoor-coords");
    expect(previewKinds).not.toContain("path");
    expect(result.steps).toBeGreaterThanOrEqual(2);
  });

  it("stops and detours mid-leg when a stray walk-in portal pops into PVS during a TUI run", async () => {
    const start = makeWorldPos(0xa9b40001, 10, 10, 0);
    const goal = makeWorldPos(0xa9b40001, 120, 10, 0);
    const poppedPortal = makeEntity({
      guid: 0x70000999,
      name: "Pop-in Portal",
      category: "portal",
      isHostile: false,
      position: makeWorldPos(0xa9b40001, 70, 10, 0),
    });

    let selfPos = start;
    let portalSpawned = false;
    let corrId = 0;
    const steerTargets: Array<LiveApiSchemas["WorldPosition"]> = [];
    let eventPollCount = 0;

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: selfPos })),
        getEntities: vi.fn(async () => (portalSpawned ? [poppedPortal] : [])),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer" && cmd.goal.kind === "move-to") {
            corrId += 1;
            steerTargets.push(cmd.goal.destination);
            if (corrId === 1) {
              // First leg starts before the portal spawns; simulate advancing halfway before pop-in.
              selfPos = makeWorldPos(0xa9b40001, 45, 10, 0);
            } else {
              selfPos = cmd.goal.destination;
            }
            return { accepted: true, correlationId: corrId, latestEventSeq: corrId * 10 };
          }
          return { accepted: true, latestEventSeq: corrId * 10 + 1 };
        }),
        getEvents: vi.fn(async () => {
          eventPollCount += 1;
          if (corrId === 1 && eventPollCount === 1) {
            portalSpawned = true;
            return {
              events: [
                {
                  seq: 11,
                  event: {
                    kind: "entity-spawned",
                    guid: poppedPortal.guid,
                    name: poppedPortal.name,
                    wcid: 1,
                  },
                },
              ],
              nextSeq: 11,
              droppedBefore: null,
            };
          }
          return {
            events: [
              {
                seq: corrId * 10 + 2,
                event: {
                  kind: "navigation-finished",
                  finished: { correlationId: corrId, outcome: "arrived" },
                },
              },
            ],
            nextSeq: corrId * 10 + 2,
            droppedBefore: null,
          };
        }),
      },
    });

    const result = await navigateToPosition(ctx, goal, { arrivalDistance: 2.0 });
    expect(result.reached).toBe(true);
    expect(result.incidents ?? []).toEqual([]);
    // Leg 1 aimed straight at goal (120, 10), got interrupted mid-leg by portal pop-in,
    // leg 2 detoured laterally around (70, 10), leg 3 arrived at (120, 10).
    expect(steerTargets.length).toBe(3);
    expect(Math.abs((steerTargets[1]?.coords.y ?? 10) - 10)).toBeGreaterThanOrEqual(4.0);
    expect(steerTargets[2]?.coords.x).toBeCloseTo(120, 1);
  });

  it("tightens detour arrival radius and retires visited detours to prevent shy-arrival oscillation", async () => {
    const start = makeWorldPos(0xa9b40001, 10, 10, 0);
    const goal = makeWorldPos(0xa9b40001, 60, 10, 0);
    const blockingPortal = makeEntity({
      guid: 0x70000888,
      name: "Midway Portal",
      category: "portal",
      isHostile: false,
      position: makeWorldPos(0xa9b40001, 30, 10, 0),
    });

    let selfPos = start;
    let corrId = 0;
    const detourArrivals: number[] = [];
    const steerDestinations: Array<LiveApiSchemas["WorldPosition"]> = [];

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: selfPos })),
        getEntities: vi.fn(async () => [blockingPortal]),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer" && cmd.goal.kind === "move-to") {
            corrId += 1;
            const dest = cmd.goal.destination;
            steerDestinations.push(dest);
            if (corrId === 1) {
              detourArrivals.push(cmd.goal.arrivalDistance);
              // Simulate stopping slightly shy of the detour on the portal-facing side.
              selfPos = makeWorldPos(
                dest.landblockId,
                dest.coords.x - 0.3,
                dest.coords.y - 0.5,
                dest.coords.z,
              );
            } else {
              selfPos = dest;
            }
            return { accepted: true, correlationId: corrId, latestEventSeq: corrId * 10 };
          }
          return { accepted: true, latestEventSeq: corrId * 10 + 1 };
        }),
        getEvents: vi.fn(async () => ({
          events: [
            {
              seq: corrId * 10 + 2,
              event: {
                kind: "navigation-finished",
                finished: { correlationId: corrId, outcome: "arrived" },
              },
            },
          ],
          nextSeq: corrId * 10 + 2,
          droppedBefore: null,
        })),
      },
    });

    const result = await navigateToPosition(ctx, goal, { arrivalDistance: 2.0 });
    expect(result.reached).toBe(true);
    // Detour leg used tight 0.6m arrival and cleared the portal cleanly without spinning.
    expect(detourArrivals[0]).toBe(0.6);
    expect(result.steps).toBe(2);
    expect(steerDestinations.length).toBe(2);
  });

  it("uses unsimplified portal-avoiding cell-graph BFS inside Town Network (0x0007) even when |dz| <= 3.5", async () => {
    const startCell = 0x00070133;
    const cornerHallA = 0x00070134;
    const cornerHallB = 0x00070135;
    const portalCell = 0x00070179;
    const safeMidA = 0x00070136;
    const safeMidB = 0x00070137;
    const goalCell = 0x0007013c;
    const link = (otherCellId: number): LiveApiSchemas["CellPortalView"] => ({
      otherCellId,
      isOutdoor: false,
      walkable: true,
      traversal: "walk",
      center: { x: 0, y: 0, z: 0 },
      floorCenter: { x: 0, y: 0, z: 0 },
      height: 3,
      width: 3,
      minZ: 0,
      vertices: [],
    });
    const cells: LiveApiSchemas["CellTopologyView"][] = [
      {
        cellId: startCell,
        origin: { x: 0, y: 0, z: 0 },
        floorPoint: { x: 0, y: 0, z: 0 },
        portals: [link(cornerHallA)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        // Short 4m step (< 6m simplify threshold) that turns past the portal alcove.
        cellId: cornerHallA,
        origin: { x: 4, y: 0, z: -0.5 },
        floorPoint: { x: 4, y: 0, z: -0.5 },
        portals: [link(startCell), link(portalCell), link(cornerHallB)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        // Short 4m turn right into the safe corridor; without simplify:false it gets skipped.
        cellId: cornerHallB,
        origin: { x: 4, y: 4, z: -1.0 },
        floorPoint: { x: 4, y: 4, z: -1.0 },
        portals: [link(cornerHallA), link(safeMidA)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        cellId: portalCell,
        origin: { x: 8, y: 0, z: -1.0 },
        floorPoint: { x: 8, y: 0, z: -1.0 },
        portals: [link(cornerHallA), link(goalCell)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        cellId: safeMidA,
        origin: { x: 4, y: 8, z: -1.4 },
        floorPoint: { x: 4, y: 8, z: -1.4 },
        portals: [link(cornerHallB), link(safeMidB)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        cellId: safeMidB,
        origin: { x: 10, y: 8, z: -1.8 },
        floorPoint: { x: 10, y: 8, z: -1.8 },
        portals: [link(safeMidA), link(goalCell)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        // |dz| = 2.01 <= SAME_FLOOR_MAX_DZ (3.5), matching the live incident.
        cellId: goalCell,
        origin: { x: 14, y: 8, z: -2.01 },
        floorPoint: { x: 14, y: 8, z: -2.01 },
        portals: [link(portalCell), link(safeMidB)],
        seenOutside: false,
        visibleCells: [],
      },
    ];
    const westwatchPortal = makeEntity({
      guid: 0x70007179,
      name: "Westwatch Outpost Portal",
      category: "portal",
      isHostile: false,
      position: makeWorldPos(portalCell, 8, 0, -1.0),
    });

    let selfPos = makeWorldPos(startCell, 0, 0, 0);
    let corrId = 0;
    const steerCellIds: number[] = [];
    const portalQueryLimits: Array<number | undefined> = [];

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: selfPos })),
        getWorldCells: vi.fn(async () => ({ cells })),
        getEntities: vi.fn(async (params?: { category?: string; limit?: number }) => {
          if (params?.category === "portal") {
            portalQueryLimits.push(params.limit);
            return [westwatchPortal];
          }
          return [];
        }),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer" && cmd.goal.kind === "move-to") {
            corrId += 1;
            steerCellIds.push(cmd.goal.destination.landblockId);
            selfPos = cmd.goal.destination;
            return { accepted: true, correlationId: corrId, latestEventSeq: corrId * 10 };
          }
          return { accepted: true, latestEventSeq: corrId * 10 + 1 };
        }),
        getEvents: vi.fn(async () => ({
          events: [
            {
              seq: corrId * 10 + 2,
              event: {
                kind: "navigation-finished",
                finished: { correlationId: corrId, outcome: "arrived" },
              },
            },
          ],
          nextSeq: corrId * 10 + 2,
          droppedBefore: null,
        })),
      },
    });

    const result = await navigateToPosition(ctx, makeWorldPos(goalCell, 14, 8, -2.01), {
      arrivalDistance: 2.0,
    });
    expect(result.reached).toBe(true);
    expect(steerCellIds).not.toContain(portalCell);
    expect(steerCellIds).toEqual([cornerHallA, cornerHallB, safeMidA, safeMidB, goalCell]);
    expect(portalQueryLimits.length).toBeGreaterThan(0);
    expect(portalQueryLimits.every((limit) => limit === 200)).toBe(true);
  });

  it("re-plans Town Network cell-graph BFS when a portal replicates mid-leg on a cached waypoint", async () => {
    const startCell = 0x00070100;
    const shortCell = 0x00070101;
    const safeCell = 0x00070102;
    const goalCell = 0x00070103;
    const link = (otherCellId: number): LiveApiSchemas["CellPortalView"] => ({
      otherCellId,
      isOutdoor: false,
      walkable: true,
      traversal: "walk",
      center: { x: 0, y: 0, z: 0 },
      floorCenter: { x: 0, y: 0, z: 0 },
      height: 3,
      width: 3,
      minZ: 0,
      vertices: [],
    });
    const cells: LiveApiSchemas["CellTopologyView"][] = [
      {
        cellId: startCell,
        origin: { x: 0, y: 0, z: 0 },
        floorPoint: { x: 0, y: 0, z: 0 },
        portals: [link(shortCell), link(safeCell)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        cellId: shortCell,
        origin: { x: 12, y: 0, z: 0 },
        floorPoint: { x: 12, y: 0, z: 0 },
        portals: [link(startCell), link(goalCell)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        cellId: safeCell,
        origin: { x: 12, y: 12, z: 0 },
        floorPoint: { x: 12, y: 12, z: 0 },
        portals: [link(startCell), link(goalCell)],
        seenOutside: false,
        visibleCells: [],
      },
      {
        cellId: goalCell,
        origin: { x: 24, y: 0, z: 0 },
        floorPoint: { x: 24, y: 0, z: 0 },
        portals: [link(shortCell), link(safeCell)],
        seenOutside: false,
        visibleCells: [],
      },
    ];
    const poppedPortal = makeEntity({
      guid: 0x70007222,
      name: "Stray Wing Portal",
      category: "portal",
      isHostile: false,
      position: makeWorldPos(shortCell, 12, 0, 0),
    });

    let selfPos = makeWorldPos(startCell, 0, 0, 0);
    let portalVisible = false;
    let corrId = 0;
    let eventPolls = 0;
    const steerCellIds: number[] = [];

    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: selfPos })),
        getWorldCells: vi.fn(async () => ({ cells })),
        getEntities: vi.fn(async (params?: { category?: string }) =>
          params?.category === "portal" && portalVisible ? [poppedPortal] : [],
        ),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer" && cmd.goal.kind === "move-to") {
            corrId += 1;
            steerCellIds.push(cmd.goal.destination.landblockId);
            if (corrId === 1) {
              // Simulate halfway toward shortCell when its portal replicates.
              selfPos = makeWorldPos(startCell, 6, 0, 0);
            } else {
              selfPos = cmd.goal.destination;
            }
            return { accepted: true, correlationId: corrId, latestEventSeq: corrId * 10 };
          }
          return { accepted: true, latestEventSeq: corrId * 10 + 1 };
        }),
        getEvents: vi.fn(async () => {
          eventPolls += 1;
          if (corrId === 1 && eventPolls === 1) {
            portalVisible = true;
            return {
              events: [
                {
                  seq: 11,
                  event: {
                    kind: "entity-spawned",
                    guid: poppedPortal.guid,
                    name: poppedPortal.name,
                    wcid: 1,
                  },
                },
              ],
              nextSeq: 11,
              droppedBefore: null,
            };
          }
          return {
            events: [
              {
                seq: corrId * 10 + 2,
                event: {
                  kind: "navigation-finished",
                  finished: { correlationId: corrId, outcome: "arrived" },
                },
              },
            ],
            nextSeq: corrId * 10 + 2,
            droppedBefore: null,
          };
        }),
      },
    });

    const result = await navigateToPosition(ctx, makeWorldPos(goalCell, 24, 0, 0), {
      arrivalDistance: 2.0,
    });
    expect(result.reached).toBe(true);
    // Leg 1 aimed at shortCell before portal pop-in; mid-leg interrupt re-planned BFS via safeCell.
    expect(steerCellIds).toEqual([shortCell, safeCell, goalCell]);
  });

  it("skips /v1/screenshot keyframe fetches when canCaptureScreenshots returns false", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-tui-session-"));
    tempDirs.push(dir);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const rec = new SessionRecorder({
        rootDir: dir,
        apiUrl: "http://127.0.0.1:19999",
        canCaptureScreenshots: () => false,
      });
      rec.startRecording({ label: "tui-test", keyframes: true });
      rec.mark("milestone", "checked");
      await new Promise((r) => setTimeout(r, 20));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
