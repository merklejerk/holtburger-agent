import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { navigateToPosition, OUTDOOR_SLOPE_TIERS } from "../src/sdk/nav.js";
import { openOrPickDoor, trimLeadingWaypoints } from "../src/sdk/nav-primitives.js";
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
});
