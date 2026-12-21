import path from "node:path";

/**
 * Dependabot dependency and workflow file path allowlist derived from PR #42 (51b2b50).
 */
export const DEPENDABOT_ALLOWED_PATH_RE =
  /^(?:.+\/)?(?:package\.json|pnpm-lock\.yaml|package-lock\.json|yarn\.lock|uv\.lock|poetry\.lock|Cargo\.lock|go\.sum|pyproject\.toml|requirements[^/]*\.txt)$|^\.github\/workflows\/[^/]+\.ya?ml$/;

/**
 * Check whether a value is a non-null, non-array plain object.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Normalize a single manifest line by stripping markdown bullet markers and backticks.
 * @param {string} line
 * @returns {string}
 */
function normalizeManifestLine(line) {
  return String(line)
    .trim()
    .replace(/^[-*]\s*/, "")
    .replace(/`/g, "")
    .trim();
}

/**
 * Check whether a single repository-relative path is eligible for Dependabot auto-scoping.
 * @param {string} filePath
 * @returns {boolean}
 */
export function isDependabotAllowedPath(filePath) {
  if (typeof filePath !== "string" || filePath.length === 0) return false;
  if (filePath.includes("\0") || filePath.startsWith("/") || filePath.includes("\\")) return false;
  const segments = filePath.split("/");
  if (segments.includes("..") || segments.includes(".")) return false;
  if (/(^|\/)node_modules\//.test(filePath)) return false;
  return DEPENDABOT_ALLOWED_PATH_RE.test(filePath);
}

/**
 * Verify that changedFiles is non-empty and contains only Dependabot-allowed dependency or workflow files.
 * @param {string[]} changedFiles
 * @returns {boolean}
 */
export function areDependabotAllowedFiles(changedFiles) {
  return (
    Array.isArray(changedFiles) &&
    changedFiles.length > 0 &&
    changedFiles.every((filePath) => isDependabotAllowedPath(filePath))
  );
}

/**
 * Enforce that `--manifest-file` is never `.pr-scope` and is restricted strictly to
 * `dependabot[bot]` PRs touching dependency or workflow files only.
 * @param {{ manifestFilePath: string, prAuthor?: string, changedFiles?: string[] }} opts
 */
export function validateManifestFileAccess({ manifestFilePath, prAuthor = "", changedFiles = [] }) {
  const trimmedPath = String(manifestFilePath ?? "").trim();
  if (!trimmedPath) {
    throw new Error("--manifest-file path must not be empty");
  }
  if (path.basename(trimmedPath) === ".pr-scope") {
    throw new Error("Committed .pr-scope manifests are disallowed (PRS-1.1 / A11Y-9.1)");
  }
  if (prAuthor !== "dependabot[bot]") {
    throw new Error(
      `--manifest-file is restricted to dependabot[bot] (got actor: ${prAuthor || "unknown"})`
    );
  }
  if (!areDependabotAllowedFiles(changedFiles)) {
    throw new Error(
      "--manifest-file is restricted to dependency or workflow-only changes (A11Y-9.1)"
    );
  }
}

/**
 * Synthesize manifest entries for a Dependabot dependency/workflow-only PR (PR #42 / 51b2b50).
 * @param {string[]} changedFiles
 * @param {Record<string, string[]>|Map<string, string[]>} [baseDependenciesByPkg]
 * @returns {string[]}
 */
export function synthesizeDependabotManifestEntries(changedFiles, baseDependenciesByPkg = {}) {
  if (!areDependabotAllowedFiles(changedFiles)) {
    throw new Error(
      "Dependabot manifest synthesis requires non-empty dependency or workflow-only changes"
    );
  }
  const seen = new Set();
  for (const filePath of changedFiles) {
    seen.add(filePath);
  }
  const lookup =
    baseDependenciesByPkg instanceof Map
      ? (pkg) => baseDependenciesByPkg.get(pkg)
      : (pkg) =>
          baseDependenciesByPkg && Object.hasOwn(baseDependenciesByPkg, pkg)
            ? baseDependenciesByPkg[pkg]
            : undefined;
  for (const filePath of changedFiles) {
    if (!/(^|\/)package\.json$/.test(filePath)) continue;
    const deps = lookup(filePath);
    if (Array.isArray(deps)) {
      for (const dep of deps) {
        if (typeof dep === "string" && dep.trim()) seen.add(dep.trim());
      }
    }
  }
  return Array.from(seen);
}

/**
 * Parse the canonical `## Files touched` section from a PR body.
 * Halts at the next `##`..`######` subheading boundary (`\r?\n#{2,6}(?:\s|$)`).
 * Returns `null` when no `## Files touched` heading is present.
 * @param {string|null|undefined} prBody
 * @returns {string[]|null}
 */
export function parseFilesTouchedSection(prBody) {
  const lines = String(prBody || "").split(/\r?\n/);
  const headingIdx = lines.findIndex((line) => /^##[ \t]*Files[ \t]+touched[ \t]*$/i.test(line));
  if (headingIdx === -1) return null;

  const entries = [];
  for (let i = headingIdx + 1; i < lines.length; i += 1) {
    if (/^#{2,6}(?:\s|$)/.test(lines[i])) break;
    const cleaned = normalizeManifestLine(lines[i]);
    if (cleaned) entries.push(cleaned);
  }
  return entries;
}

/**
 * Resolve the PR manifest strictly from `PR_BODY` (`## Files touched`), or from `--manifest-file`
 * exclusively when the PR author is `dependabot[bot]` and all changed files are dependency/workflow-only.
 * Rejects `.pr-scope` and non-Dependabot / mixed `--manifest-file` usage unconditionally.
 * @param {{ prBody?: string, manifestFilePath?: string|null, manifestFileText?: string|null, prAuthor?: string, changedFiles?: string[] }} opts
 * @returns {string[]}
 */
export function parseManifest({
  prBody = "",
  manifestFilePath = null,
  manifestFileText = null,
  prAuthor = "",
  changedFiles = [],
} = {}) {
  if (manifestFilePath != null) {
    validateManifestFileAccess({ manifestFilePath, prAuthor, changedFiles });
  }

  const fromBody = parseFilesTouchedSection(prBody);
  if (fromBody !== null) return fromBody;

  if (manifestFilePath != null) {
    return String(manifestFileText ?? "")
      .split(/\r?\n/)
      .map((line) => normalizeManifestLine(line))
      .filter(Boolean);
  }

  return [];
}

/**
 * Structurally diff runtime `dependencies` keys between base and head `package.json` JSON contents.
 * Ignores `devDependencies`, `peerDependencies`, `optionalDependencies`, `engines`, `exports`, etc.,
 * and handles newly added or deleted `package.json` files cleanly. Fails closed on invalid JSON.
 * @param {string|null|undefined} basePkgRaw
 * @param {string|null|undefined} headPkgRaw
 * @returns {string[]}
 */
export function diffPackageDependencies(basePkgRaw, headPkgRaw) {
  if (headPkgRaw == null) return [];
  const headParsed = JSON.parse(String(headPkgRaw));
  if (!isPlainObject(headParsed)) {
    throw new Error("Head package.json must parse to a JSON object");
  }
  if (headParsed.dependencies !== undefined && headParsed.dependencies !== null && !isPlainObject(headParsed.dependencies)) {
    throw new Error("Head package.json dependencies must be a JSON object");
  }
  const headDeps = isPlainObject(headParsed.dependencies) ? headParsed.dependencies : {};

  let baseDeps = {};
  if (basePkgRaw != null) {
    const baseParsed = JSON.parse(String(basePkgRaw));
    if (!isPlainObject(baseParsed)) {
      throw new Error("Base package.json must parse to a JSON object");
    }
    if (baseParsed.dependencies !== undefined && baseParsed.dependencies !== null && !isPlainObject(baseParsed.dependencies)) {
      throw new Error("Base package.json dependencies must be a JSON object");
    }
    if (isPlainObject(baseParsed.dependencies)) {
      baseDeps = baseParsed.dependencies;
    }
  }

  return Object.keys(headDeps).filter((dep) => !Object.hasOwn(baseDeps, dep));
}

/**
 * Add an exact package token and, if version-qualified (`pkg@1.2.3`), its unversioned package name.
 * @param {Set<string>} tokens
 * @param {string} rawToken
 */
function addPackageToken(tokens, rawToken) {
  if (!rawToken) return;
  tokens.add(rawToken);
  const versionedMatch = rawToken.match(/^(@[^/\s@]+\/[^/\s@]+|[^/\s@]+)@[\^~>=<*\dx]/);
  if (versionedMatch) {
    tokens.add(versionedMatch[1]);
  }
}

/**
 * Extract exact package-name tokens from manifest lines without substring matching.
 * Preserves path/package delimiters (`/`, `.`, `@`, `-`, `_`) so file paths such as
 * `src/app.js` never satisfy `app` and `react-dom` never satisfies `react`.
 * @param {string[]} manifest
 * @returns {Set<string>}
 */
function extractDeclaredPackageTokens(manifest) {
  const tokens = new Set();
  const trimEdgePunctuation = (s) => s.replace(/^[,;:()[\]{}"'`]+|[,;:()[\]{}"'`]+$/g, "");
  for (const rawEntry of manifest || []) {
    const entry = String(rawEntry).trim();
    if (!entry) continue;
    for (const part of entry.split(/\s+/)) {
      const token = trimEdgePunctuation(part);
      if (!token) continue;
      addPackageToken(tokens, token);
      const depPrefixMatch = token.match(/^(?:dep|deps|dependency):(.+)$/i);
      if (depPrefixMatch) {
        addPackageToken(tokens, trimEdgePunctuation(depPrefixMatch[1]));
      }
    }
  }
  return tokens;
}

/**
 * Return any newly added runtime dependencies not declared by exact package-name/token match in manifest.
 * @param {string[]} addedDeps
 * @param {string[]} manifest
 * @returns {string[]}
 */
export function undeclaredDependencies(addedDeps, manifest) {
  const declaredTokens = extractDeclaredPackageTokens(manifest);
  return (addedDeps || []).filter((dep) => !declaredTokens.has(dep));
}

/**
 * Stray-file patterns that must never appear in a PR diff (A11Y-6.2 / A11Y-9.2).
 */
export const STRAY_PATTERNS = [
  /\.log$/i,
  /\.tmp$/i,
  /(^|\/)debug[^/]*$/i,
  /(^|\/)scratch[^/]*$/i,
  /\.sw[op]$/i,
  /(^|\/)\.DS_Store$/i,
  /(^|\/)node_modules\//,
];

/**
 * Filter changedFiles for any forbidden stray artifact paths.
 * @param {string[]} changedFiles
 * @returns {string[]}
 */
export function matchStrayFiles(changedFiles) {
  return (changedFiles || []).filter((file) => STRAY_PATTERNS.some((re) => re.test(file)));
}

/**
 * Return changed files not covered by an exact manifest path or directory prefix ending in '/'.
 * @param {string[]} changedFiles
 * @param {string[]} manifest
 * @returns {string[]}
 */
export function filesOutsideManifest(changedFiles, manifest) {
  const entries = (manifest || []).map((entry) => String(entry).trim()).filter(Boolean);
  const covers = (file) =>
    entries.some((entry) => {
      if (entry.endsWith("/")) {
        return entry.length > 1 && file.startsWith(entry);
      }
      return file === entry;
    });
  return (changedFiles || []).filter((file) => !covers(file));
}

/**
 * Diff-size advisory thresholds (A11Y-9.4).
 */
export const MAX_CHANGED_LINES_PER_FILE = 400;
export const MAX_CHANGED_FILES = 30;

/**
 * Escape untrusted text before emitting a GitHub Actions workflow command annotation.
 * @param {string} text
 * @returns {string}
 */
export function escapeWorkflowAnnotation(text) {
  return String(text)
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
}

/**
 * Sanitize untrusted text to a single line for markdown summary output.
 * @param {string} text
 * @returns {string}
 */
function sanitizeSingleLine(text) {
  return String(text).replace(/[\r\n]+/g, " ").trim();
}

/**
 * Compute non-blocking size advisories (> 30 changed files or > 400 changed lines/file) (A11Y-9.4).
 * @param {string[]} changedFiles
 * @param {Record<string, number>|Map<string, number>|null|undefined} perFileChangedLines
 * @returns {string[]}
 */
export function collectDiffSizeAdvisories(changedFiles = [], perFileChangedLines = {}) {
  const advisory = [];
  const uniqueFiles = new Set((changedFiles || []).map((f) => String(f)).filter(Boolean));
  if (uniqueFiles.size > MAX_CHANGED_FILES) {
    advisory.push(
      `changed files count (${uniqueFiles.size}) exceeds ${MAX_CHANGED_FILES} (A11Y-9.4)`
    );
  }

  const entries =
    perFileChangedLines instanceof Map
      ? Array.from(perFileChangedLines.entries())
      : isPlainObject(perFileChangedLines)
        ? Object.entries(perFileChangedLines)
        : [];
  for (const [file, rawCount] of entries) {
    const count = Number(rawCount);
    if (Number.isFinite(count) && count > MAX_CHANGED_LINES_PER_FILE) {
      advisory.push(
        `${sanitizeSingleLine(file)} has ${count} changed lines (exceeds ${MAX_CHANGED_LINES_PER_FILE}) (A11Y-9.4)`
      );
    }
  }
  return advisory;
}

/**
 * Deterministic diff-hygiene check identifiers reported when executed (A11Y-9.3).
 */
const DETERMINISTIC_CHECKS = [
  "stray-files",
  "scope-manifest",
  "added-dependencies",
  "diff-size",
];

/**
 * Resolve optional per-repo lint result strictly when `repoLint.ran === true` (A11Y-9.3).
 * Returns `{ reportedLint: { name: string, passed: boolean } | null, error: string | null }`.
 * @param {unknown} repoLint
 * @returns {{ reportedLint: { name: string, passed: boolean } | null, error: string | null }}
 */
function resolveRepoLint(repoLint) {
  if (repoLint == null) {
    return { reportedLint: null, error: null };
  }
  if (!isPlainObject(repoLint)) {
    return { reportedLint: null, error: "repoLint must be a plain object (A11Y-9.3)" };
  }
  if (repoLint.ran !== true) {
    return { reportedLint: null, error: null };
  }
  if (typeof repoLint.passed !== "boolean") {
    return {
      reportedLint: null,
      error: "repoLint.passed must be a boolean when repoLint.ran is true (A11Y-9.3)",
    };
  }
  const name =
    typeof repoLint.name === "string" && repoLint.name.trim()
      ? sanitizeSingleLine(repoLint.name)
      : "repo-lint";
  return {
    reportedLint: { name, passed: repoLint.passed },
    error: null,
  };
}

/**
 * Evaluate deterministic diff-hygiene guards without hardcoded lint assumptions (A11Y-9.2 / A11Y-9.3 / A11Y-9.4).
 * Reports only checks actually run; never emits hardcoded `lintPassed: true`.
 * @param {{ changedFiles?: string[], manifest?: string[], addedDeps?: string[], perFileChangedLines?: Record<string, number>|Map<string, number>, repoLint?: { ran?: boolean, passed?: boolean, name?: string }|null, stageErrors?: string[] }} input
 * @returns {{ passed: boolean, checksRun: string[], repoLint: { name: string, passed: boolean }|null, blocking: string[], advisory: string[], stageErrors: string[], summary: string }}
 */
export function evaluateDiffHygiene({
  changedFiles = [],
  manifest = [],
  addedDeps = [],
  perFileChangedLines = {},
  repoLint = null,
  stageErrors = [],
} = {}) {
  const blocking = [];
  const errors = (stageErrors || []).map((e) => String(e)).filter(Boolean);
  let checksRun = [];
  let reportedLint = null;
  let advisory = [];

  if (errors.length === 0) {
    checksRun = [...DETERMINISTIC_CHECKS];

    const stray = matchStrayFiles(changedFiles);
    if (stray.length > 0) {
      blocking.push(`stray files present: ${stray.map(sanitizeSingleLine).join(", ")} (A11Y-9.2)`);
    }

    const outside = filesOutsideManifest(changedFiles, manifest);
    if (outside.length > 0) {
      blocking.push(
        `files outside declared manifest: ${outside.map(sanitizeSingleLine).join(", ")} (A11Y-9.2 / A11Y-6.2)`
      );
    }

    const undeclared = undeclaredDependencies(addedDeps, manifest);
    if (undeclared.length > 0) {
      blocking.push(
        `undeclared new dependencies: ${undeclared.map(sanitizeSingleLine).join(", ")} (A11Y-9.2)`
      );
    }

    advisory = collectDiffSizeAdvisories(changedFiles, perFileChangedLines);

    const lintResolution = resolveRepoLint(repoLint);
    if (lintResolution.error) {
      errors.push(lintResolution.error);
    } else if (lintResolution.reportedLint) {
      reportedLint = lintResolution.reportedLint;
      checksRun.push("repo-lint");
      if (!reportedLint.passed) {
        blocking.push(`per-repo lint failed (${reportedLint.name}) (A11Y-9.3)`);
      }
    }
  }

  const passed = blocking.length === 0 && errors.length === 0;
  const lines = [`Diff-hygiene: ${passed ? "PASS" : "FAIL"} [deterministic]`];
  lines.push(
    `  Checks run: ${checksRun.length > 0 ? checksRun.join(", ") : "none (aborted due to stage errors)"}`
  );
  if (reportedLint) {
    lines.push(
      `  Repo lint (${reportedLint.name}): ${reportedLint.passed ? "PASS" : "FAIL"}`
    );
  }
  if (blocking.length > 0) {
    lines.push("  Blocking:");
    for (const reason of blocking) lines.push(`    - ${reason}`);
  }
  if (advisory.length > 0) {
    lines.push("  Advisories:");
    for (const warning of advisory) lines.push(`    - ${warning}`);
  }
  if (errors.length > 0) {
    lines.push("  Stage errors:");
    for (const reason of errors) lines.push(`    - ${sanitizeSingleLine(reason)}`);
  }
  return {
    passed,
    checksRun,
    repoLint: reportedLint,
    blocking,
    advisory,
    stageErrors: errors,
    summary: lines.join("\n"),
  };
}
