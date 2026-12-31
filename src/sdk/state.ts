import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LiveApiClient } from "./client.js";

/** Isolation scope for persistent agent and task state. */
export type StateScope = "global" | "world" | "character";

/** Active world/character identity used to partition persistent state on disk. */
export interface StateIdentity {
  worldName?: string | null;
  characterName?: string | null;
  characterGuid?: number | null;
}

/** Scoped, namespaced JSON document store for durable agent memory and SDK state. */
export interface StateStore {
  readonly rootDir: string;
  readonly identity: StateIdentity;
  /** Return `true` when `identity` contains the fields required to address `scope`. */
  hasScope(scope: StateScope): boolean;
  /** Resolve the underlying JSON file path for `(scope, namespace)`. */
  resolvePath(scope: StateScope, namespace: string): string;
  /** Read a JSON document, returning `null` if it does not exist yet. */
  get<T = unknown>(scope: StateScope, namespace: string): T | null;
  /** Atomically persist a JSON document under `(scope, namespace)`. */
  set<T>(scope: StateScope, namespace: string, value: T): void;
  /** Read, transform, and atomically persist a JSON document. */
  update<T>(scope: StateScope, namespace: string, updater: (current: T | null) => T): T;
  /** Delete a namespace document, returning `true` if a file was removed. */
  delete(scope: StateScope, namespace: string): boolean;
  /** List sorted namespace names currently stored in `scope`. */
  list(scope: StateScope): string[];
}

export interface CreateStateStoreOptions {
  /** Override the base state directory (defaults to `getDefaultStateDir()`). */
  rootDir?: string;
  /** Active world/character identity for `"world"` and `"character"` scopes. */
  identity?: StateIdentity;
}

const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Resolve the primary `holtburger-agent` repository root, unwrapping the detached
 * `.bot/sre-worktree` checkout when invoked from inside an SRE worktree.
 */
export function resolvePrimaryRepoRoot(startDir?: string): string {
  const base = startDir
    ? path.resolve(startDir)
    : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  if (path.basename(base) === "sre-worktree" && path.basename(path.dirname(base)) === ".bot") {
    return path.resolve(base, "..", "..");
  }
  return base;
}

/**
 * Resolve the durable repo-local state directory for `holtburger-agent` (`local-state/`).
 * Honors `HOLTBURGER_STATE_DIR` when set; keeps state gitignored and outside ephemeral `.bot/`.
 */
export function getDefaultStateDir(
  env: NodeJS.ProcessEnv = process.env,
  repoRoot?: string,
): string {
  const override = env.HOLTBURGER_STATE_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(resolvePrimaryRepoRoot(repoRoot), "local-state");
}

/** Validate and normalize a namespace identifier (prevents path traversal). */
export function assertValidNamespace(namespace: string): string {
  const normalized = namespace.trim().toLowerCase();
  if (!NAMESPACE_PATTERN.test(normalized) || normalized.includes("..")) {
    throw new Error(
      `Invalid state namespace "${namespace}". Use 1-64 lowercase letters, digits, ".", "_", or "-".`,
    );
  }
  return normalized;
}

/** Validate an optional JSON string-array field, returning trimmed non-empty entries (`[]` when absent). */
export function parseTrimmedStringArray(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw new Error(`Expected "${field}" to be an array of strings.`);
  }
  return value.map((v) => v.trim()).filter((v) => v.length > 0);
}

/** Normalize a world or character name into a safe lowercase kebab-case path segment. */
export function slugifySegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

function resolveScopeDir(rootDir: string, scope: StateScope, identity: StateIdentity): string {
  if (scope === "global") {
    return path.join(rootDir, "global");
  }

  const worldSlug = identity.worldName ? slugifySegment(identity.worldName) : "";
  if (!worldSlug) {
    throw new Error(
      `Cannot access "${scope}" state without worldName in identity (attach to an in-world client first).`,
    );
  }
  if (scope === "world") {
    return path.join(rootDir, "worlds", worldSlug);
  }

  const charSlug = identity.characterName ? slugifySegment(identity.characterName) : "";
  const guidHex =
    identity.characterGuid !== undefined && identity.characterGuid !== null
      ? (identity.characterGuid >>> 0).toString(16).padStart(8, "0")
      : "";
  const charDir =
    charSlug && guidHex ? `${charSlug}-${guidHex}` : charSlug || (guidHex ? `char-${guidHex}` : "");

  if (!charDir) {
    throw new Error(
      'Cannot access "character" state without characterName or characterGuid in identity.',
    );
  }
  return path.join(rootDir, "characters", worldSlug, charDir);
}

/** Atomically write UTF-8 text via a sibling temp file + rename (creating parent dirs as needed). */
export function atomicWriteText(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure when write/rename itself threw.
    }
    throw err;
  }
}

function atomicWriteJson(filePath: string, value: unknown): void {
  atomicWriteText(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/** Extract `StateIdentity` fields from a `/v1/info` payload (or return `{}` when unavailable). */
export function stateIdentityFromInfo(
  info:
    | {
        worldName?: string | null;
        characterName?: string | null;
        characterGuid?: number | null;
      }
    | null
    | undefined,
): StateIdentity {
  if (!info) return {};
  return {
    worldName: info.worldName ?? null,
    characterName: info.characterName ?? null,
    characterGuid: info.characterGuid ?? null,
  };
}

/** Query Holtburger `/v1/info` to populate `StateIdentity` for the attached session. */
export async function resolveStateIdentity(
  client: Pick<LiveApiClient, "getInfo">,
  signal?: AbortSignal,
): Promise<StateIdentity> {
  return stateIdentityFromInfo(await client.getInfo(signal));
}

/** Create a disk-backed, atomic JSON `StateStore` partitioned by `global` / `world` / `character`. */
export function createStateStore(options: CreateStateStoreOptions = {}): StateStore {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : getDefaultStateDir();
  const identity: StateIdentity = {
    worldName: options.identity?.worldName ?? null,
    characterName: options.identity?.characterName ?? null,
    characterGuid: options.identity?.characterGuid ?? null,
  };

  const hasScope = (scope: StateScope): boolean => {
    if (scope === "global") return true;
    const hasWorld = Boolean(identity.worldName && slugifySegment(identity.worldName));
    if (scope === "world") return hasWorld;
    const hasChar =
      Boolean(identity.characterName && slugifySegment(identity.characterName)) ||
      (identity.characterGuid !== undefined && identity.characterGuid !== null);
    return hasWorld && hasChar;
  };

  const resolvePath = (scope: StateScope, namespace: string): string => {
    const validNs = assertValidNamespace(namespace);
    return path.join(resolveScopeDir(rootDir, scope, identity), `${validNs}.json`);
  };

  const get = <T = unknown>(scope: StateScope, namespace: string): T | null => {
    const filePath = resolvePath(scope, namespace);
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const raw = fs.readFileSync(filePath, "utf8");
    try {
      return JSON.parse(raw) as T;
    } catch (err) {
      throw new Error(
        `Corrupt JSON in state file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const set = <T>(scope: StateScope, namespace: string, value: T): void => {
    const filePath = resolvePath(scope, namespace);
    atomicWriteJson(filePath, value);
  };

  const update = <T>(
    scope: StateScope,
    namespace: string,
    updater: (current: T | null) => T,
  ): T => {
    const current = get<T>(scope, namespace);
    const next = updater(current);
    set(scope, namespace, next);
    return next;
  };

  const del = (scope: StateScope, namespace: string): boolean => {
    const filePath = resolvePath(scope, namespace);
    try {
      fs.unlinkSync(filePath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw err;
    }
  };

  const list = (scope: StateScope): string[] => {
    const dir = resolveScopeDir(rootDir, scope, identity);
    if (!fs.existsSync(dir)) {
      return [];
    }
    return fs
      .readdirSync(dir)
      .filter((entry) => entry.endsWith(".json"))
      .map((entry) => entry.slice(0, -".json".length))
      .sort();
  };

  return {
    rootDir,
    identity,
    hasScope,
    resolvePath,
    get,
    set,
    update,
    delete: del,
    list,
  };
}
