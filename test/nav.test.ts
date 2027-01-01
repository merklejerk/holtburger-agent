import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { LiveApiError } from "../src/sdk/client.js";
import { navigateToPosition, OUTDOOR_SLOPE_TIERS } from "../src/sdk/nav.js";
import {
  escapeEdgeDrop,
  findIndoorWalkableWaypoints,
  jumpOffDropLip,
  matchPortalEntity,
  matchWatchedEntity,
  normalizePlaceName,
  OUTDOOR_GOAL_SNAP_RADII_M,
  openOrPickDoor,
  runSteer,
  trimLeadingWaypoints,
} from "../src/sdk/nav-primitives.js";
import { worldDistance } from "../src/sdk/spatial.js";
import { makeTaskContext, makeWorldPos } from "./helpers.js";

function makeSelf(position: LiveApiSchemas["WorldPosition"]): LiveApiSchemas["SelfView"] {
  return {
    guid: 0x50000001,
    name: "Runner",
    combatMode: "peace",
    health: 300,
    healthMax: 300,
    stamina: 300,
    staminaMax: 300,
    mana: 300,
    manaMax: 300,
    burden: 0.2,
    busy: null,
    position,
  } as unknown as LiveApiSchemas["SelfView"];
}

function baseNavClient(
  getPos: () => LiveApiSchemas["WorldPosition"],
  preview: ReturnType<typeof vi.fn>,
  command: ReturnType<typeof vi.fn>,
) {
  return {
    getSelf: vi.fn(async () => makeSelf(getPos())),
    getSpells: vi.fn(async () => []),
    getInventory: vi.fn(async () => ({ containers: [], burden: 0.2, pyreals: 0 })),
    getEquipment: vi.fn(async () => ({ items: [] })),
    getSelfSheet: vi.fn(async () => null),
    getEntities: vi.fn(async () => []),
    getWorldCells: vi.fn(async () => ({ landblock: 0x937f0000, cells: [] })),
    getEvents: vi.fn(async () => ({
      nextSeq: 2,
      events: [
        {
          seq: 1,
          timestampMs: Date.now(),
          topic: "movement" as const,
          event: {
            kind: "navigation-finished" as const,
            finished: {
              correlationId: 1,
              outcome: "arrived" as const,
              position: getPos(),
            },
          },
        },
      ],
    })),
    preview,
    command,
  };
}

describe("unified path navigation", () => {
  it("routes seamlessly from outdoors into an indoor EnvCell via a single unified path preview", async () => {
    const outdoorStart = makeWorldPos(0x937f0001, 10, 20, 0);
    const indoorGoal = makeWorldPos(0x937f0101, 18, 20, 0);
    let currentPos = outdoorStart;

    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "path") {
        return {
          kind: "path" as const,
          reachable: true,
          reachedGoal: true,
          waypoints: [makeWorldPos(0x937f0001, 14, 20, 0), indoorGoal],
          totalDistance: 8,
        };
      }
      return { kind: "raycast" as const, results: [] };
    });

    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "steer") {
        currentPos = indoorGoal;
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          correlationId: 1,
          outcome: {
            kind: "navigation" as const,
            finished: {
              correlationId: 1,
              outcome: "arrived" as const,
              position: indoorGoal,
            },
          },
        };
      }
      return { accepted: true, settled: true, timedOut: false, correlationId: 2, outcome: null };
    });

    const ctx = makeTaskContext({
      client: baseNavClient(() => currentPos, preview, command),
    });

    const res = await navigateToPosition(ctx, indoorGoal, { arrivalDistance: 1.5 });
    expect(res.reached).toBe(true);
    expect(res.reason).toBe("arrived");
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "path", to: indoorGoal }),
      expect.anything(),
    );
  });

  it("falls back through OUTDOOR_SLOPE_TIERS on steep outdoor terrain", async () => {
    const start = makeWorldPos(0xa9b40001, 10, 10, 0);
    const goal = makeWorldPos(0xa9b40001, 40, 10, 10);
    let currentPos = start;
    const queriedSlopes: Array<number | null | undefined> = [];

    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "path") {
        queriedSlopes.push(req.minSlopeNormalZ);
        if (req.minSlopeNormalZ === null) {
          return {
            kind: "path" as const,
            reachable: true,
            reachedGoal: true,
            waypoints: [goal],
            totalDistance: 32,
          };
        }
        return {
          kind: "path" as const,
          reachable: false,
          reachedGoal: false,
          waypoints: [],
          totalDistance: 0,
          failureReason: "goal-unreachable" as const,
        };
      }
      return { kind: "raycast" as const, results: [] };
    });

    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "steer") {
        currentPos = goal;
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          correlationId: 1,
          outcome: {
            kind: "navigation" as const,
            finished: { correlationId: 1, outcome: "arrived" as const, position: goal },
          },
        };
      }
      return { accepted: true, settled: true, timedOut: false, correlationId: 2, outcome: null };
    });

    const ctx = makeTaskContext({
      client: baseNavClient(() => currentPos, preview, command),
    });

    const res = await navigateToPosition(ctx, goal, { arrivalDistance: 2.0 });
    expect(res.reached).toBe(true);
    expect(queriedSlopes).toEqual([...OUTDOOR_SLOPE_TIERS]);
  });

  it("unlocks a locked door with a provided keyGuid before lockpicking", async () => {
    const doorGuid = 0x70001001;
    const keyGuid = 0x50002002;
    let unlocked = false;

    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "use-entity" && cmd.guid === doorGuid) {
        if (!unlocked) {
          return {
            accepted: true,
            settled: true,
            timedOut: false,
            correlationId: 1,
            outcome: { kind: "busy" as const, succeeded: false, locked: true },
          };
        }
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          correlationId: 3,
          outcome: { kind: "busy" as const, succeeded: true, locked: false },
        };
      }
      if (cmd.kind === "use-item" && cmd.source === keyGuid && cmd.target === doorGuid) {
        unlocked = true;
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          correlationId: 2,
          outcome: { kind: "item-use" as const, completion: { kind: "use-done" as const } },
        };
      }
      return { accepted: true, settled: true, timedOut: false, correlationId: 9, outcome: null };
    });

    const ctx = makeTaskContext({ client: { command } });
    const opened = await openOrPickDoor(ctx, doorGuid, "open-only", keyGuid);
    expect(opened).toBe(true);
    expect(command).toHaveBeenCalledWith(
      { kind: "use-item", source: keyGuid, target: doorGuid },
      expect.anything(),
      expect.anything(),
    );
  });

  it("returns no-path cleanly when path preview exceeds macro range", async () => {
    const start = makeWorldPos(0x00070143, 10, 10, 0);
    const farOutdoorGoal = makeWorldPos(0xc4a00001, 10, 10, 0);
    const preview = vi.fn(async () => {
      throw new LiveApiError(
        400,
        "bad_request",
        "path distance (45870m) exceeds max macro range 8192m",
      );
    });
    const command = vi.fn();
    const ctx = makeTaskContext({
      client: baseNavClient(() => start, preview, command),
    });

    const res = await navigateToPosition(ctx, farOutdoorGoal);
    expect(res.reached).toBe(false);
    expect(res.reason).toBe("no-path");
    expect(command).not.toHaveBeenCalled();
  });

  it("steps radially out of a trapped outdoor collider on goal-unreachable when a probe unlocks a path", async () => {
    const trappedStart = makeWorldPos(0xa9b40019, 81.33, 11.8, 94.01);
    const goal = makeWorldPos(0xa9b4011b, 10, 10, 0);
    let currentPos = trappedStart;
    let movedClear = false;

    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "raycast") {
        return { kind: "raycast" as const, results: req.rays.map(() => ({ hit: false })) };
      }
      if (req.kind === "path") {
        if (req.from || movedClear) {
          return {
            kind: "path" as const,
            reachable: true,
            reachedGoal: true,
            waypoints: [goal],
            totalDistance: 30,
          };
        }
        return {
          kind: "path" as const,
          reachable: false,
          reachedGoal: false,
          waypoints: [],
          totalDistance: 0,
          failureReason: "goal-unreachable" as const,
        };
      }
      return { kind: "raycast" as const, results: [] };
    });

    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "steer") {
        if (cmd.goal.kind === "move-to") {
          movedClear = true;
          currentPos = cmd.goal.destination;
        } else {
          currentPos = goal;
        }
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          correlationId: 1,
          latestEventSeq: 0,
          outcome: {
            kind: "navigation" as const,
            finished: { correlationId: 1, outcome: "arrived" as const, position: currentPos },
          },
        };
      }
      return { accepted: true, settled: true, timedOut: false, correlationId: 2, outcome: null };
    });

    const ctx = makeTaskContext({
      client: baseNavClient(() => currentPos, preview, command),
    });

    const res = await navigateToPosition(ctx, goal, { arrivalDistance: 2.0 });
    expect(res.reached).toBe(true);
    expect(res.reason).toBe("arrived");
    expect(movedClear).toBe(true);
    expect(command).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "steer",
        goal: expect.objectContaining({ kind: "move-to" }),
      }),
      expect.anything(),
      expect.anything(),
    );
  });

  it("does not step on goal-unreachable when radial probes only return partial frontier or remain unreachable", async () => {
    const start = makeWorldPos(0xa9b40019, 81.33, 11.8, 94.01);
    const goal = makeWorldPos(0xa9b40020, 120, 11.8, 94.01);

    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "raycast") {
        return { kind: "raycast" as const, results: req.rays.map(() => ({ hit: false })) };
      }
      if (req.kind === "path") {
        return {
          kind: "path" as const,
          reachable: false,
          reachedGoal: false,
          waypoints: req.from ? [makeWorldPos(0xa9b40019, 88, 11.8, 94.01)] : [],
          totalDistance: 0,
          failureReason: "goal-unreachable" as const,
        };
      }
      return { kind: "raycast" as const, results: [] };
    });
    const command = vi.fn();

    const ctx = makeTaskContext({
      client: baseNavClient(() => start, preview, command),
    });

    const res = await navigateToPosition(ctx, goal, { arrivalDistance: 2.0 });
    expect(res.reached).toBe(false);
    expect(res.reason).toBe("no-path");
    expect(res.engineFailureReason).toBe("goal-unreachable");
    expect(command).not.toHaveBeenCalled();
  });

  it("steps off an elevated indoor prop collider (e.g. tabletop) on goal-unreachable keeping cell landblockId", async () => {
    const tabletopStart = makeWorldPos(0x57770408, 228.5, -45.5, 0.9315);
    const goal = makeWorldPos(0x5777027e, 200, -45.5, 0);
    let currentPos = tabletopStart;
    let steppedOff = false;
    const probedStarts: LiveApiSchemas["WorldPosition"][] = [];

    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "raycast") {
        return { kind: "raycast" as const, results: req.rays.map(() => ({ hit: false })) };
      }
      if (req.kind === "path") {
        if (req.from) {
          probedStarts.push(req.from);
          return {
            kind: "path" as const,
            reachable: true,
            reachedGoal: true,
            waypoints: [goal],
            totalDistance: 28,
          };
        }
        if (steppedOff) {
          return {
            kind: "path" as const,
            reachable: true,
            reachedGoal: true,
            waypoints: [goal],
            totalDistance: 28,
          };
        }
        return {
          kind: "path" as const,
          reachable: false,
          reachedGoal: false,
          waypoints: [],
          totalDistance: 0,
          failureReason: "goal-unreachable" as const,
        };
      }
      return { kind: "raycast" as const, results: [] };
    });

    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "steer") {
        if (cmd.goal.kind === "move-to") {
          steppedOff = true;
          currentPos = cmd.goal.destination;
        } else {
          currentPos = goal;
        }
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          correlationId: 1,
          latestEventSeq: 0,
          outcome: {
            kind: "navigation" as const,
            finished: { correlationId: 1, outcome: "arrived" as const, position: currentPos },
          },
        };
      }
      return { accepted: true, settled: true, timedOut: false, correlationId: 2, outcome: null };
    });

    const baseClient = baseNavClient(() => currentPos, preview, command);
    const ctx = makeTaskContext({
      client: {
        ...baseClient,
        getWorldCells: vi.fn(async () => ({
          cells: [
            {
              cellId: 0x57770408,
              origin: { x: 228, y: -45.5, z: 0 },
              floorPoint: { x: 230, y: -45.5, z: 0 },
              portals: [],
            },
          ],
        })),
      },
    });

    const res = await navigateToPosition(ctx, goal, { arrivalDistance: 1.5 });
    expect(res.reached).toBe(true);
    expect(steppedOff).toBe(true);
    expect(probedStarts.length).toBeGreaterThan(0);
    expect(probedStarts[0]?.landblockId).toBe(0x57770408);
    expect(probedStarts[0]?.coords.z).toBe(0);
  });

  it("snaps an off-mesh outdoor coordinate goal to the closest reachable ring offset", async () => {
    const start = makeWorldPos(0x20c10010, 120, 120, 0);
    const offMeshGoal = makeWorldPos(0x1fc2002e, 132, 132, 0);
    const expectedOffset = OUTDOOR_GOAL_SNAP_RADII_M[0] as number;
    const preview = vi.fn(async (req: { kind: string; to?: LiveApiSchemas["WorldPosition"] }) => {
      if (req.kind !== "path" || !req.to) {
        return { kind: "path", reachable: false, reachedGoal: false, waypoints: [] };
      }
      const distToOffMesh = worldDistance(req.to, offMeshGoal);
      if (distToOffMesh !== null && distToOffMesh < 1) {
        return {
          kind: "path",
          reachable: false,
          reachedGoal: false,
          failureReason: "goal-off-mesh",
          waypoints: [],
        };
      }
      return {
        kind: "path",
        reachable: true,
        reachedGoal: true,
        waypoints: [req.to],
      };
    });
    let selfPos = start;
    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "steer") {
        if (cmd.goal.kind === "move-to") {
          selfPos = cmd.goal.destination;
        } else if (cmd.goal.kind === "follow-path" && cmd.goal.waypoints.length) {
          selfPos = cmd.goal.waypoints[cmd.goal.waypoints.length - 1] ?? selfPos;
        }
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          correlationId: 1,
          latestEventSeq: 0,
          outcome: {
            kind: "navigation" as const,
            finished: { correlationId: 1, outcome: "arrived" as const, position: selfPos },
          },
        };
      }
      return { accepted: true, settled: true, timedOut: false, correlationId: 2, outcome: null };
    });
    const ctx = makeTaskContext({
      client: baseNavClient(() => selfPos, preview, command),
    });

    const res = await navigateToPosition(ctx, offMeshGoal, { arrivalDistance: 12 });
    expect(res.reached).toBe(true);
    expect(worldDistance(selfPos, offMeshGoal)).toBeCloseTo(expectedOffset, 1);
  });
});

describe("runSteer portal-space handling", () => {
  it("returns teleported when steer hits 409 not-in-world during portal-space", async () => {
    const command = vi.fn(async () => {
      throw new LiveApiError(409, "conflict", "character is not currently in the world");
    });
    const getInfo = vi.fn(async () => ({ lifecycle: "portal-space" as const }));
    const ctx = makeTaskContext({ client: { command, getInfo } });

    const res = await runSteer(
      ctx,
      { kind: "approach", target: 0x700070a4, arrivalDistance: 1.2, gait: "run" },
      2_500,
      10_000,
    );
    expect(res).toEqual({ outcome: "teleported" });
    expect(getInfo).toHaveBeenCalledTimes(1);
  });

  it("rethrows 409 not-in-world when lifecycle is not portal-space", async () => {
    const command = vi.fn(async () => {
      throw new LiveApiError(409, "conflict", "character is not currently in the world");
    });
    const getInfo = vi.fn(async () => ({ lifecycle: "character-selection" as const }));
    const ctx = makeTaskContext({ client: { command, getInfo } });

    await expect(
      runSteer(
        ctx,
        { kind: "approach", target: 0x700070a4, arrivalDistance: 1.2, gait: "run" },
        2_500,
        10_000,
      ),
    ).rejects.toThrow("character is not currently in the world");
  });

  it("returns teleported when a hot-swap steer hits 409 not-in-world during portal-space", async () => {
    const pos = makeWorldPos(0x00070179, 10, 10, 0);
    const command = vi
      .fn()
      .mockResolvedValueOnce({
        accepted: true,
        settled: false,
        timedOut: false,
        correlationId: 1,
        latestEventSeq: 1,
        outcome: null,
      })
      .mockRejectedValueOnce(
        new LiveApiError(409, "conflict", "character is not currently in the world"),
      );
    const getEvents = vi.fn(async () => ({ nextSeq: 1, events: [] }));
    const getSelf = vi.fn(async () => makeSelf(pos));
    const getInfo = vi.fn(async () => ({ lifecycle: "portal-space" as const }));
    const ctx = makeTaskContext({ client: { command, getEvents, getSelf, getInfo } });

    const res = await runSteer(
      ctx,
      { kind: "move-to", destination: pos, arrivalDistance: 1.2, finalHeading: null, gait: "run" },
      2_500,
      10_000,
      {
        onTick: async () => ({
          kind: "hot-swap",
          goal: {
            kind: "move-to",
            destination: pos,
            arrivalDistance: 1.2,
            finalHeading: null,
            gait: "run",
          },
        }),
      },
    );
    expect(res).toEqual({ outcome: "teleported" });
  });
});

describe("trimLeadingWaypoints", () => {
  it("preserves doorway threshold waypoints on entry while trimming already-passed doorways after crossing", () => {
    const outDoor = makeWorldPos(0xa9b4001e, 84.0, 130.0, 66.0);
    const inRoom = makeWorldPos(0xa9b40100, 84.0, 136.0, 66.0);

    // Still outdoors approaching the doorway (`A -> A -> B`): keep the doorway approach waypoint.
    const approaching = trimLeadingWaypoints(
      [outDoor, inRoom],
      makeWorldPos(0xa9b4001e, 84.0, 129.0, 66.0),
    );
    expect(approaching.waypoints).toHaveLength(2);

    // Already stepped inside room B past the outdoor doorway waypoint (`B -> A -> B`): trim `outDoor`
    // so hot-swap never whips the runner 180 degrees back outside.
    const crossed = trimLeadingWaypoints(
      [outDoor, inRoom],
      makeWorldPos(0xa9b40100, 84.0, 131.5, 66.0),
    );
    expect(crossed.waypoints).toEqual([inRoom]);

    // Outdoors BEFORE a short indoor tunnel (`out -> in -> out`) with runner not yet past `cur`:
    // do not skip the indoor waypoint even within 2.2m.
    const outFar = makeWorldPos(0xa9b4001e, 84.0, 140.0, 66.0);
    const beforeTunnel = trimLeadingWaypoints(
      [inRoom, outFar],
      makeWorldPos(0xa9b4001e, 84.0, 134.5, 66.0),
    );
    expect(beforeTunnel.waypoints).toHaveLength(2);
  });

  it("matchWatchedEntity skips GUIDs listed in excludeGuids", () => {
    const first = {
      guid: 0x75d473ea,
      name: "Inner Sanctum",
      category: "portal",
      isDead: false,
      container: null,
      wielder: null,
      distanceToSelf: 10,
      position: makeWorldPos(0x5d470103, 50, -50, 0),
    } as LiveApiSchemas["EntitySummary"];
    const second = {
      ...first,
      guid: 0x75d473e9,
      distanceToSelf: 20,
      position: makeWorldPos(0x5d470100, 30, -50, 0),
    };
    const matched = matchWatchedEntity(
      [first, second],
      { query: "Inner Sanctum", category: "portal", excludeGuids: new Set([first.guid]) },
      0x50000001,
    );
    expect(matched?.guid).toBe(second.guid);
  });

  it("jumpOffDropLip skips blind jumps when every preview answers unviable, but falls back on preview errors", async () => {
    const start = makeWorldPos(0x0164018e, 5, -31, -18);
    const landing = makeWorldPos(0x0164014e, 5, -31, -23.9);

    const rejectPreview = vi.fn(async () => ({
      kind: "jump-to" as const,
      reachable: false,
      reason: "blocked" as const,
      attempts: 1,
      landedPosition: start,
    }));
    const rejectCommand = vi.fn();
    const ctxRejected = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelf(start)),
        preview: rejectPreview,
        command: rejectCommand,
      },
    });
    expect(await jumpOffDropLip(ctxRejected, landing)).toBe("failed");
    expect(rejectPreview).toHaveBeenCalledTimes(3);
    expect(rejectCommand).not.toHaveBeenCalled();

    const errPreview = vi.fn(async () => {
      throw new Error("preview offline");
    });
    const fallbackCommand = vi.fn(async () => ({
      accepted: true,
      outcome: {
        kind: "jump" as const,
        outcome: "landed" as const,
        matchedTarget: true,
        position: landing,
      },
    }));
    const ctxFallback = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelf(start)),
        preview: errPreview,
        command: fallbackCommand,
      },
    });
    expect(await jumpOffDropLip(ctxFallback, landing)).toBe("cleared");
    expect(fallbackCommand).toHaveBeenCalledTimes(1);
  });

  it("jumpOffDropLip jumps straight to shifted lower preview landing without wasting lip hops", async () => {
    const start = makeWorldPos(0x5b450302, 14.6, 1.6, -18);
    const lipLanding = makeWorldPos(0x5b450300, 14.6, 1.6, -23.9);
    const shaftCenter = makeWorldPos(0x5b450300, 10, 0, -24);

    const preview = vi.fn(async () => ({
      kind: "jump-to" as const,
      reachable: false,
      reason: "blocked" as const,
      attempts: 1,
      landedPosition: shaftCenter,
    }));
    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => ({
      accepted: true,
      outcome: {
        kind: "jump" as const,
        outcome: "landed" as const,
        matchedTarget: true,
        position: cmd.kind === "jump-to" ? cmd.target : shaftCenter,
      },
    }));
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelf(start)),
        preview,
        command,
      },
    });

    expect(await jumpOffDropLip(ctx, lipLanding)).toBe("cleared");
    expect(command).toHaveBeenCalledTimes(1);
    const firstCmd = command.mock.calls[0]?.[0];
    expect(firstCmd).toMatchObject({ kind: "jump-to", target: shaftCenter });
  });

  it("jumpOffDropLip falls back to alternate cell floor center when raw lip previews all reject blocked", async () => {
    const start = makeWorldPos(0x5b4502e0, 54.5, -30, -42);
    const lipLanding = makeWorldPos(0x5b4502c6, 54.5, -30, -47.9);
    const floorCenter = makeWorldPos(0x5b4502c6, 60, -30, -48);

    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "jump-to" && req.target.coords.x === floorCenter.coords.x) {
        return {
          kind: "jump-to" as const,
          reachable: true,
          attempts: 1,
          landedPosition: floorCenter,
        };
      }
      return {
        kind: "jump-to" as const,
        reachable: false,
        reason: "blocked" as const,
        attempts: 1,
        landedPosition: start,
      };
    });
    const command = vi.fn(async (_cmd: LiveApiSchemas["ApiCommand"]) => ({
      accepted: true,
      outcome: {
        kind: "jump" as const,
        outcome: "landed" as const,
        matchedTarget: true,
        position: floorCenter,
      },
    }));
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelf(start)),
        preview,
        command,
      },
    });

    expect(await jumpOffDropLip(ctx, lipLanding, [floorCenter])).toBe("cleared");
    expect(command).toHaveBeenCalledTimes(1);
    const firstCmd = command.mock.calls[0]?.[0];
    expect(firstCmd).toMatchObject({ kind: "jump-to", target: floorCenter });
  });

  it("jumpOffDropLip aborts raw lip retries immediately when live failure returns a shifted lower predictedLanding", async () => {
    const start = makeWorldPos(0x5b4502fd, 4.6, -10.4, -30);
    const lipLanding = makeWorldPos(0x5b4502f5, 4.6, -10.4, -35.9);
    const shaftCenter = makeWorldPos(0x5b4502f5, 0, -10, -36);

    const preview = vi.fn(async () => ({
      kind: "jump-to" as const,
      reachable: true,
      attempts: 1,
      landedPosition: lipLanding,
    }));
    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "jump-to" && cmd.target.coords.x === lipLanding.coords.x) {
        return {
          accepted: true,
          outcome: {
            kind: "jump" as const,
            outcome: "rejected-unreachable" as const,
            matchedTarget: false,
            unreachableReason: "blocked" as const,
            predictedLanding: shaftCenter,
          },
        };
      }
      return {
        accepted: true,
        outcome: {
          kind: "jump" as const,
          outcome: "landed" as const,
          matchedTarget: true,
          position: shaftCenter,
        },
      };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelf(start)),
        preview,
        command,
      },
    });

    expect(await jumpOffDropLip(ctx, lipLanding)).toBe("cleared");
    expect(command).toHaveBeenCalledTimes(2);
    expect(command.mock.calls[0]?.[0]).toMatchObject({ kind: "jump-to", target: lipLanding });
    expect(command.mock.calls[1]?.[0]).toMatchObject({ kind: "jump-to", target: shaftCenter });
  });

  it("escapeEdgeDrop rejects same-Z unmatched hops without progress and accepts descent or target progress", async () => {
    const pos = makeWorldPos(0x0164018f, 0, 0, -18);
    const target = makeWorldPos(0x0164018f, 4, 0, -18);
    const sideways = makeWorldPos(0x0164018f, 0, 2, -18);
    const closer = makeWorldPos(0x0164018f, 2, 0, -18);
    const dropped = makeWorldPos(0x0164018f, 0.5, 0, -19);

    const mkCtx = (landed: LiveApiSchemas["WorldPosition"]) =>
      makeTaskContext({
        client: {
          preview: vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) =>
            req.kind === "jump-to"
              ? { kind: "jump-to" as const, reachable: true, landedPosition: target }
              : { kind: "raycast" as const, results: [] },
          ),
          command: vi.fn(async () => ({
            accepted: true,
            outcome: {
              kind: "jump" as const,
              outcome: "landed" as const,
              matchedTarget: false,
              position: landed,
            },
          })),
        },
      });

    expect(await escapeEdgeDrop(mkCtx(sideways), pos, [target], 1.5)).toBe("failed");
    expect(await escapeEdgeDrop(mkCtx(closer), pos, [target], 1.5)).toBe("escaped");
    expect(await escapeEdgeDrop(mkCtx(dropped), pos, [target], 1.5)).toBe("escaped");
  });

  it("navigateToPosition escalates stuck on repeated indoor edge-drop at the same spot", async () => {
    const start = makeWorldPos(0x0164018f, 0, 0, -18);
    const wp = makeWorldPos(0x0164018f, 4, 0, -18);
    const goal = makeWorldPos(0x01640108, 20, 0, -24);
    let steerCalls = 0;

    const preview = vi.fn(async (req: LiveApiSchemas["ApiPreviewRequest"]) => {
      if (req.kind === "path") {
        return {
          kind: "path" as const,
          reachable: true,
          reachedGoal: true,
          waypoints: [wp, goal],
          totalDistance: 20,
        };
      }
      if (req.kind === "jump-to") {
        return { kind: "jump-to" as const, reachable: true, landedPosition: wp };
      }
      return { kind: "raycast" as const, results: [] };
    });

    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "steer") {
        steerCalls++;
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          correlationId: steerCalls,
          outcome: {
            kind: "navigation" as const,
            finished: {
              correlationId: steerCalls,
              outcome: "stuck" as const,
              position: start,
              stuckDetail: { reason: "edge-drop" as const },
            },
          },
        };
      }
      if (cmd.kind === "jump-to") {
        return {
          accepted: true,
          outcome: {
            kind: "jump" as const,
            outcome: "landed" as const,
            matchedTarget: false,
            position: makeWorldPos(0x0164018f, 1.5, 0, -18),
          },
        };
      }
      return { accepted: true, settled: true };
    });

    const ctx = makeTaskContext({
      client: {
        ...baseNavClient(() => start, preview, command),
        getEvents: vi.fn(async () => ({
          nextSeq: steerCalls + 2,
          events: [
            {
              seq: steerCalls + 1,
              timestampMs: Date.now(),
              topic: "movement" as const,
              event: {
                kind: "navigation-finished" as const,
                finished: {
                  correlationId: steerCalls,
                  outcome: "stuck" as const,
                  position: start,
                  stuckDetail: { reason: "edge-drop" as const },
                },
              },
            },
          ],
        })),
      },
    });
    const res = await navigateToPosition(ctx, goal, { maxSteps: 20, maxDropHeight: 1.5 });
    expect(res.reached).toBe(false);
    expect(res.reason).toBe("stuck");
    // Attempt #1 escapes once; attempt #2 at the same spot escalates immediately (never loops 5x).
    expect(steerCalls).toBe(2);
  });
});

describe("normalizePlaceName", () => {
  it("strips apostrophes so qalabar matches Qalaba'r Portal", () => {
    expect(normalizePlaceName("Qalaba'r Portal")).toBe("qalabar");
    expect(normalizePlaceName("qalabar")).toBe("qalabar");
    expect(normalizePlaceName("Portal to Danby's Outpost")).toBe("danbys outpost");
  });
});

describe("findIndoorWalkableWaypoints", () => {
  const mkCell = (
    cellId: number,
    z: number,
    x: number,
    y: number,
    neighbors: Array<{ id: number; walkable?: boolean; isOutdoor?: boolean }>,
  ): LiveApiSchemas["CellTopologyView"] => ({
    cellId,
    origin: { x, y, z },
    floorPoint: { x, y, z },
    seenOutside: false,
    visibleCells: [],
    portals: neighbors.map((n) => ({
      center: { x, y, z },
      floorCenter: { x, y, z },
      height: 3,
      width: 3,
      minZ: z,
      isOutdoor: n.isOutdoor ?? false,
      otherCellId: n.isOutdoor ? null : n.id,
      traversal: n.walkable === false ? "drop" : "walk",
      vertices: [],
      walkable: n.walkable ?? true,
    })),
  });

  it("routes across connected walkable ramp cells instead of hopping vertically through a floor", () => {
    const cells = [
      mkCell(0x8a020273, 0, 70, -40, [{ id: 0x8a0201c4 }]),
      mkCell(0x8a0201c4, -2, 60, -40, [{ id: 0x8a020273 }, { id: 0x8a02015e }]),
      mkCell(0x8a02015e, -6, 60, -50, [{ id: 0x8a0201c4 }, { id: 0x8a020120 }]),
      mkCell(0x8a020120, -10, 70, -50, [{ id: 0x8a02015e }, { id: 0x8a020119 }]),
      mkCell(0x8a020119, -12, 70, -40, [{ id: 0x8a020120 }]),
    ];
    const wps = findIndoorWalkableWaypoints(
      cells,
      makeWorldPos(0x8a020273, 70, -40, 0),
      makeWorldPos(0x8a020119, 70, -40, -12),
    );
    expect(wps.map((w) => w.landblockId)).toEqual([0x8a0201c4, 0x8a02015e, 0x8a020120]);
  });

  it("returns [] when upper and lower floors have no walkable portal path", () => {
    const cells = [
      mkCell(0x8a020273, 0, 70, -40, [{ id: 0x8a020119, walkable: false }]),
      mkCell(0x8a020119, -12, 70, -40, []),
    ];
    expect(
      findIndoorWalkableWaypoints(
        cells,
        makeWorldPos(0x8a020273, 70, -40, 0),
        makeWorldPos(0x8a020119, 70, -40, -12),
      ),
    ).toEqual([]);
  });
});

describe("navigateToPosition noclip arrival and portal matching", () => {
  it("does not falsely arrive on noclip when indoors directly beneath an outdoor destination (dz=8.8m)", async () => {
    let pos = makeWorldPos(0x1134014f, 100, 100, 42.0);
    const outdoorDest = makeWorldPos(0x1134000d, 100, 100, 50.8);
    let steerCalls = 0;
    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () => makeSelf(pos)),
        getEntities: vi.fn(async () => []),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer") {
            steerCalls += 1;
            pos = outdoorDest;
          }
          return { accepted: true, outcome: { kind: "steer", reached: true } };
        }),
      },
    });
    const res = await navigateToPosition(ctx, outdoorDest, {
      arrivalDistance: 2.0,
      maxSteps: 3,
    });
    expect(steerCalls).toBeGreaterThanOrEqual(1);
    expect(res.reached).toBe(true);
    expect(res.finalDistance).toBe(0);
  });

  it("requires matching indoor cellId before reporting arrival on noclip", async () => {
    let pos = makeWorldPos(0x1134014e, 100.0, 100.0, 42.0);
    const dest = makeWorldPos(0x1134014f, 100.5, 100.0, 42.0);
    let steerCalls = 0;
    const ctx = makeTaskContext({
      preset: "tui",
      client: {
        getSelf: vi.fn(async () => makeSelf(pos)),
        getEntities: vi.fn(async () => []),
        getWorldCells: vi.fn(async () => ({ cells: [] })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "steer") {
            steerCalls += 1;
            pos = dest;
          }
          return { accepted: true, outcome: { kind: "steer", reached: true } };
        }),
      },
    });
    const res = await navigateToPosition(ctx, dest, {
      arrivalDistance: 2.0,
      maxSteps: 3,
    });
    expect(steerCalls).toBeGreaterThanOrEqual(1);
    expect(res.reached).toBe(true);
  });

  it("matches settlement-suffixed town queries to shortened portal names at lowest rank", () => {
    const plateauPortal = {
      guid: 0x70007030,
      name: "Plateau Portal",
      category: "portal",
      distanceToSelf: 60,
    } as unknown as LiveApiSchemas["EntitySummary"];
    expect(matchPortalEntity([plateauPortal], "Plateau Village")?.guid).toBe(0x70007030);

    // An exact match still outranks the stripped-suffix fallback.
    const exactPortal = {
      guid: 0x70007031,
      name: "Plateau Village Portal",
      category: "portal",
      distanceToSelf: 80,
    } as unknown as LiveApiSchemas["EntitySummary"];
    expect(matchPortalEntity([plateauPortal, exactPortal], "Plateau Village")?.guid).toBe(
      0x70007031,
    );
  });
});
