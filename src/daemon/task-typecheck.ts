import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

/** Maximum number of TypeScript diagnostics formatted in one rejection error. */
const MAX_REPORTED_DIAGNOSTICS = 10;

/** Subdirectories whose `.ts` files define the shared type surface imported by tasks. */
const SHARED_TYPE_DIRS = [
  ["src", "sdk"],
  ["src", "protocol"],
  ["src", "generated"],
] as const;

/** Validation hook invoked by `TaskSupervisor` before spawning a task worker. */
export type TaskValidator = (filePath: string) => void;

/** Error thrown when a task fails pre-launch TypeScript typechecking. */
export class TaskTypecheckError extends Error {
  readonly filePath: string;
  readonly diagnostics: string[];

  constructor(filePath: string, relativePath: string, diagnostics: string[]) {
    const shown = diagnostics.slice(0, MAX_REPORTED_DIAGNOSTICS);
    const omitted = diagnostics.length - shown.length;
    const more = omitted > 0 ? `\n  ... and ${omitted} more error(s)` : "";
    super(
      `Task typecheck failed for "${relativePath}" (${diagnostics.length} error${diagnostics.length === 1 ? "" : "s"}):\n${shown.map((d) => `  ${d}`).join("\n")}${more}`,
    );
    this.name = "TaskTypecheckError";
    this.filePath = filePath;
    this.diagnostics = diagnostics;
  }
}

function statTsTree(dirPath: string): { count: number; maxMtimeMs: number; totalBytes: number } {
  let count = 0;
  let maxMtimeMs = 0;
  let totalBytes = 0;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return { count, maxMtimeMs, totalBytes };
  }

  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      const sub = statTsTree(fullPath);
      count += sub.count;
      if (sub.maxMtimeMs > maxMtimeMs) maxMtimeMs = sub.maxMtimeMs;
      totalBytes += sub.totalBytes;
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      try {
        const st = fs.statSync(fullPath);
        count++;
        if (st.mtimeMs > maxMtimeMs) maxMtimeMs = st.mtimeMs;
        totalBytes += st.size;
      } catch {
        // Ignore transient stat race.
      }
    }
  }

  return { count, maxMtimeMs, totalBytes };
}

function computeValidationFingerprint(
  rootDir: string,
  tsconfigPath: string,
  targetPath: string,
): string {
  const parts: string[] = [];

  for (const file of [tsconfigPath, targetPath]) {
    try {
      const st = fs.statSync(file);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push("missing");
    }
  }

  // Track sibling helper edits when validating tasks outside core `src/tasks`.
  const coreTasksDir = path.resolve(rootDir, "src", "tasks");
  const targetDir = path.dirname(targetPath);
  const dirsToFingerprint = [
    ...SHARED_TYPE_DIRS.map((segs) => path.join(rootDir, ...segs)),
    ...(targetDir !== coreTasksDir ? [targetDir] : []),
  ];

  for (const dir of dirsToFingerprint) {
    const summary = statTsTree(dir);
    parts.push(`${summary.count}:${summary.maxMtimeMs}:${summary.totalBytes}`);
  }

  return parts.join("|");
}

function formatDiagnostic(rootDir: string, diag: ts.Diagnostic): string {
  const message = ts.flattenDiagnosticMessageText(diag.messageText, " ");
  if (!diag.file || diag.start === undefined) {
    return `TS${diag.code}: ${message}`;
  }
  const { line, character } = diag.file.getLineAndCharacterOfPosition(diag.start);
  const rel = path.relative(rootDir, diag.file.fileName).replaceAll("\\", "/");
  return `${rel}:${line + 1}:${character + 1} TS${diag.code}: ${message}`;
}

/**
 * Create a cached TypeScript pre-flight validator for task files.
 *
 * Uses the workspace `tsconfig.json` compiler options and reuses the prior `ts.Program`
 * for fast incremental re-checks. Unchanged files return in <1ms via stat fingerprinting.
 * No-ops cleanly if the workspace has no `tsconfig.json` (e.g. isolated unit-test temp dirs).
 */
export function createTaskTypechecker(rootDir: string): TaskValidator {
  const tsconfigPath = path.join(rootDir, "tsconfig.json");
  const validatedFingerprints = new Map<string, string>();
  let cachedConfigMtimeMs = -1;
  let cachedOptions: ts.CompilerOptions | null = null;
  let previousProgram: ts.Program | undefined;

  const loadCompilerOptions = (): ts.CompilerOptions | null => {
    let st: fs.Stats;
    try {
      st = fs.statSync(tsconfigPath);
    } catch {
      return null;
    }

    if (cachedOptions && cachedConfigMtimeMs === st.mtimeMs) {
      return cachedOptions;
    }

    const readRes = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
    if (readRes.error) {
      throw new TaskTypecheckError(tsconfigPath, "tsconfig.json", [
        formatDiagnostic(rootDir, readRes.error),
      ]);
    }
    const parsed = ts.parseJsonConfigFileContent(
      readRes.config,
      ts.sys,
      rootDir,
      undefined,
      tsconfigPath,
    );
    cachedConfigMtimeMs = st.mtimeMs;
    cachedOptions = { ...parsed.options, noEmit: true };
    previousProgram = undefined;
    return cachedOptions;
  };

  return (filePath: string): void => {
    const options = loadCompilerOptions();
    if (!options) {
      return;
    }

    const resolvedTarget = path.resolve(filePath);
    const fingerprint = computeValidationFingerprint(rootDir, tsconfigPath, resolvedTarget);
    if (validatedFingerprints.get(resolvedTarget) === fingerprint) {
      return;
    }

    const host = ts.createCompilerHost(options);
    const program = ts.createProgram([resolvedTarget], options, host, previousProgram);
    const diagnostics = ts.getPreEmitDiagnostics(program).filter((d) => !d.file?.isDeclarationFile);

    if (diagnostics.length > 0) {
      const relTarget = path.relative(rootDir, resolvedTarget).replaceAll("\\", "/");
      throw new TaskTypecheckError(
        resolvedTarget,
        relTarget,
        diagnostics.map((d) => formatDiagnostic(rootDir, d)),
      );
    }

    previousProgram = program;
    validatedFingerprints.set(resolvedTarget, fingerprint);
  };
}
