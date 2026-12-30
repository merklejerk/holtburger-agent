import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { makeEntity, makeSelfView, makeTaskContext, makeWorldPos } from "./helpers.js";

const mockNavigateToPosition = vi.fn();
const mockNavigateToEntity = vi.fn();
const mockEnterPortal = vi.fn();
const mockEngageCombat = vi.fn();

vi.mock("../src/sdk/nav.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sdk/nav.js")>();
  return {
    ...actual,
    navigateToPosition: (...args: unknown[]) => mockNavigateToPosition(...args),
    navigateToEntity: (...args: unknown[]) => mockNavigateToEntity(...args),
    enterPortal: (...args: unknown[]) => mockEnterPortal(...args),
  };
});

vi.mock("../src/sdk/combat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/sdk/combat.js")>();
  return {
    ...actual,
    engageCombat: (...args: unknown[]) => mockEngageCombat(...args),
  };
});

import {
  chooseFleeDestination,
  escalateWithPayload,
  fleeToSafety,
  formatNearbyPois,
  restToRecoverVitals,
  SAME_FLOOR_POI_MAX_DZ,
  survivalConfigForPosture,
  traverse,
} from "../src/sdk/traverse.js";

describe("traverse policy coordinator", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("resumes monotonically from remaining destinations after clearing a mid-route blocker", async () => {
    const cellA = makeWorldPos(0x01f50101, 10);
    const cellB = makeWorldPos(0x01f50102, 20);
    const cellC = makeWorldPos(0x01f50103, 30);

    // Leg 1 completes cellA, then gets blocked by hostile 555 en route to cellB.
    mockNavigateToPosition
      .mockResolvedValueOnce({
        reached: false,
        reason: "blocked-by-hostiles",
        steps: 2,
        completedDestinations: 1,
        finalDistance: 12,
        blockingGuids: [555],
      })
      .mockResolvedValueOnce({
        reached: true,
        reason: "arrived",
        steps: 2,
        completedDestinations: 2,
        finalDistance: 0.5,
      });

    mockEngageCombat.mockResolvedValueOnce({
      kills: 1,
      style: "magic",
      reason: "single-done",
      lastTargetGuid: 555,
    });

    const ctx = makeTaskContext();
    const res = await traverse(ctx, [cellA, cellB, cellC], {
      goalLabel: "Throne Room",
      policy: { combat: "rush", doors: "open-only", survival: "sprint", holdOnEscalate: false },
    });

    expect(res.reached).toBe(true);
    expect(res.kills).toBe(1);
    expect(res.steps).toBe(4);
    expect(mockEngageCombat).toHaveBeenCalledTimes(1);
    // Second navigateToPosition must resume at cellB (with nextDestinations: [cellC]), not backtrack to cellA.
    expect(mockNavigateToPosition).toHaveBeenNthCalledWith(
      2,
      ctx,
      cellB,
      expect.objectContaining({ nextDestinations: [cellC] }),
    );
  });

  it("emits target-not-found (not stuck) when a spotted kill target fails to die", async () => {
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "spotted-target",
      steps: 1,
      completedDestinations: 0,
      finalDistance: 12,
      spottedEntity: makeEntity({
        guid: 777,
        name: "Tenkarrdun Hellfire",
        distanceToSelf: 12,
        position: makeWorldPos(0x80800001, 12),
      }),
    });
    mockEngageCombat.mockResolvedValueOnce({
      kills: 0,
      style: "magic",
      reason: "cleared",
      lastTargetGuid: null,
    });

    const ctx = makeTaskContext();
    const res = await traverse(ctx, [makeWorldPos(0x80800001, 50)], {
      goalLabel: "90.3N, 46.3E",
      policy: {
        combat: "defensive",
        holdOnEscalate: false,
        watch: { kind: "seek-entity", query: "Hellfire", onSpot: "kill" },
      },
    });

    expect(res.reached).toBe(false);
    expect(res.escalation?.code).toBe("target-not-found");
    expect(ctx.escalate).toHaveBeenCalledTimes(1);
  });

  it("escalateWithPayload emits typed payload and holds safely until aborted", async () => {
    const controller = new AbortController();
    const ctx = makeTaskContext({
      signal: controller.signal,
      client: {
        getSpells: async () => [],
        getInventory: async () => ({ containers: [], mainPack: [], openWorldContainer: null }),
        getEquipment: async () => ({ items: [] }),
        getSelfSheet: async () => null,
        getSelf: async () => {
          controller.abort();
          return makeSelfView();
        },
      },
    });

    const payload = {
      code: "path-unreachable" as const,
      state: "holding" as const,
      engineReason: "goal-off-mesh",
      position: { cellId: 32833888, outdoorCoords: null },
      remainingGoal: "indoor cell 32833828",
    };

    await escalateWithPayload(
      ctx,
      "Failed to reach cell 32833828",
      payload,
      survivalConfigForPosture("sprint"),
      5_000,
    );

    expect(ctx.escalate).toHaveBeenCalledWith("Failed to reach cell 32833828", payload);
    expect(ctx.hud.setProgress).toHaveBeenCalled();
  });

  it("reports the actual failing intermediate cell in 4-byte hex on multi-cell escalations", async () => {
    const unreachableFirst = makeWorldPos(0x8a020269, 70, 3, 0);
    const reachableLast = makeWorldPos(0x8a020184, 0, -70, 0.3);

    mockNavigateToPosition.mockResolvedValueOnce({
      reached: false,
      reason: "no-path",
      engineFailureReason: "goal-unreachable",
      steps: 0,
      completedDestinations: 0,
      finalDistance: null,
    });

    const ctx = makeTaskContext();
    const res = await traverse(ctx, [unreachableFirst, reachableLast], {
      goalLabel: "indoor cell 0x8A020184",
      policy: { combat: "rush", doors: "open-only", survival: "sprint", holdOnEscalate: false },
    });

    expect(res.reached).toBe(false);
    expect(res.escalation?.remainingGoal).toBe(
      "indoor cell 0x8A020269 (en route to indoor cell 0x8A020184)",
    );
    expect(ctx.escalate).toHaveBeenCalledWith(
      "Failed to reach indoor cell 0x8A020269 (en route to indoor cell 0x8A020184) (path-unreachable:goal-unreachable after 0 legs).",
      res.escalation,
    );
  });

  it("invokes onCombatCleared after inline combat clears hostiles before resuming travel", async () => {
    mockNavigateToPosition
      .mockResolvedValueOnce({
        reached: false,
        reason: "blocked-by-hostiles",
        steps: 1,
        completedDestinations: 0,
        finalDistance: 12,
        blockingGuids: [0x80001001],
      })
      .mockResolvedValueOnce({
        reached: true,
        reason: "arrived",
        steps: 1,
        completedDestinations: 1,
        finalDistance: 0.5,
      });
    mockEngageCombat.mockResolvedValueOnce({
      kills: 2,
      style: "magic",
      reason: "cleared",
      lastTargetGuid: 0x80001001,
    });

    const onCombatCleared = vi.fn().mockResolvedValue(undefined);
    const ctx = makeTaskContext();
    const res = await traverse(ctx, [makeWorldPos(0x58600178, 120, 0, 0)], {
      goalLabel: "Bubba's Room",
      policy: { combat: "clear", doors: "open-only", survival: "balanced" },
      onCombatCleared,
    });

    expect(res.reached).toBe(true);
    expect(res.kills).toBe(2);
    expect(onCombatCleared).toHaveBeenCalledTimes(1);
    expect(onCombatCleared).toHaveBeenCalledWith(2);
  });

  it("distinguishes regular locked-door from lever-locked-door escalations", async () => {
    const dest = makeWorldPos(0x01ae0385, 40, -96, 6);

    mockNavigateToPosition.mockResolvedValueOnce({
      reached: false,
      reason: "locked-door",
      steps: 1,
      completedDestinations: 0,
      finalDistance: 5,
      blockingDoorGuid: 0x701ae079,
    });
    const ctxRegular = makeTaskContext();
    const resRegular = await traverse(ctxRegular, [dest], {
      goalLabel: "indoor cell 0x01AE0385",
      policy: { holdOnEscalate: false },
    });
    expect(resRegular.escalation?.code).toBe("locked-door");

    mockNavigateToPosition.mockResolvedValueOnce({
      reached: false,
      reason: "lever-locked-door",
      steps: 1,
      completedDestinations: 0,
      finalDistance: 5,
      blockingDoorGuid: 0x7015e041,
    });
    const ctxLever = makeTaskContext();
    const resLever = await traverse(ctxLever, [dest], {
      goalLabel: "indoor cell 0x01AE0385",
      policy: { holdOnEscalate: false },
    });
    expect(resLever.escalation?.code).toBe("lever-locked-door");
  });

  it("escalates portal-rejected with server refusal detail when seek-portal hits a gated portal", async () => {
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "spotted-target",
      steps: 1,
      completedDestinations: 0,
      finalDistance: 1.0,
      spottedEntity: makeEntity({
        guid: 0x78a02091,
        name: "Mite Maze",
        category: "portal",
        distanceToSelf: 1.0,
        position: makeWorldPos(0x8a0201b6, 40, -80, 0.25),
      }),
    });
    mockEnterPortal.mockResolvedValueOnce({
      entered: false,
      reason: "portal-rejected",
      detail: "You must complete quest to use portal.",
      weenieError: "YouMustCompleteQuestToUsePortal",
    });

    const ctx = makeTaskContext();
    const res = await traverse(ctx, [makeWorldPos(0x8a020184, 0, -70, 0.3)], {
      goalLabel: "indoor cell 0x8A020184",
      policy: {
        holdOnEscalate: false,
        watch: { kind: "seek-portal", query: "Mite Maze", enter: true },
      },
    });

    expect(res.reached).toBe(false);
    expect(res.escalation?.code).toBe("portal-rejected");
    expect(res.escalation?.engineReason).toBe("You must complete quest to use portal.");
  });

  it("flee posture forwards ignoreHostileBlockers and never invokes inline combat", async () => {
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "arrived",
      steps: 1,
      completedDestinations: 1,
      finalDistance: 1.0,
    });
    const ctx = makeTaskContext();
    const res = await traverse(ctx, [makeWorldPos(0x312f000a, 50, 50, 10)], {
      goalLabel: "64.2S, 62.6W",
      policy: { combat: "flee" },
    });
    expect(res.reached).toBe(true);
    expect(mockEngageCombat).not.toHaveBeenCalled();
    expect(mockNavigateToPosition).toHaveBeenCalledWith(
      ctx,
      expect.anything(),
      expect.objectContaining({ ignoreHostileBlockers: true }),
    );
  });

  it("chooseFleeDestination points away from the distance-weighted hostile centroid across landblock seams and supports rotation", () => {
    const selfPos = makeWorldPos(0x31310010, 4, 96, 10);
    // Pack sits across the western landblock seam (0x3031, x=190 -> 6m west of self).
    // Flee destination must move east (+X), not wrap west by 186m.
    const dest = chooseFleeDestination(
      selfPos,
      [
        makeEntity({ guid: 1, position: makeWorldPos(0x30310010, 190, 96, 10), isHostile: true }),
        makeEntity({ guid: 2, position: makeWorldPos(0x30310010, 188, 98, 10), isHostile: true }),
      ],
      60,
    );
    expect(dest.landblockId >>> 16).toBe(0x3131);
    expect(dest.coords.x).toBeGreaterThan(selfPos.coords.x + 50);

    // Rotating by +90 deg turns an east (+X) heading into north (+Y).
    const rotated = chooseFleeDestination(
      selfPos,
      [makeEntity({ guid: 1, position: makeWorldPos(0x30310010, 190, 96, 10), isHostile: true })],
      60,
      Math.PI / 2,
    );
    expect(rotated.coords.y).toBeGreaterThan(selfPos.coords.y + 50);
  });

  it("fleeToSafety rotates heading after an unreachable 0m direction instead of repeating it", async () => {
    const startPos = makeWorldPos(0x31310010, 96, 96, 10);
    const safePos = makeWorldPos(0x31310018, 160, 150, 10);
    let escapedYet = false;

    mockNavigateToPosition
      .mockResolvedValueOnce({
        reached: false,
        reason: "no-path",
        steps: 1,
        completedDestinations: 0,
        finalDistance: 85,
      })
      .mockImplementationOnce(async () => {
        escapedYet = true;
        return {
          reached: true,
          reason: "arrived",
          steps: 1,
          completedDestinations: 1,
          finalDistance: 4,
        };
      });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn().mockImplementation(async () =>
          makeSelfView({
            combatMode: "peace",
            position: escapedYet ? safePos : startPos,
          }),
        ),
        getCombat: vi.fn().mockImplementation(async () => ({
          combatMode: "peace",
          state: "idle",
          target: null,
          profile: null,
          recentAttackers: escapedYet ? [] : [99],
        })),
        getEntities: vi.fn().mockImplementation(async () =>
          escapedYet
            ? []
            : [
                makeEntity({
                  guid: 99,
                  position: makeWorldPos(0x31310010, 96, 104, 10),
                  isHostile: true,
                  distanceToSelf: 8,
                }),
              ],
        ),
        getInventory: vi.fn().mockResolvedValue({ containers: [] }),
        getEquipment: vi.fn().mockResolvedValue({ items: [] }),
        getSelfSheet: vi.fn().mockResolvedValue(null),
        getSpells: vi.fn().mockResolvedValue([]),
      },
    });

    const res = await fleeToSafety(ctx, { maxHops: 2, recoverVitals: false });
    expect(res.escaped).toBe(true);
    expect(res.hops).toBe(1);
    expect(mockNavigateToPosition).toHaveBeenCalledTimes(2);
    const firstDest = mockNavigateToPosition.mock.calls[0]?.[1];
    const secondDest = mockNavigateToPosition.mock.calls[1]?.[1];
    expect(secondDest).not.toEqual(firstDest);
  });

  it("raises active combat stance when traversing near hostiles instead of staying in peace mode", async () => {
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "arrived",
      steps: 1,
      completedDestinations: 1,
      finalDistance: 0.5,
    });
    const command = vi.fn().mockResolvedValue({
      accepted: true,
      settled: true,
      outcome: { kind: "combat-mode", mode: "missile", matched: true },
    });
    const ctx = makeTaskContext({
      client: {
        command,
        getSelf: vi.fn().mockResolvedValue(
          makeSelfView({
            combatMode: "peace",
            position: makeWorldPos(0x01fd010e, 80, -110, -18),
          }),
        ),
        getEntities: vi.fn().mockResolvedValue([
          makeEntity({
            guid: 0x81000001,
            name: "Lich",
            isHostile: true,
            isDead: false,
            distanceToSelf: 10,
            position: makeWorldPos(0x01fd010e, 82, -108, -18),
          }),
        ]),
        getEquipment: vi.fn().mockResolvedValue({
          items: [{ guid: 0x817cfcf3, name: "Lilitha's Bow", slots: ["missile-weapon"] }],
        }),
      },
    });

    const res = await traverse(ctx, [makeWorldPos(0x01fd0107, 60, -110, -18)], {
      goalLabel: "indoor cell 0x01FD0107",
      policy: { combat: "rush", holdOnEscalate: false },
    });

    expect(res.reached).toBe(true);
    expect(command).toHaveBeenCalledWith(
      { kind: "set-combat-mode", mode: "missile" },
      expect.anything(),
      expect.anything(),
    );
  });

  it("fleeToSafety marks escaped=true when 0 hostiles remain nearby even if recentAttackers has a stale GUID", async () => {
    const safePos = makeWorldPos(0x31310018, 160, 150, 10);
    const ctx = makeTaskContext({
      client: {
        getSelf: vi
          .fn()
          .mockResolvedValue(makeSelfView({ combatMode: "missile", position: safePos })),
        getCombat: vi.fn().mockResolvedValue({
          combatMode: "missile",
          state: "idle",
          target: null,
          profile: null,
          recentAttackers: [0x8100_9999],
        }),
        getEntities: vi.fn().mockResolvedValue([]),
        getInventory: vi.fn().mockResolvedValue({ containers: [] }),
        getEquipment: vi.fn().mockResolvedValue({ items: [] }),
        getSelfSheet: vi.fn().mockResolvedValue(null),
        getSpells: vi.fn().mockResolvedValue([]),
      },
    });

    const res = await fleeToSafety(ctx, { recoverVitals: false });
    expect(res.escaped).toBe(true);
    expect(res.remainingHostiles).toBe(0);
  });

  it("fleeToSafety marks escaped=false when death/teleport shifts across landblocks", async () => {
    const dungeonPos = makeWorldPos(0x003e01a0, 10, 10, 0);
    const townLifestonePos = makeWorldPos(0xa9b40019, 100, 100, 10);
    const getSelf = vi
      .fn()
      .mockResolvedValueOnce(makeSelfView({ combatMode: "melee", position: dungeonPos }))
      .mockResolvedValue(makeSelfView({ combatMode: "peace", position: townLifestonePos }));
    const beat = vi.fn();
    const ctx = makeTaskContext({
      client: {
        getSelf,
        getCombat: vi.fn().mockResolvedValue({
          combatMode: "peace",
          state: "idle",
          target: null,
          profile: null,
          recentAttackers: [],
        }),
        getEntities: vi.fn().mockResolvedValue([]),
        getInventory: vi.fn().mockResolvedValue({ containers: [] }),
        getEquipment: vi.fn().mockResolvedValue({ items: [] }),
        getSelfSheet: vi.fn().mockResolvedValue(null),
        getSpells: vi.fn().mockResolvedValue([]),
      },
    });
    ctx.beat = beat;

    const res = await fleeToSafety(ctx, { recoverVitals: false });
    expect(res.escaped).toBe(false);
    expect(beat).toHaveBeenCalledWith(
      "nav",
      expect.stringContaining("teleport/death"),
      expect.objectContaining({ teleported: true, escaped: false }),
    );
  });

  it("restToRecoverVitals lies down out of combat and always cancels rest posture", async () => {
    const command = vi.fn().mockResolvedValue({
      accepted: true,
      settled: true,
      outcome: { kind: "combat-mode", mode: "peace", matched: true },
    });
    const getSelf = vi
      .fn()
      .mockResolvedValueOnce(
        makeSelfView({
          combatMode: "melee",
          health: 90,
          healthMax: 140,
          stamina: 40,
          staminaMax: 160,
        }),
      )
      .mockResolvedValue(
        makeSelfView({
          combatMode: "peace",
          health: 135,
          healthMax: 140,
          stamina: 145,
          staminaMax: 160,
        }),
      );
    const ctx = makeTaskContext({
      client: {
        command,
        getSelf,
        getEntities: vi.fn().mockResolvedValue([]),
      },
    });
    const res = await restToRecoverVitals(ctx, { maxWaitMs: 5_000 });
    expect(res.recovered).toBe(true);
    expect(res.threatened).toBe(false);
    expect(command).toHaveBeenCalledWith(
      { kind: "set-rest-posture", posture: "lying" },
      expect.anything(),
      expect.anything(),
    );
    expect(command).toHaveBeenCalledWith({ kind: "cancel-rest-posture" }, expect.anything());
  });

  it("restToRecoverVitals refuses to lie down when a hostile is nearby", async () => {
    const command = vi.fn();
    const ctx = makeTaskContext({
      client: {
        command,
        getSelf: vi.fn().mockResolvedValue(
          makeSelfView({
            combatMode: "melee",
            health: 80,
            healthMax: 140,
            stamina: 30,
            staminaMax: 160,
          }),
        ),
        getEntities: vi.fn().mockResolvedValue([
          makeEntity({
            guid: 999,
            name: "Olthoi",
            isHostile: true,
            isDead: false,
            distanceToSelf: 10,
          }),
        ]),
      },
    });
    const res = await restToRecoverVitals(ctx, { safeRadiusM: 20 });
    expect(res.recovered).toBe(false);
    expect(res.threatened).toBe(true);
    expect(command).not.toHaveBeenCalled();
  });

  it("restToRecoverVitals exits immediately when dead or rest posture is rejected, and restores dungeon combat stance", async () => {
    // 1. Dead character -> returns immediately without commands.
    const deadCmd = vi.fn();
    const deadCtx = makeTaskContext({
      client: {
        command: deadCmd,
        getSelf: vi
          .fn()
          .mockResolvedValue(
            makeSelfView({ health: 0, healthMax: 140, stamina: 0, staminaMax: 160 }),
          ),
        getEntities: vi.fn().mockResolvedValue([]),
      },
    });
    const deadRes = await restToRecoverVitals(deadCtx);
    expect(deadRes).toEqual({
      recovered: false,
      threatened: false,
      restedMs: 0,
      remainingHostiles: 0,
    });
    expect(deadCmd).not.toHaveBeenCalled();

    // 2. Rejected set-rest-posture -> does not sleep for maxWaitMs and restores dungeon combat stance.
    const dungeonPos = makeWorldPos(0x003e01a0, 10, 10, 0);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const rejectCmd = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "set-rest-posture") {
        return {
          accepted: false,
          settled: false,
          timedOut: false,
          correlationId: null,
          outcome: null,
        };
      }
      if (cmd.kind === "set-combat-mode") {
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          correlationId: 1,
          outcome: { kind: "combat-mode" as const, mode: cmd.mode, matched: true },
        };
      }
      return { accepted: true, settled: true, timedOut: false, correlationId: 2, outcome: null };
    });
    const rejectCtx = makeTaskContext({
      client: {
        command: rejectCmd,
        getSelf: vi
          .fn()
          .mockResolvedValueOnce(
            makeSelfView({
              combatMode: "melee",
              position: dungeonPos,
              health: 70,
              healthMax: 140,
              stamina: 40,
              staminaMax: 160,
            }),
          )
          .mockResolvedValue(
            makeSelfView({
              combatMode: "peace",
              position: dungeonPos,
              health: 70,
              healthMax: 140,
              stamina: 40,
              staminaMax: 160,
            }),
          ),
        getEntities: vi.fn().mockResolvedValue([]),
        getEquipment: vi.fn().mockResolvedValue({ items: [] }),
      },
    });
    rejectCtx.sleep = sleep;
    const rejRes = await restToRecoverVitals(rejectCtx, { maxWaitMs: 12_000 });
    expect(rejRes.recovered).toBe(false);
    expect(sleep).not.toHaveBeenCalled();
    expect(rejectCmd).toHaveBeenCalledWith(
      { kind: "set-combat-mode", mode: "melee" },
      expect.anything(),
      expect.anything(),
    );
  });

  it("fleeToSafety tries distinct indoor candidate cells when the first escape cell fails to move", async () => {
    const startPos = makeWorldPos(0x019e0100, 0, 0, 0);
    const farCell1 = {
      cellId: 0x019e0110,
      floorPoint: { x: 40, y: 0, z: 0 },
      origin: { x: 40, y: 0, z: 0 },
      seenOutside: false,
      visibleCells: [],
      portals: [],
    };
    const farCell2 = {
      cellId: 0x019e0120,
      floorPoint: { x: 25, y: 20, z: 0 },
      origin: { x: 25, y: 20, z: 0 },
      seenOutside: false,
      visibleCells: [],
      portals: [],
    };
    let escapedYet = false;
    mockNavigateToPosition
      .mockResolvedValueOnce({
        reached: false,
        reason: "stuck",
        steps: 1,
        completedDestinations: 0,
        finalDistance: 40,
      })
      .mockImplementationOnce(async () => {
        escapedYet = true;
        return {
          reached: true,
          reason: "arrived",
          steps: 1,
          completedDestinations: 1,
          finalDistance: 1.5,
        };
      });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn().mockImplementation(async () =>
          makeSelfView({
            combatMode: "melee",
            position: escapedYet ? makeWorldPos(0x019e0120, 25, 20, 0) : startPos,
          }),
        ),
        getCombat: vi.fn().mockImplementation(async () => ({
          combatMode: "melee",
          state: "idle",
          target: null,
          profile: null,
          recentAttackers: escapedYet ? [] : [99],
        })),
        getEntities: vi.fn().mockImplementation(async () =>
          escapedYet
            ? []
            : [
                makeEntity({
                  guid: 99,
                  position: makeWorldPos(0x019e0100, 2, 0, 0),
                  isHostile: true,
                  distanceToSelf: 2,
                }),
              ],
        ),
        getWorldCells: vi.fn().mockResolvedValue({
          cells: [
            {
              cellId: 0x019e0100,
              floorPoint: { x: 0, y: 0, z: 0 },
              origin: { x: 0, y: 0, z: 0 },
              seenOutside: false,
              visibleCells: [],
              portals: [],
            },
            farCell1,
            farCell2,
          ],
        }),
        getInventory: vi.fn().mockResolvedValue({ containers: [] }),
        getEquipment: vi.fn().mockResolvedValue({ items: [] }),
        getSelfSheet: vi.fn().mockResolvedValue(null),
        getSpells: vi.fn().mockResolvedValue([]),
      },
    });

    const res = await fleeToSafety(ctx, { maxHops: 2, recoverVitals: false });
    expect(res.escaped).toBe(true);
    expect(mockNavigateToPosition).toHaveBeenCalledTimes(2);
    expect(mockNavigateToPosition.mock.calls[0]?.[1]?.landblockId).toBe(0x019e0110);
    expect(mockNavigateToPosition.mock.calls[1]?.[1]?.landblockId).toBe(0x019e0120);
  });

  it("peels active same-floor attackers under defensive posture instead of dragging them", async () => {
    const attacker = makeEntity({
      guid: 901,
      name: "Olthoi Eviscerator",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 4,
      position: makeWorldPos(0x027d0110, 10),
    });
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "arrived",
      steps: 1,
      completedDestinations: 1,
      finalDistance: 0.5,
    });
    mockEngageCombat.mockResolvedValueOnce({
      kills: 1,
      style: "melee",
      reason: "cleared",
      lastTargetGuid: 901,
    });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn().mockResolvedValue(makeSelfView({ position: makeWorldPos(0x027d0100, 0) })),
        getEntities: vi.fn().mockResolvedValueOnce([attacker]).mockResolvedValueOnce([]),
        getWorldCells: vi.fn().mockResolvedValue({ cells: [] }),
        getInventory: vi.fn().mockResolvedValue({ containers: [] }),
        getEquipment: vi.fn().mockResolvedValue({ items: [] }),
        getSelfSheet: vi.fn().mockResolvedValue(null),
        getSpells: vi.fn().mockResolvedValue([]),
      },
    });

    const res = await traverse(ctx, [makeWorldPos(0x027d0110, 20)], {
      goalLabel: "LVL -6",
      policy: {
        combat: "defensive",
        doors: "open-only",
        survival: "balanced",
        holdOnEscalate: false,
      },
    });

    expect(res.reached).toBe(true);
    expect(res.kills).toBe(1);
    expect(mockEngageCombat).toHaveBeenCalledWith(
      ctx,
      expect.objectContaining({ defensiveOnly: true, maxKills: 3 }),
    );
  });

  it("escalates overwhelmed and flees instead of returning reached when arriving surrounded", async () => {
    const attackers = [1, 2, 3, 4].map((i) =>
      makeEntity({
        guid: 910 + i,
        name: "Olthoi Eviscerator",
        isHostile: true,
        isTargetingSelf: true,
        distanceToSelf: 2 + i * 0.2,
        position: makeWorldPos(0x027d0110, 20 + i),
      }),
    );
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "arrived",
      steps: 1,
      completedDestinations: 1,
      finalDistance: 0.5,
    });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi
          .fn()
          .mockResolvedValue(makeSelfView({ position: makeWorldPos(0x027d0110, 20) })),
        getEntities: vi.fn().mockResolvedValue(attackers),
        getWorldCells: vi.fn().mockResolvedValue({ cells: [] }),
        getInventory: vi.fn().mockResolvedValue({ containers: [] }),
        getEquipment: vi.fn().mockResolvedValue({ items: [] }),
        getSelfSheet: vi.fn().mockResolvedValue(null),
        getSpells: vi.fn().mockResolvedValue([]),
      },
    });

    const res = await traverse(ctx, [makeWorldPos(0x027d0110, 20)], {
      goalLabel: "LVL -6",
      policy: { combat: "rush", doors: "open-only", survival: "balanced", holdOnEscalate: false },
    });

    expect(res.reached).toBe(false);
    expect(res.reason).toBe("escalated");
    expect(res.escalation?.code).toBe("overwhelmed");
    expect(ctx.escalate).toHaveBeenCalledTimes(1);
  });

  it("escalates after two consecutive stalled clears across pre-leg and clear-watch even on different targets", async () => {
    const mobA = makeEntity({
      guid: 0x80007d82,
      name: "Tusker Guard",
      category: "monster",
      isHostile: true,
      distanceToSelf: 2.0,
      position: makeWorldPos(0x5a4801d8, 2, 0, 0),
    });
    const mobB = makeEntity({
      guid: 0x80008495,
      name: "Tusker Guard",
      category: "monster",
      isHostile: true,
      distanceToSelf: 2.4,
      position: makeWorldPos(0x5a4801d8, 2.4, 0, 0),
    });

    // After pre-leg suppresses mobA, leg 1 makes no destination progress yet; iteration 2
    // re-enters pre-leg with mobA suppressed and mobB still eligible.
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "arrived",
      steps: 1,
      completedDestinations: 0,
      finalDistance: 10,
    });
    // First stall in pre-leg clear (mobA), second stall in pre-leg clear (mobB) -> must escalate.
    mockEngageCombat
      .mockResolvedValueOnce({
        kills: 0,
        style: "melee",
        reason: "stalled",
        lastTargetGuid: mobA.guid,
        stallDetails: {
          targetGuid: mobA.guid,
          targetName: mobA.name,
          distanceM: 2.0,
          deltaZ: 0,
          combatMode: "melee",
          lastTargetHp: 1,
          noProgressMs: 4200,
          actionCancelledCount: 6,
          lastAttackError: "ActionCancelled",
        },
      })
      .mockResolvedValueOnce({
        kills: 0,
        style: "melee",
        reason: "stalled",
        lastTargetGuid: mobB.guid,
        stallDetails: {
          targetGuid: mobB.guid,
          targetName: mobB.name,
          distanceM: 2.4,
          deltaZ: 0,
          combatMode: "melee",
          lastTargetHp: 1,
          noProgressMs: 4300,
          actionCancelledCount: 6,
          lastAttackError: "ActionCancelled",
        },
      });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ combatMode: "melee", position: makeWorldPos(0x5a4801d8, 0, 0, 0) }),
        ),
        getEntities: vi.fn(async () => [mobA, mobB]),
        getEquipment: vi.fn(async () => ({ items: [] })),
        command: vi.fn(async () => ({ accepted: true })),
      },
    });

    const res = await traverse(ctx, [makeWorldPos(0x5a4801d6, 10, 0, 0)], {
      goalLabel: "indoor cell 0x5A4801D6",
      policy: {
        combat: "clear",
        doors: "open-and-pick",
        survival: "balanced",
        holdOnEscalate: false,
      },
    });

    expect(res.reached).toBe(false);
    expect(res.reason).toBe("escalated");
    expect(res.escalation?.code).toBe("stuck");
    expect(res.escalation?.engineReason).toBe("combat-stalled:ActionCancelled:0x80008495");
    expect(mockEngageCombat).toHaveBeenCalledTimes(2);
    expect(ctx.escalate).toHaveBeenCalledTimes(1);
  });
});

describe("formatNearbyPois", () => {
  it("annotates cellId/deltaZ/sameFloor and sorts same-floor POIs ahead of ceiling doors", () => {
    const selfPos = makeWorldPos(0xb96b0106, 89, 183, 4.8);
    const upperDoor = makeEntity({
      guid: 0x7b96b002,
      name: "Sliding Door",
      category: "door",
      distanceToSelf: 3.7,
      position: makeWorldPos(0xb96b010b, 88.9, 183.05, 4.8 + SAME_FLOOR_POI_MAX_DZ + 1.2),
    });
    const sameFloorNpc = makeEntity({
      guid: 0x80001a6e,
      name: "Te Ven",
      category: "npc",
      distanceToSelf: 9.1,
      position: makeWorldPos(0xb96b0106, 80.6, 187.0, 4.8),
    });

    const pois = formatNearbyPois([upperDoor, sameFloorNpc], selfPos);
    expect(pois[0]).toMatchObject({
      guid: 0x80001a6e,
      cellId: "0xB96B0106",
      deltaZ: 0,
      sameFloor: true,
    });
    expect(pois[1]).toMatchObject({
      guid: 0x7b96b002,
      cellId: "0xB96B010B",
      deltaZ: Number((SAME_FLOOR_POI_MAX_DZ + 1.2).toFixed(2)),
      sameFloor: false,
    });
  });
});
