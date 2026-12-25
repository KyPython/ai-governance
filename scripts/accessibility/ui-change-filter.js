/**
 * Accessibility enforcement — UI-change path filter (Task 31, A11Y-7.3/A11Y-7.4).
 *
 * A PR is UI-changing when it modifies any file matching the confirmed
 * front-end source globs (U-2, confirmed by Ky 2026-12-24) or a configured
 * serving path. Any `.a11y-exempt.yml` change or `ui: true -> false`
 * downgrade always requires owner proof regardless of filter outcome.
 *
 * Pure ESM, zero external dependencies (Node built-ins only).
 */

import { pathToFileURL } from "node:url";

const CONFIRMED_FRONTEND_EXTENSIONS = Object.freeze([
  "html",
  "htm",
  "css",
  "js",
  "mjs",
  "cjs",
  "jsx",
  "ts",
  "tsx",
  "vue",
  "svelte",
]);

/** Confirmed U-2 default, expressed as glob patterns. */
export const DEFAULT_FRONTEND_GLOBS = Object.freeze(
  CONFIRMED_FRONTEND_EXTENSIONS.map((ext) => `**/*.${ext}`),
);

/**
 * Normalize a repo-relative path for matching (POSIX separators, no leading ./).
 * @param {unknown} raw
 * @returns {string|null}
 */
export function normalizePath(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  return trimmed.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/{2,}/g, "/");
}

/**
 * Convert a small glob subset (`**\/`, `*`, `?`, character classes are NOT
 * supported) to a RegExp matched against the full normalized path.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches zero or more directories; trailing `**` matches all.
        if (glob[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      out += "[^/]";
      i += 1;
    } else {
      out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  // `s` (dotAll): `**` must also span newlines, which are valid in repo paths.
  return new RegExp(`^${out}$`, "is");
}

/**
 * Decide whether a PR touches UI paths.
 * @param {string[]} changedFiles repo-relative paths (any order, dupes ok)
 * @param {{ globs?: string[], servingPaths?: string[] }} [options]
 *   globs: front-end patterns (default: confirmed U-2 set, case-insensitive).
 *   servingPaths: explicit repo-relative directory prefixes (or exact files)
 *     declared as serving UI, e.g. from future `.a11y.yml` serving config.
 *     `.a11y.yml` `urls[]` entries are absolute URLs, not repo paths, so they
 *     contribute no prefixes today.
 * @returns {{ uiChanging: boolean, matched: string[] }}
 */
export function filterChangedFiles(changedFiles, options = {}) {
  const globs = Array.isArray(options.globs) ? options.globs : DEFAULT_FRONTEND_GLOBS;
  const servingPaths = Array.isArray(options.servingPaths) ? options.servingPaths : [];
  const patterns = globs.filter((g) => typeof g === "string" && g !== "").map(globToRegExp);
  const prefixes = servingPaths
    .map(normalizePath)
    .filter((p) => p !== null)
    .map((p) => p.toLowerCase())
    .map((p) => (p.endsWith("/") ? p : `${p}/`));

  const matched = [];
  const seen = new Set();
  for (const raw of Array.isArray(changedFiles) ? changedFiles : []) {
    const file = normalizePath(raw);
    if (file === null || seen.has(file)) continue;
    seen.add(file);
    const lower = file.toLowerCase();
    const hit =
      patterns.some((re) => re.test(file)) ||
      prefixes.some((prefix) => lower === prefix.slice(0, -1) || lower.startsWith(prefix));
    if (hit) matched.push(file);
  }
  return { uiChanging: matched.length > 0, matched };
}

/**
 * Minimal CLI: --files <csv> [--serving <csv>] [--globs <csv>] prints JSON.
 * @param {string[]} argv
 * @returns {number} process exit code
 */
export function runCli(argv = process.argv.slice(2)) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) throw new Error(`Unexpected positional argument: ${token}`);
    const eq = token.indexOf("=");
    if (eq !== -1) {
      opts[token.slice(2, eq)] = token.slice(eq + 1);
    } else {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${token}`);
      opts[token.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  const split = (v) =>
    typeof v === "string" && v !== "" ? v.split(",").map((s) => s.trim()) : undefined;
  const result = filterChangedFiles(split(opts.files) ?? [], {
    globs: split(opts.globs),
    servingPaths: split(opts.serving),
  });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}

const invokedAsCli =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsCli) {
  try {
    process.exitCode = runCli();
  } catch (err) {
    process.stderr.write(`ui-change-filter: ${err.message}\n`);
    process.exitCode = 2;
  }
}
