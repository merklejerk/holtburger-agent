import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import { LiveApiError } from "../src/sdk/client.js";
import lootTask, {
  findNearbyCorpses,
  isQuestTimerRejectionError,
  openAndLootWorldContainer,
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
    expect(res).toEqual({ opened: false, itemsLooted: 0, pickedNames: [], skippedNames: [] });
    expect(command).not.toHaveBeenCalled();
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
});
