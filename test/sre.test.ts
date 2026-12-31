import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applySreWorktreePatch,
  buildSreBrief,
  checkDaemonStaleness,
  DEFAULT_SRE_CADENCE_MS,
  getSreWorktreeStatus,
  loadClientRepros,
  parseClientReproEntry,
  resolveSreCadenceMs,
  SRE_REPROS_REL_PATH,
  syncSreWorktree,
  upsertClientRepro,
} from "../src/sdk/sre.js";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-sre-test-"));
  tempDirs.push(dir);
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git(["init"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  fs.mkdirSync(path.join(dir, "src", "sdk"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "sdk", "a.ts"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(path.join(dir, ".gitignore"), ".bot/\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "init"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("sre helpers", () => {
  it("resolves cadence and preserves explicit 0 opt-out", () => {
    expect(resolveSreCadenceMs(undefined)).toBe(DEFAULT_SRE_CADENCE_MS);
    expect(resolveSreCadenceMs("")).toBe(DEFAULT_SRE_CADENCE_MS);
    expect(resolveSreCadenceMs("0")).toBe(0);
    expect(resolveSreCadenceMs("120000")).toBe(120_000);
  });

  it("renders a brief with worktree isolation and read-only game boundary", () => {
    const brief = buildSreBrief({
      reason: "urgent",
      detail: "combat stall",
      sessionFile: "/tmp/s.jsonl",
      worktreePath: "/repo/.bot/sre-worktree",
      lastReviewedTs: 123,
      sreReasons: ["3x edge-drop"],
    });
    expect(brief).toContain("/repo/.bot/sre-worktree");
    expect(brief).toContain("NEVER run `./bot run`");
    expect(brief).toContain("./bot sre context --since 123");
    expect(brief).toContain("3x edge-drop");
  });

  it("mirrors dirty tracked and untracked files, isolates SRE edits, and applies cleanly unstaged", () => {
    const repo = makeTempRepo();
    // Simulate preexisting dirty main working tree (tracked edit + untracked file).
    fs.writeFileSync(path.join(repo, "src", "sdk", "a.ts"), "export const a = 2;\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "sdk", "b.ts"), "export const b = 10;\n", "utf8");

    const synced = syncSreWorktree(repo);
    expect(synced.copiedUntrackedCount).toBe(1);
    expect(fs.readFileSync(path.join(synced.worktreePath, "src", "sdk", "a.ts"), "utf8")).toBe(
      "export const a = 2;\n",
    );
    expect(fs.readFileSync(path.join(synced.worktreePath, "src", "sdk", "b.ts"), "utf8")).toBe(
      "export const b = 10;\n",
    );
    // Before SRE edits, worktree diff must be empty even though main repo is dirty!
    expect(getSreWorktreeStatus(repo).changedFiles).toEqual([]);

    // SRE edits `a.ts` and creates `c.ts` inside the worktree.
    fs.writeFileSync(
      path.join(synced.worktreePath, "src", "sdk", "a.ts"),
      "export const a = 3;\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(synced.worktreePath, "src", "sdk", "c.ts"),
      "export const c = 99;\n",
      "utf8",
    );
    // Main tree stays untouched while SRE works.
    expect(fs.readFileSync(path.join(repo, "src", "sdk", "a.ts"), "utf8")).toBe(
      "export const a = 2;\n",
    );

    const status = getSreWorktreeStatus(repo);
    expect(status.changedFiles).toEqual(["src/sdk/a.ts"]);
    expect(status.untrackedFiles).toEqual(["src/sdk/c.ts"]);
    expect(status.daemonRestartRequired).toBe(false);

    const applied = applySreWorktreePatch(repo);
    expect(applied.applied).toBe(true);
    expect(fs.readFileSync(path.join(repo, "src", "sdk", "a.ts"), "utf8")).toBe(
      "export const a = 3;\n",
    );
    expect(fs.readFileSync(path.join(repo, "src", "sdk", "c.ts"), "utf8")).toBe(
      "export const c = 99;\n",
    );
    // After apply, worktree baseline resets cleanly with no pending edits.
    expect(getSreWorktreeStatus(repo).changedFiles).toEqual([]);
    expect(getSreWorktreeStatus(repo).untrackedFiles).toEqual([]);
  });

  it("detects stale daemon boot times and persists client repro entries", () => {
    const repo = makeTempRepo();
    const past = Date.now() - 60_000;
    const future = Date.now() + 60_000;
    expect(checkDaemonStaleness(repo, past).stale).toBe(true);
    expect(checkDaemonStaleness(repo, future).stale).toBe(false);

    upsertClientRepro(repo, {
      id: "renald-nav",
      recordedAt: "2026-12-29T22:00:00Z",
      client: "h3d",
      summary: "node-budget-exceeded to 0xA9B40141",
      cellId: "0xA9B40141",
      status: "open",
    });
    expect(loadClientRepros(repo)).toHaveLength(1);
    upsertClientRepro(repo, {
      id: "renald-nav",
      recordedAt: "2026-12-29T22:05:00Z",
      client: "tui",
      summary: "node-budget-exceeded to 0xA9B40141",
      cellId: "0xA9B40141",
      status: "fixed",
    });
    expect(loadClientRepros(repo)[0]?.status).toBe("fixed");
    expect(loadClientRepros(repo)[0]?.client).toBe("tui");

    // Rejects invalid status/client loudly and never silently wipes a corrupt ledger.
    expect(() =>
      parseClientReproEntry({ id: "bad", summary: "bad status", status: "bogus" }),
    ).toThrow(/invalid "status"/i);
    expect(() =>
      parseClientReproEntry({ id: "bad2", summary: "bad client", client: "web" }),
    ).toThrow(/invalid "client"/i);
    fs.writeFileSync(path.join(repo, SRE_REPROS_REL_PATH), "{corrupt json", "utf8");
    expect(() => loadClientRepros(repo)).toThrow(/Corrupt client repro ledger/i);
  });
});
