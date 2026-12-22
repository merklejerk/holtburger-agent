import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isDaemonStale,
  isSafeWorldUseTarget,
  MAX_SAFE_CROSS_CELL_USE_DISTANCE_M,
  MAX_SAFE_RAW_WORLD_USE_DISTANCE_M,
  parseFlags,
} from "../src/cli/index.js";
import { MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M } from "../src/sdk/nav.js";
import { makeWorldPos } from "./helpers.js";

describe("CLI parseFlags", () => {
  it("does not swallow positional messages after declared boolean flags", () => {
    const res = parseFlags(["--fellowship", "Omw to dungeon!"], new Set(["local", "fellowship"]));
    expect(res.flags).toEqual({ fellowship: true });
    expect(res.positional).toEqual(["Omw to dungeon!"]);
  });

  it("supports boolean flags before value flags and --flag=value syntax", () => {
    const res = parseFlags(
      ["--multiplayer", "--port", "36539", "--url=http://127.0.0.1:36539"],
      new Set(["multiplayer", "mp"]),
    );
    expect(res.flags).toEqual({
      multiplayer: true,
      port: "36539",
      url: "http://127.0.0.1:36539",
    });
    expect(res.positional).toEqual([]);
  });

  it("stops flag parsing after -- separator", () => {
    const res = parseFlags(["--local", "--", "--not-a-flag"], new Set(["local"]));
    expect(res.flags).toEqual({ local: true });
    expect(res.positional).toEqual(["--not-a-flag"]);
  });
});

describe("CLI isSafeWorldUseTarget", () => {
  it("allows same-building indoor vendor use-entity across deep shop counters", () => {
    const vendor = {
      category: "vendor" as const,
      isVendor: true,
      position: makeWorldPos(0xa9b40141, 139.2, 18.3, 94.0),
    };
    expect(
      isSafeWorldUseTarget(
        "use-entity",
        0xa9b40143,
        vendor,
        MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M - 0.5,
      ),
    ).toBe(true);
    // Reject when standing outdoors trying to reach an indoor vendor without verified window LoS, or beyond counter range.
    expect(isSafeWorldUseTarget("use-entity", 0xa9b40029, vendor, 3.0)).toBe(false);
    // Allow when torso-height LoS across an open exterior service window has been verified.
    expect(isSafeWorldUseTarget("use-entity", 0xa9b40029, vendor, 3.0, true)).toBe(true);
    expect(
      isSafeWorldUseTarget(
        "use-entity",
        0xa9b40029,
        vendor,
        MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M + 0.5,
        true,
      ),
    ).toBe(false);
    expect(
      isSafeWorldUseTarget(
        "use-entity",
        0xa9b40143,
        vendor,
        MAX_VENDOR_COUNTER_ARRIVAL_DISTANCE_M + 0.5,
      ),
    ).toBe(false);
    // Reject cross-landblock indoor vendor.
    expect(isSafeWorldUseTarget("use-entity", 0xa9b50143, vendor, 4.0)).toBe(false);
  });

  it("still guards non-vendor cross-cell indoor targets and distant outdoor targets", () => {
    const npc = {
      category: "npc" as const,
      isVendor: false,
      position: makeWorldPos(0xa9b40141, 139.2, 18.3, 94.0),
    };
    expect(
      isSafeWorldUseTarget("use-entity", 0xa9b40143, npc, MAX_SAFE_CROSS_CELL_USE_DISTANCE_M + 0.5),
    ).toBe(false);
    expect(
      isSafeWorldUseTarget("use-entity", 0xa9b40143, npc, MAX_SAFE_CROSS_CELL_USE_DISTANCE_M - 0.5),
    ).toBe(true);

    const outdoorTarget = {
      category: "npc" as const,
      isVendor: false,
      position: makeWorldPos(0xa9b40029, 130, 20, 94),
    };
    expect(
      isSafeWorldUseTarget(
        "use-entity",
        0xa9b40029,
        outdoorTarget,
        MAX_SAFE_RAW_WORLD_USE_DISTANCE_M + 0.5,
      ),
    ).toBe(false);
  });
});

describe("CLI isDaemonStale", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("flags daemons older than daemon/protocol/runtime sources and clears fresh daemons", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holtburger-agent-cli-"));
    tempDirs.push(dir);
    const daemonDir = path.join(dir, "src", "daemon");
    fs.mkdirSync(daemonDir, { recursive: true });
    const supFile = path.join(daemonDir, "supervisor.ts");
    fs.writeFileSync(supFile, "export {};\n");
    const mtimeMs = fs.statSync(supFile).mtimeMs;

    expect(isDaemonStale(dir, mtimeMs - 5_000)).toBe(true);
    expect(isDaemonStale(dir, mtimeMs + 5_000)).toBe(false);
  });
});
