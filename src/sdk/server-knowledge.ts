import fs from "node:fs";
import path from "node:path";
import { atomicWriteText, resolvePrimaryRepoRoot, slugifySegment } from "./state.js";

/** Default maximum content bytes embedded directly into `strategist-context` digests. */
export const MAX_SERVER_KNOWLEDGE_DIGEST_BYTES = 12_288;

export interface ServerKnowledgeOptions {
  /** Override the base `local-knowledge/` directory (defaults to `getServerKnowledgeDir()`). */
  dir?: string;
  /** Override the repo root used to locate `local-knowledge/`. */
  repoRoot?: string;
  /** Environment variables consulted for `HOLTBURGER_KNOWLEDGE_DIR`. */
  env?: NodeJS.ProcessEnv;
}

export interface InspectServerKnowledgeOptions extends ServerKnowledgeOptions {
  /** Include bounded Markdown file content in the returned summary (used by Strategist). */
  includeContent?: boolean;
  /** Maximum UTF-8 bytes returned when `includeContent` is true. */
  maxContentBytes?: number;
}

/** Lightweight metadata + optional content summary for one server's Markdown knowledge file. */
export interface ServerKnowledgeSummary {
  worldName: string;
  slug: string;
  path: string;
  exists: boolean;
  sizeBytes: number;
  headings: string[];
  content?: string;
  truncated?: boolean;
}

/** One line match returned by `searchServerKnowledge`. */
export interface ServerKnowledgeSearchHit {
  lineNumber: number;
  heading: string | null;
  line: string;
}

/**
 * Resolve the gitignored repo-local directory for per-server Markdown knowledge files
 * (`local-knowledge/`). Honors `HOLTBURGER_KNOWLEDGE_DIR` when set.
 */
export function getServerKnowledgeDir(
  env: NodeJS.ProcessEnv = process.env,
  repoRoot?: string,
): string {
  const override = env.HOLTBURGER_KNOWLEDGE_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(resolvePrimaryRepoRoot(repoRoot), "local-knowledge");
}

function resolveKnowledgeRoot(options: ServerKnowledgeOptions = {}): string {
  if (options.dir) {
    return path.resolve(options.dir);
  }
  return getServerKnowledgeDir(options.env, options.repoRoot);
}

/** Resolve the per-server Markdown path `local-knowledge/<world-slug>.md`. */
export function resolveServerKnowledgePath(
  worldName: string,
  options: ServerKnowledgeOptions = {},
): string {
  const slug = slugifySegment(worldName);
  if (!slug) {
    throw new Error(`Invalid worldName "${worldName}" for server knowledge file.`);
  }
  return path.join(resolveKnowledgeRoot(options), `${slug}.md`);
}

/** Render the canonical 5-section starter template for a newly encountered server. */
export function renderServerKnowledgeTemplate(worldName: string): string {
  const cleanName = worldName.trim() || "Unknown Server";
  return [
    `# ${cleanName} — Server Knowledge`,
    "",
    "Untracked server-specific intel shared across all characters on this server (Vanilla EoR facts belong in checked-in `GAME_KNOWLEDGE.md` / `knowledge/*.md`).",
    "",
    "## Server Rules & Rates",
    "",
    "- *(XP/luminance rates, solo vs. public shard, macro/client rules, custom caps)*",
    "",
    "## Buff, Portal & Tinker Bots",
    "",
    "- *(Bot names, locations/coords, tell/chat commands, coverage notes)*",
    "",
    "## Hubs & Custom Vendors",
    "",
    "- *(Marketplace/hub layouts, notable vendors, buy/sell multipliers, useful item sources)*",
    "",
    "## Custom Quests & Zones",
    "",
    "- *(Custom quests, modified timers/prereqs, high-EV hunting zones)*",
    "",
    "## Server Quirks",
    "",
    "- *(Custom `@`/`/` commands, non-retail mechanics, known server bugs)*",
    "",
  ].join("\n");
}

/** Truncate a UTF-8 string to at most `maxBytes` without splitting a multi-byte character. */
function truncateUtf8Bytes(raw: string, maxBytes: number): string {
  const buf = Buffer.from(raw, "utf8");
  if (buf.length <= maxBytes) return raw;
  let end = Math.max(0, maxBytes);
  // Step back past any trailing UTF-8 continuation bytes (`10xxxxxx`) and leading incomplete sequence.
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString("utf8");
}

/** Create `local-knowledge/<world-slug>.md` with the canonical skeleton if it does not exist yet. */
export function ensureServerKnowledgeFile(
  worldName: string,
  options: ServerKnowledgeOptions = {},
): { path: string; created: boolean } {
  const filePath = resolveServerKnowledgePath(worldName, options);
  if (fs.existsSync(filePath)) {
    return { path: filePath, created: false };
  }
  atomicWriteText(filePath, renderServerKnowledgeTemplate(worldName));
  return { path: filePath, created: true };
}

/** Extract level-2/3 Markdown headings for compact context summaries. */
export function extractMarkdownHeadings(content: string): string[] {
  const headings: string[] = [];
  for (const line of content.split(/\r?\n/)) {
    const match = /^#{2,3}\s+(.+?)\s*$/.exec(line);
    if (match?.[1]) {
      headings.push(match[1]);
    }
  }
  return headings;
}

/** Inspect a server's Markdown knowledge file without throwing if it does not exist yet. */
export function inspectServerKnowledge(
  worldName: string | null | undefined,
  options: InspectServerKnowledgeOptions = {},
): ServerKnowledgeSummary | null {
  const trimmed = worldName?.trim() ?? "";
  const slug = slugifySegment(trimmed);
  if (!slug) {
    return null;
  }
  const filePath = path.join(resolveKnowledgeRoot(options), `${slug}.md`);
  if (!fs.existsSync(filePath)) {
    return {
      worldName: trimmed,
      slug,
      path: filePath,
      exists: false,
      sizeBytes: 0,
      headings: [],
    };
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const sizeBytes = Buffer.byteLength(raw, "utf8");
  const headings = extractMarkdownHeadings(raw);
  if (!options.includeContent) {
    return {
      worldName: trimmed,
      slug,
      path: filePath,
      exists: true,
      sizeBytes,
      headings,
    };
  }
  const maxBytes = options.maxContentBytes ?? MAX_SERVER_KNOWLEDGE_DIGEST_BYTES;
  let content = raw;
  let truncated = false;
  if (sizeBytes > maxBytes) {
    content = truncateUtf8Bytes(raw, maxBytes);
    truncated = true;
  }
  return {
    worldName: trimmed,
    slug,
    path: filePath,
    exists: true,
    sizeBytes,
    headings,
    content,
    truncated,
  };
}

/** Case-insensitive line search over `local-knowledge/<world-slug>.md`, annotated with section heading. */
export function searchServerKnowledge(
  worldName: string,
  query: string,
  options: ServerKnowledgeOptions = {},
): ServerKnowledgeSearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [];
  }
  const filePath = resolveServerKnowledgePath(worldName, options);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const hits: ServerKnowledgeSearchHit[] = [];
  let currentHeading: string | null = null;
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const headingMatch = /^#{1,3}\s+(.+?)\s*$/.exec(line);
    if (headingMatch?.[1]) {
      currentHeading = headingMatch[1];
    }
    if (line.toLowerCase().includes(needle)) {
      hits.push({
        lineNumber: i + 1,
        heading: currentHeading,
        line,
      });
    }
  }
  return hits;
}
