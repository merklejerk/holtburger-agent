import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { LiveApiError } from "../src/sdk/client.js";
import lootTask, {
  APPRAISAL_BATCH_SIZE,
  findNearbyCorpses,
  formatLootRejectionSummary,
  isNoOpenSlotsError,
  isQuestTimerRejectionError,
  LOOT_CRITICAL_BAIL_HP_FRACTION,
  OPEN_CONTAINER_BUSY_RETRY_DELAY_MS,
  openAndLootWorldContainer,
  PICKUP_BUSY_RETRY_DELAY_MS,
  POST_PICKUP_CONTAINER_OPEN_COOLDOWN_MS,
  parseLootMatchTerms,
  resolveItemDetailsBatched,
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

  it("records skip reasons for filtered and appraisal-failed corpse items and logs empty corpses", async () => {
    const tokenCorpse = {
      ...makeCorpse(0x80000950, "Corpse of Sparring Golem"),
      distanceToSelf: 1.5,
    };
    const emptyCorpse = {
      ...makeCorpse(0x80000951, "Corpse of Carpenter Wasp"),
      distanceToSelf: 1.8,
    };
    const academyToken = makeInventoryItem({
      guid: 9101,
      name: "Academy Token",
      category: "item",
    });
    const brokenItem = makeInventoryItem({
      guid: 9102,
      name: "Mysterious Shard",
      category: "item",
    });
    const beats: Array<{ summary: string; data?: Record<string, unknown> }> = [];
    let openContainer: number | null = tokenCorpse.guid;
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "Netherclank", combatMode: "peace", health: 68, healthMax: 68 }),
        ),
        getEntities: vi.fn(async () => [tokenCorpse, emptyCorpse]),
        getInventory: vi.fn(async () => ({
          openWorldContainer: openContainer,
          containers: [
            { guid: tokenCorpse.guid, name: tokenCorpse.name, items: [academyToken, brokenItem] },
            { guid: emptyCorpse.guid, name: emptyCorpse.name, items: [] },
          ],
          mainPack: [],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        appraiseEntityProperties: vi.fn(async (guid: number) => {
          if (guid === academyToken.guid) {
            return {
              guid,
              name: academyToken.name,
              properties: { ints: { Value: 0, EncumbranceVal: 5 } },
            } as unknown as LiveApiSchemas["EntityDetail"];
          }
          throw new LiveApiError(500, "timeout", "appraisal timeout");
        }),
        command: vi.fn(async (cmd: { kind: string; guid?: number }) => {
          if (cmd.kind === "use-entity" && cmd.guid !== undefined) {
            openContainer = cmd.guid;
          } else if (cmd.kind === "close-container") {
            openContainer = null;
          }
          return { accepted: true, outcome: null };
        }),
      },
    });
    ctx.beat = (_cat, summary, data) => {
      beats.push({ summary, ...(data ? { data } : {}) });
    };
    ctx.sayLocal = vi.fn(async () => {});
    vi.spyOn(ctx, "sleep").mockResolvedValue(undefined);

    await lootTask.run(ctx, { range: "10", valuable: true });

    const tokenBeat = beats.find((b) => b.data?.corpse === tokenCorpse.name);
    expect(tokenBeat).toBeDefined();
    expect(tokenBeat?.summary).toContain("Academy Token (no-value)");
    expect(tokenBeat?.summary).toContain("Mysterious Shard (appraisal-failed)");
    expect(tokenBeat?.data?.skipped).toEqual([
      "Academy Token (no-value)",
      "Mysterious Shard (appraisal-failed)",
    ]);

    const emptyBeat = beats.find((b) => b.data?.corpse === emptyCorpse.name);
    expect(emptyBeat).toBeDefined();
    expect(emptyBeat?.summary).toBe("Inspected Corpse of Carpenter Wasp: empty");
    expect(emptyBeat?.data).toMatchObject({
      corpse: emptyCorpse.name,
      seenCount: 0,
      count: 0,
      items: [],
    });
  });

  it("waits for late-replicated corpse items and pendingItemCount === 0 before inspecting", async () => {
    const corpse = {
      ...makeCorpse(0x8072168e, "Corpse of Oversized Banderling Ogre"),
      distanceToSelf: 1.5,
    };
    const hauberk = makeInventoryItem({
      guid: 9201,
      name: "Platemail Hauberk of the Ogre",
      category: "armor",
    });
    const key = makeInventoryItem({
      guid: 9202,
      name: "Key",
      category: "key",
    });
    let openContainer: number | null = null;
    let invPoll = 0;
    const pickedGuids: number[] = [];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "Netherclank", combatMode: "peace", health: 83, healthMax: 107 }),
        ),
        getEntities: vi.fn(async () => [corpse]),
        getInventory: vi.fn(async () => {
          if (openContainer !== corpse.guid) {
            return { openWorldContainer: openContainer, containers: [], mainPack: [] };
          }
          invPoll++;
          // Poll 1: open ack arrived, server has not sent any items yet (items: [], pendingItemCount: 0).
          if (invPoll === 1) {
            return {
              openWorldContainer: corpse.guid,
              containers: [
                { guid: corpse.guid, name: corpse.name, pendingItemCount: 0, items: [] },
              ],
              mainPack: [],
            };
          }
          // Poll 2: hauberk materialized while 1 more item is still pending replication.
          if (invPoll === 2) {
            return {
              openWorldContainer: corpse.guid,
              containers: [
                { guid: corpse.guid, name: corpse.name, pendingItemCount: 1, items: [hauberk] },
              ],
              mainPack: [],
            };
          }
          // Poll 3+: all announced items materialized.
          return {
            openWorldContainer: corpse.guid,
            containers: [
              { guid: corpse.guid, name: corpse.name, pendingItemCount: 0, items: [hauberk, key] },
            ],
            mainPack: [],
          };
        }),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command: vi.fn(async (cmd: { kind: string; guid?: number; item?: number }) => {
          if (cmd.kind === "use-entity" && cmd.guid !== undefined) {
            openContainer = cmd.guid;
          } else if (cmd.kind === "close-container") {
            openContainer = null;
          } else if (cmd.kind === "inventory" && cmd.item !== undefined) {
            pickedGuids.push(cmd.item);
          }
          return { accepted: true, outcome: null };
        }),
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    vi.spyOn(ctx, "sleep").mockResolvedValue(undefined);

    const res = await lootTask.run(ctx, { range: "10" });
    expect(invPoll).toBeGreaterThanOrEqual(3);
    expect(pickedGuids).toEqual([hauberk.guid, key.guid]);
    expect(res.data).toMatchObject({ corpsesLooted: 1, itemsLooted: 2 });
  });

  it("aborts --own corpse looting on critical HP with an aborted beat instead of 'skipped all'", async () => {
    const selfGuid = 0x50001234;
    const corpse = { ...makeCorpse(0x81515e1b, "Corpse of Tester"), distanceToSelf: 1 };
    const pyreal = makeInventoryItem({ guid: 9001, name: "Pyreal", category: "currency" });
    const criticalHp = Math.floor(100 * LOOT_CRITICAL_BAIL_HP_FRACTION);
    const beats: string[] = [];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({
            guid: selfGuid,
            name: "Tester",
            combatMode: "peace",
            health: criticalHp,
            healthMax: 100,
          }),
        ),
        getEntities: vi.fn(async () => [corpse]),
        getInventory: vi.fn(async () => ({
          openWorldContainer: corpse.guid,
          containers: [
            { guid: selfGuid, name: "Player", itemCapacity: 10, pendingItemCount: 0, items: [] },
            { guid: corpse.guid, name: corpse.name, pendingItemCount: 0, items: [pyreal] },
          ],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command: vi.fn(async () => ({ accepted: true, outcome: null })),
      },
    });
    ctx.beat = (_cat, summary) => {
      beats.push(summary);
    };
    ctx.sayLocal = vi.fn(async () => {});
    vi.spyOn(ctx, "sleep").mockResolvedValue(undefined);

    const res = await lootTask.run(ctx, { own: true, range: "40" });
    expect(res.data).toMatchObject({ corpsesLooted: 0, itemsLooted: 0 });
    expect(beats.some((b) => b.includes("skipped all"))).toBe(false);
    expect(beats.some((b) => b.includes("Aborted") || b.includes("critical HP"))).toBe(true);
  });

  it("aborts remaining pickups when bare 'Inventory save failed' coincides with 0 open inventory slots", async () => {
    const selfGuid = 0x50001234;
    const chest = { ...makeCorpse(0x7df610e7, "Runed Chest"), distanceToSelf: 1 };
    const chestItems = [
      makeInventoryItem({ guid: 0x819a0d1e, name: "Large Kite Shield", category: "armor" }),
      makeInventoryItem({ guid: 0x819b419c, name: "Scalemail Bracers", category: "armor" }),
    ];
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
        return {
          accepted: true,
          outcome: {
            kind: "inventory" as const,
            item: chestItems[0]?.guid ?? 0,
            settledBy: "rejected" as const,
            error: "Inventory save failed for 0x819A0D1E",
          },
        };
      }
      return { accepted: true, outcome: null };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ guid: selfGuid, combatMode: "peace" })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: chest.guid,
          containers: [
            {
              guid: selfGuid,
              name: "Player",
              itemCapacity: 2,
              pendingItemCount: 0,
              items: [
                makeInventoryItem({ guid: 101, name: "Staff", category: "weapon" }),
                makeInventoryItem({ guid: 102, name: "Ring", category: "jewelry" }),
              ],
            },
            { guid: chest.guid, name: chest.name, pendingItemCount: 0, items: chestItems },
          ],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command,
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue(undefined);

    const result = await openAndLootWorldContainer(ctx, chest.guid, chest.name);
    expect(pickupCalls).toBe(1);
    expect(result.inventoryFull).toBe(true);
    expect(result.remainingCount).toBe(1);
    expect(result.rejectedReasons).toEqual({ "No open inventory slots": 1 });
  });

  it("routes chest pickups into free side packs when Pack0 is full and spills across packs", async () => {
    const selfGuid = 0x5006d71c;
    const sackGuid = 0x816eda93;
    const packGuid = 0x801ebc12;
    const chest = { ...makeCorpse(0x7df610e7, "Runed Chest"), distanceToSelf: 1 };
    const chestItems = [
      makeInventoryItem({ guid: 0x819a0d1e, name: "Large Kite Shield", category: "armor" }),
      makeInventoryItem({ guid: 0x819b419c, name: "Scalemail Bracers", category: "armor" }),
    ];
    const pickupTargets: Array<number | null> = [];
    const command = vi.fn(
      async (cmd: {
        kind: string;
        item?: number;
        target?: { kind?: string; container?: number | null };
      }) => {
        if (cmd.kind === "use-entity") {
          return {
            accepted: true,
            outcome: { kind: "busy" as const, operation: "use" as const, succeeded: true },
          };
        }
        if (cmd.kind === "inventory" && cmd.target?.kind === "pickup") {
          pickupTargets.push(cmd.target.container ?? null);
          return {
            accepted: true,
            outcome: {
              kind: "inventory" as const,
              item: cmd.item ?? 0,
              settledBy: "updated" as const,
            },
          };
        }
        return { accepted: true, outcome: null };
      },
    );
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ guid: selfGuid, combatMode: "peace" })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: chest.guid,
          containers: [
            {
              guid: selfGuid,
              name: "Player",
              itemCapacity: 2,
              pendingItemCount: 0,
              items: [
                makeInventoryItem({ guid: 101, name: "Staff", category: "weapon" }),
                makeInventoryItem({ guid: 102, name: "Foci of Shadow", category: "item" }),
              ],
            },
            {
              guid: sackGuid,
              name: "Sack",
              itemCapacity: 1,
              pendingItemCount: 0,
              items: [],
            },
            {
              guid: packGuid,
              name: "Pack",
              itemCapacity: 24,
              pendingItemCount: 0,
              items: [],
            },
            { guid: chest.guid, name: chest.name, pendingItemCount: 0, items: chestItems },
          ],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command,
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue(undefined);

    const result = await openAndLootWorldContainer(ctx, chest.guid, chest.name);
    expect(result.itemsLooted).toBe(2);
    // First item spills into Pack (24 free > 1 free), second item stays in Pack (23 free > 1 free).
    expect(pickupTargets).toEqual([packGuid, packGuid]);
  });

  it("retries once into a free side pack when container: null hits bare 'Inventory save failed'", async () => {
    const selfGuid = 0x5006d71c;
    const sackGuid = 0x816eda93;
    const chest = { ...makeCorpse(0x7df610e7, "Runed Chest"), distanceToSelf: 1 };
    const chestItems = [
      makeInventoryItem({ guid: 0x819a0d1e, name: "Large Kite Shield", category: "armor" }),
    ];
    const pickupTargets: Array<number | null> = [];
    const command = vi.fn(
      async (cmd: {
        kind: string;
        item?: number;
        target?: { kind?: string; container?: number | null };
      }) => {
        if (cmd.kind === "use-entity") {
          return {
            accepted: true,
            outcome: { kind: "busy" as const, operation: "use" as const, succeeded: true },
          };
        }
        if (cmd.kind === "inventory" && cmd.target?.kind === "pickup") {
          const targetContainer = cmd.target.container ?? null;
          pickupTargets.push(targetContainer);
          if (targetContainer === null) {
            return {
              accepted: true,
              outcome: {
                kind: "inventory" as const,
                item: cmd.item ?? 0,
                settledBy: "rejected" as const,
                error: "Inventory save failed for 0x819A0D1E",
              },
            };
          }
          return {
            accepted: true,
            outcome: {
              kind: "inventory" as const,
              item: cmd.item ?? 0,
              settledBy: "updated" as const,
            },
          };
        }
        return { accepted: true, outcome: null };
      },
    );
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ guid: selfGuid, combatMode: "peace" })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: chest.guid,
          containers: [
            {
              guid: selfGuid,
              name: "Player",
              itemCapacity: 2,
              pendingItemCount: 0,
              items: [makeInventoryItem({ guid: 101, name: "Staff", category: "weapon" })],
            },
            { guid: sackGuid, name: "Sack", itemCapacity: 24, pendingItemCount: 0, items: [] },
            { guid: chest.guid, name: chest.name, pendingItemCount: 0, items: chestItems },
          ],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command,
      },
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue(undefined);

    const result = await openAndLootWorldContainer(ctx, chest.guid, chest.name);
    expect(result.itemsLooted).toBe(1);
    expect(pickupTargets).toEqual([null, sackGuid]);
  });

  it("sticky-excludes Pack0 across subsequent items once a side-pack retry succeeds, without poisoning Pack0 on items that fail everywhere", async () => {
    const selfGuid = 0x5006d71c;
    const sackGuid = 0x816eda93;
    const chest = { ...makeCorpse(0x7df610e8, "Runed Chest"), distanceToSelf: 1 };
    const chestItems = [
      makeInventoryItem({ guid: 0x819a0d11, name: "Item One", category: "weapon" }),
      makeInventoryItem({ guid: 0x819a0d12, name: "Item Two", category: "weapon" }),
    ];
    const pickupTargets: Array<{ item: number; container: number | null }> = [];
    const makeClient = (failEverywhereItem?: number) => ({
      getSelf: vi.fn(async () => makeSelfView({ guid: selfGuid, combatMode: "peace" })),
      getInventory: vi.fn(async () => ({
        openWorldContainer: chest.guid,
        containers: [
          {
            guid: selfGuid,
            name: "Player",
            itemCapacity: 4,
            pendingItemCount: 0,
            items: [makeInventoryItem({ guid: 101, name: "Staff", category: "weapon" })],
          },
          { guid: sackGuid, name: "Sack", itemCapacity: 24, pendingItemCount: 0, items: [] },
          { guid: chest.guid, name: chest.name, pendingItemCount: 0, items: chestItems },
        ],
      })),
      getSpells: vi.fn(async () => []),
      getEquipment: vi.fn(async () => ({ items: [] })),
      getSelfSheet: vi.fn(async () => null),
      command: vi.fn(
        async (cmd: {
          kind: string;
          item?: number;
          target?: { kind?: string; container?: number | null };
        }) => {
          if (cmd.kind === "use-entity") {
            return {
              accepted: true,
              outcome: { kind: "busy" as const, operation: "use" as const, succeeded: true },
            };
          }
          if (cmd.kind === "inventory" && cmd.target?.kind === "pickup") {
            const targetContainer = cmd.target.container ?? null;
            const itemGuid = cmd.item ?? 0;
            pickupTargets.push({ item: itemGuid, container: targetContainer });
            if (targetContainer === null || itemGuid === failEverywhereItem) {
              return {
                accepted: true,
                outcome: {
                  kind: "inventory" as const,
                  item: itemGuid,
                  settledBy: "rejected" as const,
                  error: `Inventory save failed for 0x${itemGuid.toString(16).toUpperCase()}`,
                },
              };
            }
            return {
              accepted: true,
              outcome: {
                kind: "inventory" as const,
                item: itemGuid,
                settledBy: "updated" as const,
              },
            };
          }
          return { accepted: true, outcome: null };
        },
      ),
    });

    const stickyExcluded = new Set<number>();
    const ctx1 = makeTaskContext({ client: makeClient() });
    vi.spyOn(ctx1, "sleep").mockResolvedValue(undefined);
    const res1 = await openAndLootWorldContainer(ctx1, chest.guid, chest.name, null, {
      excludedContainers: stickyExcluded,
    });
    expect(res1.itemsLooted).toBe(2);
    expect(pickupTargets.map((t) => t.container)).toEqual([null, sackGuid, sackGuid]);
    expect(stickyExcluded.has(selfGuid)).toBe(true);

    // Item failing in both Pack0 and side pack must NOT poison Pack0 for the next item.
    pickupTargets.length = 0;
    const unpoisoned = new Set<number>();
    const ctx2 = makeTaskContext({ client: makeClient(0x819a0d11) });
    vi.spyOn(ctx2, "sleep").mockResolvedValue(undefined);
    const res2 = await openAndLootWorldContainer(ctx2, chest.guid, chest.name, null, {
      excludedContainers: unpoisoned,
    });
    expect(res2.itemsLooted).toBe(1);
    expect(pickupTargets.map((t) => t.container)).toEqual([null, sackGuid, null, sackGuid]);
    expect(unpoisoned.has(selfGuid)).toBe(true);
  });

  it("reuses persisted Pack0 save-failure bypass in a new task until Pack0 shrinks", async () => {
    const selfGuid = 0x5006d71c;
    const sackGuid = 0x816eda93;
    const chest = { ...makeCorpse(0x7df610e9, "Runed Chest"), distanceToSelf: 1 };
    const chestItems = [
      makeInventoryItem({ guid: 0x819a0d21, name: "Quest Note", category: "writable" }),
    ];
    let pack0ItemCount = 2;
    const pickupTargets: Array<number | null> = [];
    const client = {
      getSelf: vi.fn(async () => makeSelfView({ guid: selfGuid, combatMode: "peace" })),
      getInventory: vi.fn(async () => ({
        openWorldContainer: chest.guid,
        containers: [
          {
            guid: selfGuid,
            name: "Player",
            itemCapacity: 4,
            pendingItemCount: 0,
            items: Array.from({ length: pack0ItemCount }, (_, i) =>
              makeInventoryItem({ guid: 100 + i, name: `Gear ${i}`, category: "weapon" }),
            ),
          },
          { guid: sackGuid, name: "Sack", itemCapacity: 24, pendingItemCount: 0, items: [] },
          { guid: chest.guid, name: chest.name, pendingItemCount: 0, items: chestItems },
        ],
      })),
      getSpells: vi.fn(async () => []),
      getEquipment: vi.fn(async () => ({ items: [] })),
      getSelfSheet: vi.fn(async () => null),
      command: vi.fn(
        async (cmd: {
          kind: string;
          item?: number;
          target?: { kind?: string; container?: number | null };
        }) => {
          if (cmd.kind === "use-entity") {
            return {
              accepted: true,
              outcome: { kind: "busy" as const, operation: "use" as const, succeeded: true },
            };
          }
          if (cmd.kind === "inventory" && cmd.target?.kind === "pickup") {
            const targetContainer = cmd.target.container ?? null;
            pickupTargets.push(targetContainer);
            if (targetContainer === null && pack0ItemCount >= 2) {
              return {
                accepted: true,
                outcome: {
                  kind: "inventory" as const,
                  item: cmd.item ?? 0,
                  settledBy: "rejected" as const,
                  error: `Inventory save failed for 0x${(cmd.item ?? 0).toString(16).toUpperCase()}`,
                },
              };
            }
            return {
              accepted: true,
              outcome: {
                kind: "inventory" as const,
                item: cmd.item ?? 0,
                settledBy: "updated" as const,
              },
            };
          }
          return { accepted: true, outcome: null };
        },
      ),
    };

    // Task 1 hits Pack0 save failure, retries into side pack, and persists bypass in shared state.
    const ctx1 = makeTaskContext({ client });
    vi.spyOn(ctx1, "sleep").mockResolvedValue(undefined);
    await openAndLootWorldContainer(ctx1, chest.guid, chest.name);
    expect(pickupTargets).toEqual([null, sackGuid]);

    // Task 2 starts with a brand-new empty excludedContainers Set but shares ctx1.state -> skips Pack0 immediately.
    pickupTargets.length = 0;
    const ctx2 = makeTaskContext({ client, state: ctx1.state });
    vi.spyOn(ctx2, "sleep").mockResolvedValue(undefined);
    await openAndLootWorldContainer(ctx2, chest.guid, chest.name);
    expect(pickupTargets).toEqual([sackGuid]);

    // Once Pack0 shrinks below the failing count, Task 3 clears the bypass and tries Pack0 again.
    pack0ItemCount = 1;
    pickupTargets.length = 0;
    const ctx3 = makeTaskContext({ client, state: ctx1.state });
    vi.spyOn(ctx3, "sleep").mockResolvedValue(undefined);
    await openAndLootWorldContainer(ctx3, chest.guid, chest.name);
    expect(pickupTargets).toEqual([null]);
  });

  it("supports --max-corpses flag to limit how many nearby corpses are looted", async () => {
    const corpses = [1, 2, 3].map((i) => ({
      ...makeCorpse(0x80000100 + i, `Corpse of Mob ${i}`),
      distanceToSelf: 1.5,
    }));
    const openedGuids: number[] = [];
    let openWorldContainer: number | null = null;
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () => makeSelfView({ combatMode: "peace" })),
        getEntities: vi.fn(async () => corpses),
        getInventory: vi.fn(async () => ({
          openWorldContainer,
          containers:
            openWorldContainer !== null
              ? [{ guid: openWorldContainer, name: "Corpse", pendingItemCount: 0, items: [] }]
              : [],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command: vi.fn(async (cmd: { kind: string; guid?: number }) => {
          if (cmd.kind === "use-entity" && cmd.guid !== undefined) {
            openWorldContainer = cmd.guid;
            openedGuids.push(cmd.guid);
          } else if (cmd.kind === "close-container") {
            openWorldContainer = null;
          }
          return { accepted: true, outcome: null };
        }),
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    vi.spyOn(ctx, "sleep").mockResolvedValue(undefined);

    const res = await lootTask.run(ctx, { range: "25", "max-corpses": "2", quiet: true });
    expect(openedGuids).toEqual(corpses.slice(0, 2).map((c) => c.guid));
    expect(res.data?.corpsesLooted).toBe(2);
  });

  it("reuses cached inspection details and bounds concurrent request-appraisal calls", async () => {
    const cachedGuid = 0x80001001;
    const uncachedGuids = [0x80001002, 0x80001003, 0x80001004, 0x80001005, 0x80001006];
    let inFlight = 0;
    let peakInFlight = 0;

    const getEntityDetail = vi.fn(async (guid: number) => {
      if (guid === cachedGuid) {
        return {
          guid,
          inspection: {
            details: { armor: { effective: 200, unbuffed: 150 }, coverage: ["Chest"] },
          },
        };
      }
      return { guid, inspection: null };
    });
    const appraiseEntityProperties = vi.fn(async (guid: number) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inFlight -= 1;
      return { guid, inspection: { details: { value: 100 } } };
    });

    const ctx = makeTaskContext({
      client: { getEntityDetail, appraiseEntityProperties },
    });
    const resolved = await resolveItemDetailsBatched(ctx, [cachedGuid, ...uncachedGuids]);

    expect(resolved.size).toBe(1 + uncachedGuids.length);
    expect(resolved.get(cachedGuid)?.inspection?.details).toBeTruthy();
    expect(appraiseEntityProperties).toHaveBeenCalledTimes(uncachedGuids.length);
    expect(appraiseEntityProperties).not.toHaveBeenCalledWith(
      cachedGuid,
      expect.anything(),
      expect.anything(),
    );
    expect(peakInFlight).toBeLessThanOrEqual(APPRAISAL_BATCH_SIZE);
  });
});

describe("loot --match multi-term and filtered corpse reporting", () => {
  it("parses comma-separated --match terms with trimming, lowercasing, and deduplication", () => {
    expect(parseLootMatchTerms(" Tusk , letter , tusk , , ")).toEqual(["tusk", "letter"]);
    expect(parseLootMatchTerms("   , , ")).toEqual([]);
    expect(parseLootMatchTerms(undefined)).toEqual([]);
  });

  it("loots multiple --match terms in one pass and distinguishes filtered vs empty corpses", async () => {
    const matchingCorpse = {
      ...makeCorpse(0x80000951, "Corpse of Silver Tusker"),
      distanceToSelf: 1.5,
    };
    const filteredCorpse = {
      ...makeCorpse(0x80000952, "Corpse of Silver Tusker"),
      distanceToSelf: 1.5,
    };
    const emptyCorpse = {
      ...makeCorpse(0x80000953, "Corpse of Silver Tusker"),
      distanceToSelf: 1.5,
    };
    const itemsByCorpse = new Map<number, LiveApiSchemas["InventoryItemView"][]>([
      [
        matchingCorpse.guid,
        [
          makeInventoryItem({ guid: 9501, name: "Silver Tusker Tusk", category: "item" }),
          makeInventoryItem({ guid: 9502, name: "Lucky Gold Letter", category: "item" }),
          makeInventoryItem({ guid: 9503, name: "Cracked Mug", category: "item" }),
        ],
      ],
      [
        filteredCorpse.guid,
        [makeInventoryItem({ guid: 9504, name: "Cracked Mug", category: "item" })],
      ],
      [emptyCorpse.guid, []],
    ]);
    let openGuid: number | null = null;
    const pickedGuids: number[] = [];
    const beats: {
      category: string;
      summary: string;
      data?: Record<string, unknown> | undefined;
    }[] = [];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "+Chonk", combatMode: "peace", health: 200, healthMax: 200 }),
        ),
        getEntities: vi.fn(async () => [matchingCorpse, filteredCorpse, emptyCorpse]),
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
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          if (cmd.kind === "use-entity") {
            openGuid = cmd.guid;
            return {
              accepted: true,
              outcome: { kind: "busy", succeeded: true, openedContainer: true },
            };
          }
          if (cmd.kind === "close-container") {
            openGuid = null;
            return { accepted: true, outcome: null };
          }
          if (cmd.kind === "inventory") {
            pickedGuids.push(cmd.item);
            return {
              accepted: true,
              outcome: { kind: "inventory", item: cmd.item, settledBy: "moved" },
            };
          }
          return { accepted: true, outcome: null };
        }),
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    ctx.beat = vi.fn((category: string, summary: string, data?: Record<string, unknown>) => {
      beats.push({ category, summary, data });
    });

    await lootTask.run(ctx, { match: "tusk, letter" });

    expect(pickedGuids).toEqual([9501, 9502]);
    const matchBeat = beats.find((b) => b.data?.corpseGuid === "0x80000951");
    expect(matchBeat?.summary).toContain("Looted 2/2 item(s)");
    expect(matchBeat?.data?.totalItemCount).toBe(3);

    const filteredBeat = beats.find((b) => b.data?.corpseGuid === "0x80000952");
    expect(filteredBeat?.summary).toBe(
      "Inspected Corpse of Silver Tusker: 0/1 item(s) matched (match)",
    );
    expect(filteredBeat?.data).toMatchObject({
      seenCount: 1,
      matchedCount: 0,
      filteredOutCount: 1,
      count: 0,
    });

    const emptyBeat = beats.find((b) => b.data?.corpseGuid === "0x80000953");
    expect(emptyBeat?.summary).toBe("Inspected Corpse of Silver Tusker: empty");
    expect(emptyBeat?.data).toMatchObject({ seenCount: 0, count: 0 });
  });

  it("reports filtered --rares corpses as 0/N matched (rares) instead of empty", async () => {
    const corpse = {
      ...makeCorpse(0x80000954, "Corpse of Silver Tusker"),
      distanceToSelf: 1.5,
    };
    const beats: {
      category: string;
      summary: string;
      data?: Record<string, unknown> | undefined;
    }[] = [];
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "+Chonk", combatMode: "peace", health: 200, healthMax: 200 }),
        ),
        getEntities: vi.fn(async () => [corpse]),
        getInventory: vi.fn(async () => ({
          openWorldContainer: corpse.guid,
          containers: [
            {
              guid: corpse.guid,
              name: corpse.name,
              items: [makeInventoryItem({ guid: 9510, name: "Pyreal", isRare: false })],
            },
          ],
          mainPack: [],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command: vi.fn(async () => ({ accepted: true, outcome: null })),
      },
    });
    ctx.sayLocal = vi.fn(async () => {});
    ctx.beat = vi.fn((category: string, summary: string, data?: Record<string, unknown>) => {
      beats.push({ category, summary, data });
    });

    await lootTask.run(ctx, { rares: true });

    const beat = beats.find((b) => b.data?.corpseGuid === "0x80000954");
    expect(beat?.summary).toBe("Inspected Corpse of Silver Tusker: 0/1 item(s) matched (rares)");
    expect(beat?.data).toMatchObject({
      seenCount: 1,
      matchedCount: 0,
      filteredOutCount: 1,
      count: 0,
    });
  });

  it("unlocks with keyGuid in peace mode and filters pickups by matchTerms in openAndLootWorldContainer", async () => {
    const chestGuid = 0x70165011;
    const keyGuid = 2175212720;
    const letterGuid = 2159708045;
    const junkGuid = 2159708099;
    const commands: Array<Record<string, unknown>> = [];
    let opened = false;
    let remaining = [
      makeInventoryItem({ guid: letterGuid, name: "Letter to Celcynd", container: chestGuid }),
      makeInventoryItem({ guid: junkGuid, name: "Flagon", container: chestGuid }),
    ];

    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ guid: 0x50000001, health: 200, healthMax: 200, combatMode: "magic" }),
        ),
        getInventory: vi.fn(async () => ({
          openWorldContainer: opened ? chestGuid : null,
          containers: opened
            ? [{ guid: chestGuid, name: "Chest", items: remaining }]
            : [{ guid: 0x50000001, name: "Pack0", itemCapacity: 102, items: [] }],
          mainPack: [],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command: vi.fn(async (cmd: Record<string, unknown>) => {
          commands.push(cmd);
          if (cmd.kind === "use-item") {
            return {
              accepted: true,
              outcome: {
                kind: "item-use",
                completion: { kind: "completed" },
                messages: [],
                removedItems: [],
              },
            };
          }
          if (cmd.kind === "use-entity" && cmd.guid === chestGuid) {
            opened = true;
            return { accepted: true, outcome: { kind: "busy", succeeded: true } };
          }
          if (cmd.kind === "inventory" && cmd.item === letterGuid) {
            remaining = remaining.filter((i) => i.guid !== letterGuid);
            return { accepted: true, outcome: { kind: "inventory", item: letterGuid } };
          }
          if (cmd.kind === "close-container") {
            opened = false;
            return { accepted: true, outcome: null };
          }
          return { accepted: true, outcome: null };
        }),
      },
    });

    const res = await openAndLootWorldContainer(ctx, chestGuid, "Chest", null, {
      keyGuid,
      matchTerms: parseLootMatchTerms("letter, stamp"),
    });

    const peaceIdx = commands.findIndex((c) => c.kind === "set-combat-mode" && c.mode === "peace");
    const unlockIdx = commands.findIndex(
      (c) => c.kind === "use-item" && c.source === keyGuid && c.target === chestGuid,
    );
    const openIdx = commands.findIndex((c) => c.kind === "use-entity" && c.guid === chestGuid);
    expect(peaceIdx).toBeGreaterThanOrEqual(0);
    expect(unlockIdx).toBeGreaterThan(peaceIdx);
    expect(openIdx).toBeGreaterThan(unlockIdx);
    expect(commands.some((c) => c.kind === "inventory" && c.item === letterGuid)).toBe(true);
    expect(commands.some((c) => c.kind === "inventory" && c.item === junkGuid)).toBe(false);
    expect(commands.some((c) => c.kind === "close-container" && c.guid === chestGuid)).toBe(true);
    expect(res.opened).toBe(true);
    expect(res.itemsLooted).toBe(1);
    expect(res.pickedNames).toEqual(["Letter to Celcynd"]);
  });
});

describe("loot HTTP 409 busy retries", () => {
  it("retries HTTP 409 character-is-busy (SpellCast) when opening a corpse instead of skipping it", async () => {
    const corpse = {
      ...makeCorpse(0x80000991, "Corpse of Olthoi Eviscerator"),
      distanceToSelf: 1.5,
    };
    let openCalls = 0;
    let isOpen = false;
    const command = vi.fn(async (cmd: { kind: string }) => {
      if (cmd.kind === "use-entity") {
        openCalls++;
        if (openCalls === 1) {
          throw new LiveApiError(409, "busy", "character is busy (SpellCast)");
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
          makeSelfView({ name: "Netherclank", combatMode: "peace", health: 200, healthMax: 200 }),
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
                    makeInventoryItem({ guid: 9911, name: "Eviscerator Pincer", category: "item" }),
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
    const sleepSpy = vi.spyOn(ctx, "sleep").mockResolvedValue();

    const result = await lootTask.run(ctx, { match: "pincer" });
    expect(openCalls).toBe(2);
    expect(sleepSpy).toHaveBeenCalledWith(OPEN_CONTAINER_BUSY_RETRY_DELAY_MS);
    expect(result.data).toMatchObject({ corpsesLooted: 1, itemsLooted: 1 });
  });

  it("stops the corpse sweep without hammering remaining corpses when HTTP 409 busy retries exhaust", async () => {
    const corpses = [
      { ...makeCorpse(0x80000992, "Corpse of Olthoi Eviscerator"), distanceToSelf: 1.5 },
      { ...makeCorpse(0x80000993, "Corpse of Olthoi Eviscerator"), distanceToSelf: 2.0 },
    ];
    const openGuids: number[] = [];
    const beats: string[] = [];
    const command = vi.fn(async (cmd: { kind: string; guid?: number }) => {
      if (cmd.kind === "use-entity") {
        openGuids.push(cmd.guid ?? 0);
        throw new LiveApiError(409, "busy", "character is busy (SpellCast)");
      }
      return { accepted: true, outcome: null };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "Netherclank", combatMode: "peace", health: 200, healthMax: 200 }),
        ),
        getEntities: vi.fn(async () => corpses),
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
    ctx.beat = vi.fn((_cat, summary) => {
      beats.push(summary);
    });
    vi.spyOn(ctx, "sleep").mockResolvedValue();

    const result = await lootTask.run(ctx, { match: "pincer" });
    expect(new Set(openGuids).size).toBe(1);
    expect(beats.some((b) => b.includes("client stayed busy"))).toBe(true);
    expect(result.data).toMatchObject({ corpsesLooted: 0, itemsLooted: 0 });
  });

  it("does not retry non-busy HTTP 409 not-in-world errors when opening a corpse", async () => {
    const corpse = {
      ...makeCorpse(0x80000994, "Corpse of Olthoi Eviscerator"),
      distanceToSelf: 1.5,
    };
    let openCalls = 0;
    const command = vi.fn(async (cmd: { kind: string }) => {
      if (cmd.kind === "use-entity") {
        openCalls++;
        throw new LiveApiError(409, "not_in_world", "Character not currently in the world");
      }
      return { accepted: true, outcome: null };
    });
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "Netherclank", combatMode: "peace", health: 200, healthMax: 200 }),
        ),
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
    const sleepSpy = vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await openAndLootWorldContainer(ctx, corpse.guid, corpse.name);
    expect(openCalls).toBe(1);
    expect(sleepSpy).not.toHaveBeenCalledWith(OPEN_CONTAINER_BUSY_RETRY_DELAY_MS);
    expect(res.opened).toBe(false);
    expect(res.error).toContain("Character not currently in the world");
  });

  it("retries transient HTTP 409 character-is-busy (SpellCast) during pickup instead of aborting as playerLost", async () => {
    const corpse = {
      ...makeCorpse(0x80000995, "Corpse of Olthoi Eviscerator"),
      distanceToSelf: 1.5,
    };
    let pickCalls = 0;
    const ctx = makeTaskContext({
      client: {
        getSelf: vi.fn(async () =>
          makeSelfView({ name: "Netherclank", combatMode: "peace", health: 200, healthMax: 200 }),
        ),
        getInventory: vi.fn(async () => ({
          openWorldContainer: corpse.guid,
          containers: [
            {
              guid: corpse.guid,
              name: corpse.name,
              items: [
                makeInventoryItem({ guid: 9951, name: "Eviscerator Pincer", category: "item" }),
              ],
            },
          ],
          mainPack: [],
        })),
        getSpells: vi.fn(async () => []),
        getEquipment: vi.fn(async () => ({ items: [] })),
        getSelfSheet: vi.fn(async () => null),
        command: vi.fn(async (cmd: { kind: string }) => {
          if (cmd.kind === "inventory") {
            pickCalls++;
            if (pickCalls === 1) {
              throw new LiveApiError(409, "busy", "character is busy (SpellCast)");
            }
            return { accepted: true, outcome: { kind: "inventory", item: 9951 } };
          }
          return { accepted: true, outcome: null };
        }),
      },
    });
    const sleepSpy = vi.spyOn(ctx, "sleep").mockResolvedValue();

    const res = await openAndLootWorldContainer(ctx, corpse.guid, corpse.name);
    expect(pickCalls).toBe(2);
    expect(sleepSpy).toHaveBeenCalledWith(PICKUP_BUSY_RETRY_DELAY_MS);
    expect(res.itemsLooted).toBe(1);
  });
});
