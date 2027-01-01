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

import { DEFAULT_NOCLIP_PROFILE, DEFAULT_PHYSICAL_PROFILE } from "../src/sdk/client-profile.js";
import { DEFAULT_FLEE_ATTACKER_THRESHOLD, OVERWHELMED_HP_THRESHOLD } from "../src/sdk/combat.js";
import {
  evictSafeIndoorCell,
  INDOOR_SAFE_CELL_TTL_MS,
  loadSafeIndoorCells,
  recordSafeIndoorCell,
} from "../src/sdk/nav-primitives.js";
import {
  chooseFleeDestination,
  escalateWithPayload,
  evaluateFleeStop,
  fleeToSafety,
  formatNearbyPois,
  rankOutdoorFleeDestinations,
  restToRecoverVitals,
  SAME_FLOOR_POI_MAX_DZ,
  selectIndoorFleeCandidates,
  survivalConfigForPosture,
  traverse,
  watchCombatFailure,
} from "../src/sdk/traverse.js";
import { createMemoryStateStore } from "./helpers.js";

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

  it("maps engageCombat exit reasons faithfully instead of hardcoding target-not-found", async () => {
    const label = "Northern Overseer (0x81AD81F8) in 0x0004031D";
    expect(watchCombatFailure({ reason: "obstructed", lastTargetGuid: 0x81ad81f8 }, label)).toEqual(
      {
        code: "path-unreachable",
        engineReason: "target-obstructed",
        targetLabel: label,
      },
    );
    expect(
      watchCombatFailure(
        { reason: "flee-needed", fleeReason: "overwhelmed", lastTargetGuid: 0x81ad81f8 },
        label,
      ),
    ).toEqual({
      code: "overwhelmed",
      engineReason: "overwhelmed",
      targetLabel: label,
    });
    expect(
      watchCombatFailure(
        {
          reason: "stalled",
          lastTargetGuid: 0x81ad81f8,
          stallDetails: {
            targetGuid: 0x81ad81f8,
            targetName: "Northern Overseer",
            distanceM: 5,
            deltaZ: 0,
            combatMode: "missile",
            lastTargetHp: 0.9,
            noProgressMs: 20_000,
            lastAttackError: "ActionCancelled",
          },
        },
        label,
      ),
    ).toEqual({
      code: "stuck",
      engineReason: "combat-stalled:ActionCancelled:0x81AD81F8",
      targetLabel: label,
    });
    expect(watchCombatFailure({ reason: "timed-out", lastTargetGuid: 0x81ad81f8 }, label)).toEqual({
      code: "stuck",
      engineReason: "combat-timed-out",
      targetLabel: label,
    });
    expect(watchCombatFailure({ reason: "cleared", lastTargetGuid: null }, label)).toEqual({
      code: "target-not-found",
      targetLabel: label,
    });

    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "spotted-target",
      steps: 2,
      completedDestinations: 0,
      finalDistance: 14,
      spottedEntity: makeEntity({
        guid: 0x81ad81f8,
        name: "Northern Overseer",
        distanceToSelf: 14,
        position: makeWorldPos(0x0004031d, 14),
      }),
    });
    mockEngageCombat.mockResolvedValueOnce({
      kills: 0,
      style: "missile",
      reason: "obstructed",
      lastTargetGuid: 0x81ad81f8,
    });

    const ctx = makeTaskContext();
    const res = await traverse(ctx, [makeWorldPos(0x0004033f, 50)], {
      goalLabel: "indoor cell 0x0004033F",
      policy: {
        combat: "rush",
        holdOnEscalate: false,
        watch: { kind: "seek-entity", query: "Northern Overseer", onSpot: "kill" },
      },
    });
    expect(res.reached).toBe(false);
    expect(res.escalation?.code).toBe("path-unreachable");
    expect(res.escalation?.engineReason).toBe("target-obstructed");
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

  it("includes target cell and vertical delta on elevated path-unreachable escalations", async () => {
    const elevatedZ = SAME_FLOOR_POI_MAX_DZ + 1.1;
    const rooftopTarget = makeWorldPos(0x7d64001b, 0, 0, elevatedZ);
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: false,
      reason: "no-path",
      engineFailureReason: "node-budget-exceeded",
      steps: 0,
      completedDestinations: 0,
      finalDistance: null,
    });

    const ctx = makeTaskContext({
      client: {
        getSelf: async () => makeSelfView({ position: makeWorldPos(0x7d64001b, 0, 10, 0) }),
      },
    });
    const res = await traverse(ctx, [rooftopTarget], {
      goalLabel: "Contract Broker",
      policy: { combat: "rush", doors: "open-only", survival: "sprint", holdOnEscalate: false },
    });

    expect(res.reached).toBe(false);
    expect(res.escalation?.target).toEqual({
      cellId: "0x7D64001B",
      deltaZ: Number(elevatedZ.toFixed(2)),
      distance: Number(Math.hypot(10, elevatedZ).toFixed(1)),
    });
    expect(ctx.escalate).toHaveBeenCalledWith(
      expect.stringContaining(
        `[target: 0x7D64001B, dz=+${Number(elevatedZ.toFixed(2))}m, d=${Number(Math.hypot(10, elevatedZ).toFixed(1))}m]`,
      ),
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

  it("skips onCombatCleared when inline combat exits with flee-needed even after kills", async () => {
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: false,
      reason: "blocked-by-hostiles",
      steps: 1,
      completedDestinations: 0,
      finalDistance: 12,
      blockingGuids: [0x80001002],
    });
    mockEngageCombat.mockResolvedValueOnce({
      kills: 1,
      style: "missile",
      reason: "flee-needed",
      lastTargetGuid: 0x80001002,
    });

    const onCombatCleared = vi.fn().mockResolvedValue(undefined);
    const ctx = makeTaskContext();
    const res = await traverse(ctx, [makeWorldPos(0x58600178, 120, 0, 0)], {
      goalLabel: "Bubba's Room",
      policy: { combat: "clear", doors: "open-only", survival: "balanced", holdOnEscalate: false },
      onCombatCleared,
    });

    expect(res.reached).toBe(false);
    expect(res.kills).toBe(1);
    expect(onCombatCleared).not.toHaveBeenCalled();
  });

  it("skips onCombatCleared when inline combat times out or active attackers remain", async () => {
    // Case 1: combat exited with `timed-out` even after kills.
    mockNavigateToPosition
      .mockResolvedValueOnce({
        reached: false,
        reason: "blocked-by-hostiles",
        steps: 1,
        completedDestinations: 0,
        finalDistance: 12,
        blockingGuids: [0x80001010],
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
      reason: "timed-out",
      lastTargetGuid: 0x80001010,
    });
    const onCombatCleared = vi.fn().mockResolvedValue(undefined);
    const ctxTimeout = makeTaskContext();
    await traverse(ctxTimeout, [makeWorldPos(0x58600178, 120, 0, 0)], {
      goalLabel: "Drudge Hideout",
      policy: { combat: "clear", doors: "open-only", survival: "balanced" },
      onCombatCleared,
    });
    expect(onCombatCleared).not.toHaveBeenCalled();

    // Case 2: pre-step combat returned `cleared`, but another active attacker is still targeting self.
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "arrived",
      steps: 1,
      completedDestinations: 1,
      finalDistance: 0.5,
    });
    mockEngageCombat.mockResolvedValueOnce({
      kills: 1,
      style: "magic",
      reason: "cleared",
      lastTargetGuid: 0x80001011,
    });
    const remainingAttacker = makeEntity({
      guid: 0x80001012,
      name: "Drudge Robber",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 3.6,
      position: makeWorldPos(0x58600178, 123, 0, 0),
    });
    const ctxThreat = makeTaskContext({
      client: {
        getSelf: vi
          .fn()
          .mockResolvedValue(makeSelfView({ position: makeWorldPos(0x58600178, 120, 0, 0) })),
        getEntities: vi.fn().mockResolvedValue([remainingAttacker]),
      },
    });
    await traverse(ctxThreat, [makeWorldPos(0x58600178, 120, 0, 0)], {
      goalLabel: "Drudge Hideout",
      policy: { combat: "clear", doors: "open-only", survival: "balanced" },
      onCombatCleared,
    });
    expect(onCombatCleared).not.toHaveBeenCalled();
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
    expect(res.escalation?.remainingGoal).toBe(
      "portal Mite Maze (0x78A02091) in 0x8A0201B6 (spotted en route to indoor cell 0x8A020184)",
    );
  });

  it("suppresses PVS-spotted seek-portal that is unreachable from the current floor and resumes the route", async () => {
    const pitPortal = makeEntity({
      guid: 0x75d473ea,
      name: "Inner Sanctum",
      category: "portal",
      distanceToSelf: 18.2,
      position: makeWorldPos(0x5d470103, 50, -50, 0),
    });
    mockNavigateToPosition
      .mockResolvedValueOnce({
        reached: true,
        reason: "spotted-target",
        steps: 0,
        completedDestinations: 0,
        finalDistance: 18.2,
        spottedEntity: pitPortal,
      })
      .mockResolvedValueOnce({
        reached: true,
        reason: "arrived",
        steps: 1,
        completedDestinations: 1,
        finalDistance: 1.0,
      })
      .mockResolvedValueOnce({
        reached: true,
        reason: "arrived",
        steps: 1,
        completedDestinations: 1,
        finalDistance: 1.0,
      });
    mockEnterPortal.mockResolvedValueOnce({
      entered: false,
      reason: "no-path",
      detail: "goal-unreachable",
    });

    const ctx = makeTaskContext();
    const res = await traverse(
      ctx,
      [makeWorldPos(0x5d47011c, 40, -63, 6), makeWorldPos(0x5d470102, 50, -50, 0)],
      {
        goalLabel: "indoor cell 0x5D470102",
        policy: {
          holdOnEscalate: false,
          watch: { kind: "seek-portal", query: "Inner Sanctum", enter: true },
        },
      },
    );

    expect(res.reached).toBe(true);
    expect(mockEnterPortal).toHaveBeenCalledTimes(1);
    const secondWatch = mockNavigateToPosition.mock.calls[1]?.[2]?.watch;
    expect(secondWatch?.excludeGuids?.has(pitPortal.guid)).toBe(true);
    const thirdWatch = mockNavigateToPosition.mock.calls[2]?.[2]?.watch;
    expect(thirdWatch?.excludeGuids).toBeUndefined();
  });

  it("suppresses unreachable PVS-spotted seek-entity divert targets while preserving caller excludeGuids", async () => {
    const callerExcludedGuid = 0x75d47001;
    const lowerTarget = makeEntity({
      guid: 0x75d473ea,
      name: "Inner Sanctum",
      category: "portal",
      distanceToSelf: 18.2,
      position: makeWorldPos(0x5d470103, 50, -50, 0),
    });
    mockNavigateToPosition
      .mockResolvedValueOnce({
        reached: true,
        reason: "spotted-target",
        steps: 0,
        completedDestinations: 0,
        finalDistance: 18.2,
        spottedEntity: lowerTarget,
      })
      .mockResolvedValueOnce({
        reached: true,
        reason: "arrived",
        steps: 1,
        completedDestinations: 1,
        finalDistance: 1.0,
      })
      .mockResolvedValueOnce({
        reached: true,
        reason: "arrived",
        steps: 1,
        completedDestinations: 1,
        finalDistance: 1.0,
      });
    mockNavigateToEntity.mockResolvedValueOnce({
      reached: false,
      reason: "no-path",
      engineFailureReason: "goal-unreachable",
      steps: 0,
      completedDestinations: 0,
      finalDistance: 18.2,
    });

    const ctx = makeTaskContext();
    const res = await traverse(
      ctx,
      [makeWorldPos(0x5d47011c, 40, -63, 6), makeWorldPos(0x5d470102, 50, -50, 0)],
      {
        goalLabel: "indoor cell 0x5D470102",
        policy: {
          holdOnEscalate: false,
          watch: {
            kind: "seek-entity",
            query: "Inner Sanctum",
            excludeGuids: new Set([callerExcludedGuid]),
            onSpot: "divert",
          },
        },
      },
    );

    expect(res.reached).toBe(true);
    expect(mockNavigateToEntity).toHaveBeenCalledTimes(1);
    const secondWatch = mockNavigateToPosition.mock.calls[1]?.[2]?.watch;
    expect(secondWatch?.excludeGuids?.has(callerExcludedGuid)).toBe(true);
    expect(secondWatch?.excludeGuids?.has(lowerTarget.guid)).toBe(true);
    const thirdWatch = mockNavigateToPosition.mock.calls[2]?.[2]?.watch;
    expect(thirdWatch?.excludeGuids?.has(callerExcludedGuid)).toBe(true);
    expect(thirdWatch?.excludeGuids?.has(lowerTarget.guid)).toBe(false);
  });

  it("suppresses far seek-entity kill target when approach returns no-path without invoking combat", async () => {
    const distantBoss = makeEntity({
      guid: 0x81aa0001,
      name: "Sanctum Warden",
      category: "monster",
      distanceToSelf: 28,
      position: makeWorldPos(0x5d470103, 50, -50, 0),
    });
    mockNavigateToPosition
      .mockResolvedValueOnce({
        reached: true,
        reason: "spotted-target",
        steps: 0,
        completedDestinations: 0,
        finalDistance: 28,
        spottedEntity: distantBoss,
      })
      .mockResolvedValueOnce({
        reached: true,
        reason: "arrived",
        steps: 1,
        completedDestinations: 1,
        finalDistance: 1.0,
      });
    mockNavigateToEntity.mockResolvedValueOnce({
      reached: false,
      reason: "no-path",
      engineFailureReason: "goal-unreachable",
      steps: 0,
      completedDestinations: 0,
      finalDistance: 28,
    });

    const ctx = makeTaskContext();
    const res = await traverse(ctx, [makeWorldPos(0x5d470102, 50, -50, 0)], {
      goalLabel: "indoor cell 0x5D470102",
      policy: {
        holdOnEscalate: false,
        watch: { kind: "seek-entity", query: "Sanctum Warden", onSpot: "kill" },
      },
    });

    expect(res.reached).toBe(true);
    expect(mockEngageCombat).not.toHaveBeenCalled();
    expect(
      mockNavigateToPosition.mock.calls[1]?.[2]?.watch?.excludeGuids?.has(distantBoss.guid),
    ).toBe(true);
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
    expect(mockNavigateToPosition.mock.calls[0]?.[1]?.landblockId).toBe(0x019e0120);
    expect(mockNavigateToPosition.mock.calls[1]?.[1]?.landblockId).toBe(0x019e0110);
  });

  it("fleeToSafety falls back to open-only doors and adjacent ramp elevation when same-floor avoid fails", async () => {
    const startPos = makeWorldPos(0x01640108, 0, 0, -54);
    const sameFloorCell = {
      cellId: 0x01640109,
      floorPoint: { x: 20, y: 0, z: -54 },
      origin: { x: 20, y: 0, z: -54 },
      seenOutside: false,
      visibleCells: [],
      portals: [],
    };
    const rampCell = {
      cellId: 0x01640127,
      floorPoint: { x: 35, y: 0, z: -42 },
      origin: { x: 35, y: 0, z: -42 },
      seenOutside: false,
      visibleCells: [],
      portals: [],
    };
    let escapedYet = false;
    const attempts: Array<{ cellId: number; doorPolicy: string | undefined }> = [];
    mockNavigateToPosition.mockReset();
    mockNavigateToPosition.mockImplementation(async (_ctx, target, opts) => {
      attempts.push({ cellId: target.landblockId, doorPolicy: opts?.doorPolicy });
      if (target.landblockId === rampCell.cellId && opts?.doorPolicy === "open-only") {
        escapedYet = true;
        return {
          reached: true,
          reason: "arrived",
          steps: 2,
          completedDestinations: 1,
          finalDistance: 1.0,
        };
      }
      return {
        reached: false,
        reason: "stuck",
        steps: 1,
        completedDestinations: 0,
        finalDistance: 20,
      };
    });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn().mockImplementation(async () =>
          makeSelfView({
            combatMode: "missile",
            position: escapedYet ? makeWorldPos(rampCell.cellId, 35, 0, -42) : startPos,
          }),
        ),
        getCombat: vi.fn().mockImplementation(async () => ({
          combatMode: "missile",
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
                  position: makeWorldPos(0x01640108, 4, 0, -54),
                  isHostile: true,
                  distanceToSelf: 4,
                }),
              ],
        ),
        getWorldCells: vi.fn().mockResolvedValue({
          cells: [
            {
              cellId: 0x01640108,
              floorPoint: { x: 0, y: 0, z: -54 },
              origin: { x: 0, y: 0, z: -54 },
              seenOutside: false,
              visibleCells: [],
              portals: [],
            },
            sameFloorCell,
            rampCell,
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
    expect(attempts).toEqual([
      { cellId: sameFloorCell.cellId, doorPolicy: "avoid" },
      { cellId: sameFloorCell.cellId, doorPolicy: "open-only" },
      { cellId: rampCell.cellId, doorPolicy: "open-only" },
    ]);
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

  it("escalates overwhelmed and flees on arrival when surrounded at low HP", async () => {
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

    const lowHp = Math.floor(300 * OVERWHELMED_HP_THRESHOLD) - 10;
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn().mockResolvedValue(
          makeSelfView({
            position: makeWorldPos(0x027d0110, 20),
            health: lowHp,
            healthMax: 300,
          }),
        ),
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

  it("does not flee on arrival at healthy HP or from passive bystanders when closing on focusTargetGuid", async () => {
    const focusGuid = 940;
    const closeHostiles = Array.from({ length: DEFAULT_FLEE_ATTACKER_THRESHOLD }, (_, i) =>
      makeEntity({
        guid: focusGuid + i,
        name: "Drudge Robber",
        isHostile: true,
        isTargetingSelf: true,
        distanceToSelf: 2 + i * 0.3,
        position: makeWorldPos(0x019e012e, 20 + i),
      }),
    );
    // Healthy HP (e.g. 66/68 = 97%): must return reached instead of fleeing.
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "arrived",
      steps: 0,
      completedDestinations: 1,
      finalDistance: 1.5,
    });
    const healthyCtx = makeTaskContext({
      client: {
        getSelf: vi.fn().mockResolvedValue(
          makeSelfView({
            position: makeWorldPos(0x019e012e, 20),
            health: 66,
            healthMax: 68,
          }),
        ),
        getEntities: vi.fn().mockResolvedValue(closeHostiles),
      },
    });
    const healthyRes = await traverse(healthyCtx, [makeWorldPos(0x019e012e, 20)], {
      goalLabel: "Drudge Robber Baron",
      focusTargetGuid: focusGuid,
      policy: { combat: "rush", doors: "open-only", survival: "balanced", holdOnEscalate: false },
    });
    expect(healthyRes.reached).toBe(true);
    expect(healthyCtx.escalate).not.toHaveBeenCalled();

    // Even at low HP, passive bystanders within 6m do not trigger flee when focusTargetGuid is set.
    const passiveBystanders = closeHostiles.map((m) => ({ ...m, isTargetingSelf: false }));
    const lowHp = Math.floor(100 * OVERWHELMED_HP_THRESHOLD) - 10;
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "arrived",
      steps: 0,
      completedDestinations: 1,
      finalDistance: 1.5,
    });
    const focusCtx = makeTaskContext({
      client: {
        getSelf: vi.fn().mockResolvedValue(
          makeSelfView({
            position: makeWorldPos(0x019e012e, 20),
            health: lowHp,
            healthMax: 100,
          }),
        ),
        getEntities: vi.fn().mockResolvedValue(passiveBystanders),
      },
    });
    const focusRes = await traverse(focusCtx, [makeWorldPos(0x019e012e, 20)], {
      goalLabel: "Drudge Robber Baron",
      focusTargetGuid: focusGuid,
      policy: { combat: "rush", doors: "open-only", survival: "balanced", holdOnEscalate: false },
    });
    expect(focusRes.reached).toBe(true);
    expect(focusCtx.escalate).not.toHaveBeenCalled();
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

  it("suppresses a stalled target even when earlier kills succeeded in the same clear-watch batch", async () => {
    const stalledMob = makeEntity({
      guid: 0x80014d1c,
      name: "Skeleton Lord",
      category: "monster",
      isHostile: true,
      distanceToSelf: 9.2,
      position: makeWorldPos(0xdf610012, 9.2, 0, 5),
    });
    const otherMob = makeEntity({
      guid: 0x80014d1d,
      name: "Skeleton Lord",
      category: "monster",
      isHostile: true,
      distanceToSelf: 8.0,
      position: makeWorldPos(0xdf610012, 8.0, 0, 0),
    });

    mockNavigateToPosition
      .mockResolvedValueOnce({
        reached: true,
        reason: "spotted-target",
        steps: 1,
        completedDestinations: 0,
        finalDistance: 9.2,
        spottedEntity: otherMob,
      })
      .mockResolvedValueOnce({
        reached: true,
        reason: "spotted-target",
        steps: 1,
        completedDestinations: 0,
        finalDistance: 8.0,
        spottedEntity: otherMob,
      })
      .mockResolvedValueOnce({
        reached: true,
        reason: "arrived",
        steps: 2,
        completedDestinations: 1,
        finalDistance: 0.5,
      });

    mockEngageCombat
      .mockResolvedValueOnce({
        kills: 2,
        style: "magic",
        reason: "stalled",
        lastTargetGuid: stalledMob.guid,
        stallDetails: {
          targetGuid: stalledMob.guid,
          targetName: stalledMob.name,
          distanceM: 9.2,
          deltaZ: 5,
          combatMode: "magic",
          lastTargetHp: 1,
          noProgressMs: 20_100,
        },
      })
      .mockResolvedValueOnce({
        kills: 1,
        style: "magic",
        reason: "cleared",
        lastTargetGuid: otherMob.guid,
      });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ combatMode: "magic", position: makeWorldPos(0xdf610012, 0, 0, 0) }),
        ),
        // Empty during pre-leg threat check so execution hits the clear-watch `spotted-target` path.
        getEntities: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        command: vi.fn(async () => ({ accepted: true })),
      },
    });

    const res = await traverse(ctx, [makeWorldPos(0xdf600120, 10, 0, 28)], {
      goalLabel: "Baron Nuvillus",
      policy: {
        combat: "clear",
        doors: "open-only",
        survival: "balanced",
        holdOnEscalate: false,
      },
    });

    expect(res.reached).toBe(true);
    expect(mockEngageCombat).toHaveBeenCalledTimes(2);
    const secondCall = mockEngageCombat.mock.calls[1]?.[1];
    expect(secondCall?.excludeGuids?.has(stalledMob.guid)).toBe(true);
  });

  it("keeps clear-watch armed with per-entity exclusion after an unreachable spotted hostile", async () => {
    const blockedMob = makeEntity({
      guid: 0x80009901,
      name: "Wall-Blocked Eater",
      category: "monster",
      isHostile: true,
      distanceToSelf: 10,
      position: makeWorldPos(0x004001f1, 10, 0, 0),
    });

    mockNavigateToPosition
      .mockResolvedValueOnce({
        reached: true,
        reason: "spotted-target",
        steps: 1,
        completedDestinations: 0,
        finalDistance: 10,
        spottedEntity: blockedMob,
      })
      .mockResolvedValueOnce({
        reached: true,
        reason: "arrived",
        steps: 2,
        completedDestinations: 1,
        finalDistance: 0.5,
      });
    mockEngageCombat.mockResolvedValueOnce({
      kills: 0,
      reason: "no-target",
      lastTargetGuid: null,
    });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ combatMode: "missile", position: makeWorldPos(0x004002e0, 0, 0, 0) }),
        ),
        getEntities: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        command: vi.fn(async () => ({ accepted: true })),
      },
    });

    const res = await traverse(ctx, [makeWorldPos(0x00400119, 40, 0, 0)], {
      goalLabel: "indoor cell 0x00400119",
      policy: {
        combat: "clear",
        doors: "open-only",
        survival: "balanced",
        holdOnEscalate: false,
      },
    });

    expect(res.reached).toBe(true);
    expect(mockNavigateToPosition).toHaveBeenCalledTimes(2);
    const secondOpts = mockNavigateToPosition.mock.calls[1]?.[2];
    expect(secondOpts?.watch).toBeDefined();
    expect(secondOpts?.watch?.category).toBe("monster");
    expect(secondOpts?.watch?.excludeGuids?.has(blockedMob.guid)).toBe(true);
  });

  it("forwards focusTargetGuid as targetGuid to inline engageCombat when present in the room", async () => {
    const boss = makeEntity({
      guid: 0x81a1ddaf,
      name: "Northern Overseer",
      category: "monster",
      isHostile: true,
      distanceToSelf: 10,
      position: makeWorldPos(0x0004033f, 10, 0, 0),
    });
    const add = makeEntity({
      guid: 0x81a1e3e7,
      name: "Augmented Drudge",
      category: "monster",
      isHostile: true,
      distanceToSelf: 8,
      position: makeWorldPos(0x0004033f, 8, 2, 0),
    });

    mockNavigateToPosition.mockResolvedValueOnce({
      reached: true,
      reason: "arrived",
      steps: 1,
      completedDestinations: 1,
      finalDistance: 1.5,
    });
    mockEngageCombat.mockResolvedValueOnce({
      kills: 1,
      style: "missile",
      reason: "cleared",
      lastTargetGuid: boss.guid,
    });

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ combatMode: "missile", position: makeWorldPos(0x0004033f, 0, 0, 0) }),
        ),
        getEntities: vi.fn(async () => [boss, add]),
        getEquipment: vi.fn(async () => ({ items: [] })),
        command: vi.fn(async () => ({ accepted: true })),
      },
    });

    const res = await traverse(ctx, [boss.position], {
      goalLabel: boss.name,
      focusTargetGuid: boss.guid,
      policy: {
        combat: "clear",
        doors: "open-only",
        survival: "balanced",
        holdOnEscalate: false,
      },
    });

    expect(res.reached).toBe(true);
    expect(mockEngageCombat).toHaveBeenCalledTimes(1);
    expect(mockEngageCombat.mock.calls[0]?.[1]).toMatchObject({
      targetGuid: boss.guid,
    });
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

describe("selectIndoorFleeCandidates", () => {
  it("prefers a nearby LoS-break pocket clear of all hostiles over a far cell or one near unaggroed mobs", () => {
    const start = makeWorldPos(0x00400110, 0, 0, 0);
    const activeThreat = makeEntity({
      guid: 1,
      name: "Engorged Eater",
      category: "monster",
      isHostile: true,
      position: makeWorldPos(0x00400111, 4, 0, 0),
    });
    const unaggroedAdd = makeEntity({
      guid: 2,
      name: "Viamontian Knight",
      category: "monster",
      isHostile: true,
      position: makeWorldPos(0x00400113, 18, 0, 0),
    });
    const topology: LiveApiSchemas["WorldCellsView"] = {
      cells: [
        {
          cellId: 0x00400112,
          origin: { x: 0, y: 18, z: 0 },
          floorPoint: { x: 0, y: 18, z: 0 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
        {
          cellId: 0x00400113,
          origin: { x: 20, y: 0, z: 0 },
          floorPoint: { x: 20, y: 0, z: 0 },
          seenOutside: false,
          visibleCells: [0x00400111],
          portals: [],
        },
        {
          cellId: 0x00400114,
          origin: { x: 0, y: 90, z: 0 },
          floorPoint: { x: 0, y: 90, z: 0 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
      ],
    } as unknown as LiveApiSchemas["WorldCellsView"];

    const picks = selectIndoorFleeCandidates(
      topology,
      start,
      [activeThreat, unaggroedAdd],
      new Set([0x00400110]),
      3.5,
      new Set([0x00400111]),
    );
    expect(picks[0]?.cellId).toBe(0x00400112);
    expect(picks[picks.length - 1]?.cellId).toBe(0x00400113);
  });

  it("withholds the LoS-break bonus when an unaggroed hostile is inside the pocket", () => {
    const start = makeWorldPos(0x00400110, 0, 0, 0);
    const activeThreat = makeEntity({
      guid: 1,
      name: "Engorged Eater",
      category: "monster",
      isHostile: true,
      position: makeWorldPos(0x00400111, 4, 0, 0),
    });
    const unaggroedPack = makeEntity({
      guid: 2,
      name: "Viamontian Knight",
      category: "monster",
      isHostile: true,
      position: makeWorldPos(0x00400115, 0, 12, 0),
    });
    const topology: LiveApiSchemas["WorldCellsView"] = {
      cells: [
        {
          cellId: 0x00400115,
          origin: { x: 0, y: 10, z: 0 },
          floorPoint: { x: 0, y: 10, z: 0 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
        {
          cellId: 0x00400116,
          origin: { x: -20, y: 0, z: 0 },
          floorPoint: { x: -20, y: 0, z: 0 },
          seenOutside: false,
          visibleCells: [0x00400111],
          portals: [],
        },
      ],
    } as unknown as LiveApiSchemas["WorldCellsView"];

    const picks = selectIndoorFleeCandidates(
      topology,
      start,
      [activeThreat, unaggroedPack],
      new Set([0x00400110]),
      3.5,
      new Set([0x00400111]),
    );
    expect(picks[0]?.cellId).toBe(0x00400116);
    expect(picks[0]?.breaksLos).toBe(false);
    expect(picks[1]?.cellId).toBe(0x00400115);
    expect(picks[1]?.breaksLos).toBe(true);
  });

  it("penalizes indoor BFS routes crossing fresh unaggroed mobs even when endpoints are equally clear", () => {
    const start = makeWorldPos(0x00400100, 0, 0, 0);
    const activeThreat = makeEntity({
      guid: 1,
      name: "Active Attacker",
      category: "monster",
      isHostile: true,
      position: makeWorldPos(0x00400100, -4, 0, 0),
    });
    const freshMob = makeEntity({
      guid: 2,
      name: "Fresh Pack",
      category: "monster",
      isHostile: true,
      position: makeWorldPos(0x00400101, 10, 0, 0),
    });
    const walkPortal = (otherCellId: number) => ({
      otherCellId,
      isOutdoor: false,
      walkable: true,
      traversal: "walk",
      center: { x: 0, y: 0, z: 0 },
      floorCenter: { x: 0, y: 0, z: 0 },
      height: 4,
      width: 4,
      minZ: 0,
      vertices: [],
    });
    const topology: LiveApiSchemas["WorldCellsView"] = {
      cells: [
        {
          cellId: 0x00400100,
          origin: { x: 0, y: 0, z: 0 },
          floorPoint: { x: 0, y: 0, z: 0 },
          seenOutside: false,
          visibleCells: [],
          portals: [walkPortal(0x00400101), walkPortal(0x00400103)],
        },
        {
          cellId: 0x00400101,
          origin: { x: 10, y: 0, z: 0 },
          floorPoint: { x: 10, y: 0, z: 0 },
          seenOutside: false,
          visibleCells: [],
          portals: [walkPortal(0x00400100), walkPortal(0x00400102)],
        },
        {
          cellId: 0x00400102,
          origin: { x: 30, y: 0, z: 0 },
          floorPoint: { x: 30, y: 0, z: 0 },
          seenOutside: false,
          visibleCells: [],
          portals: [walkPortal(0x00400101)],
        },
        {
          cellId: 0x00400103,
          origin: { x: 0, y: 12, z: 0 },
          floorPoint: { x: 0, y: 12, z: 0 },
          seenOutside: false,
          visibleCells: [],
          portals: [walkPortal(0x00400100), walkPortal(0x00400104)],
        },
        {
          cellId: 0x00400104,
          origin: { x: 0, y: 30, z: 0 },
          floorPoint: { x: 0, y: 30, z: 0 },
          seenOutside: false,
          visibleCells: [],
          portals: [walkPortal(0x00400103)],
        },
      ],
    } as unknown as LiveApiSchemas["WorldCellsView"];

    const picks = selectIndoorFleeCandidates(
      topology,
      start,
      [activeThreat, freshMob],
      new Set([0x00400100]),
      3.5,
      new Set([0x00400100]),
    );
    // 0x00400104 (clear detour) beats 0x00400102 (route crosses fresh mob in 0x00400101).
    const idxClear = picks.findIndex((p) => p.cellId === 0x00400104);
    const idxFreshRoute = picks.findIndex((p) => p.cellId === 0x00400102);
    expect(idxClear).toBeGreaterThanOrEqual(0);
    expect(idxFreshRoute).toBeGreaterThan(idxClear);
  });

  it("prefers recently cleared safe-trail cells indoors and withholds bonus if a respawn occupies them", () => {
    const start = makeWorldPos(0x00400200, 0, 0, 0);
    const activeThreat = makeEntity({
      guid: 1,
      name: "Active Mob",
      category: "monster",
      isHostile: true,
      position: makeWorldPos(0x00400201, 4, 0, 0),
    });
    const topology: LiveApiSchemas["WorldCellsView"] = {
      cells: [
        {
          cellId: 0x00400202,
          origin: { x: 0, y: 18, z: 0 },
          floorPoint: { x: 0, y: 18, z: 0 },
          seenOutside: false,
          visibleCells: [],
          portals: [],
        },
        {
          cellId: 0x00400203,
          origin: { x: -20, y: 0, z: 0 },
          floorPoint: { x: -20, y: 0, z: 0 },
          seenOutside: false,
          visibleCells: [0x00400201],
          portals: [],
        },
      ],
    } as unknown as LiveApiSchemas["WorldCellsView"];

    const picks = selectIndoorFleeCandidates(
      topology,
      start,
      [activeThreat],
      new Set([0x00400200]),
      3.5,
      new Set([0x00400201]),
      new Set([0x00400203]),
    );
    expect(picks[0]?.cellId).toBe(0x00400203);
    expect(picks[0]?.inSafeTrail).toBe(true);

    // Respawn right inside 0x00400203 immediately drops it below the unexplored safe pocket.
    const respawn = makeEntity({
      guid: 2,
      name: "Fresh Respawn",
      category: "monster",
      isHostile: true,
      position: makeWorldPos(0x00400203, -20, 2, 0),
    });
    const afterRespawn = selectIndoorFleeCandidates(
      topology,
      start,
      [activeThreat, respawn],
      new Set([0x00400200]),
      3.5,
      new Set([0x00400201]),
      new Set([0x00400203]),
    );
    expect(afterRespawn[0]?.cellId).toBe(0x00400202);
  });

  it("persists safe indoor cells scoped by landblock prefix and expires stale entries", () => {
    const store = createMemoryStateStore();
    const now = 1_000_000;
    recordSafeIndoorCell(store, 0x00400110, now);
    recordSafeIndoorCell(store, 0x00410110, now);
    recordSafeIndoorCell(store, 0x29860010, now); // outdoor — ignored
    recordSafeIndoorCell(store, 0x0040010f, now - INDOOR_SAFE_CELL_TTL_MS - 1_000); // expired

    const loaded = loadSafeIndoorCells(store, 0x004001ff, now);
    expect([...loaded]).toEqual([0x00400110]);
  });

  it("evicts contested indoor cells without disturbing sibling safe cells", () => {
    const store = createMemoryStateStore();
    const now = 1_000_000;
    recordSafeIndoorCell(store, 0x00400110, now);
    recordSafeIndoorCell(store, 0x00400111, now);
    evictSafeIndoorCell(store, 0x00400110);
    evictSafeIndoorCell(store, 0x29860010); // outdoor — ignored
    evictSafeIndoorCell(store, 0x00400199); // absent — no-op

    expect([...loadSafeIndoorCells(store, 0x004001ff, now)]).toEqual([0x00400111]);
  });

  it("fleeToSafety evicts the fled-from cell and only records destination safe on clear stopMode", async () => {
    const state = createMemoryStateStore();
    const fromCell = 0x00400384;
    const saferCell = 0x00400389;
    const clearCell = 0x00400390;
    const now = Date.now();
    recordSafeIndoorCell(state, fromCell, now);

    const makePos = (cellId: number, x: number) => makeWorldPos(cellId, x, 0, 0);
    let currentPos = makePos(fromCell, 0);
    let hostiles: LiveApiSchemas["EntitySummary"][] = [
      makeEntity({ guid: 1, name: "H1", isHostile: true, position: makePos(fromCell, 2) }),
      makeEntity({ guid: 2, name: "H2", isHostile: true, position: makePos(fromCell, 3) }),
      makeEntity({ guid: 3, name: "H3", isHostile: true, position: makePos(fromCell, 4) }),
      makeEntity({ guid: 4, name: "H4", isHostile: true, position: makePos(saferCell, 16) }),
    ];
    const topology: LiveApiSchemas["WorldCellsView"] = {
      cells: [
        {
          cellId: fromCell,
          floorPoint: { x: 0, y: 0, z: 0 },
          portals: [],
          visibleCells: [fromCell, saferCell],
        },
        {
          cellId: saferCell,
          floorPoint: { x: 20, y: 0, z: 0 },
          portals: [],
          visibleCells: [fromCell, saferCell],
        },
      ],
    } as unknown as LiveApiSchemas["WorldCellsView"];

    mockNavigateToPosition.mockImplementation(async (_ctx, dest) => {
      currentPos = dest;
      return { reached: true, reason: "arrived", steps: 1, incidents: [] };
    });

    const ctx = makeTaskContext({
      state,
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: currentPos })),
        getCombat: vi.fn(async () => ({ recentAttackers: [] })),
        getEntities: vi.fn(async () => hostiles),
        getWorldCells: vi.fn(async () => topology),
        getSpells: vi.fn(async () => []),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command: vi.fn(async () => ({ accepted: true, outcome: null })),
        preview: vi.fn(async () => ({ kind: "los", clear: true })),
      },
    });

    // Hop lands in saferCell with 1 remaining LoS hostile (stopMode === "safer"):
    // fromCell MUST be evicted, and saferCell MUST NOT be recorded as safe.
    const saferRes = await fleeToSafety(ctx, { maxHops: 2, recoverVitals: false });
    expect(saferRes.escaped).toBe(true);
    expect(saferRes.stopMode).toBe("safer");
    expect([...loadSafeIndoorCells(state, fromCell)]).toEqual([]);

    // Re-seed fromCell, then flee into clearCell with 0 remaining hostiles (stopMode === "clear"):
    // fromCell MUST be evicted and clearCell MUST be recorded as safe.
    recordSafeIndoorCell(state, fromCell, now);
    currentPos = makePos(fromCell, 0);
    hostiles = [
      makeEntity({ guid: 1, name: "H1", isHostile: true, position: makePos(fromCell, 2) }),
    ];
    topology.cells.push({
      cellId: clearCell,
      floorPoint: { x: 30, y: 0, z: 0 },
      portals: [],
      visibleCells: [clearCell],
    } as unknown as LiveApiSchemas["WorldCellsView"]["cells"][number]);
    mockNavigateToPosition.mockImplementationOnce(async () => {
      currentPos = makePos(clearCell, 30);
      hostiles = [];
      return { reached: true, reason: "arrived", steps: 1, incidents: [] };
    });

    const clearRes = await fleeToSafety(ctx, { maxHops: 2, recoverVitals: false });
    expect(clearRes.escaped).toBe(true);
    expect(clearRes.stopMode).toBe("clear");
    expect([...loadSafeIndoorCells(state, fromCell)]).toEqual([clearCell]);
  });

  it("noclip indoor flee picks LoS-broken reachable cross-floor cell immediately while h3d stays same-floor first", async () => {
    const fromCell = 0x6679011d;
    const sameFloorVisible = 0x6679015f;
    const crossFloorSafe = 0x6679011c;
    const unbridgedCeiling = 0x66790199;
    const fromPos = makeWorldPos(fromCell, 0, 0, 0);
    const hostiles: LiveApiSchemas["EntitySummary"][] = [
      makeEntity({
        guid: 1,
        name: "H1",
        isHostile: true,
        position: makeWorldPos(fromCell, 2, 0, 0),
      }),
    ];
    const topology: LiveApiSchemas["WorldCellsView"] = {
      cells: [
        {
          cellId: fromCell,
          floorPoint: { x: 0, y: 0, z: 0 },
          portals: [{ otherCellId: crossFloorSafe, walkable: true, isOutdoor: false }],
          visibleCells: [fromCell, sameFloorVisible],
        },
        {
          cellId: sameFloorVisible,
          floorPoint: { x: 18, y: 0, z: 0 },
          portals: [],
          visibleCells: [fromCell, sameFloorVisible],
        },
        {
          cellId: crossFloorSafe,
          floorPoint: { x: 18, y: 0, z: 6 },
          portals: [{ otherCellId: fromCell, walkable: true, isOutdoor: false }],
          visibleCells: [crossFloorSafe],
        },
        {
          // Unbridged tall vertical cell (no walkable portal edge from fromCell) must be skipped on noclip.
          cellId: unbridgedCeiling,
          floorPoint: { x: 18, y: 0, z: 12 },
          portals: [],
          visibleCells: [unbridgedCeiling],
        },
      ],
    } as unknown as LiveApiSchemas["WorldCellsView"];

    // Unit-level ranking check: noclip rejects unbridgedCeiling and ranks crossFloorSafe #1.
    const noclipPicks = selectIndoorFleeCandidates(
      topology,
      fromPos,
      hostiles,
      new Set([fromCell]),
      14.0,
      new Set([fromCell]),
      new Set(),
      { noclip: true },
    );
    expect(noclipPicks.map((p) => p.cellId)).not.toContain(unbridgedCeiling);
    expect(noclipPicks[0]?.cellId).toBe(crossFloorSafe);

    // End-to-end fleeToSafety check: TUI noclip picks crossFloorSafe on hop 1; h3d picks sameFloorVisible first.
    const runWithProfile = async (
      profile: typeof DEFAULT_NOCLIP_PROFILE | typeof DEFAULT_PHYSICAL_PROFILE,
    ): Promise<number | null> => {
      let chosenCell: number | null = null;
      let curPos = fromPos;
      mockNavigateToPosition.mockImplementationOnce(async (_ctx, dest) => {
        chosenCell = dest.landblockId;
        curPos = dest;
        return { reached: true, reason: "arrived", steps: 1, incidents: [] };
      });
      const ctx = makeTaskContext({
        profile,
        client: {
          getSelf: vi.fn(async () => makeSelfView({ position: curPos })),
          getCombat: vi.fn(async () => ({ recentAttackers: [] })),
          getEntities: vi.fn(async () => (chosenCell === crossFloorSafe ? [] : hostiles)),
          getWorldCells: vi.fn(async () => topology),
          getSpells: vi.fn(async () => []),
          getInventory: vi.fn(async () => ({ containers: [] })),
          getEquipment: vi.fn(async () => ({ items: [] })),
          getSelfSheet: vi.fn(async () => null),
          command: vi.fn(async () => ({ accepted: true, outcome: null })),
          preview: vi.fn(async () => ({ kind: "los", clear: true })),
        },
      });
      await fleeToSafety(ctx, { maxHops: 1, recoverVitals: false });
      return chosenCell;
    };

    expect(await runWithProfile(DEFAULT_NOCLIP_PROFILE)).toBe(crossFloorSafe);
    expect(await runWithProfile(DEFAULT_PHYSICAL_PROFILE)).toBe(sameFloorVisible);
  });

  it("noclip indoor flee favors deep clear escape cells over short in-LoS hallway hops", () => {
    const startCell = 0x001802db;
    const shortHopCell = 0x001802cc;
    const deepEscapeCell = 0x001802a0;
    const startPos = makeWorldPos(startCell, 0, 0, 0);
    const hostile = makeEntity({
      guid: 1,
      name: "Viamontian Mage",
      isHostile: true,
      position: makeWorldPos(startCell, -4, 0, 0),
    });
    const topology: LiveApiSchemas["WorldCellsView"] = {
      cells: [
        {
          cellId: startCell,
          floorPoint: { x: 0, y: 0, z: 0 },
          portals: [],
          visibleCells: [startCell, shortHopCell, deepEscapeCell],
        },
        {
          // 13m away, 17m from hostile, still in LoS (Copper Legion Keep short-hop repro).
          cellId: shortHopCell,
          floorPoint: { x: 13, y: 0, z: 0 },
          portals: [],
          visibleCells: [startCell, shortHopCell],
        },
        {
          // 50m away, 54m from hostile, still in same open wing (no LoS flag).
          cellId: deepEscapeCell,
          floorPoint: { x: 50, y: 0, z: 0 },
          portals: [],
          visibleCells: [startCell, deepEscapeCell],
        },
      ],
    } as unknown as LiveApiSchemas["WorldCellsView"];

    const noclipPicks = selectIndoorFleeCandidates(
      topology,
      startPos,
      [hostile],
      new Set([startCell]),
      14.0,
      new Set([startCell]),
      new Set(),
      { noclip: true },
    );
    expect(noclipPicks[0]?.cellId).toBe(deepEscapeCell);

    // Physical h3d keeps preferring the closer hop on open wings (unchanged behavior).
    const physicalPicks = selectIndoorFleeCandidates(
      topology,
      startPos,
      [hostile],
      new Set([startCell]),
      3.5,
      new Set([startCell]),
      new Set(),
      { noclip: false },
    );
    expect(physicalPicks[0]?.cellId).toBe(shortHopCell);
  });
});

describe("rankOutdoorFleeDestinations", () => {
  it("steers off the straight-back centroid ray when a fresh pack blocks the corridor", () => {
    const selfPos = makeWorldPos(0x31310010, 96, 96, 10);
    const behindPack = makeEntity({
      guid: 1,
      position: makeWorldPos(0x31310010, 90, 96, 10),
      isHostile: true,
    });
    // Directly east (+X) along the 0-rad ray sits a fresh pack at mid-segment (22m ahead).
    const corridorPack = makeEntity({
      guid: 2,
      position: makeWorldPos(0x31310010, 118, 96, 10),
      isHostile: true,
    });
    const ranked = rankOutdoorFleeDestinations(selfPos, [behindPack, corridorPack], 45);
    expect(ranked[0]?.angleOffsetRad).not.toBe(0);
    expect(ranked[0]?.corridorThreat).toBe(0);
    const straightRay = ranked.find((r) => r.angleOffsetRad === 0);
    expect(straightRay?.corridorThreat).toBeGreaterThan(20);

    const chosen = chooseFleeDestination(selfPos, [behindPack, corridorPack], 45);
    expect(chosen).toEqual(ranked[0]?.pos);
  });

  it("repels fleeStartPos on subsequent hops instead of bouncing straight back into the origin swarm", () => {
    const fleeStartPos = makeWorldPos(0x31310010, 60, 96, 10);
    const selfPos = makeWorldPos(0x31310010, 95, 96, 10);
    // Threat directly east tries to push us straight back west onto fleeStartPos.
    const eastPack = makeEntity({
      guid: 1,
      position: makeWorldPos(0x31310010, 112, 96, 10),
      isHostile: true,
    });
    const ranked = rankOutdoorFleeDestinations(selfPos, [eastPack], 45, fleeStartPos);
    const best = ranked[0];
    expect(best).toBeDefined();
    expect(best?.backtrackPenalty).toBe(0);
    // Deflected tangentially (north or south) rather than west onto fleeStartPos.
    expect(Math.abs((best?.pos.coords.y ?? 96) - selfPos.coords.y)).toBeGreaterThan(20);
    const backtrackingRay = ranked.find((r) => r.backtrackPenalty > 0);
    expect(backtrackingRay).toBeDefined();
  });
});

describe("evaluateFleeStop", () => {
  it("stops with mode=clear only when no attackers, no HP drop, and no nearby hostiles remain", () => {
    const res = evaluateFleeStop(
      {
        activeAttackers: 0,
        nearbyHostiles: 0,
        closestAttackerM: Number.POSITIVE_INFINITY,
        hpDropping: false,
        movedFromStartM: 0,
      },
      null,
      0,
    );
    expect(res).toEqual({ stop: true, escaped: true, mode: "clear" });
  });

  it("stops with mode=safer after moving once active attackers drop to zero even if bystanders stay in range", () => {
    const baseline = {
      activeAttackers: 4,
      nearbyHostiles: 5,
      closestAttackerM: 3,
      hpDropping: false,
      movedFromStartM: 0,
    };
    const afterOneHop = {
      activeAttackers: 0,
      nearbyHostiles: 2,
      closestAttackerM: Number.POSITIVE_INFINITY,
      hpDropping: false,
      movedFromStartM: 32,
    };
    expect(evaluateFleeStop(afterOneHop, baseline, 0).stop).toBe(false);
    expect(evaluateFleeStop(afterOneHop, baseline, 1)).toEqual({
      stop: true,
      escaped: true,
      mode: "safer",
    });
  });

  it("stops with mode=safer when attackers shed below baseline with breathing room, but keeps running if HP is dropping", () => {
    const baseline = {
      activeAttackers: 5,
      nearbyHostiles: 6,
      closestAttackerM: 2,
      hpDropping: false,
      movedFromStartM: 0,
    };
    const safer = {
      activeAttackers: 2,
      nearbyHostiles: 2,
      closestAttackerM: 16,
      hpDropping: false,
      movedFromStartM: 18,
    };
    expect(evaluateFleeStop(safer, baseline, 1)).toEqual({
      stop: true,
      escaped: true,
      mode: "safer",
    });
    expect(evaluateFleeStop({ ...safer, hpDropping: true }, baseline, 1).stop).toBe(false);
    expect(
      evaluateFleeStop({ ...safer, closestAttackerM: 6, movedFromStartM: 15 }, baseline, 1).stop,
    ).toBe(false);
  });

  it("exits with mode=safer after moving when zero attackers and zero nearby hostiles remain despite hpDropping", () => {
    const baseline = {
      activeAttackers: 8,
      nearbyHostiles: 8,
      closestAttackerM: 2,
      hpDropping: false,
      movedFromStartM: 0,
    };
    const res = evaluateFleeStop(
      {
        activeAttackers: 0,
        nearbyHostiles: 0,
        closestAttackerM: Number.POSITIVE_INFINITY,
        hpDropping: true,
        movedFromStartM: 29,
      },
      baseline,
      2,
    );
    expect(res).toEqual({ stop: true, escaped: true, mode: "safer" });
  });
});

describe("indoor flee selection and traverse escalations", () => {
  it("excludes indoor exit portal cells and near-portal floor points from selectIndoorFleeCandidates", () => {
    const startCell = 0x5b4701bb;
    const portalCell = 0x5b4701aa;
    const nearPortalCell = 0x5b4701ab;
    const safeCell = 0x5b4701cc;
    const topology: LiveApiSchemas["WorldCellsView"] = {
      landblockId: 0x5b470000,
      isOutdoor: false,
      cells: [
        {
          cellId: startCell,
          origin: { x: 0, y: 0, z: 0 },
          floorPoint: { x: 0, y: 0, z: 0 },
          portals: [],
          seenOutside: false,
          visibleCells: [],
        },
        {
          cellId: portalCell,
          origin: { x: 30, y: 0, z: 0 },
          floorPoint: { x: 30, y: 0, z: 0 },
          portals: [],
          seenOutside: false,
          visibleCells: [],
        },
        {
          cellId: nearPortalCell,
          origin: { x: 33, y: 2, z: 0 },
          floorPoint: { x: 33, y: 2, z: 0 },
          portals: [],
          seenOutside: false,
          visibleCells: [],
        },
        {
          cellId: safeCell,
          origin: { x: 0, y: 25, z: 0 },
          floorPoint: { x: 0, y: 25, z: 0 },
          portals: [],
          seenOutside: false,
          visibleCells: [],
        },
      ],
    };
    const surfacePortal = makeEntity({
      guid: 0x75b40001,
      name: "Surface",
      category: "portal",
      isHostile: false,
      position: makeWorldPos(portalCell, 30, 0, 0),
    });

    for (const noclip of [false, true]) {
      const picks = selectIndoorFleeCandidates(
        topology,
        makeWorldPos(startCell, 0, 0, 0),
        [],
        new Set(),
        12,
        new Set(),
        new Set(),
        { noclip, portals: [surfacePortal] },
      );
      expect(picks.map((p) => p.cellId)).toEqual([safeCell]);
    }
  });

  it("escalates nav max-steps with code max-steps instead of misreporting stuck", async () => {
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: false,
      reason: "max-steps",
      steps: 80,
      completedDestinations: 0,
      finalDistance: 211.4,
    });

    const ctx = makeTaskContext();
    const res = await traverse(ctx, [makeWorldPos(0x66790119, 160, -570, -36)], {
      goalLabel: "indoor cell 0x66790119",
      policy: { combat: "rush", doors: "open-only", survival: "sprint", holdOnEscalate: false },
    });

    expect(res.reached).toBe(false);
    expect(res.reason).toBe("escalated");
    expect(res.escalation?.code).toBe("max-steps");
  });

  it("fleeToSafety rejects short in-cell indoor wiggles and falls back to outdoor portal exits", async () => {
    const hutCell = 0xda740102;
    const adjTinyRoom = 0xda740103;
    const startPos = makeWorldPos(hutCell, 10, 10, 0);
    const wigglePos = makeWorldPos(hutCell, 15, 10, 0); // only 5m, still inside hutCell
    const outsidePos = makeWorldPos(hutCell, 10, -10, 0); // 20m south out the doorway
    const topology = {
      cells: [
        {
          cellId: hutCell,
          floorPoint: { x: 10, y: 10, z: 0 },
          portals: [
            {
              otherCellId: adjTinyRoom,
              walkable: true,
              isOutdoor: false,
              floorCenter: { x: 16, y: 10, z: 0 },
            },
            {
              otherCellId: null,
              walkable: true,
              isOutdoor: true,
              floorCenter: { x: 10, y: 5, z: 0 },
              inwardNormal: { x: 0, y: 1, z: 0 },
            },
          ],
          visibleCells: [hutCell, adjTinyRoom],
        },
        {
          cellId: adjTinyRoom,
          floorPoint: { x: 17, y: 10, z: 0 },
          portals: [
            {
              otherCellId: hutCell,
              walkable: true,
              isOutdoor: false,
              floorCenter: { x: 16, y: 10, z: 0 },
            },
          ],
          visibleCells: [hutCell, adjTinyRoom],
        },
      ],
    } as unknown as LiveApiSchemas["WorldCellsView"];

    const hostile = makeEntity({
      guid: 0x80000111,
      name: "Tumerok Priest",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 4,
      position: makeWorldPos(hutCell, 12, 12, 0),
    });

    let curPos = startPos;
    const triedDests: LiveApiSchemas["WorldPosition"][] = [];
    mockNavigateToPosition.mockImplementation(async (_ctx, dest) => {
      triedDests.push(dest);
      if (dest.landblockId === adjTinyRoom) {
        curPos = wigglePos;
        return { reached: true, reason: "arrived", steps: 1, incidents: [] };
      }
      curPos = outsidePos;
      return { reached: true, reason: "arrived", steps: 1, incidents: [] };
    });

    const ctx = makeTaskContext({
      profile: DEFAULT_NOCLIP_PROFILE,
      client: {
        getSelf: vi.fn(async () => makeSelfView({ position: curPos })),
        getCombat: vi.fn(async () => ({ recentAttackers: [hostile.guid] })),
        getEntities: vi.fn(async (query?: { category?: string }) =>
          query?.category === "portal" ? [] : curPos === outsidePos ? [] : [hostile],
        ),
        getWorldCells: vi.fn(async () => topology),
        getSpells: vi.fn(async () => []),
        getInventory: vi.fn(async () => ({ containers: [] })),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command: vi.fn(async () => ({ accepted: true, outcome: null })),
        preview: vi.fn(async () => ({ kind: "los", clear: true })),
      },
    });

    const res = await fleeToSafety(ctx, { maxHops: 2, recoverVitals: false });
    expect(triedDests.length).toBeGreaterThanOrEqual(2);
    expect(triedDests[0]?.landblockId).toBe(adjTinyRoom);
    // Outdoor portal exit emits a valid outdoor landblockId wrapped south across the 192m border.
    expect((triedDests[1]?.landblockId ?? 0xffff) & 0xffff).toBeLessThan(0x0100);
    expect(triedDests[1]?.coords.y).toBeGreaterThan(150);
    expect(res.escaped).toBe(true);
    expect(res.distanceMoved).toBeGreaterThanOrEqual(15);
  });

  it("appends a --combat rush retry hint on 0-leg overwhelmed escalations", async () => {
    const dest = makeWorldPos(0x644a025b, 10, 10, 0);
    mockNavigateToPosition.mockResolvedValueOnce({
      reached: false,
      reason: "overwhelmed",
      steps: 0,
      completedDestinations: 0,
      finalDistance: 24.4,
      blockingGuids: [0x818fc1f0],
    });

    const ctx = makeTaskContext({
      client: {
        getSelf: async () => makeSelfView({ position: makeWorldPos(0x644a0236, 0, 0, 0) }),
        getEntities: async () => [],
      },
    });
    const res = await traverse(ctx, [dest], {
      goalLabel: "Corpse of Rayssid Ibn Alhath",
      policy: { combat: "clear", doors: "open-only", survival: "sprint", holdOnEscalate: false },
    });

    expect(res.reached).toBe(false);
    expect(ctx.escalate).toHaveBeenCalledWith(
      expect.stringContaining(
        "(retry with --combat rush to push through, or clear/buff before re-entering)",
      ),
      res.escalation,
    );
  });
});
