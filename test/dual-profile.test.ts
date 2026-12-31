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
  jumpOffDropLip,
  NOCLIP_OUTDOOR_PORTAL_CLEARANCE_M,
} from "../src/sdk/nav-primitives.js";
import { outdoorGlobalXY } from "../src/sdk/spatial.js";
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
