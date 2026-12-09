import { describe, expect, it } from "vitest";
import { parseFlags } from "../src/cli/index.js";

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
