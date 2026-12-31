import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ensureServerKnowledgeFile,
  getServerKnowledgeDir,
  inspectServerKnowledge,
  resolveServerKnowledgePath,
  searchServerKnowledge,
} from "../src/sdk/server-knowledge.js";

describe("per-server Markdown knowledge store", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "holtburger-knowledge-"));
    tempDirs.push(dir);
    return dir;
  }

  it("resolves repo-local local-knowledge/, unwraps .bot/sre-worktree, and honors HOLTBURGER_KNOWLEDGE_DIR", () => {
    expect(getServerKnowledgeDir({ HOLTBURGER_KNOWLEDGE_DIR: "/custom/kb" }, "/repo")).toBe(
      path.resolve("/custom/kb"),
    );
    expect(getServerKnowledgeDir({}, "/repo")).toBe(
      path.join(path.resolve("/repo"), "local-knowledge"),
    );
    expect(getServerKnowledgeDir({}, path.join("/repo", ".bot", "sre-worktree"))).toBe(
      path.join(path.resolve("/repo"), "local-knowledge"),
    );
  });

  it("seeds canonical 5-section skeleton, inspects metadata/content, and searches with headings", () => {
    const dir = makeTempDir();
    expect(inspectServerKnowledge(null, { dir })).toBeNull();

    const missing = inspectServerKnowledge("Coldeve", { dir });
    expect(missing).toMatchObject({
      worldName: "Coldeve",
      slug: "coldeve",
      exists: false,
      sizeBytes: 0,
      headings: [],
    });

    const first = ensureServerKnowledgeFile("Coldeve", { dir });
    expect(first.created).toBe(true);
    expect(first.path).toBe(resolveServerKnowledgePath("Coldeve", { dir }));

    // Re-seeding is idempotent and does not clobber edits.
    fs.appendFileSync(
      first.path,
      "\n### Marketplace Buff Bot\n- **Buffzilla** at `0.0N, 0.0E` (`@t Buffzilla, buff`)\n",
      "utf8",
    );
    expect(ensureServerKnowledgeFile("Coldeve", { dir }).created).toBe(false);

    const summary = inspectServerKnowledge("Coldeve", { dir });
    expect(summary?.exists).toBe(true);
    expect(summary?.headings).toContain("Server Rules & Rates");
    expect(summary?.headings).toContain("Marketplace Buff Bot");
    expect(summary?.content).toBeUndefined();

    const withContent = inspectServerKnowledge("Coldeve", {
      dir,
      includeContent: true,
      maxContentBytes: 120,
    });
    expect(withContent?.truncated).toBe(true);
    expect(withContent?.content?.length).toBeGreaterThan(0);

    // Cutting right through a multi-byte UTF-8 em-dash (`—`) must never emit U+FFFD.
    const midCharCut = inspectServerKnowledge("Coldeve", {
      dir,
      includeContent: true,
      maxContentBytes: 11,
    });
    expect(midCharCut?.truncated).toBe(true);
    expect(midCharCut?.content).not.toContain("\uFFFD");

    const hits = searchServerKnowledge("Coldeve", "buffzilla", { dir });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.heading).toBe("Marketplace Buff Bot");
    expect(hits[0]?.line).toContain("Buffzilla");
  });
});
