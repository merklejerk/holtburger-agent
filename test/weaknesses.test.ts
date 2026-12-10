import { describe, expect, it, vi } from "vitest";
import {
  type CreatureWeaknessesData,
  loadCreatureWeaknesses,
  lookupWeaknessByCreatureType,
  lookupWeaknessByWcid,
  normalizeDamageElement,
  rankElementsByProfile,
  resolveCreatureIntel,
  spellDamageKind,
  summarizeCreatureIntel,
  vulnPatternForElement,
} from "../src/sdk/weaknesses.js";
import { createMemoryStateStore } from "./helpers.js";

const SAMPLE_DATA: CreatureWeaknessesData = {
  schemaVersion: 1,
  profiles: [
    { tiers: [], immune: ["acid", "bludgeon", "cold", "electric", "fire", "pierce", "slash"] },
    { tiers: [["cold", "bludgeon"], ["pierce"], ["electric"]], immune: ["fire"] },
    { tiers: [["bludgeon"], ["cold", "slash"]], immune: ["fire"] },
    { tiers: [["fire"], ["slash", "pierce"]], immune: ["cold"] },
  ],
  types: {
    "1": { name: "Olthoi", magic: 3 },
    "13": { name: "Elemental", magic: 1, phys: 2 },
  },
  wcids: {
    "100": { ct: 13, magic: 1, phys: 2, flags: ["ignoreMagicArmor", "nonProjectileMagicImmune"] },
    "200": { ct: 1, magic: 3, nether: "weak" },
    "300": { magic: 0, nether: "immune" },
  },
};

describe("creature weaknesses lookup", () => {
  it("loads the bundled assets/creature-weaknesses.json asset cleanly", () => {
    const data = loadCreatureWeaknesses();
    expect(data.schemaVersion).toBe(1);
    expect(data.profiles.length).toBeGreaterThan(100);
    expect(Object.keys(data.wcids).length).toBeGreaterThan(1000);
    expect(Object.keys(data.types).length).toBeGreaterThan(50);
  });

  it("resolves exact WCID entries including separate phys profile, flags, and nether affinity", () => {
    const intel = lookupWeaknessByWcid(100, SAMPLE_DATA);
    if (!intel) throw new Error("Expected sample WCID 100");
    expect(intel.source).toBe("wcid");
    expect(intel.creatureType).toBe(13);
    expect(intel.creatureTypeName).toBe("Elemental");
    expect(intel.magic.tiers).toEqual([["cold", "bludgeon"], ["pierce"], ["electric"]]);
    expect(intel.phys.tiers).toEqual([["bludgeon"], ["cold", "slash"]]);
    expect(intel.magic.immune.has("fire")).toBe(true);
    expect(intel.nonProjectileMagicImmune).toBe(true);
    expect(intel.bypassesMagicDefense).toBe(true);
    expect(intel.nether).toBe("neutral");

    const summary = summarizeCreatureIntel(intel);
    expect(summary).toEqual({
      source: "wcid",
      creatureType: 13,
      creatureTypeName: "Elemental",
      magicBest: ["cold", "bludgeon"],
      physBest: ["bludgeon"],
      immune: ["fire"],
      flags: ["ignoreMagicArmor", "nonProjectileMagicImmune"],
    });
  });

  it("falls back to phys === magic when phys is omitted and handles all-immune empty-tier profiles", () => {
    const olthoi = lookupWeaknessByWcid(200, SAMPLE_DATA);
    expect(olthoi?.phys.tiers).toEqual(olthoi?.magic.tiers);
    expect(olthoi?.nether).toBe("weak");

    const allImmune = lookupWeaknessByWcid(300, SAMPLE_DATA);
    expect(allImmune?.magic.tiers).toEqual([]);
    expect(allImmune?.magic.immune.size).toBe(7);
    expect(allImmune?.nether).toBe("immune");
  });

  it("ranks available elements by tier while excluding immune and runtime-excluded elements", () => {
    const intel = lookupWeaknessByWcid(100, SAMPLE_DATA);
    if (!intel) throw new Error("Expected sample WCID 100");
    const ranked = rankElementsByProfile(
      intel.magic,
      new Set(["fire", "cold", "bludgeon", "pierce"]),
      new Set(["cold"]),
    );
    expect(ranked).toEqual([["bludgeon"], ["pierce"]]);
  });

  it("maps spell names/schools and vulnerability patterns onto canonical DamageElements", () => {
    expect(normalizeDamageElement("frost")).toBe("cold");
    expect(normalizeDamageElement("lightning")).toBe("electric");
    expect(normalizeDamageElement("shock")).toBe("bludgeon");
    expect(normalizeDamageElement("force")).toBe("pierce");
    expect(normalizeDamageElement("blade")).toBe("slash");

    expect(spellDamageKind({ name: "Incantation of Frost Bolt", school: "War Magic" })).toBe(
      "cold",
    );
    expect(spellDamageKind({ name: "Incantation of Nether Bolt", school: "Void Magic" })).toBe(
      "nether",
    );
    expect(spellDamageKind({ name: "Whirling Blade VI", school: "War Magic" })).toBe("slash");
    // Non-damage debuffs (Life Magic Vulnerabilities, Void utility curses) must NOT classify as offensive damage.
    expect(
      spellDamageKind({ name: "Blade Vulnerability Other VII", school: "Life Magic" }),
    ).toBeNull();
    expect(
      spellDamageKind({ name: "Cold Vulnerability Other VII", school: "Life Magic" }),
    ).toBeNull();
    expect(spellDamageKind({ name: "Festering Curse", school: "Void Magic" })).toBeNull();
    expect(spellDamageKind({ name: "Weakening Curse", school: "Void Magic" })).toBeNull();
    expect(vulnPatternForElement("electric").test("Lightning Vulnerability Other VII")).toBe(true);
    expect(vulnPatternForElement("slash").test("Blade Vulnerability Other VII")).toBe(true);
  });

  it("uses zero RPCs on known WCIDs and appraises + persists unknown WCIDs via CreatureType", async () => {
    const appraiseEntityProperties = vi.fn(async () => ({
      properties: { ints: { CreatureType: 1 } },
    }));
    const client = { appraiseEntityProperties } as unknown as Parameters<
      typeof resolveCreatureIntel
    >[0];

    // Fast path: known WCID 200 -> zero RPCs.
    const fast = await resolveCreatureIntel(client, { guid: 10, wcid: 200 }, { data: SAMPLE_DATA });
    expect(fast?.source).toBe("wcid");
    expect(appraiseEntityProperties).not.toHaveBeenCalled();

    // Unknown WCID 999999 -> appraises once, reads ints.CreatureType, persists to world state.
    const state = createMemoryStateStore({ worldName: "CustomServer" });
    const sessionCache = new Map<number, number | null>();
    const custom = await resolveCreatureIntel(
      client,
      { guid: 11, wcid: 999999 },
      { data: SAMPLE_DATA, state, sessionCache },
    );
    expect(custom?.source).toBe("creature-type");
    expect(custom?.creatureType).toBe(1);
    expect(custom?.creatureTypeName).toBe("Olthoi");
    expect(appraiseEntityProperties).toHaveBeenCalledWith(11, undefined);
    expect(state.get<Record<string, number>>("world", "creature-types")).toEqual({
      "999999": 1,
    });

    // Fresh worker (empty sessionCache) hits persisted world state with zero RPCs!
    appraiseEntityProperties.mockClear();
    const cached = await resolveCreatureIntel(
      client,
      { guid: 12, wcid: 999999 },
      { data: SAMPLE_DATA, state, sessionCache: new Map() },
    );
    expect(cached?.creatureType).toBe(1);
    expect(appraiseEntityProperties).not.toHaveBeenCalled();
  });

  it("supports direct lookupWeaknessByCreatureType", () => {
    const intel = lookupWeaknessByCreatureType(13, null, SAMPLE_DATA);
    expect(intel?.creatureTypeName).toBe("Elemental");
    expect(intel?.magic.tiers[0]).toEqual(["cold", "bludgeon"]);
    expect(intel?.phys.tiers[0]).toEqual(["bludgeon"]);
  });
});
