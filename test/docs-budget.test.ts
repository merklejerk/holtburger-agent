import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

/** Hard byte budgets preventing silent harness truncation of always-loaded and charter docs. */
const DOC_BYTE_BUDGETS: ReadonlyArray<{ relPath: string; maxBytes: number }> = [
  { relPath: "AGENTS.md", maxBytes: 20_000 },
  { relPath: "GAME_KNOWLEDGE.md", maxBytes: 6_144 },
  { relPath: "STRATEGIST.md", maxBytes: 8_192 },
  { relPath: "SRE.md", maxBytes: 6_144 },
  { relPath: "CRITIC.md", maxBytes: 4_096 },
];

const LOCAL_MD_LINK_RE = /\[[^\]]+\]\(([^)#:\s][^)#]*)\)/g;

describe("guide byte budgets & link integrity", () => {
  it("keeps every operating manual strictly under its truncation byte ceiling", () => {
    for (const { relPath, maxBytes } of DOC_BYTE_BUDGETS) {
      const fullPath = path.join(REPO_ROOT, relPath);
      expect(fs.existsSync(fullPath), `Missing expected doc: ${relPath}`).toBe(true);
      const sizeBytes = fs.statSync(fullPath).size;
      expect(
        sizeBytes,
        `${relPath} is ${sizeBytes} bytes, exceeding hard budget of ${maxBytes} bytes`,
      ).toBeLessThanOrEqual(maxBytes);
    }
  });

  it("ensures all relative markdown links in AGENTS.md and GAME_KNOWLEDGE.md resolve on disk", () => {
    for (const relPath of ["AGENTS.md", "GAME_KNOWLEDGE.md"]) {
      const fullPath = path.join(REPO_ROOT, relPath);
      const raw = fs.readFileSync(fullPath, "utf8");
      // Strip fenced code blocks and inline code spans so examples like `[Label](0xXXXXXXXX)` are ignored.
      const content = raw.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
      for (const match of content.matchAll(LOCAL_MD_LINK_RE)) {
        const target = match[1]?.trim();
        if (!target || target.startsWith("http") || target.includes("*")) continue;
        const resolved = path.resolve(path.dirname(fullPath), target);
        expect(
          fs.existsSync(resolved),
          `Broken link "${target}" in ${relPath} (resolved to ${resolved})`,
        ).toBe(true);
      }
    }
  });

  it("forbids raw client-name sniffing outside src/sdk/client-profile.ts", () => {
    const srcRoot = path.join(REPO_ROOT, "src");
    const allowedRel = path.join("src", "sdk", "client-profile.ts");
    const clientNamePattern = /["']holtburger-(?:cli|3d)["']/;
    const violations: string[] = [];

    const visit = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name === "generated") continue;
          visit(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        const rel = path.relative(REPO_ROOT, full);
        if (rel === allowedRel) continue;
        const content = fs.readFileSync(full, "utf8");
        if (clientNamePattern.test(content)) {
          violations.push(rel);
        }
      }
    };

    visit(srcRoot);
    expect(
      violations,
      `Branch on ClientProfile capabilities instead of sniffing client names in: ${violations.join(", ")}`,
    ).toEqual([]);
  });
});
