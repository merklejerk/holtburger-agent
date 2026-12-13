import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { findNearbyCorpses } from "../src/tasks/loot.js";
import { makeEntity, makeTaskContext } from "./helpers.js";

function makeCorpse(guid: number, name: string): LiveApiSchemas["EntitySummary"] {
  return makeEntity({
    guid,
    name,
    category: "corpse",
    isHostile: false,
    facts: null,
  });
}

describe("loot findNearbyCorpses", () => {
  it("returns immediately without sleeping when a matching corpse is already present", async () => {
    const corpse = makeCorpse(0x80000101, "Corpse of Heavy Drudge Prowler");
    const getEntities = vi.fn(async () => [corpse]);
    const ctx = makeTaskContext({ client: { getEntities } });
    const sleepSpy = vi.spyOn(ctx, "sleep").mockResolvedValue();

    const found = await findNearbyCorpses(ctx, {
      maxRange: 18,
      ownOnly: false,
      selfName: "bot",
      graceMs: 100,
      pollIntervalMs: 10,
    });

    expect(found).toEqual([corpse]);
    expect(getEntities).toHaveBeenCalledTimes(1);
    expect(getEntities).toHaveBeenCalledWith(
      expect.objectContaining({ category: "corpse", worldOnly: true }),
      expect.anything(),
    );
    expect(sleepSpy).not.toHaveBeenCalled();
  });

  it("polls briefly within graceMs to catch corpses spawned after death animations", async () => {
    const corpse = makeCorpse(0x80000102, "Corpse of Heavy Drudge Prowler");
    let calls = 0;
    const getEntities = vi.fn(async () => (++calls >= 2 ? [corpse] : []));
    const ctx = makeTaskContext({ client: { getEntities } });
    const sleepSpy = vi.spyOn(ctx, "sleep").mockResolvedValue();

    const found = await findNearbyCorpses(ctx, {
      maxRange: 18,
      ownOnly: false,
      selfName: "bot",
      graceMs: 100,
      pollIntervalMs: 10,
    });

    expect(found).toEqual([corpse]);
    expect(getEntities).toHaveBeenCalledTimes(2);
    expect(sleepSpy).toHaveBeenCalledTimes(1);
  });

  it("returns empty once graceMs expires with no matching corpses", async () => {
    const otherCorpse = makeCorpse(0x80000103, "Corpse of Drudge");
    const getEntities = vi.fn(async () => [otherCorpse]);
    const ctx = makeTaskContext({ client: { getEntities } });
    vi.spyOn(ctx, "sleep").mockImplementation(
      (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    );

    const found = await findNearbyCorpses(ctx, {
      maxRange: 18,
      ownOnly: true,
      selfName: "demoguy",
      graceMs: 25,
      pollIntervalMs: 10,
    });

    expect(found).toEqual([]);
    expect(getEntities.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
