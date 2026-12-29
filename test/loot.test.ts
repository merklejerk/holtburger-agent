import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { healingKitTierRank } from "../src/sdk/reflex.js";
import lootTask, {
  DEFAULT_MIN_VALUE_PER_BURDEN,
  evaluateValuableLootCandidate,
  findNearbyCorpses,
  isQuestTimerRejectionError,
  openAndLootWorldContainer,
} from "../src/tasks/loot.js";
import { makeEntity, makeInventoryItem, makeSelfView, makeTaskContext } from "./helpers.js";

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

  it("fast-paths cloaks, Encapsulated Spirits, summoning essences, and declarative keep/skip patterns", () => {
    const spirit = evaluateValuableLootCandidate(
      makeInventoryItem({ guid: 301, name: "Encapsulated Spirit", category: "item" }),
      null,
      opts,
    );
    expect(spirit).toMatchObject({
      action: "keep",
      reason: "encapsulated-spirit",
      weightless: true,
    });

    const essence = evaluateValuableLootCandidate(
      makeInventoryItem({ guid: 302, name: "Essence (80)", category: "gem" }),
      null,
      opts,
    );
    expect(essence).toMatchObject({ action: "keep", reason: "summon-essence", weightless: false });

    const cloak = evaluateValuableLootCandidate(
      makeInventoryItem({ guid: 303, name: "Silken Cloak", category: "apparel" }),
      null,
      opts,
    );
    expect(cloak).toMatchObject({ action: "keep", reason: "cloak", weightless: false });

    const keptByRule = evaluateValuableLootCandidate(
      makeInventoryItem({ guid: 304, name: "Workmanship 6 Salvage", category: "item" }),
      null,
      { ...opts, rules: { keepPatterns: ["salvage"] } },
    );
    expect(keptByRule).toMatchObject({ action: "keep", reason: "rule-keep" });

    const skippedByRule = evaluateValuableLootCandidate(
      makeInventoryItem({ guid: 305, name: "Cursed Cloak", category: "apparel" }),
      null,
      { ...opts, rules: { skipPatterns: ["cursed"] } },
    );
    expect(skippedByRule).toMatchObject({ action: "skip", reason: "rule-skip" });
  });

  it("identifies quest-timer pickup rejection errors cleanly", () => {
    expect(isQuestTimerRejectionError("You have solved this quest too recently!")).toBe(true);
    expect(isQuestTimerRejectionError("You have solved this quest too many times!")).toBe(true);
    expect(isQuestTimerRejectionError("You are too encumbered to carry that.")).toBe(false);
  });
});

describe("loot fast corpse recovery", () => {
  it("throttles redundant per-item getSelf polls during --own multi-item recovery", async () => {
    const corpse = { ...makeCorpse(0x80000900, "Corpse of Clank Hill"), distanceToSelf: 1.5 };
    const items = Array.from({ length: 8 }, (_, i) =>
      makeInventoryItem({ guid: 5000 + i, name: `Recovered Item ${i}`, category: "item" }),
    );
    const getSelf = vi.fn(async () =>
      makeSelfView({ name: "Clank Hill", combatMode: "peace", health: 240, healthMax: 240 }),
    );
    const getEntities = vi.fn(async () => [corpse]);
    const getInventory = vi.fn(async () => ({
      openWorldContainer: corpse.guid,
      containers: [{ guid: corpse.guid, name: corpse.name, items }],
      mainPack: [],
    }));
    const command = vi.fn(async () => ({ accepted: true, outcome: null }));
    const ctx = makeTaskContext({
      client: {
        getSelf,
        getEntities,
        getInventory,
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command,
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const result = await lootTask.run(ctx, { own: true });
    expect(result.data).toMatchObject({ corpsesLooted: 1, itemsLooted: 8 });
    // Only the initial getSelf + pre-open getSelf (zero per-item getSelf spam on healthy fast grabs).
    expect(getSelf.mock.calls.length).toBeLessThanOrEqual(2);
  });

  it("aborts openAndLootWorldContainer immediately when dead instead of issuing doomed pickups", async () => {
    const command = vi.fn(async () => ({ accepted: true, outcome: null }));
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "+Chonk", combatMode: "peace", health: 0, healthMax: 176 }),
        ),
        getInventory: vi.fn(async () => ({
          openWorldContainer: 0x80000900,
          containers: [
            {
              guid: 0x80000900,
              name: "Corpse of +Chonk",
              items: [
                makeInventoryItem({ guid: 9001, name: "Flaming Nodachi", category: "weapon" }),
              ],
            },
          ],
          mainPack: [],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command,
      },
    });

    const res = await openAndLootWorldContainer(ctx, 0x80000900, "Corpse of +Chonk");
    expect(res).toEqual({ opened: false, itemsLooted: 0, pickedNames: [], skippedNames: [] });
    expect(command).not.toHaveBeenCalled();
  });
});
