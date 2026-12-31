import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SessionDigest } from "./audit-session.js";
import { parseCadenceEnvMs } from "./strategy.js";

/** Fixed gitignored repo-local ledger for typed Critic findings routed to Strategist & SRE. */
export const CRITIC_FINDINGS_REL_PATH = path.join(".bot", "critic-findings.json");
/** Default active-play Critic check-in cadence when env var is unset (15 min). */
export const DEFAULT_CRITIC_CADENCE_MS = 15 * 60_000;
/** Hard maximum new findings accepted per Critic pass to enforce ruthless prioritization. */
export const MAX_FINDINGS_PER_CRITIC_RUN = 2;
/** Cooldown (ms) suppressing re-filing of a dismissed `dedupeKey` unless severity escalates (24h). */
export const CRITIC_DISMISSED_COOLDOWN_MS = 24 * 60 * 60_000;
/** Retention window (ms) for resolved findings before pruning (7 days). */
export const CRITIC_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** Maximum total findings retained in `.bot/critic-findings.json`. */
export const CRITIC_MAX_LEDGER_ENTRIES = 50;
/** Minimum session events required in a cadence window before waking Critic (prevents idle spam). */
export const CRITIC_MIN_ACTIVITY_EVENTS = 15;

export const CRITIC_TRIGGER_REASONS = ["cadence", "death", "manual"] as const;
export type CriticTriggerReason = (typeof CRITIC_TRIGGER_REASONS)[number];

export function isCriticTriggerReason(value: string): value is CriticTriggerReason {
  return (CRITIC_TRIGGER_REASONS as readonly string[]).includes(value);
}

/** Parse `HOLTBURGER_CRITIC_CADENCE_MS`, preserving explicit `0` as opt-out. */
export function resolveCriticCadenceMs(raw: string | undefined): number {
  return parseCadenceEnvMs(raw, DEFAULT_CRITIC_CADENCE_MS);
}

export type CriticFindingOwner = "strategist" | "sre";
export type CriticFindingSeverity = "high" | "medium";
export type CriticFindingStatus = "open" | "addressed" | "dismissed";
export type CriticResolverRole = "strategist" | "sre" | "owner";

/** Input payload submitted by the Critic via `./bot critic record '<JSON>'`. */
export interface CriticFindingInput {
  owner: CriticFindingOwner;
  severity: CriticFindingSeverity;
  dedupeKey: string;
  evidenceTs: number;
  symptom: string;
  hypothesis: string;
}

/** Durable typed finding persisted in `.bot/critic-findings.json` and consumed by Strategist/SRE. */
export interface CriticFinding extends CriticFindingInput {
  id: string;
  createdAt: number;
  characterKey: string | null;
  status: CriticFindingStatus;
  resolvedAt?: number;
  resolvedBy?: CriticResolverRole;
  resolutionNote?: string;
}

export interface SkippedCriticFinding {
  dedupeKey: string;
  owner: CriticFindingOwner;
  reason: "already-open" | "dismissed-cooldown" | "already-addressed" | "duplicate-in-batch";
}

export interface RecordCriticFindingsResult {
  recorded: CriticFinding[];
  skipped: SkippedCriticFinding[];
  openCount: number;
}

export interface DismissedKeySummary {
  dedupeKey: string;
  owner: CriticFindingOwner;
  severity: CriticFindingSeverity;
  resolutionNote: string | null;
}

export interface CriticBriefInput {
  reason: CriticTriggerReason;
  detail?: string | null;
  sessionFile: string | null;
  sinceTs: number;
  openFindingCount?: number;
}

/** Normalize a Critic dedupe key to lowercase kebab-case (max 64 chars). */
export function normalizeCriticDedupeKey(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function expectNonEmptyTrimmed(raw: unknown, field: string, maxLen: number): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error(`Critic finding requires non-empty string "${field}".`);
  }
  const clean = raw.replace(/\s+/g, " ").trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

/** Validate and normalize one raw finding input object. */
export function parseCriticFindingInput(raw: unknown): CriticFindingInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Critic finding must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.owner !== "strategist" && obj.owner !== "sre") {
    throw new Error(
      `Invalid finding owner "${String(obj.owner)}". Expected "strategist" or "sre".`,
    );
  }
  if (obj.severity !== "high" && obj.severity !== "medium") {
    throw new Error(
      `Invalid finding severity "${String(obj.severity)}". Expected "high" or "medium".`,
    );
  }
  const rawKey = typeof obj.dedupeKey === "string" ? obj.dedupeKey : "";
  const dedupeKey = normalizeCriticDedupeKey(rawKey);
  if (!dedupeKey) {
    throw new Error('Critic finding requires a non-empty alphanumeric "dedupeKey".');
  }
  if (
    typeof obj.evidenceTs !== "number" ||
    !Number.isFinite(obj.evidenceTs) ||
    obj.evidenceTs <= 0
  ) {
    throw new Error('Critic finding requires a positive numeric "evidenceTs" epoch timestamp.');
  }
  const symptom = expectNonEmptyTrimmed(obj.symptom, "symptom", 240);
  const hypothesis = expectNonEmptyTrimmed(obj.hypothesis, "hypothesis", 320);

  return {
    owner: obj.owner,
    severity: obj.severity,
    dedupeKey,
    evidenceTs: Math.round(obj.evidenceTs),
    symptom,
    hypothesis,
  };
}

export function getCriticFindingsPath(rootDir: string): string {
  return path.join(rootDir, CRITIC_FINDINGS_REL_PATH);
}

/** Load persisted Critic findings defensively (empty array if missing or malformed). */
export function loadCriticFindings(rootDir: string): CriticFinding[] {
  const filePath = getCriticFindingsPath(rootDir);
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const rawList = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === "object" &&
          Array.isArray((parsed as { findings?: unknown }).findings)
        ? (parsed as { findings: unknown[] }).findings
        : [];
    return rawList.filter((item): item is CriticFinding => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return false;
      const f = item as Partial<CriticFinding>;
      return (
        typeof f.id === "string" &&
        (f.owner === "strategist" || f.owner === "sre") &&
        (f.severity === "high" || f.severity === "medium") &&
        typeof f.dedupeKey === "string" &&
        typeof f.evidenceTs === "number" &&
        typeof f.symptom === "string" &&
        typeof f.hypothesis === "string" &&
        (f.status === "open" || f.status === "addressed" || f.status === "dismissed")
      );
    });
  } catch {
    return [];
  }
}

function saveCriticFindings(rootDir: string, findings: CriticFinding[]): void {
  const filePath = getCriticFindingsPath(rootDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify({ version: 1, findings }, null, 2)}\n`, "utf8");
}

function matchesFindingScope(
  existing: CriticFinding,
  owner: CriticFindingOwner,
  dedupeKey: string,
  characterKey: string | null,
): boolean {
  if (existing.owner !== owner || existing.dedupeKey !== dedupeKey) return false;
  if (owner === "sre") return true;
  if (!existing.characterKey || !characterKey) return true;
  return existing.characterKey === characterKey;
}

/**
 * Validate, deduplicate, prune, and persist up to `MAX_FINDINGS_PER_CRITIC_RUN` findings from a
 * Critic pass. Suppresses already-open keys, recently dismissed keys (unless escalated to `high`),
 * and keys already addressed after `evidenceTs`.
 */
export function recordCriticFindings(
  rootDir: string,
  rawPayload: unknown,
  options?: { characterKey?: string | null; now?: number },
): RecordCriticFindingsResult {
  const rawList = Array.isArray(rawPayload)
    ? rawPayload
    : rawPayload &&
        typeof rawPayload === "object" &&
        Array.isArray((rawPayload as { findings?: unknown }).findings)
      ? (rawPayload as { findings: unknown[] }).findings
      : [rawPayload];

  if (rawList.length > MAX_FINDINGS_PER_CRITIC_RUN) {
    throw new Error(
      `Critic may record at most ${MAX_FINDINGS_PER_CRITIC_RUN} findings per run (received ${rawList.length}). Prioritize only the highest-impact issues.`,
    );
  }

  const parsedInputs = rawList.map(parseCriticFindingInput);
  const now = options?.now ?? Date.now();
  const characterKey = options?.characterKey ?? null;

  // Prune stale resolved findings while always preserving open findings.
  const ledger = loadCriticFindings(rootDir).filter(
    (f) => f.status === "open" || now - (f.resolvedAt ?? f.createdAt) <= CRITIC_RETENTION_MS,
  );

  const recorded: CriticFinding[] = [];
  const skipped: SkippedCriticFinding[] = [];
  const batchSeen = new Set<string>();

  for (const input of parsedInputs) {
    const batchKey = `${input.owner}:${input.dedupeKey}`;
    if (batchSeen.has(batchKey)) {
      skipped.push({
        dedupeKey: input.dedupeKey,
        owner: input.owner,
        reason: "duplicate-in-batch",
      });
      continue;
    }
    batchSeen.add(batchKey);

    const related = ledger.filter((f) =>
      matchesFindingScope(f, input.owner, input.dedupeKey, characterKey),
    );
    if (related.some((f) => f.status === "open")) {
      skipped.push({ dedupeKey: input.dedupeKey, owner: input.owner, reason: "already-open" });
      continue;
    }
    const recentlyDismissed = related.find(
      (f) =>
        f.status === "dismissed" &&
        now - (f.resolvedAt ?? f.createdAt) <= CRITIC_DISMISSED_COOLDOWN_MS &&
        !(input.severity === "high" && f.severity === "medium"),
    );
    if (recentlyDismissed) {
      skipped.push({
        dedupeKey: input.dedupeKey,
        owner: input.owner,
        reason: "dismissed-cooldown",
      });
      continue;
    }
    const alreadyAddressed = related.find(
      (f) => f.status === "addressed" && (f.resolvedAt ?? f.createdAt) >= input.evidenceTs,
    );
    if (alreadyAddressed) {
      skipped.push({
        dedupeKey: input.dedupeKey,
        owner: input.owner,
        reason: "already-addressed",
      });
      continue;
    }

    const finding: CriticFinding = {
      id: `cf-${crypto.randomBytes(3).toString("hex")}`,
      createdAt: now,
      characterKey: input.owner === "strategist" ? characterKey : null,
      status: "open",
      ...input,
    };
    ledger.push(finding);
    recorded.push(finding);
  }

  // Cap ledger length by keeping all open findings plus the most recent resolved findings.
  const open = ledger.filter((f) => f.status === "open");
  const resolved = ledger
    .filter((f) => f.status !== "open")
    .sort((a, b) => (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt));
  const capped = [
    ...open,
    ...resolved.slice(0, Math.max(0, CRITIC_MAX_LEDGER_ENTRIES - open.length)),
  ].sort((a, b) => a.createdAt - b.createdAt);

  saveCriticFindings(rootDir, capped);
  return {
    recorded,
    skipped,
    openCount: open.length,
  };
}

/** Mark an open Critic finding as `addressed` or `dismissed` by Strategist, SRE, or Owner. */
export function resolveCriticFinding(
  rootDir: string,
  id: string,
  resolution: {
    status: "addressed" | "dismissed";
    by: CriticResolverRole;
    note?: string;
    now?: number;
  },
): CriticFinding {
  const trimmedId = id.trim();
  const ledger = loadCriticFindings(rootDir);
  const target = ledger.find((f) => f.id === trimmedId);
  if (!target) {
    throw new Error(`Critic finding "${trimmedId}" not found.`);
  }
  target.status = resolution.status;
  target.resolvedAt = resolution.now ?? Date.now();
  target.resolvedBy = resolution.by;
  const note = resolution.note?.trim();
  if (note) {
    target.resolutionNote = note;
  }
  saveCriticFindings(rootDir, ledger);
  return target;
}

/** Filter open findings routed to `owner` (scoped to `characterKey` for Strategist). */
export function filterOpenFindingsForOwner(
  findings: readonly CriticFinding[],
  owner: CriticFindingOwner,
  characterKey?: string | null,
): CriticFinding[] {
  return findings.filter((f) => {
    if (f.status !== "open" || f.owner !== owner) return false;
    if (owner === "sre") return true;
    if (!f.characterKey || !characterKey) return true;
    return f.characterKey === characterKey;
  });
}

/** Summarize recently dismissed dedupe keys so future Critic passes respect prior dismissals. */
export function getRecentDismissedKeys(
  findings: readonly CriticFinding[],
  now = Date.now(),
): DismissedKeySummary[] {
  return findings
    .filter(
      (f) =>
        f.status === "dismissed" &&
        now - (f.resolvedAt ?? f.createdAt) <= CRITIC_DISMISSED_COOLDOWN_MS,
    )
    .map((f) => ({
      dedupeKey: f.dedupeKey,
      owner: f.owner,
      severity: f.severity,
      resolutionNote: f.resolutionNote ?? null,
    }));
}

/**
 * Activity gate preventing idle town stretches from wasting Critic tokens: require meaningful
 * session activity (or deaths/anomalies) since the last Critic pass.
 */
export function shouldRunCriticCheckin(
  digest: Pick<SessionDigest, "window" | "gameplay" | "anomalies">,
): boolean {
  if (digest.gameplay.deaths > 0) return true;
  if (digest.window.eventCount < CRITIC_MIN_ACTIVITY_EVENTS) return false;
  return (
    digest.gameplay.kills > 0 ||
    digest.gameplay.overwhelmedAborts > 0 ||
    digest.gameplay.travelMs > 0 ||
    Object.keys(digest.anomalies.counts).length > 0
  );
}

/** Render a self-contained prompt for the ephemeral read-only Session Critic subagent. */
export function buildCriticBrief(input: CriticBriefInput): string {
  const lines: string[] = [
    "You are the ephemeral read-only Session Critic subagent for holtburger-agent.",
    "STRICT BOUNDARY: Read-only toward the live game AND the codebase. NEVER run `./bot run`, `./bot cmd`, `./bot stop`, `./bot pause`, `./bot resume`, `./bot server-cmd`, or `./bot say`, and NEVER edit repo files.",
    "Allowed writes: ONLY `./bot critic record '<JSON>'` (0 to 2 typed findings).",
    "",
    `Trigger: ${input.reason}${input.detail ? ` — ${input.detail}` : ""}`,
    `Session JSONL: ${input.sessionFile ?? "(none open yet)"} (review events with ts >= ${input.sinceTs})`,
  ];
  if (typeof input.openFindingCount === "number" && input.openFindingCount > 0) {
    lines.push(`Currently open findings in ledger: ${input.openFindingCount} (do not duplicate).`);
  }
  lines.push(
    "",
    "Required steps:",
    "1. Read `CRITIC.md` for your exact rubric and severity bar.",
    `2. Run \`./bot critic context${input.sinceTs > 0 ? ` --since ${input.sinceTs}` : ""}\` to inspect the unfiltered chronological \`timeline\`, \`loadoutDigest\`, \`progressionDigest\`, \`sessionDigest\`, \`activeGoal\`, \`openFindings\`, and \`recentDismissedKeys\`.`,
    "3. Pretend you are a sharp tech lead watching this gameplay stream. Ask: what were the 1–2 most wasteful, broken, or blind-spot patterns in this window (known or completely novel)?",
    '4. Record ONLY genuinely high-signal findings (0 is fine on clean play; HARD MAX 2) via `./bot critic record \'<JSON>\'`, citing exact `@<ts>` timestamps from `timeline` as `evidenceTs` and routing each strictly to `owner: "strategist"` (gameplay/build/gear/route) or `owner: "sre"` (harness/task/API/guardrail).',
    "5. Respect `recentDismissedKeys` unless severity escalated or new contradicting evidence appeared.",
    "6. Return a crisp 3-line summary of what you recorded (or why play was clean).",
  );
  return lines.join("\n");
}
