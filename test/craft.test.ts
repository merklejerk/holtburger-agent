import { describe, expect, it, vi } from "vitest";
import { HIGH_BURDEN_WARNING_THRESHOLD, OVERBURDENED_THRESHOLD } from "../src/sdk/index.js";
import { checkCraftBurdenGuard, executeCombineWithRetries } from "../src/tasks/craft.js";
import { makeSelfView, makeTaskContext } from "./helpers.js";

describe("craft checkCraftBurdenGuard", () => {
  it("warns once at high burden and stops at overburdened unless allowed", async () => {
    const highCtx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ burden: HIGH_BURDEN_WARNING_THRESHOLD })),
      },
    });
    const first = await checkCraftBurdenGuard(highCtx, {
      allowOverburdened: false,
      warnedHigh: false,
      completed: 0,
      requested: 3,
    });
    expect(first.stop).toBeNull();
    expect(first.warnedHigh).toBe(true);
    expect(highCtx.hud.toast).toHaveBeenCalledOnce();

    const second = await checkCraftBurdenGuard(highCtx, {
      allowOverburdened: false,
      warnedHigh: first.warnedHigh,
      completed: 1,
      requested: 3,
    });
    expect(second.stop).toBeNull();
    expect(highCtx.hud.toast).toHaveBeenCalledOnce();

    const overCtx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ burden: OVERBURDENED_THRESHOLD })),
      },
    });
    const stopped = await checkCraftBurdenGuard(overCtx, {
      allowOverburdened: false,
      warnedHigh: false,
      completed: 2,
      requested: 5,
    });
    expect(stopped.stop).not.toBeNull();
    expect(stopped.stop?.data).toMatchObject({ completed: 2, requested: 5, overburdened: true });
    expect(overCtx.escalate).toHaveBeenCalledOnce();

    const allowedCtx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ burden: OVERBURDENED_THRESHOLD + 0.05 })),
      },
    });
    const allowed = await checkCraftBurdenGuard(allowedCtx, {
      allowOverburdened: true,
      warnedHigh: false,
      completed: 0,
      requested: 1,
    });
    expect(allowed.stop).toBeNull();
    expect(allowedCtx.escalate).not.toHaveBeenCalled();
  });
});

describe("craft executeCombineWithRetries", () => {
  it("auto-switches to peace mode and retries once on YouMustBeInPeaceModeToTrade", async () => {
    const command = vi
      .fn()
      .mockResolvedValueOnce({
        accepted: true,
        settled: true,
        timedOut: false,
        outcome: {
          kind: "item-use",
          sequence: 1,
          completion: { kind: "completed", weenieError: "YouMustBeInPeaceModeToTrade" },
          messages: [],
        },
      })
      .mockResolvedValueOnce({
        accepted: true,
        settled: true,
        timedOut: false,
        outcome: { kind: "combat-mode", mode: "peace", matched: true },
      })
      .mockResolvedValueOnce({
        accepted: true,
        settled: true,
        timedOut: false,
        outcome: {
          kind: "item-use",
          sequence: 2,
          completion: { kind: "completed" },
          messages: ["You make the bloodseeker infusions."],
        },
      });
    const ctx = makeTaskContext({ client: { command } });

    const res = await executeCombineWithRetries(ctx, 111, 222);
    expect(res.peaceModeRetryFailed).toBe(false);
    expect(command).toHaveBeenCalledTimes(3);
    expect(command.mock.calls[1]?.[0]).toEqual({ kind: "set-combat-mode", mode: "peace" });
    expect(res.outcome.outcome).toMatchObject({
      kind: "item-use",
      messages: ["You make the bloodseeker infusions."],
    });
  });

  it("reports peaceModeRetryFailed when switching to peace mode fails or retry still errors", async () => {
    const failSwitch = vi
      .fn()
      .mockResolvedValueOnce({
        accepted: true,
        settled: true,
        timedOut: false,
        outcome: {
          kind: "item-use",
          sequence: 1,
          completion: { kind: "completed", weenieError: "YouMustBeInPeaceModeToTrade" },
          messages: [],
        },
      })
      .mockResolvedValueOnce({
        accepted: true,
        settled: true,
        timedOut: false,
        outcome: { kind: "combat-mode", mode: "missile", matched: false },
      });
    const ctxSwitchFail = makeTaskContext({ client: { command: failSwitch } });
    const res1 = await executeCombineWithRetries(ctxSwitchFail, 111, 222);
    expect(res1.peaceModeRetryFailed).toBe(true);
    expect(failSwitch).toHaveBeenCalledTimes(2);

    const failRetry = vi
      .fn()
      .mockResolvedValueOnce({
        accepted: true,
        settled: true,
        timedOut: false,
        outcome: {
          kind: "item-use",
          sequence: 1,
          completion: { kind: "completed", weenieError: "YouMustBeInPeaceModeToTrade" },
          messages: [],
        },
      })
      .mockResolvedValueOnce({
        accepted: true,
        settled: true,
        timedOut: false,
        outcome: { kind: "combat-mode", mode: "peace", matched: true },
      })
      .mockResolvedValueOnce({
        accepted: true,
        settled: true,
        timedOut: false,
        outcome: {
          kind: "item-use",
          sequence: 2,
          completion: { kind: "completed", weenieError: "YouMustBeInPeaceModeToTrade" },
          messages: [],
        },
      });
    const ctxRetryFail = makeTaskContext({ client: { command: failRetry } });
    const res2 = await executeCombineWithRetries(ctxRetryFail, 111, 222);
    expect(res2.peaceModeRetryFailed).toBe(true);
    expect(failRetry).toHaveBeenCalledTimes(3);
  });
});
