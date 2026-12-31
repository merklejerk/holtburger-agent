import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LiveApiSchemas } from "../src/protocol/types.js";
import {
  type CharacterLoadout,
  classifyEntityForLoadout,
  createLoadoutSwapSession,
  DEFAULT_SUMMON_COOLDOWN_GROUP,
  decodeDamageTypeBitmask,
  ensureActiveCombatSummon,
  ensureOptimalCombatLoadout,
  importLoadoutFromHudBars,
  inferOwnedAmmoFromItem,
  inferSummonDamageTypes,
  isSummonRejectNotice,
  loadCharacterLoadout,
  removeLoadoutItem,
  resolveEffectiveCombatLoadout,
  SUMMON_DESTROY_GUARD_CHARGES,
  SUMMON_MAX_TARGET_DISTANCE_M,
  SUMMON_RECHARGE_THRESHOLD,
  saveCharacterLoadout,
  selectBestWhitelistedAmmo,
  selectBestWhitelistedSummon,
  selectBestWhitelistedWeapon,
  upsertLoadoutItem,
} from "../src/sdk/loadout.js";
import { createStateStore } from "../src/sdk/state.js";
import { type CreatureWeaknessesData, lookupWeaknessByWcid } from "../src/sdk/weaknesses.js";
import {
  createMemoryStateStore,
  makeEntity,
  makeEntityFacts,
  makeInventoryItem,
  makeSelfView,
  makeTaskContext,
} from "./helpers.js";

const SAMPLE_WEAKNESSES: CreatureWeaknessesData = {
  schemaVersion: 1,
  profiles: [
    { tiers: [["cold", "bludgeon"], ["pierce"]], immune: ["fire"] },
    { tiers: [["fire"], ["slash"]], immune: ["cold"] },
  ],
  types: {
    "1": { name: "Olthoi", magic: 0 },
    "14": { name: "Undead", magic: 1 },
  },
  wcids: {
    "10": { ct: 1, magic: 0 },
    "20": { ct: 14, magic: 1 },
  },
};

describe("whitelisted loadout manager", () => {
  it("decodes ACE DamageType bitmasks cleanly", () => {
    expect(decodeDamageTypeBitmask(0x01 | 0x02)).toEqual(["slash", "pierce"]);
    expect(decodeDamageTypeBitmask(0x08)).toEqual(["cold"]);
    expect(decodeDamageTypeBitmask(0x40)).toEqual(["electric"]);
  });

  it("classifies weapons, Slayers, ammo, and shields from EntityDetail", () => {
    const slayerDetail = {
      ...makeEntity({ guid: 1001, name: "Olthoi Slayer Sword", category: "melee-weapon" }),
      spellBook: [],
      weaponProfile: {
        damage: 40,
        damageMod: 1.5,
        damageType: 1,
        damageTypes: ["slash"],
        damageVariance: 0.25,
        maxVelocity: 0,
        maxVelocityEstimated: 0,
        weaponLength: 1,
        weaponOffense: 1.1,
        weaponSkill: 45,
        weaponSkillName: "LightWeapons",
        weaponTime: 25,
      },
      properties: {
        bools: {},
        dids: {},
        floats: { SlayerDamageBonus: 2.0 },
        iids: {},
        int64s: {},
        ints: { SlayerCreatureType: 1, ValidLocations: 0x0010_0000 },
        strings: {},
      },
    } as unknown as LiveApiSchemas["EntityDetail"];

    const classified = classifyEntityForLoadout(slayerDetail);
    expect(classified).toEqual({
      kind: "weapon",
      item: {
        guid: 1001,
        name: "Olthoi Slayer Sword",
        style: "melee",
        damageTypes: ["slash"],
        slayerCreatureType: 1,
      },
    });

    const ammoDetail = {
      ...makeEntity({
        guid: 2001,
        name: "Greater Deadly Frost Arrow",
        category: "ammunition",
        wcid: 28605,
      }),
      spellBook: [],
      properties: {
        bools: {},
        dids: {},
        floats: {},
        iids: {},
        int64s: {},
        ints: { ValidLocations: 0x0080_0000, AmmoType: 1, DamageType: 0x08 },
        strings: {},
      },
    } as unknown as LiveApiSchemas["EntityDetail"];

    expect(classifyEntityForLoadout(ammoDetail)).toEqual({
      kind: "ammo",
      item: {
        wcid: 28605,
        name: "Greater Deadly Frost Arrow",
        damageTypes: ["cold"],
        ammoType: 1,
      },
    });
  });

  it("ranks Slayer + non-immune > best phys tier > hysteresis (no thrashing on tied tiers)", () => {
    const loadout: CharacterLoadout = {
      schemaVersion: 1,
      weapons: [
        { guid: 1, name: "Fire Sword", style: "melee", damageTypes: ["fire"] },
        { guid: 2, name: "Frost Sword", style: "melee", damageTypes: ["cold"] },
        { guid: 3, name: "Bludgeon Mace", style: "melee", damageTypes: ["bludgeon"] },
        {
          guid: 4,
          name: "Olthoi Slayer",
          style: "melee",
          damageTypes: ["slash"],
          slayerCreatureType: 1,
        },
      ],
      ammo: [],
      shield: null,
      summons: [],
    };

    const olthoi = lookupWeaknessByWcid(10, SAMPLE_WEAKNESSES);
    if (!olthoi) throw new Error("Expected sample Olthoi weakness");
    const allAvail = new Set([1, 2, 3, 4]);

    // Slayer wins against Olthoi when non-immune.
    expect(
      selectBestWhitelistedWeapon(loadout, "melee", olthoi, {
        availableGuids: allAvail,
        equippedGuids: new Set([2]),
      })?.guid,
    ).toBe(4);

    // Without Slayer available, Frost & Bludgeon are tied in tier 0 -> keep whichever is equipped!
    const noSlayer = new Set([1, 2, 3]);
    expect(
      selectBestWhitelistedWeapon(loadout, "melee", olthoi, {
        availableGuids: noSlayer,
        equippedGuids: new Set([3]),
      })?.guid,
    ).toBe(3);

    // If Fire Sword (immune!) is equipped, switch to tier-0 Frost Sword.
    expect(
      selectBestWhitelistedWeapon(loadout, "melee", olthoi, {
        availableGuids: noSlayer,
        equippedGuids: new Set([1]),
      })?.guid,
    ).toBe(2);
  });

  it("selects compatible whitelisted ammo by launcher AmmoType and phys tier", () => {
    const loadout: CharacterLoadout = {
      schemaVersion: 1,
      weapons: [],
      ammo: [
        { wcid: 101, name: "Fire Arrow", damageTypes: ["fire"], ammoType: 1 },
        { wcid: 102, name: "Frost Arrow", damageTypes: ["cold"], ammoType: 1 },
        { wcid: 202, name: "Frost Quarrel", damageTypes: ["cold"], ammoType: 2 },
      ],
      shield: null,
      summons: [],
    };
    const olthoi = lookupWeaknessByWcid(10, SAMPLE_WEAKNESSES);
    if (!olthoi) throw new Error("Expected sample Olthoi weakness");

    expect(
      selectBestWhitelistedAmmo(loadout, olthoi, {
        launcherAmmoType: 1,
        availableWcids: new Set([101, 102, 202]),
        equippedWcids: new Set([101]),
      })?.wcid,
    ).toBe(102);

    expect(
      selectBestWhitelistedAmmo(loadout, olthoi, {
        launcherAmmoType: 2,
        availableWcids: new Set([101, 102, 202]),
        equippedWcids: new Set(),
      })?.wcid,
    ).toBe(202);
  });

  it("classifies whitelisted Prismatic ammo and inherits elemental launcher damage types", () => {
    const prismaticDetail = {
      ...makeEntity({
        guid: 2002,
        name: "Greater Prismatic Quarrel",
        category: "ammunition",
        wcid: 28699,
      }),
      spellBook: [],
      properties: {
        bools: {},
        dids: {},
        floats: {},
        iids: {},
        int64s: {},
        ints: { ValidLocations: 0x0080_0000, AmmoType: 2, DamageType: 0 },
        strings: {},
      },
    } as unknown as LiveApiSchemas["EntityDetail"];

    expect(classifyEntityForLoadout(prismaticDetail)).toEqual({
      kind: "ammo",
      item: {
        wcid: 28699,
        name: "Greater Prismatic Quarrel",
        damageTypes: [],
        prismatic: true,
        ammoType: 2,
      },
    });

    const loadout: CharacterLoadout = {
      schemaVersion: 1,
      weapons: [],
      ammo: [
        {
          wcid: 15440,
          name: "Deadly Armor Piercing Quarrel",
          damageTypes: ["pierce"],
          ammoType: 2,
        },
        {
          wcid: 28699,
          name: "Greater Prismatic Quarrel",
          damageTypes: [],
          prismatic: true,
          ammoType: 2,
        },
      ],
      shield: null,
      summons: [],
    };
    const olthoi = lookupWeaknessByWcid(10, SAMPLE_WEAKNESSES);
    if (!olthoi) throw new Error("Expected sample Olthoi weakness");

    // With a Cold crossbow against Olthoi (tier 0: cold/bludgeon), whitelisted Prismatic Quarrel inherits cold -> beats pierce!
    expect(
      selectBestWhitelistedAmmo(loadout, olthoi, {
        launcherAmmoType: 2,
        launcherDamageTypes: ["cold"],
        availableWcids: new Set([15440, 28699]),
        equippedWcids: new Set([15440]),
      })?.wcid,
    ).toBe(28699);

    // With a Fire crossbow against fire-immune Olthoi, Prismatic Quarrel inherits fire (immune!) -> keeps AP pierce quarrel!
    expect(
      selectBestWhitelistedAmmo(loadout, olthoi, {
        launcherAmmoType: 2,
        launcherDamageTypes: ["fire"],
        availableWcids: new Set([15440, 28699]),
        equippedWcids: new Set([15440]),
      })?.wcid,
    ).toBe(15440);
  });

  it("blacklists a weapon for the session if equipping fails (e.g. expired buff)", async () => {
    const loadout: CharacterLoadout = {
      schemaVersion: 1,
      weapons: [
        {
          guid: 10,
          name: "Buffed Slayer",
          style: "melee",
          damageTypes: ["cold"],
          slayerCreatureType: 1,
        },
        { guid: 11, name: "Backup Mace", style: "melee", damageTypes: ["bludgeon"] },
      ],
      ammo: [],
      shield: null,
      summons: [],
    };
    const olthoi = lookupWeaknessByWcid(10, SAMPLE_WEAKNESSES);
    if (!olthoi) throw new Error("Expected sample Olthoi weakness");
    const session = createLoadoutSwapSession(loadout);

    const client = {
      getInventory: vi.fn(async () => ({
        containers: [
          {
            guid: 1,
            items: [
              makeInventoryItem({ guid: 10, name: "Buffed Slayer", category: "melee-weapon" }),
              makeInventoryItem({ guid: 11, name: "Backup Mace", category: "melee-weapon" }),
            ],
          },
        ],
        openWorldContainer: null,
      })),
      // Equipment never changes when guid 10 fails wield requirement!
      getEquipment: vi.fn(async () => ({
        items: [{ guid: 99, name: "Old Fire Sword", equipMask: 0x100000, slots: ["melee-weapon"] }],
      })),
      command: vi.fn(async () => ({ accepted: true, settled: true })),
      appraiseEntityProperties: vi.fn(async () => null),
    } as unknown as Parameters<typeof ensureOptimalCombatLoadout>[0];

    const res = await ensureOptimalCombatLoadout(client, "melee", olthoi, session);
    expect(res.swapped).toBe(false);
    expect(session.failedWeaponGuids.has(10)).toBe(true);
  });

  it("avoids re-polling inventory on repeated ticks when optimal gear is already equipped", async () => {
    const loadout: CharacterLoadout = {
      schemaVersion: 1,
      weapons: [{ guid: 10, name: "Frost Sword", style: "melee", damageTypes: ["cold"] }],
      ammo: [],
      shield: null,
      summons: [],
    };
    const olthoi = lookupWeaknessByWcid(10, SAMPLE_WEAKNESSES);
    if (!olthoi) throw new Error("Expected sample Olthoi weakness");
    const session = createLoadoutSwapSession(loadout);

    const getInventory = vi.fn(async () => ({ containers: [], openWorldContainer: null }));
    const getEquipment = vi.fn(async () => ({
      items: [{ guid: 10, name: "Frost Sword", equipMask: 0x100000, slots: ["melee-weapon"] }],
    }));
    const client = {
      getInventory,
      getEquipment,
      command: vi.fn(async () => ({ accepted: true, settled: true })),
      appraiseEntityProperties: vi.fn(async () => null),
    } as unknown as Parameters<typeof ensureOptimalCombatLoadout>[0];

    for (let i = 0; i < 5; i++) {
      const res = await ensureOptimalCombatLoadout(client, "melee", olthoi, session);
      expect(res.swapped).toBe(false);
    }
    expect(getInventory).toHaveBeenCalledTimes(1);
    expect(getEquipment).toHaveBeenCalledTimes(1);
  });

  it("verifies ammo top-up by ammo-slot name and resolves unwhitelisted launchers for Prismatic ammo", async () => {
    const loadout: CharacterLoadout = {
      schemaVersion: 1,
      weapons: [],
      ammo: [
        {
          wcid: 15440,
          name: "Deadly Armor Piercing Quarrel",
          damageTypes: ["pierce"],
          ammoType: 2,
        },
        {
          wcid: 28699,
          name: "Greater Prismatic Quarrel",
          damageTypes: [],
          prismatic: true,
          ammoType: 2,
        },
      ],
      shield: null,
      summons: [],
    };
    const olthoi = lookupWeaknessByWcid(10, SAMPLE_WEAKNESSES);
    if (!olthoi) throw new Error("Expected sample Olthoi weakness");
    const session = createLoadoutSwapSession(loadout);

    let swapped = false;
    const client = {
      getInventory: vi.fn(async () => ({
        containers: [
          {
            guid: 1,
            items: [
              makeInventoryItem({
                guid: 5001,
                wcid: 28699,
                name: "Greater Prismatic Quarrel",
                category: "ammunition",
              }),
            ],
          },
        ],
        openWorldContainer: null,
      })),
      // Equipped Frost Crossbow is NOT whitelisted; ammo top-up changes GUID to 9999 in ammo slot.
      getEquipment: vi.fn(async () => ({
        items: [
          { guid: 800, name: "Frost Crossbow", equipMask: 0x400000, slots: ["missile-weapon"] },
          swapped
            ? {
                guid: 9999,
                name: "Greater Prismatic Quarrel",
                equipMask: 0x800000,
                slots: ["ammo"],
              }
            : {
                guid: 8888,
                name: "Deadly Armor Piercing Quarrel",
                equipMask: 0x800000,
                slots: ["ammo"],
              },
        ],
      })),
      command: vi.fn(async () => {
        swapped = true;
        return { accepted: true, settled: true };
      }),
      appraiseEntityProperties: vi.fn(async () => ({
        ...makeEntity({ guid: 800, name: "Frost Crossbow", category: "missile-weapon" }),
        spellBook: [],
        weaponProfile: {
          damage: 0,
          damageMod: 2,
          damageType: 8,
          damageTypes: ["cold"],
          damageVariance: 0,
          maxVelocity: 25,
          maxVelocityEstimated: 0,
          weaponLength: 1,
          weaponOffense: 1,
          weaponSkill: 47,
          weaponSkillName: "MissileWeapons",
          weaponTime: 0,
        },
        properties: {
          bools: {},
          dids: {},
          floats: {},
          iids: {},
          int64s: {},
          ints: { ValidLocations: 0x0040_0000, AmmoType: 2, DamageType: 8 },
          strings: {},
        },
      })),
    } as unknown as Parameters<typeof ensureOptimalCombatLoadout>[0];

    const res = await ensureOptimalCombatLoadout(client, "missile", olthoi, session);
    expect(res.swapped).toBe(true);
    expect(res.description).toBe("Greater Prismatic Quarrel");
    expect(session.failedAmmoWcids.size).toBe(0);
  });

  it("throws loudly on corrupt loadout JSON while returning empty when identity is absent", () => {
    const noIdentity = createMemoryStateStore({
      worldName: null,
      characterName: null,
      characterGuid: null,
    });
    expect(loadCharacterLoadout(noIdentity)).toEqual({
      schemaVersion: 1,
      weapons: [],
      ammo: [],
      shield: null,
      summons: [],
    });

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "holtburger-loadout-"));
    try {
      const store = createStateStore({
        rootDir: tmpDir,
        identity: { worldName: "Coldeve", characterName: "Hero", characterGuid: 1 },
      });
      const filePath = store.resolvePath("character", "loadout");
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, "{corrupt json", "utf8");
      expect(() => loadCharacterLoadout(store)).toThrow(/Corrupt JSON/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("persists loadout round-trip and imports equipment items from h3d action bars", async () => {
    const state = createMemoryStateStore({ worldName: "Coldeve", characterName: "Hero" });
    let loadout = loadCharacterLoadout(state);
    loadout = upsertLoadoutItem(loadout, {
      kind: "shield",
      item: { guid: 500, name: "Covenant Shield" },
    });
    saveCharacterLoadout(state, loadout);
    expect(loadCharacterLoadout(state).shield?.guid).toBe(500);
    expect(removeLoadoutItem(loadout, 500).removed).toBe(true);

    const client = {
      getHudBars: vi.fn(async () => ({
        actionBars: [
          {
            id: 1,
            index: 0,
            cells: [
              {
                slot: 0,
                content: {
                  kind: "item" as const,
                  itemGuid: 700,
                  mode: "equipment" as const,
                  name: "Frost Sword",
                },
              },
            ],
          },
        ],
        spellBar: { selectedTab: 0, tabs: [] },
      })),
      getEquipment: vi.fn(async () => ({ items: [] })),
      appraiseEntityProperties: vi.fn(async () => ({
        ...makeEntity({ guid: 700, name: "Frost Sword", category: "melee-weapon" }),
        spellBook: [],
        weaponProfile: {
          damage: 30,
          damageMod: 1,
          damageType: 8,
          damageTypes: ["cold"],
          damageVariance: 0.2,
          maxVelocity: 0,
          maxVelocityEstimated: 0,
          weaponLength: 1,
          weaponOffense: 1,
          weaponSkill: 45,
          weaponSkillName: "LightWeapons",
          weaponTime: 20,
        },
        properties: {
          bools: {},
          dids: {},
          floats: {},
          iids: {},
          int64s: {},
          ints: {},
          strings: {},
        },
      })),
    } as unknown as Parameters<typeof importLoadoutFromHudBars>[0];

    const imported = await importLoadoutFromHudBars(client, state);
    expect(imported.imported).toHaveLength(1);
    expect(loadCharacterLoadout(state).weapons[0]?.guid).toBe(700);
  });

  it("classifies summoning essences and ranks by weakness tier, immunity, and required skill", () => {
    expect(inferSummonDamageTypes("Acid Zombie Essence (180)")).toEqual(["acid"]);
    expect(inferSummonDamageTypes("Lightning Skeleton Samurai Essence")).toEqual(["electric"]);
    expect(inferSummonDamageTypes("Frost Phyntos Wasp Essence (180)")).toEqual(["cold"]);

    const makeEssenceDetail = (
      guid: number,
      name: string,
      reqSkill: number,
    ): LiveApiSchemas["EntityDetail"] =>
      ({
        ...makeEntity({ guid, name, category: "item" }),
        spellBook: [],
        properties: {
          bools: {},
          dids: {},
          floats: { CooldownDuration: 45 },
          iids: {},
          int64s: {},
          ints: {
            SharedCooldown: DEFAULT_SUMMON_COOLDOWN_GROUP,
            UseRequiresSkill: 54,
            UseRequiresSkillLevel: reqSkill,
            Structure: 50,
            MaxStructure: 50,
          },
          strings: {},
        },
      }) as unknown as LiveApiSchemas["EntityDetail"];

    const fireEssence = classifyEntityForLoadout(
      makeEssenceDetail(3001, "Fire Zombie Essence (180)", 530),
    );
    const cold180 = classifyEntityForLoadout(
      makeEssenceDetail(3002, "Frost Phyntos Wasp Essence (180)", 530),
    );
    const cold200 = classifyEntityForLoadout(
      makeEssenceDetail(3003, "Frost Skeleton Samurai Essence", 570),
    );
    expect(fireEssence?.kind).toBe("summon");
    expect(cold200?.kind).toBe("summon");

    const loadout: CharacterLoadout = {
      schemaVersion: 1,
      weapons: [],
      ammo: [],
      shield: null,
      summons: [
        ...(fireEssence?.kind === "summon" ? [fireEssence.item] : []),
        ...(cold180?.kind === "summon" ? [cold180.item] : []),
        ...(cold200?.kind === "summon" ? [cold200.item] : []),
      ],
    };

    // Olthoi: weak to cold, immune to fire -> picks lv200 Frost (570) over lv180 Frost (530) and avoids Fire.
    const olthoi = lookupWeaknessByWcid(10, SAMPLE_WEAKNESSES);
    const picked = selectBestWhitelistedSummon(loadout, olthoi, {
      availableGuids: new Set([3001, 3002, 3003]),
      characterSummoningSkill: 720,
    });
    expect(picked?.guid).toBe(3003);

    // Undead: weak to fire, immune to cold -> picks Fire Zombie.
    const undead = lookupWeaknessByWcid(20, SAMPLE_WEAKNESSES);
    const pickedUndead = selectBestWhitelistedSummon(loadout, undead, {
      availableGuids: new Set([3001, 3002, 3003]),
      characterSummoningSkill: 720,
    });
    expect(pickedUndead?.guid).toBe(3001);
    // Untrained Summoning (`0`) must filter out essences with a positive skill requirement.
    const pickedUntrained = selectBestWhitelistedSummon(loadout, olthoi, {
      availableGuids: new Set([3001, 3002, 3003]),
      characterSummoningSkill: 0,
    });
    expect(pickedUntrained).toBeNull();
  });

  it("includes h3d action-bar essences and gear by default via resolveEffectiveCombatLoadout and caches inspections", async () => {
    const state = createMemoryStateStore();
    const appraiseEntityProperties = vi.fn(async (guid: number) => ({
      ...makeEntity({ guid, name: "Fire Zombie Essence (180)", category: "item" }),
      spellBook: [],
      properties: {
        bools: {},
        dids: {},
        floats: { CooldownDuration: 45 },
        iids: {},
        int64s: {},
        ints: { SharedCooldown: DEFAULT_SUMMON_COOLDOWN_GROUP, UseRequiresSkill: 54 },
        strings: {},
      },
    }));
    const client = {
      getHudBars: vi.fn(async () => ({
        actionBars: [
          {
            id: 3,
            index: 1,
            cells: [
              {
                slot: 0,
                content: {
                  kind: "item" as const,
                  itemGuid: 4100,
                  mode: "direct" as const,
                  name: "Fire Zombie Essence (180)",
                },
              },
              {
                slot: 9,
                content: {
                  kind: "item" as const,
                  itemGuid: 4199,
                  mode: "targeted" as const,
                  name: "Encapsulated Spirit",
                },
              },
            ],
          },
        ],
        spellBar: { selectedTab: 0, tabs: [] },
      })),
      getEquipment: vi.fn(async () => ({ items: [] })),
      appraiseEntityProperties,
    } as unknown as Parameters<typeof resolveEffectiveCombatLoadout>[0];

    const first = await resolveEffectiveCombatLoadout(client, state);
    expect(first.summons).toHaveLength(1);
    expect(first.summons[0]?.guid).toBe(4100);
    expect(appraiseEntityProperties).toHaveBeenCalledTimes(1);

    // Second call uses the character hud-bar cache without re-appraising.
    const second = await resolveEffectiveCombatLoadout(client, state);
    expect(second.summons).toHaveLength(1);
    expect(appraiseEntityProperties).toHaveBeenCalledTimes(1);
  });

  it("recharges essences at <= threshold with Encapsulated Spirit and refuses to destroy an essence on its final charge", async () => {
    const loadout: CharacterLoadout = {
      schemaVersion: 1,
      weapons: [],
      ammo: [],
      shield: null,
      summons: [
        {
          guid: 5001,
          name: "Fire Zombie Essence (180)",
          damageTypes: ["fire"],
          cooldownGroupId: DEFAULT_SUMMON_COOLDOWN_GROUP,
          cooldownSeconds: 45,
          requiredSkill: 530,
        },
        {
          guid: 5002,
          name: "Acid Zombie Essence (180)",
          damageTypes: ["acid"],
          cooldownGroupId: DEFAULT_SUMMON_COOLDOWN_GROUP,
          cooldownSeconds: 45,
          requiredSkill: 530,
        },
      ],
    };

    // Case 1: 5001 has SUMMON_RECHARGE_THRESHOLD charges & spirit is present -> recharges then summons!
    let charges5001 = SUMMON_RECHARGE_THRESHOLD;
    const commands1: LiveApiSchemas["ApiCommand"][] = [];
    const ctx1 = makeTaskContext({
      client: {
        getEnchantments: vi.fn(async () => ({ cooldowns: [], groups: [], instances: [] })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [
            {
              guid: 1,
              name: "Main Pack",
              pendingItemCount: 0,
              items: [
                makeInventoryItem({ guid: 5001, name: "Fire Zombie Essence (180)" }),
                makeInventoryItem({ guid: 5999, name: "Encapsulated Spirit", stackCount: 2 }),
              ],
            },
          ],
        })),
        getEntityDetail: vi.fn(async () => ({
          ...makeEntity({ guid: 5001, name: "Fire Zombie Essence (180)" }),
          properties: {
            bools: {},
            dids: {},
            floats: {},
            iids: {},
            int64s: {},
            ints: { Structure: charges5001, MaxStructure: 50 },
            strings: {},
          },
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          commands1.push(cmd);
          if (cmd.kind === "use-item" && cmd.source === 5999 && cmd.target === 5001) {
            charges5001 = 50;
            return {
              accepted: true,
              settled: true,
              outcome: { kind: "item-use", completion: { kind: "completed" }, messages: [] },
            };
          }
          return { accepted: true, settled: true, outcome: { kind: "busy", succeeded: true } };
        }),
      },
    });
    const session1 = createLoadoutSwapSession(loadout);
    const undead = lookupWeaknessByWcid(20, SAMPLE_WEAKNESSES);
    const res1 = await ensureActiveCombatSummon(
      ctx1,
      makeSelfView({ guid: 10, combatMode: "magic" }),
      [],
      makeEntity({ guid: 99, healthFraction: 0.9 }),
      1,
      undead,
      session1,
      720,
    );
    expect(res1).toEqual({ summoned: true, name: "Fire Zombie Essence (180)", recharged: true });
    expect(commands1.map((c) => c.kind)).toEqual(["use-item", "use-entity"]);

    // Case 2: 5001 has SUMMON_DESTROY_GUARD_CHARGES (1) and NO Encapsulated Spirit -> refuses 5001, falls back to 5002!
    const commands2: LiveApiSchemas["ApiCommand"][] = [];
    const ctx2 = makeTaskContext({
      client: {
        getEnchantments: vi.fn(async () => ({ cooldowns: [], groups: [], instances: [] })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [
            {
              guid: 1,
              name: "Main Pack",
              pendingItemCount: 0,
              items: [
                makeInventoryItem({ guid: 5001, name: "Fire Zombie Essence (180)" }),
                makeInventoryItem({ guid: 5002, name: "Acid Zombie Essence (180)" }),
              ],
            },
          ],
        })),
        getEntityDetail: vi.fn(async (guid: number) => ({
          ...makeEntity({ guid, name: "Essence" }),
          properties: {
            bools: {},
            dids: {},
            floats: {},
            iids: {},
            int64s: {},
            ints: {
              Structure: guid === 5001 ? SUMMON_DESTROY_GUARD_CHARGES : 30,
              MaxStructure: 50,
            },
            strings: {},
          },
        })),
        command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
          commands2.push(cmd);
          return { accepted: true, settled: true, outcome: { kind: "busy", succeeded: true } };
        }),
      },
    });
    const session2 = createLoadoutSwapSession(loadout);
    const res2 = await ensureActiveCombatSummon(
      ctx2,
      makeSelfView({ guid: 10, combatMode: "magic" }),
      [],
      makeEntity({ guid: 99, healthFraction: 0.9 }),
      1,
      undead,
      session2,
      720,
    );
    expect(res2).toEqual({ summoned: true, name: "Acid Zombie Essence (180)" });
    expect(session2.failedSummonGuids.has(5001)).toBe(true);
    expect(commands2).toEqual([{ kind: "use-entity", guid: 5002, unrestricted: false }]);
  });

  it("skips summoning when an active pet is owned by self or shared cooldown is active", async () => {
    const loadout: CharacterLoadout = {
      schemaVersion: 1,
      weapons: [],
      ammo: [],
      shield: null,
      summons: [
        {
          guid: 5001,
          name: "Fire Zombie Essence (180)",
          damageTypes: ["fire"],
          cooldownGroupId: DEFAULT_SUMMON_COOLDOWN_GROUP,
          cooldownSeconds: 45,
          requiredSkill: 530,
        },
      ],
    };

    const command = vi.fn();
    const ctx = makeTaskContext({
      client: {
        getEnchantments: vi.fn(async () => ({
          cooldowns: [{ groupId: DEFAULT_SUMMON_COOLDOWN_GROUP, remainingSeconds: 22 }],
          groups: [],
          instances: [],
        })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [
            {
              guid: 1,
              name: "Main Pack",
              pendingItemCount: 0,
              items: [makeInventoryItem({ guid: 5001, name: "Fire Zombie Essence (180)" })],
            },
          ],
        })),
        command,
      },
    });
    const self = makeSelfView({ guid: 10, combatMode: "magic" });
    const target = makeEntity({ guid: 99, healthFraction: 1 });

    // Active pet owned by self -> skip immediately without even polling enchantments.
    const pet = makeEntity({
      guid: 777,
      name: "My Pet",
      isHostile: false,
      isDead: false,
      facts: makeEntityFacts({ useCapability: "unsupported", summonOwner: 10 }),
    });
    const session = createLoadoutSwapSession(loadout);
    expect(await ensureActiveCombatSummon(ctx, self, [pet], target, 1, null, session, 720)).toEqual(
      { summoned: false },
    );

    // Target out of stationary pet tether range -> skip without touching enchantments/inventory.
    const farTarget = makeEntity({
      guid: 98,
      healthFraction: 1,
      distanceToSelf: SUMMON_MAX_TARGET_DISTANCE_M + 8,
    });
    expect(await ensureActiveCombatSummon(ctx, self, [], farTarget, 1, null, session, 720)).toEqual(
      { summoned: false },
    );

    // No pet, but shared cooldown group 213 has 22s left -> skips and caches nextSummonReadyAt.
    expect(await ensureActiveCombatSummon(ctx, self, [], target, 1, null, session, 720)).toEqual({
      summoned: false,
    });
    expect(session.nextSummonReadyAt).toBeGreaterThan(Date.now() + 15_000);
    expect(command).not.toHaveBeenCalled();
  });

  it("rejects mastery-gated essences (e.g. Primalist) and falls back to the next usable essence", async () => {
    const loadout: CharacterLoadout = {
      schemaVersion: 1,
      weapons: [],
      ammo: [],
      shield: null,
      summons: [
        {
          guid: 5001,
          name: "Lightning Wisp Essence (50)",
          damageTypes: ["electric"],
          cooldownGroupId: DEFAULT_SUMMON_COOLDOWN_GROUP,
          cooldownSeconds: 45,
          requiredSkill: 310,
          preferred: true,
        },
        {
          guid: 5002,
          name: "Acid Zombie Essence (50)",
          damageTypes: ["acid"],
          cooldownGroupId: DEFAULT_SUMMON_COOLDOWN_GROUP,
          cooldownSeconds: 45,
          requiredSkill: 310,
        },
      ],
    };

    const commands: unknown[] = [];
    const beats: string[] = [];
    const ctx = makeTaskContext({
      client: {
        getEnchantments: vi.fn(async () => ({ cooldowns: [], groups: [], instances: [] })),
        getEntityDetail: vi.fn(async (guid: number) => ({
          guid,
          properties: { ints: { Structure: 50 } },
        })),
        getInventory: vi.fn(async () => ({
          openWorldContainer: null,
          projectileSupply: { kind: "not-applicable" },
          containers: [
            {
              guid: 1,
              name: "Main Pack",
              pendingItemCount: 0,
              items: [
                makeInventoryItem({ guid: 5001, name: "Lightning Wisp Essence (50)" }),
                makeInventoryItem({ guid: 5002, name: "Acid Zombie Essence (50)" }),
              ],
            },
          ],
        })),
        command: vi.fn(async (cmd: { kind: string; guid?: number }) => {
          commands.push(cmd);
          if (cmd.kind === "request-appraisal") {
            return {
              settled: true,
              outcome: {
                kind: "appraisal",
                object: { guid: cmd.guid, ints: { Structure: 50 } },
              },
            };
          }
          if (cmd.kind === "use-entity" && cmd.guid === 5001) {
            return {
              accepted: true,
              settled: true,
              outcome: {
                kind: "item-use",
                completion: { kind: "completed" },
                messages: ["You must be a Primalist to use the Lightning Wisp Essence (50)"],
              },
            };
          }
          return {
            accepted: true,
            settled: true,
            outcome: { kind: "item-use", completion: { kind: "completed" }, messages: [] },
          };
        }),
      },
    });
    ctx.beat = (_cat, summary) => beats.push(summary);

    const session = createLoadoutSwapSession(loadout);
    const res = await ensureActiveCombatSummon(
      ctx,
      makeSelfView({ guid: 10, combatMode: "missile" }),
      [],
      makeEntity({ guid: 99, healthFraction: 1 }),
      1,
      null,
      session,
      350,
    );
    expect(res).toEqual({ summoned: true, name: "Acid Zombie Essence (50)" });
    expect(session.failedSummonGuids.has(5001)).toBe(true);
    expect(beats.some((b) => b.includes("Rejected Lightning Wisp Essence (50)"))).toBe(true);
    expect(commands.filter((c) => (c as { kind: string }).kind === "use-entity")).toEqual([
      { kind: "use-entity", guid: 5001, unrestricted: false },
      { kind: "use-entity", guid: 5002, unrestricted: false },
    ]);
  });

  it("infers carried ammo stacks and auto-swaps to weakness-matched arrows without an explicit whitelist", async () => {
    expect(inferOwnedAmmoFromItem({ name: "Fire Arrow", wcid: 201 })).toEqual({
      wcid: 201,
      name: "Fire Arrow",
      damageTypes: ["fire"],
      ammoType: 1,
    });
    expect(inferOwnedAmmoFromItem({ name: "Acid Quarrel", wcid: 202 })).toEqual({
      wcid: 202,
      name: "Acid Quarrel",
      damageTypes: ["acid"],
      ammoType: 2,
    });
    expect(inferOwnedAmmoFromItem({ name: "Blunt Arrow", wcid: 203 })).toEqual({
      wcid: 203,
      name: "Blunt Arrow",
      damageTypes: ["bludgeon"],
      ammoType: 1,
    });
    expect(inferOwnedAmmoFromItem({ name: "Broad Arrow", wcid: 204 })).toEqual({
      wcid: 204,
      name: "Broad Arrow",
      damageTypes: ["slash"],
      ammoType: 1,
    });
    expect(inferOwnedAmmoFromItem({ name: "Armor Piercing Arrow", wcid: 209 })).toEqual({
      wcid: 209,
      name: "Armor Piercing Arrow",
      damageTypes: ["pierce"],
      ammoType: 1,
    });
    expect(inferOwnedAmmoFromItem({ name: "Prismatic Arrow", wcid: 205 })).toEqual({
      wcid: 205,
      name: "Prismatic Arrow",
      damageTypes: [],
      ammoType: 1,
      prismatic: true,
    });
    expect(inferOwnedAmmoFromItem({ name: "Arrow", wcid: 206 })).toEqual({
      wcid: 206,
      name: "Arrow",
      damageTypes: ["pierce"],
      ammoType: 1,
    });
    expect(inferOwnedAmmoFromItem({ name: "Bundle of Fire Arrowheads", wcid: 207 })).toBeNull();
    expect(inferOwnedAmmoFromItem({ name: "Bundle of Arrowshafts", wcid: 208 })).toBeNull();

    let equippedAmmo = {
      guid: 4001,
      name: "Arrow",
      equipMask: 0x0080_0000,
      slots: ["missile-ammo"],
    };
    const equippedCommands: number[] = [];
    const client = {
      getInventory: vi.fn(async () => ({
        openWorldContainer: null,
        projectileSupply: { kind: "not-applicable" as const },
        containers: [
          {
            guid: 1,
            name: "Main Pack",
            pendingItemCount: 0,
            items: [
              makeInventoryItem({ guid: 4002, wcid: 201, name: "Fire Arrow", category: "weapon" }),
            ],
          },
        ],
      })),
      getEquipment: vi.fn(async () => ({
        items: [
          { guid: 3001, name: "Lilitha's Bow", equipMask: 0x0040_0000, slots: ["missile-weapon"] },
          equippedAmmo,
        ],
      })),
      appraiseEntityProperties: vi.fn(async () => null),
      command: vi.fn(async (cmd: LiveApiSchemas["ApiCommand"]) => {
        if (cmd.kind === "inventory" && cmd.target.kind === "equip-preferred") {
          equippedCommands.push(cmd.item);
          if (cmd.item === 4002) {
            equippedAmmo = {
              guid: 4002,
              name: "Fire Arrow",
              equipMask: 0x0080_0000,
              slots: ["missile-ammo"],
            };
          }
        }
        return {
          accepted: true,
          settled: true,
          timedOut: false,
          latestEventSeq: 1,
        };
      }),
    } as unknown as Parameters<typeof ensureOptimalCombatLoadout>[0];

    const session = createLoadoutSwapSession({
      schemaVersion: 1,
      weapons: [],
      ammo: [],
      shield: null,
      summons: [],
    });
    const fireWeakIntel = lookupWeaknessByWcid(20, SAMPLE_WEAKNESSES);
    expect(fireWeakIntel).not.toBeNull();

    const first = await ensureOptimalCombatLoadout(client, "missile", fireWeakIntel, session);
    expect(first).toEqual({ swapped: true, description: "Fire Arrow" });
    expect(equippedCommands).toEqual([4002]);

    // Subsequent check against a different target with the same fire weakness keeps Fire Arrow
    // equipped without re-swapping back to Arrow.
    session.lastSwapAt = 0;
    session.lastCheckedAt = 0;
    const second = await ensureOptimalCombatLoadout(client, "missile", fireWeakIntel, session);
    expect(second).toEqual({ swapped: false });
    expect(equippedCommands).toEqual([4002]);
  });

  it("ensureActiveCombatSummon does not report success or blacklist essence on already-active or transient spawn notices", async () => {
    const loadout = {
      schemaVersion: 1 as const,
      weapons: [],
      ammo: [],
      shield: null,
      summons: [
        {
          guid: 5001,
          wcid: 99001,
          name: "Fire Spectre Essence (50)",
          damageTypes: ["fire" as const],
          requiredSkill: 200,
          cooldownSeconds: 45,
          cooldownGroupId: 213,
        },
      ],
    };
    const self = makeSelfView({ guid: 10, combatMode: "missile" });
    const target = makeEntity({ guid: 99, healthFraction: 1, distanceToSelf: 8 });
    const makeCtx = (message: string) =>
      makeTaskContext({
        client: {
          getEnchantments: vi.fn(async () => ({ enchantments: [], cooldowns: [] })),
          getInventory: vi.fn(async () => ({
            openWorldContainer: null,
            containers: [
              {
                guid: 10,
                items: [{ guid: 5001, wcid: 99001, name: "Fire Spectre Essence (50)" }],
              },
            ],
          })),
          getEntityDetail: vi.fn(async () => ({
            properties: { ints: { Structure: 10 } },
          })),
          command: vi.fn(async () => ({
            accepted: true,
            settled: true,
            timedOut: false,
            latestEventSeq: 1,
            outcome: {
              kind: "busy" as const,
              operation: "use" as const,
              succeeded: true,
              error: null,
              timedOut: false,
              messages: [message],
            },
          })),
        },
      });

    const activeSession = createLoadoutSwapSession(loadout);
    const activeRes = await ensureActiveCombatSummon(
      makeCtx("Clank Hill's Spectre is already active"),
      self,
      [],
      target,
      1,
      null,
      activeSession,
      300,
    );
    expect(activeRes).toEqual({ summoned: false });
    expect(activeSession.failedSummonGuids.size).toBe(0);
    expect(activeSession.nextSummonReadyAt).toBeGreaterThan(Date.now());

    const failSession = createLoadoutSwapSession(loadout);
    const failRes = await ensureActiveCombatSummon(
      makeCtx("Couldn't spawn Clank Hill's Spectre"),
      self,
      [],
      target,
      1,
      null,
      failSession,
      300,
    );
    expect(failRes).toEqual({ summoned: false });
    expect(failSession.failedSummonGuids.size).toBe(0);
    expect(failSession.nextSummonReadyAt).toBeGreaterThan(Date.now());
  });

  it("matches summoning mastery rejections and ignores unrelated use restrictions", () => {
    expect(
      isSummonRejectNotice("You must be a Primalist to use the Lightning Wisp Essence (50)"),
    ).toBe(true);
    expect(isSummonRejectNotice("You must have Summoning trained to use this item.")).toBe(true);
    expect(
      isSummonRejectNotice("You cannot use the Fire Spectre (50) right now.", "Fire Spectre (50)"),
    ).toBe(true);
    expect(isSummonRejectNotice("You cannot use this item.", "Fire Spectre Essence (50)")).toBe(
      false,
    );
    expect(isSummonRejectNotice("You cannot use this door.")).toBe(false);
    expect(isSummonRejectNotice("You must be level 50 to use this portal.")).toBe(false);
  });
});
