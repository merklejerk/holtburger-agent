import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { healingKitTierRank } from "../src/sdk/reflex.js";
import {
  DEFAULT_MIN_VALUE_PER_BURDEN,
  evaluateValuableLootCandidate,
  findNearbyCorpses,
} from "../src/tasks/loot.js";
import { makeEntity, makeInventoryItem, makeTaskContext } from "./helpers.js";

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

describe("loot evaluateValuableLootCandidate", () => {
  const opts = {
    minValuePerBurden: DEFAULT_MIN_VALUE_PER_BURDEN,
    bestCarriedKitRank: healingKitTierRank("Adept Healing Kit"),
  };

  it("fast-paths rares, currency, and healing kit upgrades without appraisal", () => {
    const pyreal = evaluateValuableLootCandidate(
      makeInventoryItem({ guid: 101, name: "Pyreal", category: "money" }),
      null,
      opts,
    );
    expect(pyreal).toMatchObject({ action: "keep", weightless: true });

    const note = evaluateValuableLootCandidate(
      makeInventoryItem({ guid: 102, name: "Trade Note (10,000)", category: "item" }),
      null,
      opts,
    );
    expect(note).toMatchObject({ action: "keep", weightless: true });

    const upgrade = evaluateValuableLootCandidate(
      makeInventoryItem({ guid: 103, name: "Treated Healing Kit", category: "healing_kit" }),
      null,
      opts,
    );
    expect(upgrade).toMatchObject({ action: "keep", weightless: false });

    const inferior = evaluateValuableLootCandidate(
      makeInventoryItem({ guid: 104, name: "Handy Healing Kit", category: "healing_kit" }),
      null,
      opts,
    );
    expect(inferior.action).toBe("skip");

    const gem = evaluateValuableLootCandidate(
      makeInventoryItem({ guid: 105, name: "Ruby", category: "gem" }),
      null,
      opts,
    );
    expect(gem.action).toBe("appraise");
  });

  it("keeps high value-per-burden items and cantrip gear while skipping heavy low-value junk", () => {
    const gem = makeInventoryItem({ guid: 201, name: "Ruby", category: "gem" });
    const gemDetail = {
      properties: {
        ints: { Value: 500, EncumbranceVal: 10 },
        bools: {},
        dids: {},
        floats: {},
        iids: {},
        int64s: {},
        strings: {},
      },
    } as unknown as LiveApiSchemas["EntityDetail"];
    expect(evaluateValuableLootCandidate(gem, gemDetail, opts).action).toBe("keep");

    const junk = makeInventoryItem({
      guid: 202,
      name: "Chainmail Breastplate",
      category: "apparel",
    });
    const junkDetail = {
      properties: {
        ints: { Value: 800, EncumbranceVal: 900 },
        bools: {},
        dids: {},
        floats: {},
        iids: {},
        int64s: {},
        strings: {},
      },
    } as unknown as LiveApiSchemas["EntityDetail"];
    expect(evaluateValuableLootCandidate(junk, junkDetail, opts).action).toBe("skip");

    const cantrip = makeInventoryItem({ guid: 203, name: "Leather Bracers", category: "apparel" });
    const cantripDetail = {
      properties: {
        ints: { Value: 400, EncumbranceVal: 200 },
        bools: {},
        dids: {},
        floats: {},
        iids: {},
        int64s: {},
        strings: {},
      },
      inspection: {
        guid: 1,
        kind: "item",
        name: "Leather Bracers",
        details: { spells: [{ name: "Major Coordination" }] },
      },
    } as unknown as LiveApiSchemas["EntityDetail"];
    const cantripRes = evaluateValuableLootCandidate(cantrip, cantripDetail, opts);
    expect(cantripRes).toMatchObject({ action: "keep", isCantrip: true, weightless: false });
  });
});
