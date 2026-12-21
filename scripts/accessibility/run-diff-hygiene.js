#!/usr/bin/env node

import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  areDependabotAllowedFiles,
  diffPackageDependencies,
  escapeWorkflowAnnotation,
  evaluateDiffHygiene,
  parseManifest as parseManifestPure,
  synthesizeDependabotManifestEntries,
  validateManifestFileAccess,
} from "./diff-hygiene.js";

/**
 * Validate a git ref or SHA before passing it to `git` to prevent flag injection.
 * @param {string} ref
 * @param {string} label
 * @returns {string}
 */
function validateGitRef(ref, label) {
  const value = typeof ref === "string" ? ref.trim() : "";
  if (!value) {
    throw new Error(`${label} git ref is required (fail-closed)`);
  }
  if (value.startsWith("-") || /[\s\x00-\x1f]/.test(value)) {
    throw new Error(`Invalid ${label} git ref: ${value}`);
  }
  return value;
}

/**
 * Execute `git` with an explicit argument array without shell interpolation or silent error swallowing.
 * @param {string[]} args
 * @param {{ cwd?: string }} [opts]
 * @returns {string}
 */
function gitExec(args, { cwd = process.cwd() } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr).trim() : "";
    const detail = stderr || (err instanceof Error ? err.message : String(err));
    throw new Error(`git ${args[0]} failed: ${detail}`);
  }
}

/**
 * Compute `git merge-base <baseRef> <headSha>` without any `HEAD~1 HEAD` or silent fallback.
 * @param {string} baseRef
 * @param {string} headSha
 * @param {{ cwd?: string }} [opts]
 * @returns {string}
 */
export function gitMergeBase(baseRef, headSha, opts = {}) {
  const base = validateGitRef(baseRef, "base");
  const head = validateGitRef(headSha, "head");
  const out = gitExec(["merge-base", base, head], opts).trim();
  if (!out) {
    throw new Error(`git merge-base returned empty output for ${base} and ${head}`);
  }
  return out;
}

/**
 * Return changed file paths between `mergeBase` and `headSha` using NUL-delimited git output.
 * @param {string} mergeBase
 * @param {string} headSha
 * @param {{ cwd?: string }} [opts]
 * @returns {string[]}
 */
export function changedFilesFromGit(mergeBase, headSha, opts = {}) {
  const base = validateGitRef(mergeBase, "merge-base");
  const head = validateGitRef(headSha, "head");
  const raw = gitExec(
    ["-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=ACDMR", "-z", `${base}..${head}`],
    opts
  );
  return raw.split("\0").filter(Boolean);
}

/**
 * Check whether a file path exists in the git tree at `rev` and return its raw content if present.
 * Fails closed if `rev` itself is invalid.
 * @param {string} rev
 * @param {string} filePath
 * @param {{ cwd?: string }} [opts]
 * @returns {string|null}
 */
function gitShowIfPresent(rev, filePath, opts = {}) {
  const listed = gitExec(
    ["-c", "core.quotePath=false", "ls-tree", "-z", "--name-only", rev, "--", filePath],
    opts
  )
    .replace(/\0/g, "")
    .trim();
  if (!listed) return null;
  return gitExec(["show", `${rev}:${filePath}`], opts);
}

/**
 * Detect newly added runtime `dependencies` across all changed `package.json` files
 * using structural `JSON.parse` comparison between `mergeBase` and `headSha`.
 * @param {string} mergeBase
 * @param {string} headSha
 * @param {{ cwd?: string }} [opts]
 * @returns {string[]}
 */
export function addedDependencies(mergeBase, headSha, opts = {}) {
  const base = validateGitRef(mergeBase, "merge-base");
  const head = validateGitRef(headSha, "head");
  const changedPkgs = gitExec(
    ["-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=ACMR", "-z", `${base}..${head}`],
    opts
  )
    .split("\0")
    .filter((f) => Boolean(f) && /(?:^|\/)package\.json$/.test(f));

  const added = new Set();
  for (const pkgPath of changedPkgs) {
    const baseRaw = gitShowIfPresent(base, pkgPath, opts);
    const headRaw = gitShowIfPresent(head, pkgPath, opts);
    for (const dep of diffPackageDependencies(baseRaw, headRaw)) {
      added.add(dep);
    }
  }
  return Array.from(added);
}

/**
 * Compute changed line counts (added + deleted) per file between `mergeBase` and `headSha`.
 * @param {string} mergeBase
 * @param {string} headSha
 * @param {string[]} files
 * @param {{ cwd?: string }} [opts]
 * @returns {Record<string, number>}
 */
export function perFileLines(mergeBase, headSha, files, opts = {}) {
  const base = validateGitRef(mergeBase, "merge-base");
  const head = validateGitRef(headSha, "head");
  const raw = gitExec(
    ["-c", "core.quotePath=false", "diff", "--numstat", "-z", `${base}..${head}`],
    opts
  );

  const counts = new Map();
  const parts = raw.split("\0");
  let idx = 0;
  while (idx < parts.length) {
    const rec = parts[idx];
    if (!rec) {
      idx += 1;
      continue;
    }
    const m = rec.match(/^(\d+|-)\t(\d+|-)\t(.*)$/);
    if (!m) {
      idx += 1;
      continue;
    }
    const add = m[1] === "-" ? 0 : Number(m[1]);
    const del = m[2] === "-" ? 0 : Number(m[2]);
    let filePath = m[3];
    if (filePath === "") {
      filePath = parts[idx + 2] || "";
      idx += 3;
    } else {
      idx += 1;
    }
    if (filePath) counts.set(filePath, add + del);
  }

  const out = {};
  for (const file of files || []) {
    Object.defineProperty(out, file, {
      value: counts.get(file) ?? 0,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Synthesize manifest entries for a Dependabot dependency/workflow-only PR using base-commit `package.json`.
 * @param {{ changedFiles: string[], mergeBase: string, cwd?: string }} opts
 * @returns {string[]}
 */
export function synthesizeDependabotManifest({ changedFiles, mergeBase, cwd = process.cwd() }) {
  if (!areDependabotAllowedFiles(changedFiles)) {
    throw new Error(
      "Dependabot manifest synthesis requires non-empty dependency or workflow-only changes"
    );
  }
  const base = validateGitRef(mergeBase, "merge-base");
  const baseDeps = new Map();
  for (const filePath of changedFiles) {
    if (!/(^|\/)package\.json$/.test(filePath)) continue;
    const raw = gitShowIfPresent(base, filePath, { cwd });
    if (raw == null) continue;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof parsed.dependencies === "object" &&
      parsed.dependencies !== null &&
      !Array.isArray(parsed.dependencies)
    ) {
      baseDeps.set(filePath, Object.keys(parsed.dependencies));
    }
  }
  return synthesizeDependabotManifestEntries(changedFiles, baseDeps);
}

/**
 * Resolve the PR file manifest from PR body or restricted Dependabot fallback file.
 * @param {{ prBody?: string, manifestFile?: string|null, prAuthor?: string, changedFiles?: string[] }} opts
 * @returns {string[]}
 */
export function parseManifest({ prBody = "", manifestFile = null, prAuthor = "", changedFiles = [] } = {}) {
  let manifestFileText = null;
  if (manifestFile != null) {
    validateManifestFileAccess({ manifestFilePath: manifestFile, prAuthor, changedFiles });
    manifestFileText = fs.readFileSync(manifestFile, "utf8");
  }
  return parseManifestPure({
    prBody,
    manifestFilePath: manifestFile,
    manifestFileText,
    prAuthor,
    changedFiles,
  });
}

/**
 * Parse CLI arguments strictly (`--key value` and `--key=value`).
 * @param {string[]} argv
 * @returns {Record<string, string>}
 */
export function parseCliArgs(argv) {
  const parsed = Object.create(null);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const eq = token.indexOf("=");
    if (eq !== -1) {
      const key = token.slice(2, eq);
      if (!key) {
        throw new Error(`Invalid empty CLI flag key in ${token}`);
      }
      parsed[key] = token.slice(eq + 1);
      continue;
    }
    const key = token.slice(2);
    if (!key) {
      throw new Error(`Invalid empty CLI flag key in ${token}`);
    }
    if (i + 1 >= argv.length) {
      throw new Error(`Missing value for --${key}`);
    }
    parsed[key] = argv[i + 1];
    i += 1;
  }
  return parsed;
}

/**
 * Parse optional per-repo lint flags (`--lint-status pass|fail` and `--lint-name <tool>`).
 * Returns `null` when no per-repo lint check ran (A11Y-9.3).
 * @param {Record<string, string>} args
 * @returns {{ ran: true, passed: boolean, name: string } | null}
 */
function parseRepoLintArgs(args) {
  if (!Object.hasOwn(args, "lint-status")) {
    return null;
  }
  const rawStatus = String(args["lint-status"]).trim().toLowerCase();
  if (rawStatus !== "pass" && rawStatus !== "fail") {
    throw new Error(`Invalid --lint-status "${args["lint-status"]}" (expected "pass" or "fail")`);
  }
  const name =
    Object.hasOwn(args, "lint-name") && String(args["lint-name"]).trim()
      ? String(args["lint-name"]).trim()
      : "repo-lint";
  return {
    ran: true,
    passed: rawStatus === "pass",
    name,
  };
}

/**
 * Execute the full diff-hygiene gate workflow and return structured result + exit code.
 * Fails closed on missing refs, git merge-base failure, invalid package.json, or unauthorized manifest-file.
 * @param {object} opts
 * @returns {{ exitCode: number, result: ReturnType<typeof evaluateDiffHygiene> }}
 */
export function runDiffHygiene({
  base = "",
  head = "",
  changed,
  manifestFile = null,
  prBody = "",
  prAuthor = "",
  repoLint = null,
  cwd = process.cwd(),
} = {}) {
  let changedFiles = Array.isArray(changed) ? changed : [];
  try {
    const mergeBase = gitMergeBase(base, head, { cwd });
    changedFiles = Array.isArray(changed) ? changed : changedFilesFromGit(mergeBase, head, { cwd });
    const manifest = parseManifest({ prBody, manifestFile, prAuthor, changedFiles });
    const addedDeps = addedDependencies(mergeBase, head, { cwd });
    const perFileChangedLines = perFileLines(mergeBase, head, changedFiles, { cwd });
    const result = evaluateDiffHygiene({
      changedFiles,
      manifest,
      addedDeps,
      perFileChangedLines,
      repoLint,
    });
    return { exitCode: result.passed ? 0 : 1, result };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const result = evaluateDiffHygiene({
      changedFiles,
      manifest: [],
      stageErrors: [message],
    });
    return { exitCode: 1, result };
  }
}

/**
 * CLI entrypoint for CI execution.
 */
export function main(argv = process.argv.slice(2)) {
  let args;
  let repoLint = null;
  try {
    args = parseCliArgs(argv);
    repoLint = parseRepoLintArgs(args);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const result = evaluateDiffHygiene({ stageErrors: [message] });
    process.stdout.write(`${result.summary}\n`);
    process.exit(1);
  }

  const changed =
    Object.hasOwn(args, "changed")
      ? args.changed
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

  const { exitCode, result } = runDiffHygiene({
    base: args.base || "",
    head: args.head || "",
    changed,
    manifestFile: Object.hasOwn(args, "manifest-file") ? args["manifest-file"] : null,
    prBody: process.env.PR_BODY || "",
    prAuthor: Object.hasOwn(args, "pr-author") ? args["pr-author"] : process.env.PR_AUTHOR || "",
    repoLint,
    cwd: Object.hasOwn(args, "cwd") ? args.cwd : process.cwd(),
  });

  process.stdout.write(`${result.summary}\n`);
  for (const advisory of result.advisory) {
    process.stdout.write(`::warning::${escapeWorkflowAnnotation(advisory)}\n`);
  }
  const summaryPath = Object.hasOwn(args, "github-summary")
    ? args["github-summary"]
    : process.env.GITHUB_STEP_SUMMARY || null;
  if (summaryPath) {
    try {
      fs.appendFileSync(summaryPath, `${result.summary}\n`, "utf8");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`::warning::Failed to append GITHUB_STEP_SUMMARY: ${escapeWorkflowAnnotation(msg)}\n`);
    }
  }
  process.exit(exitCode);
}

const isMainModule = (() => {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
})();

if (isMainModule) {
  main();
}
