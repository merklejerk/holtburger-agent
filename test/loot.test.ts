import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { LiveApiError } from "../src/sdk/client.js";
import lootTask, {
  findNearbyCorpses,
  formatLootRejectionSummary,
  isNoOpenSlotsError,
  isQuestTimerRejectionError,
  openAndLootWorldContainer,
  PICKUP_BUSY_RETRY_DELAY_MS,
  POST_PICKUP_CONTAINER_OPEN_COOLDOWN_MS,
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

describe("loot helpers", () => {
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
    expect(res).toEqual({
      opened: false,
      itemsLooted: 0,
      pickedNames: [],
      skippedNames: [],
      rejectedCount: 0,
      rejectedReasons: {},
    });
    expect(command).not.toHaveBeenCalled();
  });

  it("skips timed-out container pickups instead of reporting them as looted", async () => {
    const command = vi.fn(async (cmd: { kind: string }) => {
      if (cmd.kind === "inventory") {
        return { accepted: true, timedOut: true, outcome: null };
      }
      return { accepted: true, timedOut: false, outcome: null };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "+Chonk", combatMode: "peace", health: 176, healthMax: 176 }),
        ),
        getInventory: vi.fn(async () => ({
          openWorldContainer: 0x80000900,
          containers: [
            {
              guid: 0x80000900,
              name: "Corpse of Olthoi Eviscerator",
              items: [makeInventoryItem({ guid: 9002, name: "Mana Stone", category: "item" })],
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

    const res = await openAndLootWorldContainer(ctx, 0x80000900, "Corpse of Olthoi Eviscerator");
    expect(res.opened).toBe(true);
    expect(res.itemsLooted).toBe(0);
    expect(res.pickedNames).toEqual([]);
    expect(res.skippedNames).toEqual(["Mana Stone (timeout)"]);
  });

  it("rejects combining --rares and --valuable instead of silently hiding non-rare loot", async () => {
    const ctx = makeTaskContext();
    await expect(lootTask.run(ctx, { rares: true, valuable: true })).rejects.toThrow(
      /--rares.*--valuable/i,
    );
  });

  it("retries opening a corpse on transient YoureTooBusy responses before skipping", async () => {
    const corpse = {
      ...makeCorpse(0x80000910, "Corpse of Tumerok Commander"),
      distanceToSelf: 1.5,
    };
    let openCalls = 0;
    let isOpen = false;
    const command = vi.fn(async (cmd: { kind: string }) => {
      if (cmd.kind === "use-entity") {
        openCalls++;
        if (openCalls === 1) {
          return {
            accepted: true,
            outcome: {
              kind: "busy",
              operation: "use",
              succeeded: false,
              error: "You're too busy!",
              weenieError: "YoureTooBusy",
              timedOut: false,
              openedContainer: false,
            },
          };
        }
        isOpen = true;
        return {
          accepted: true,
          outcome: {
            kind: "busy",
            operation: "use",
            succeeded: true,
            error: null,
            weenieError: null,
            timedOut: false,
            openedContainer: true,
          },
        };
      }
      return { accepted: true, outcome: null };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "+Chonk", combatMode: "peace", health: 200, healthMax: 200 }),
        ),
        getEntities: vi.fn(async () => [corpse]),
        getInventory: vi.fn(async () => ({
          openWorldContainer: isOpen ? corpse.guid : null,
          containers: isOpen
            ? [
                {
                  guid: corpse.guid,
                  name: corpse.name,
                  items: [
                    makeInventoryItem({ guid: 9101, name: "Falcon Crest", category: "item" }),
                  ],
                },
              ]
            : [],
          mainPack: [],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command,
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const result = await lootTask.run(ctx, { match: "falcon crest" });
    expect(openCalls).toBe(2);
    expect(result.data).toMatchObject({ corpsesLooted: 1, itemsLooted: 1 });
  });

  it("waits out the post-pickup busy cooldown before opening the next adjacent corpse", async () => {
    const corpse1 = { ...makeCorpse(0x80000920, "Corpse of Tumerok Major"), distanceToSelf: 1.5 };
    const corpse2 = {
      ...makeCorpse(0x80000921, "Corpse of Tumerok Lieutenant"),
      distanceToSelf: 1.8,
    };
    const itemsByCorpse = new Map<number, LiveApiSchemas["InventoryItemView"][]>([
      [corpse1.guid, [makeInventoryItem({ guid: 9201, name: "Pyreal", category: "item" })]],
      [corpse2.guid, [makeInventoryItem({ guid: 9202, name: "Tourmaline", category: "item" })]],
    ]);
    let openGuid: number | null = null;
    const events: string[] = [];
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
        if (cmd.kind === "use-entity") {
          events.push(`open:${cmd.guid}`);
          openGuid = cmd.guid;
          return {
            accepted: true,
            outcome: {
              kind: "busy" as const,
              operation: "use" as const,
              succeeded: true,
              error: null,
              weenieError: null,
              timedOut: false,
              openedContainer: true,
            },
          };
        }
        if (cmd.kind === "close-container") {
          events.push(`close:${cmd.guid}`);
          openGuid = null;
        }
        if (cmd.kind === "inventory") {
          events.push(`pickup:${cmd.item}`);
        }
        return { accepted: true, outcome: null };
      });
      const ctx = makeTaskContext({
        client: {
          getSelf: vi.fn(async () =>
            makeSelfView({ name: "+Chonk", combatMode: "peace", health: 200, healthMax: 200 }),
          ),
          getEntities: vi.fn(async () => [corpse1, corpse2]),
          getInventory: vi.fn(async () => ({
            openWorldContainer: openGuid,
            containers: openGuid
              ? [{ guid: openGuid, name: "Corpse", items: itemsByCorpse.get(openGuid) ?? [] }]
              : [],
            mainPack: [],
          })),
          getSpells: vi.fn(async () => []),
          getEquipment: vi.fn(async () => ({ items: [] })),
          getSelfSheet: vi.fn(async () => null),
          command,
        },
      });
      ctx.sayLocal = vi.fn(async () => {});
      const sleepSpy = vi.spyOn(ctx, "sleep").mockImplementation(async (ms) => {
        events.push(`sleep:${ms}`);
      });

      const result = await lootTask.run(ctx, {});
      expect(result.data).toMatchObject({ corpsesLooted: 2, itemsLooted: 2 });
      const secondOpenIdx = events.indexOf(`open:${corpse2.guid}`);
      expect(events[secondOpenIdx - 1]).toBe(`sleep:${POST_PICKUP_CONTAINER_OPEN_COOLDOWN_MS}`);
      expect(sleepSpy).toHaveBeenCalledWith(POST_PICKUP_CONTAINER_OPEN_COOLDOWN_MS);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("does not sleep for post-pickup cooldown when the prior corpse yielded no pickups", async () => {
    const corpse1 = { ...makeCorpse(0x80000930, "Corpse of Tumerok Major"), distanceToSelf: 1.5 };
    const corpse2 = {
      ...makeCorpse(0x80000931, "Corpse of Tumerok Lieutenant"),
      distanceToSelf: 1.8,
    };
    let openGuid: number | null = null;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(2_000_000);
    try {
      const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
        if (cmd.kind === "use-entity") {
          openGuid = cmd.guid;
          return {
            accepted: true,
            outcome: {
              kind: "busy" as const,
              operation: "use" as const,
              succeeded: true,
              error: null,
              weenieError: null,
              timedOut: false,
              openedContainer: true,
            },
          };
        }
        if (cmd.kind === "close-container") {
          openGuid = null;
        }
        return { accepted: true, outcome: null };
      });
      const ctx = makeTaskContext({
        client: {
          getSelf: vi.fn(async () =>
            makeSelfView({ name: "+Chonk", combatMode: "peace", health: 200, healthMax: 200 }),
          ),
          getEntities: vi.fn(async () => [corpse1, corpse2]),
          getInventory: vi.fn(async () => ({
            openWorldContainer: openGuid,
            containers: openGuid
              ? [
                  {
                    guid: openGuid,
                    name: "Corpse",
                    items: [makeInventoryItem({ guid: 9301, name: "Mug", category: "item" })],
                  },
                ]
              : [],
            mainPack: [],
          })),
          getSpells: vi.fn(async () => []),
          getEquipment: vi.fn(async () => ({ items: [] })),
          getSelfSheet: vi.fn(async () => null),
          command,
        },
      });
      ctx.sayLocal = vi.fn(async () => {});
      const sleepSpy = vi.spyOn(ctx, "sleep").mockResolvedValue();

      await lootTask.run(ctx, { match: "nonexistent-drop" });
      expect(sleepSpy).not.toHaveBeenCalledWith(POST_PICKUP_CONTAINER_OPEN_COOLDOWN_MS);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("evaluates --valuable appraisals end-to-end and skips low-ratio junk while keeping cantrips", async () => {
    const corpse = { ...makeCorpse(0x80000940, "Corpse of Olthoi"), distanceToSelf: 1.5 };
    const items = [
      makeInventoryItem({ guid: 9401, name: "Pyreal", category: "money" }),
      makeInventoryItem({ guid: 9402, name: "Ring", category: "jewelry" }),
      makeInventoryItem({ guid: 9403, name: "Heavy Junk", category: "item" }),
    ];
    const pickedGuids: number[] = [];
    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "inventory") pickedGuids.push(cmd.item);
      return { accepted: true, outcome: null };
    });
    const appraiseEntityProperties = vi.fn(async (guid: number) => {
      if (guid === 9402) {
        return {
          properties: { ints: { Value: 50, EncumbranceVal: 15 } },
          inspection: { details: { spells: [{ name: "Major Coordination" }] } },
        };
      }
      return {
        properties: { ints: { Value: 10, EncumbranceVal: 500 } },
        inspection: { details: {} },
      };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "+Chonk", combatMode: "peace", health: 200, healthMax: 200 }),
        ),
        getEntities: vi.fn(async () => [corpse]),
        getInventory: vi.fn(async () => ({
          openWorldContainer: corpse.guid,
          containers: [{ guid: corpse.guid, name: corpse.name, items }],
          mainPack: [],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => ({
          attributes: [{ attrType: "StrengthAttr", current: 100 }],
          skills: [],
        })),
        appraiseEntityProperties,
        command,
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const result = await lootTask.run(ctx, { valuable: true });
    expect(result.data).toMatchObject({ corpsesLooted: 1, itemsLooted: 2 });
    expect(pickedGuids).toEqual([9401, 9402]);
    // Pyreal took the fast path; only Ring + Heavy Junk were appraised.
    expect(appraiseEntityProperties).toHaveBeenCalledTimes(2);
  });

  it("aborts the outer corpse loop immediately on 409 player-lost during pickup", async () => {
    const corpse1 = { ...makeCorpse(0x80000950, "Corpse A"), distanceToSelf: 1.5 };
    const corpse2 = { ...makeCorpse(0x80000951, "Corpse B"), distanceToSelf: 1.5 };
    const openedGuids: number[] = [];
    let openGuid: number | null = null;
    const command = vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
      if (cmd.kind === "use-entity") {
        openedGuids.push(cmd.guid);
        openGuid = cmd.guid;
        return {
          accepted: true,
          outcome: {
            kind: "busy" as const,
            operation: "use" as const,
            succeeded: true,
            error: null,
            weenieError: null,
            timedOut: false,
            openedContainer: true,
          },
        };
      }
      if (cmd.kind === "inventory") {
        throw new LiveApiError(409, "not_in_world", "Character not in world");
      }
      return { accepted: true, outcome: null };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "+Chonk", combatMode: "peace", health: 200, healthMax: 200 }),
        ),
        getEntities: vi.fn(async () => [corpse1, corpse2]),
        getInventory: vi.fn(async () => ({
          openWorldContainer: openGuid,
          containers: openGuid
            ? [
                {
                  guid: openGuid,
                  name: "Corpse",
                  items: [makeInventoryItem({ guid: 9501, name: "Pyreal", category: "money" })],
                },
              ]
            : [],
          mainPack: [],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command,
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const result = await lootTask.run(ctx, {});
    expect(openedGuids).toEqual([corpse1.guid]);
    expect(result.data).toMatchObject({ corpsesLooted: 0, itemsLooted: 0 });
  });

  it("aborts loot sweep before opening a corpse when a visible hostile is threatening self", async () => {
    const corpse = { ...makeCorpse(0x80000960, "Corpse A"), distanceToSelf: 1.5 };
    const attacker = makeEntity({
      guid: 0x80000961,
      name: "Live Attacker",
      isHostile: true,
      isTargetingSelf: true,
      distanceToSelf: 8,
    });
    const command = vi.fn(async () => ({ accepted: true, outcome: null }));
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "+Chonk", combatMode: "peace", health: 200, healthMax: 200 }),
        ),
        getEntities: vi.fn(async (q?: { category?: string }) =>
          q?.category === "monster" ? [attacker] : [corpse],
        ),
        preview: vi.fn(async () => ({
          kind: "raycast" as const,
          results: [{ hit: false, distance: null }],
        })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [],
          mainPack: [],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command,
      },
    });
    ctx.sayLocal = vi.fn(async () => {});

    const result = await lootTask.run(ctx, { valuable: true });
    expect(command).not.toHaveBeenCalled();
    expect(result.data).toMatchObject({ corpsesLooted: 0, itemsLooted: 0 });
  });

  it("retries inventory pickup when rejected with 'You're too busy!' instead of skipping quest items", async () => {
    const corpse = makeCorpse(0x811221bf, "Corpse of Shroud Cabal Forager Captain");
    const resonator = {
      guid: 0x815a9aeb,
      name: "Forager Captain's Resonator",
      wcid: 12345,
      container: corpse.guid,
      category: "item" as const,
      stackCount: 1,
      maxStackSize: 1,
      isRare: false,
      useCapability: "unsupported" as const,
    };
    let pickupCalls = 0;
    const command = vi.fn(async (cmd: { kind: string }) => {
      if (cmd.kind === "use-entity") {
        return {
          accepted: true,
          outcome: { kind: "busy" as const, operation: "use" as const, succeeded: true },
        };
      }
      if (cmd.kind === "inventory") {
        pickupCalls++;
        if (pickupCalls === 1) {
          return {
            accepted: true,
            outcome: {
              kind: "inventory" as const,
              item: resonator.guid,
              settledBy: "rejected" as const,
              error: "Inventory save failed for 0x815A9AEB: You're too busy!",
            },
          };
        }
        return {
          accepted: true,
          outcome: {
            kind: "inventory" as const,
            item: resonator.guid,
            settledBy: "updated" as const,
          },
        };
      }
      return { accepted: true, outcome: null };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ name: "Clank Hill", combatMode: "peace" })),
        getEntities: vi.fn(async () => [corpse]),
        getInventory: vi.fn(async () => ({
          openWorldContainer: corpse.guid,
          containers: [{ guid: corpse.guid, name: corpse.name, items: [resonator] }],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command,
      },
    });
    const sleepSpy = vi.spyOn(ctx, "sleep").mockResolvedValue(undefined);
    const result = await openAndLootWorldContainer(ctx, corpse.guid, corpse.name);
    expect(pickupCalls).toBe(2);
    expect(sleepSpy).toHaveBeenCalledWith(PICKUP_BUSY_RETRY_DELAY_MS);
    expect(result.itemsLooted).toBe(1);
    expect(result.pickedNames).toEqual([resonator.name]);
    expect(result.skippedNames).toEqual([]);
  });

  it("aborts remaining pickups immediately on 'No open inventory slots' and reports rejection reason", async () => {
    expect(isNoOpenSlotsError("No open inventory slots")).toBe(true);
    expect(isNoOpenSlotsError("You're too busy!")).toBe(false);
    expect(
      formatLootRejectionSummary({
        rejectedCount: 1,
        rejectedReasons: { "No open inventory slots": 1 },
        inventoryFull: true,
        remainingCount: 2,
      }),
    ).toBe("; 1 rejected: No open inventory slots (aborted, 2 left)");

    const selfGuid = 0x50001234;
    const corpse = { ...makeCorpse(0x8066aa85, "Corpse of Northern Overseer"), distanceToSelf: 1 };
    const corpseItems = [
      makeInventoryItem({ guid: 7001, name: "Northern Forge Essence", category: "item" }),
      makeInventoryItem({ guid: 7002, name: "Ring of Shielding", category: "jewelry" }),
      makeInventoryItem({ guid: 7003, name: "Inner Sea Directive", category: "item" }),
    ];
    let pickupCalls = 0;
    const command = vi.fn(async (cmd: { kind: string; item?: number }) => {
      if (cmd.kind === "use-entity") {
        return {
          accepted: true,
          outcome: { kind: "busy" as const, operation: "use" as const, succeeded: true },
        };
      }
      if (cmd.kind === "inventory") {
        pickupCalls++;
        return {
          accepted: true,
          outcome: {
            kind: "inventory" as const,
            item: cmd.item ?? 0,
            settledBy: "rejected" as const,
            error: "No open inventory slots",
          },
        };
      }
      return { accepted: true, outcome: null };
    });
    const fullBag = {
      guid: selfGuid,
      name: "Player",
      itemCapacity: 2,
      pendingItemCount: 0,
      items: [
        makeInventoryItem({ guid: 1, name: "Junk 1", category: "item" }),
        makeInventoryItem({ guid: 2, name: "Junk 2", category: "item" }),
      ],
    };
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ guid: selfGuid, name: "Clank Hill", combatMode: "peace" }),
        ),
        getEntities: vi.fn(async () => [corpse]),
        getInventory: vi.fn(async () => ({
          openWorldContainer: corpse.guid,
          containers: [
            fullBag,
            { guid: corpse.guid, name: corpse.name, items: corpseItems, pendingItemCount: 0 },
          ],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command,
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    vi.spyOn(ctx, "sleep").mockResolvedValue(undefined);

    const openRes = await openAndLootWorldContainer(ctx, corpse.guid, corpse.name);
    expect(pickupCalls).toBe(1);
    expect(openRes.itemsLooted).toBe(0);
    expect(openRes.rejectedCount).toBe(1);
    expect(openRes.rejectedReasons).toEqual({ "No open inventory slots": 1 });
    expect(openRes.inventoryFull).toBe(true);
    expect(openRes.remainingCount).toBe(2);
    expect(openRes.importantRejected).toEqual([
      { name: "Northern Forge Essence", kind: "rule-keep", reason: "summon gear" },
    ]);
    expect(ctx.escalate).toHaveBeenCalledWith(
      expect.stringContaining("IMPORTANT LEFT: Northern Forge Essence [rule-keep]"),
      expect.objectContaining({ inventoryFull: true, remainingCount: 2 }),
    );

    vi.mocked(ctx.escalate).mockClear();
    pickupCalls = 0;
    const taskRes = await lootTask.run(ctx, { range: "10" });
    expect(pickupCalls).toBe(1);
    expect(taskRes.summary).toContain("1 rejected: No open inventory slots (aborted, 2 left)");
    expect(taskRes.summary).toContain("IMPORTANT LEFT: Northern Forge Essence [rule-keep]");
    expect(taskRes.data).toMatchObject({
      itemsLooted: 0,
      rejectedCount: 1,
      inventoryFull: true,
      remainingCount: 2,
      importantRejected: [
        { name: "Northern Forge Essence", kind: "rule-keep", reason: "summon gear" },
      ],
    });
    expect(ctx.escalate).toHaveBeenCalledWith(
      expect.stringContaining("IMPORTANT LEFT: Northern Forge Essence [rule-keep]"),
      expect.objectContaining({ inventoryFull: true, remainingCount: 2 }),
    );
  });

  it("escalates importantRejected for unattempted rare items left behind after first slot-full rejection", async () => {
    const selfGuid = 0x50001234;
    const corpse = { ...makeCorpse(0x8066aa99, "Corpse of Boss"), distanceToSelf: 1 };
    const corpseItems = [
      makeInventoryItem({ guid: 8001, name: "Heavy Mace", category: "weapon" }),
      makeInventoryItem({ guid: 8002, name: "Aetherial Shard", category: "item", isRare: true }),
    ];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ guid: selfGuid, name: "Clank Hill", combatMode: "peace" }),
        ),
        getEntities: vi.fn(async () => [corpse]),
        getInventory: vi.fn(async () => ({
          openWorldContainer: corpse.guid,
          containers: [
            { guid: selfGuid, name: "Player", itemCapacity: 1, pendingItemCount: 0, items: [] },
            { guid: corpse.guid, name: corpse.name, items: corpseItems, pendingItemCount: 0 },
          ],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command: vi.fn(async (cmd: { kind: string; item?: number }) => {
          if (cmd.kind === "inventory") {
            return {
              accepted: true,
              outcome: {
                kind: "inventory" as const,
                item: cmd.item ?? 0,
                settledBy: "rejected" as const,
                error: "No open inventory slots",
              },
            };
          }
          return { accepted: true, outcome: null };
        }),
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    vi.spyOn(ctx, "sleep").mockResolvedValue(undefined);

    const taskRes = await lootTask.run(ctx, { range: "10" });
    expect(taskRes.summary).toContain("IMPORTANT LEFT: Aetherial Shard [rare]");
    expect(taskRes.data).toMatchObject({
      importantRejected: [{ name: "Aetherial Shard", kind: "rare", reason: "rare" }],
    });
    expect(ctx.escalate).toHaveBeenCalledTimes(1);
    expect(ctx.hud.toast).toHaveBeenCalledWith(
      expect.stringContaining("Aetherial Shard [rare]"),
      "error",
      "alert",
    );
  });

  it("surfaces a free-slot warning in lootTask even when no corpses are nearby", async () => {
    const selfGuid = 0x50001234;
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ guid: selfGuid, name: "Clank Hill", combatMode: "peace" }),
        ),
        getEntities: vi.fn(async () => []),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          containers: [
            {
              guid: selfGuid,
              name: "Player",
              itemCapacity: 2,
              pendingItemCount: 0,
              items: [
                makeInventoryItem({ guid: 1, name: "Junk 1", category: "item" }),
                makeInventoryItem({ guid: 2, name: "Junk 2", category: "item" }),
              ],
            },
          ],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    const res = await lootTask.run(ctx, { range: "10" });
    expect(res.summary).toContain("Inventory full: 0 free slot(s)");
  });
});
