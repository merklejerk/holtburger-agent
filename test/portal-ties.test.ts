import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  hasAnyPortalTie,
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
});
