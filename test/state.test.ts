import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertValidNamespace,
  createStateStore,
  getDefaultStateDir,
  resolvePrimaryRepoRoot,
} from "../src/sdk/state.js";

describe("persistent scoped state store", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempRoot(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holtburger-state-"));
    tempDirs.push(dir);
    return dir;
  }

  it("resolves repo-local local-state/ by default, unwraps .bot/sre-worktree, and honors HOLTBURGER_STATE_DIR", () => {
    expect(getDefaultStateDir({ HOLTBURGER_STATE_DIR: "/custom/state" }, "/repo")).toBe(
      path.resolve("/custom/state"),
    );
    expect(getDefaultStateDir({}, "/repo")).toBe(path.join(path.resolve("/repo"), "local-state"));
    expect(getDefaultStateDir({}, path.join("/repo", ".bot", "sre-worktree"))).toBe(
      path.join(path.resolve("/repo"), "local-state"),
    );
    expect(resolvePrimaryRepoRoot(path.join("/repo", ".bot", "sre-worktree"))).toBe(
      path.resolve("/repo"),
    );
  });

  it("isolates global, world, and character scopes cleanly on disk", () => {
    const rootDir = makeTempRoot();
    const charA = createStateStore({
      rootDir,
      identity: { worldName: "Coldeve", characterName: "Alice", characterGuid: 0x50000001 },
    });
    const charB = createStateStore({
      rootDir,
      identity: { worldName: "Coldeve", characterName: "Bob", characterGuid: 0x50000002 },
    });

    charA.set("global", "prefs", { verbose: true });
    charA.set("world", "creature-types", { "99999": 4 });
    charA.set("character", "loadout", { weapons: [{ guid: 10 }] });

    expect(charB.get("global", "prefs")).toEqual({ verbose: true });
    expect(charB.get("world", "creature-types")).toEqual({ "99999": 4 });
    expect(charB.get("character", "loadout")).toBeNull();

    expect(charA.list("character")).toEqual(["loadout"]);
    expect(charA.delete("character", "loadout")).toBe(true);
    expect(charA.delete("character", "loadout")).toBe(false);
    expect(charA.list("character")).toEqual([]);
  });

  it("supports atomic update and rejects invalid namespaces or missing identity", () => {
    const rootDir = makeTempRoot();
    const store = createStateStore({ rootDir });

    expect(() => assertValidNamespace("../escape")).toThrow();
    expect(() => assertValidNamespace("bad/slash")).toThrow();
    expect(() => store.get("world", "notes")).toThrow(/worldName/);
    expect(() => store.get("character", "notes")).toThrow(/worldName/);

    const next = store.update<number[]>("global", "history", (cur) => [...(cur ?? []), 42]);
    expect(next).toEqual([42]);
    expect(store.get<number[]>("global", "history")).toEqual([42]);
  });

  it("fails loudly on corrupt JSON files", () => {
    const rootDir = makeTempRoot();
    const store = createStateStore({ rootDir });
    const filePath = store.resolvePath("global", "broken");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "{not valid json", "utf8");

    expect(() => store.get("global", "broken")).toThrow(/Corrupt JSON/);
  });
});
