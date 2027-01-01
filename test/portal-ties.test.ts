import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { trackPortalTieFromCommand } from "../src/daemon/server.js";
import {
  hasAnyPortalTie,
  hasNoRecallOrTieRestriction,
  loadPortalTies,
  PORTAL_RECALL_SPELL_IDS,
  PORTAL_TIE_SPELL_SLOTS,
  recordPortalTie,
  selectMatchingPortalRecall,
} from "../src/sdk/portal-ties.js";
import { createStateStore } from "../src/sdk/state.js";

const tmpDirs: string[] = [];

function makeStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-portal-ties-"));
  tmpDirs.push(dir);
  return createStateStore({
    rootDir: dir,
    identity: { worldName: "ACE", characterName: "Tester", characterGuid: 0x50000013 },
  });
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("portal-ties", () => {
  it("maps verified EoR Item Enchantment tie spell IDs", () => {
    expect(PORTAL_TIE_SPELL_SLOTS[47]).toBe("primary");
    expect(PORTAL_TIE_SPELL_SLOTS[2646]).toBe("secondary");
    expect(PORTAL_TIE_SPELL_SLOTS[2644]).toBe("lifestone");
  });

  it("persists and loads per-character tie entries cleanly", () => {
    const store = makeStore();
    expect(loadPortalTies(store)).toBeNull();
    expect(hasAnyPortalTie(null)).toBe(false);

    recordPortalTie(store, "primary", {
      label: "Portal to Town Network",
      landblockId: 0xa9b40011,
      outdoorCoords: { lat: 42.05, lon: 33.48 },
      source: "spell",
      recordedAt: 123456,
    });
    recordPortalTie(store, "lifestone", {
      label: "Holtburg Lifestone",
      landblockId: 0xa9b40019,
      outdoorCoords: "42.0N, 33.5E",
      source: "portal",
      recordedAt: 123457,
    });

    const loaded = loadPortalTies(store);
    expect(hasAnyPortalTie(loaded)).toBe(true);
    expect(loaded?.primary).toEqual({
      label: "Portal to Town Network",
      landblockId: "0xA9B40011",
      outdoorCoords: "42.0N, 33.4E",
      recordedAt: 123456,
      source: "spell",
    });
    expect(loaded?.lifestone?.label).toBe("Holtburg Lifestone");
    expect(loaded?.secondary).toBeNull();
    expect(loaded?.lastRecallablePortal).toBeNull();
  });

  it("selects matching portal-tie recall spell only when known with components", () => {
    const store = makeStore();
    recordPortalTie(store, "primary", {
      label: "Portal to Town Network",
      landblockId: 0xa9b40011,
      source: "spell",
    });
    recordPortalTie(store, "secondary", {
      label: "Portal to Samsur",
      landblockId: 0x00070143,
      source: "spell",
    });
    const ties = loadPortalTies(store);

    expect(
      selectMatchingPortalRecall(ties, "samsur", new Set([PORTAL_RECALL_SPELL_IDS.primary])),
    ).toBeNull();
    expect(
      selectMatchingPortalRecall(ties, "samsur", new Set([PORTAL_RECALL_SPELL_IDS.secondary])),
    ).toMatchObject({
      slot: "secondary",
      spellId: PORTAL_RECALL_SPELL_IDS.secondary,
    });
    expect(
      selectMatchingPortalRecall(ties, "town network", new Set([PORTAL_RECALL_SPELL_IDS.primary])),
    ).toMatchObject({
      slot: "primary",
      spellId: PORTAL_RECALL_SPELL_IDS.primary,
    });
  });

  it("detects no-recall-or-tie portalRestrictions from appraised entity details", () => {
    expect(
      hasNoRecallOrTieRestriction({
        inspection: {
          guid: 2023759999,
          name: "Castle of Baron Nuvillus",
          kind: "item",
          details: { portalRestrictions: ["no-recall-or-tie", "no-summon"] },
        },
      }),
    ).toBe(true);
    expect(
      hasNoRecallOrTieRestriction({
        inspection: {
          guid: 1,
          name: "Town Network",
          kind: "item",
          details: { portalRestrictions: ["no-summon"] },
        },
      }),
    ).toBe(false);
    expect(hasNoRecallOrTieRestriction({ inspection: null })).toBe(false);
    expect(hasNoRecallOrTieRestriction(null)).toBe(false);
  });

  it("skips recording lastRecallablePortal for no-recall-or-tie portals in trackPortalTieFromCommand", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-portal-ties-track-"));
    tmpDirs.push(dir);
    const prevStateDir = process.env.HOLTBURGER_STATE_DIR;
    process.env.HOLTBURGER_STATE_DIR = dir;
    try {
      const makeDeps = (details: Record<string, unknown> | null, name: string, guid: number) =>
        ({
          bridge: {
            info: {
              worldName: "Coldeve",
              characterName: "Netherclank",
              characterGuid: 0x5006d71c,
            },
          },
          client: {
            getEntityDetail: async () => ({
              guid,
              name,
              category: "portal",
              position: {
                landblockId: 0x8a020193,
                coords: { x: 0, y: 0, z: 0 },
                rotation: { w: 1, x: 0, y: 0, z: 0 },
              },
              inspection: details ? { guid, name, kind: "item", details } : null,
            }),
            getSelf: async () => ({
              name: "Netherclank",
              guid: 0x5006d71c,
              position: {
                landblockId: 0xdf600017,
                coords: { x: 0, y: 0, z: 0 },
                rotation: { w: 1, x: 0, y: 0, z: 0 },
              },
              outdoorCoords: { lat: -24.5, lon: 76.6, alt: 0, label: "24.5S, 76.6E" },
            }),
          },
        }) as unknown as Parameters<typeof trackPortalTieFromCommand>[0];

      // 1. Restricted Castle portal must NOT record lastRecallablePortal.
      await trackPortalTieFromCommand(
        makeDeps(
          { portalRestrictions: ["no-recall-or-tie", "no-summon"] },
          "Castle of Baron Nuvillus",
          2023759999,
        ),
        "use-entity",
        { kind: "use-entity", guid: 2023759999 },
      );
      const store = createStateStore({
        rootDir: dir,
        identity: { worldName: "Coldeve", characterName: "Netherclank", characterGuid: 0x5006d71c },
      });
      expect(loadPortalTies(store)?.lastRecallablePortal ?? null).toBeNull();

      // 2. Recallable portal still records cleanly.
      await trackPortalTieFromCommand(
        makeDeps({ portalRestrictions: [] }, "Town Network", 2023759000),
        "use-entity",
        { kind: "use-entity", guid: 2023759000 },
      );
      expect(loadPortalTies(store)?.lastRecallablePortal?.label).toBe("Town Network");
      // 3. Entering another restricted portal afterwards must NOT overwrite the valid tie.
      await trackPortalTieFromCommand(
        makeDeps(
          { portalRestrictions: ["no-recall-or-tie"] },
          "Castle of Baron Nuvillus",
          2023759999,
        ),
        "use-entity",
        { kind: "use-entity", guid: 2023759999 },
      );
      expect(loadPortalTies(store)?.lastRecallablePortal?.label).toBe("Town Network");

      // 4. Primary/Secondary Tie spell targeting a no-recall-or-tie portal is also skipped.
      await trackPortalTieFromCommand(
        makeDeps(
          { portalRestrictions: ["no-recall-or-tie"] },
          "Castle of Baron Nuvillus",
          2023759999,
        ),
        "cast-spell",
        { kind: "cast-spell", spellId: 47, target: 2023759999 },
      );
      expect(loadPortalTies(store)?.primary ?? null).toBeNull();
    } finally {
      if (prevStateDir === undefined) {
        delete process.env.HOLTBURGER_STATE_DIR;
      } else {
        process.env.HOLTBURGER_STATE_DIR = prevStateDir;
      }
    }
  });
});
