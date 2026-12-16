/**
 * Accessibility enforcement — U-2 UI-change path filter (`Task 31`).
 *
 * Pure ESM, zero external dependencies (Node 22 built-ins only).
 * Implements A11Y-7.3 and A11Y-7.4 path classification by reusing
 * `detectWebServingDrift` from `./classify.js` alongside route-path,
 * front-end entry/style/asset, and safe custom glob matching.
 */

import path from "node:path";

import { detectWebServingDrift } from "./classify.js";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const NON_UI_DIR_RE = /(^|\/)(?:specs|\.kiro\/specs|docs?|tests?|__tests__|\.github)\//i;
const NON_UI_DOC_EXT_RE = /\.(?:md|markdown|rst|txt|adoc)$/i;
const README_BASENAME_RE = /^readme(?:$|\.)/i;
const GOVERNANCE_CONFIG_FILES = new Set([".a11y.yml", ".a11y-exempt.yml"]);

const EXTRA_STYLE_EXT_RE = /\.(?:module\.(?:css|scss|sass|less|styl)|styl)$/i;
const FRONTEND_ENTRY_RE =
  /^src\/(?:App|main)\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|css|scss|sass|less|styl)$/i;
const INDEX_JSX_TSX_RE = /(^|\/)index\.[jt]sx$/i;

const UI_DIR_CODE_STYLE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|html?|xhtml|vue|svelte|astro|ejs|hbs|handlebars|pug|njk|liquid|erb|mdx|css|scss|sass|less|styl)$/i;
const UI_ASSET_EXT_RE =
  /\.(?:svg|woff2?|ttf|eot|otf|png|jpe?g|webp|avif|gif|ico|wasm)$/i;
const FRONTEND_SOURCE_DIR_RE =
  /^(?:src\/routes|src\/styles|src\/assets|src\/theme|styles|theme)\//i;
const UI_ASSET_CONTAINER_DIR_RE =
  /^(?:src|public|static|web|frontend|client|pages|app|routes|views|templates|components|styles|assets|themes?|fonts|images|img|icons|ui)\//i;

const URL_ROUTE_PREFIXES = Object.freeze([
  "",
  "public/",
  "static/",
  "pages/",
  "app/",
  "src/pages/",
  "src/app/",
  "src/routes/",
  "routes/",
  "views/",
  "src/views/",
  "frontend/",
  "web/",
  "client/",
]);

/**
 * Check whether `value` is a plain object (`Object.prototype` or `null` prototype).
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Verify an object carries no prototype-pollution own properties.
 * @param {Record<string, unknown>} obj
 * @param {string} label
 */
function assertNoForbiddenKeys(obj, label) {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new TypeError(`${label} contains forbidden key '${key}'`);
    }
  }
}

/**
 * Build a fail-closed filter evaluation outcome.
 * @param {string} error
 * @param {string} reasonCode
 */
function buildFailClosedResult(error, reasonCode) {
  return {
    ok: false,
    unknown: true,
    uiChanged: true,
    matchedFiles: [],
    matchesByReason: {
      webServing: [],
      urlRoutePaths: [],
      configuredGlobs: [],
    },
    reasons: [reasonCode],
    error,
  };
}

/**
 * Normalize and validate a repository-relative changed file path.
 * @param {unknown} rawPath
 * @returns {string}
 */
function normalizeChangedFilePath(rawPath) {
  if (typeof rawPath !== "string") {
    throw new TypeError("changedFiles entries must all be strings");
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw new TypeError("changedFiles entry contains forbidden control characters");
  }
  const trimmed = rawPath.trim();
  if (trimmed === "") {
    throw new TypeError("changedFiles entries must be non-empty strings");
  }
  const normalized = trimmed.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    normalized === "" ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    throw new TypeError(`changedFiles entry '${rawPath}' must be repository-relative`);
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new TypeError(`changedFiles entry '${rawPath}' contains unsafe path segments`);
  }
  return normalized;
}

/**
 * Check whether a normalized repository path is unconditionally excluded as non-UI
 * (docs, specs, GitHub workflows, tests outside UI dirs, READMEs, or `.a11y*.yml`).
 * @param {string} relPath
 * @returns {boolean}
 */
function isNonUiExcludedPath(relPath) {
  if (GOVERNANCE_CONFIG_FILES.has(relPath)) {
    return true;
  }
  if (NON_UI_DIR_RE.test(relPath)) {
    return true;
  }
  if (NON_UI_DOC_EXT_RE.test(relPath)) {
    return true;
  }
  const baseName = path.posix.basename(relPath);
  return README_BASENAME_RE.test(baseName);
}

/**
 * Check whether a non-excluded repository path matches extended front-end source,
 * entry, style, or UI asset patterns beyond `detectWebServingDrift`.
 * @param {string} relPath
 * @returns {boolean}
 */
function matchesExtendedWebServingPath(relPath) {
  if (EXTRA_STYLE_EXT_RE.test(relPath)) {
    return true;
  }
  if (FRONTEND_ENTRY_RE.test(relPath) || INDEX_JSX_TSX_RE.test(relPath)) {
    return true;
  }
  if (
    FRONTEND_SOURCE_DIR_RE.test(relPath) &&
    (UI_DIR_CODE_STYLE_EXT_RE.test(relPath) || UI_ASSET_EXT_RE.test(relPath))
  ) {
    return true;
  }
  if (UI_ASSET_CONTAINER_DIR_RE.test(relPath) && UI_ASSET_EXT_RE.test(relPath)) {
    return true;
  }
  return false;
}

/**
 * Normalize a declared URL or root-relative route into a stripped route path (empty string for `/`),
 * rejecting malformed URLs, non-HTTP schemes, embedded credentials, and path traversal.
 * @param {unknown} rawUrl
 * @returns {string[]}
 */
function normalizeRoutePathsFromUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    throw new TypeError("Declared URL entries must be strings");
  }
  if (CONTROL_CHAR_RE.test(rawUrl) || /\s/.test(rawUrl)) {
    throw new TypeError(`Declared URL '${rawUrl}' contains whitespace or control characters`);
  }
  const trimmed = rawUrl.trim();
  if (trimmed === "" || trimmed.includes("\\") || trimmed.startsWith("//")) {
    throw new TypeError(`Invalid declared URL '${rawUrl}'`);
  }

  let parsed;
  if (trimmed.startsWith("/")) {
    const rawPathOnly = trimmed.split(/[?#]/)[0];
    if (/(?:^|\/)\.\.(?:\/|$)/.test(rawPathOnly)) {
      throw new TypeError(`Declared URL '${rawUrl}' contains forbidden '..' traversal`);
    }
    try {
      parsed = new URL(trimmed, "http://127.0.0.1");
    } catch {
      throw new TypeError(`Malformed declared route URL '${rawUrl}'`);
    }
  } else {
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new TypeError(`Malformed declared URL '${rawUrl}'`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new TypeError(`Disallowed protocol '${parsed.protocol}' in declared URL '${rawUrl}'`);
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new TypeError(`Embedded credentials are not allowed in declared URL '${rawUrl}'`);
    }
    const rawWithoutScheme = trimmed.slice(`${parsed.protocol}//`.length);
    const slashIdx = rawWithoutScheme.indexOf("/");
    if (slashIdx !== -1) {
      const rawPathOnly = rawWithoutScheme.slice(slashIdx).split(/[?#]/)[0];
      if (/(?:^|\/)\.\.(?:\/|$)/.test(rawPathOnly)) {
        throw new TypeError(`Declared URL '${rawUrl}' contains forbidden '..' traversal`);
      }
    }
  }

  const out = [];
  const collectNormalized = (rawRoute) => {
    let decoded;
    try {
      decoded = decodeURIComponent(rawRoute);
    } catch {
      throw new TypeError(`Declared URL '${rawUrl}' contains malformed percent-encoding`);
    }
    if (CONTROL_CHAR_RE.test(decoded) || decoded.includes("\\")) {
      throw new TypeError(`Declared URL '${rawUrl}' contains unsafe decoded characters`);
    }
    const segments = decoded.split("/").filter((s) => s.length > 0);
    if (segments.some((s) => s === "." || s === "..")) {
      throw new TypeError(`Declared URL '${rawUrl}' contains unsafe path segment`);
    }
    const stripped = segments.join("/");
    if (stripped.length > 0) {
      out.push(stripped.toLowerCase());
    }
  };

  collectNormalized(parsed.pathname);
  if (out.length === 0 && parsed.hash.startsWith("#/")) {
    const hashPath = parsed.hash.slice(1).split("?")[0];
    collectNormalized(hashPath);
  }
  return out;
}

/**
 * Resolve normalized non-root route paths from explicit `urls` or `config.urls`.
 * @param {unknown} urls
 * @param {unknown} config
 * @returns {string[]}
 */
function resolveDeclaredRoutePaths(urls, config) {
  let rawUrls = null;
  if (urls !== null && urls !== undefined) {
    if (!Array.isArray(urls)) {
      throw new TypeError("urls must be an array when provided");
    }
    rawUrls = urls;
  } else if (config !== null && config !== undefined) {
    const cfgObj = isPlainObject(config.config) ? config.config : config;
    const cfgUrls = Object.hasOwn(cfgObj, "urls") ? cfgObj.urls : undefined;
    if (cfgUrls !== null && cfgUrls !== undefined) {
      if (!Array.isArray(cfgUrls)) {
        throw new TypeError("config.urls must be an array when provided");
      }
      rawUrls = cfgUrls;
    }
  }

  if (!rawUrls) {
    return [];
  }

  const seen = new Set();
  const routes = [];
  for (const item of rawUrls) {
    for (const route of normalizeRoutePathsFromUrl(item)) {
      if (!seen.has(route)) {
        seen.add(route);
        routes.push(route);
      }
    }
  }
  return routes;
}

/**
 * Check whether a non-excluded repository path corresponds to a declared URL route
 * directory or route file stem with web code/markup/style/asset extension.
 * @param {string} relPath
 * @param {string[]} routePaths
 * @returns {boolean}
 */
function matchesDeclaredUrlRoute(relPath, routePaths) {
  if (routePaths.length === 0) {
    return false;
  }
  if (!UI_DIR_CODE_STYLE_EXT_RE.test(relPath) && !UI_ASSET_EXT_RE.test(relPath)) {
    return false;
  }
  const lower = relPath.toLowerCase();
  for (const route of routePaths) {
    for (const prefix of URL_ROUTE_PREFIXES) {
      const dirPrefix = `${prefix}${route}/`;
      if (lower.startsWith(dirPrefix)) {
        return true;
      }
      const stemPrefix = `${prefix}${route}.`;
      if (lower.startsWith(stemPrefix) && !lower.slice(stemPrefix.length).includes("/")) {
        return true;
      }
    }
  }
  return false;
}

const MAX_GLOB_LENGTH = 256;
const MAX_DOUBLE_STAR_SEGMENTS = 2;
const MAX_STARS_PER_SEGMENT = 2;
const MAX_BRACE_ALTERNATIVES = 16;
const BRACE_TOKEN_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Escape RegExp special characters in a literal glob text fragment.
 * @param {string} literal
 * @returns {string}
 */
function escapeRegExpLiteral(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Compile a single non-`**` glob path segment into a linear-time RegExp fragment.
 * Allows `*`, `?`, and at most one flat literal `{a,b}` brace group while rejecting
 * nested braces, numeric range quantifiers (`{1,5}`), and unbounded wildcards.
 *
 * @param {string} segment
 * @returns {string}
 */
function compileGlobSegment(segment) {
  if (segment.includes("**")) {
    throw new SyntaxError(`Glob segment '${segment}' cannot embed '**' inside a partial segment`);
  }
  if (segment === "*") {
    return "[^/]+";
  }

  let starCount = 0;
  let braceCount = 0;
  let pattern = "";

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "*") {
      starCount += 1;
      if (starCount > MAX_STARS_PER_SEGMENT) {
        throw new SyntaxError(
          `Glob segment '${segment}' exceeds maximum ${MAX_STARS_PER_SEGMENT} '*' wildcards`,
        );
      }
      pattern += "[^/]*";
      continue;
    }
    if (ch === "?") {
      pattern += "[^/]";
      continue;
    }
    if (ch === "}") {
      throw new SyntaxError(`Unmatched '}' in glob segment '${segment}'`);
    }
    if (ch === "{") {
      braceCount += 1;
      if (braceCount > 1) {
        throw new SyntaxError(`Glob segment '${segment}' allows at most one brace group`);
      }
      if (i > 0 && (segment[i - 1] === "*" || segment[i - 1] === "?" || segment[i - 1] === "+")) {
        throw new SyntaxError(`Glob brace group cannot follow wildcard/quantifier in '${segment}'`);
      }
      const closeIdx = segment.indexOf("}", i + 1);
      if (closeIdx === -1) {
        throw new SyntaxError(`Unclosed '{' in glob segment '${segment}'`);
      }
      const inner = segment.slice(i + 1, closeIdx);
      if (inner.includes("{")) {
        throw new SyntaxError(`Nested braces are forbidden in glob segment '${segment}'`);
      }
      const alts = inner.split(",");
      if (alts.length < 2 || alts.length > MAX_BRACE_ALTERNATIVES) {
        throw new SyntaxError(
          `Glob brace group '{${inner}}' must list between 2 and ${MAX_BRACE_ALTERNATIVES} literal alternatives`,
        );
      }
      if (alts.every((alt) => /^\d*$/.test(alt))) {
        throw new SyntaxError(`Numeric brace quantifier '{${inner}}' is forbidden in globs`);
      }
      for (const alt of alts) {
        if (!BRACE_TOKEN_RE.test(alt)) {
          throw new SyntaxError(`Invalid brace alternative '${alt}' in glob segment '${segment}'`);
        }
      }
      pattern += `(?:${alts.map(escapeRegExpLiteral).join("|")})`;
      i = closeIdx;
      continue;
    }
    pattern += escapeRegExpLiteral(ch);
  }

  return pattern;
}

/**
 * Validate and compile a repository-relative glob pattern into a ReDoS-safe anchored RegExp.
 * Rejects nested quantifiers, NUL/control characters, backslash/parent-dir traversal,
 * absolute paths, and malformed brackets/braces fail-closed.
 *
 * @param {unknown} rawGlob
 * @returns {RegExp}
 */
export function compileGlobToRegExp(rawGlob) {
  if (typeof rawGlob !== "string") {
    throw new TypeError("UI glob pattern must be a string");
  }
  if (CONTROL_CHAR_RE.test(rawGlob)) {
    throw new SyntaxError("UI glob pattern contains forbidden control or NUL characters");
  }
  const trimmed = rawGlob.trim();
  if (trimmed === "") {
    throw new SyntaxError("UI glob pattern must be a non-empty string");
  }
  if (trimmed.length > MAX_GLOB_LENGTH) {
    throw new SyntaxError(`UI glob pattern exceeds maximum length (${MAX_GLOB_LENGTH})`);
  }
  if (trimmed.includes("\\")) {
    throw new SyntaxError(`Backslashes are forbidden in UI glob pattern '${rawGlob}'`);
  }
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed)) {
    throw new SyntaxError(`Absolute path is forbidden in UI glob pattern '${rawGlob}'`);
  }
  if (/[()[\]|]/.test(trimmed)) {
    throw new SyntaxError(`Regex grouping/character-class syntax is forbidden in UI glob '${rawGlob}'`);
  }
  if (/[*?+}]\+/.test(trimmed)) {
    throw new SyntaxError(`Nested quantifiers are forbidden in UI glob pattern '${rawGlob}'`);
  }
  if (trimmed.includes("***")) {
    throw new SyntaxError(`Triple wildcard '***' is forbidden in UI glob pattern '${rawGlob}'`);
  }

  const normalized = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
  if (normalized === "" || normalized.endsWith("/")) {
    throw new SyntaxError(`Invalid UI glob pattern '${rawGlob}'`);
  }

  const segments = normalized.split("/");
  let doubleStarCount = 0;
  let prevSegment = null;
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw new SyntaxError(`Unsafe or empty segment '${seg}' in UI glob pattern '${rawGlob}'`);
    }
    if (seg === "**") {
      doubleStarCount += 1;
      if (prevSegment === "**") {
        throw new SyntaxError(`Consecutive '**/**' segments are forbidden in UI glob '${rawGlob}'`);
      }
      if (doubleStarCount > MAX_DOUBLE_STAR_SEGMENTS) {
        throw new SyntaxError(
          `UI glob '${rawGlob}' exceeds maximum ${MAX_DOUBLE_STAR_SEGMENTS} '**' segments`,
        );
      }
    }
    prevSegment = seg;
  }

  if (segments.length === 1 && segments[0] === "**") {
    return /^.+$/;
  }

  let regexBody = "";
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    if (seg === "**") {
      if (i === 0) {
        regexBody += "(?:[^/]+/)*";
      } else if (i === segments.length - 1) {
        regexBody += "/.+";
      } else {
        regexBody += "/(?:[^/]+/)*";
      }
      continue;
    }

    const compiledSeg = compileGlobSegment(seg);
    if (i === 0 || segments[i - 1] === "**") {
      regexBody += compiledSeg;
    } else {
      regexBody += `/${compiledSeg}`;
    }
  }

  return new RegExp(`^${regexBody}$`);
}

/**
 * Resolve and compile custom `uiPaths` and `extraGlobs` from options and optional config.
 * @param {Record<string, unknown>} options
 * @param {Record<string, unknown> | null} config
 * @returns {RegExp[]}
 */
function compileConfiguredGlobs(options, config) {
  const sources = [
    { key: "uiPaths", value: options.uiPaths },
    { key: "extraGlobs", value: options.extraGlobs },
  ];

  if (config !== null && config !== undefined) {
    const cfgObj = isPlainObject(config.config) ? config.config : config;
    for (const [optName, cfgKeys] of [
      ["config.uiPaths", ["uiPaths", "ui_paths"]],
      ["config.extraGlobs", ["extraGlobs", "extra_globs"]],
    ]) {
      for (const k of cfgKeys) {
        if (Object.hasOwn(cfgObj, k) && cfgObj[k] !== undefined && cfgObj[k] !== null) {
          sources.push({ key: optName, value: cfgObj[k] });
        }
      }
    }
  }

  const compiled = [];
  for (const src of sources) {
    if (src.value === undefined || src.value === null) {
      continue;
    }
    if (!Array.isArray(src.value)) {
      throw new TypeError(`${src.key} must be an array of glob strings`);
    }
    for (const glob of src.value) {
      compiled.push(compileGlobToRegExp(glob));
    }
  }
  return compiled;
}

/**
 * Evaluate whether a set of changed repository files affects served UI (`A11Y-7.3`, `A11Y-7.4`).
 * Fails closed (`ok: false`, `unknown: true`, `uiChanged: true`) on malformed inputs.
 *
 * @param {{
 *   changedFiles?: string[],
 *   config?: Record<string, unknown> | null,
 *   urls?: string[] | null,
 *   uiPaths?: string[] | null,
 *   extraGlobs?: string[] | null
 * }} [options]
 */
export function evaluateUiChangeFilter(options = {}) {
  if (!isPlainObject(options)) {
    return buildFailClosedResult("UI-change filter options must be a plain object", "invalid-filter-options");
  }
  try {
    assertNoForbiddenKeys(options, "options");
  } catch (err) {
    return buildFailClosedResult(err instanceof Error ? err.message : String(err), "invalid-filter-options");
  }

  const { changedFiles, config = null, urls = null } = options;
  if (config !== null && config !== undefined) {
    if (!isPlainObject(config)) {
      return buildFailClosedResult("config must be a plain object or null", "invalid-filter-options");
    }
    try {
      assertNoForbiddenKeys(config, "config");
      if (isPlainObject(config.config)) {
        assertNoForbiddenKeys(config.config, "config.config");
      }
    } catch (err) {
      return buildFailClosedResult(err instanceof Error ? err.message : String(err), "invalid-filter-options");
    }
  }

  if (!Array.isArray(changedFiles)) {
    return buildFailClosedResult(
      "changedFiles must be an array of repository-relative file strings",
      "invalid-changed-files",
    );
  }

  const normalizedFiles = [];
  const seenFiles = new Set();
  for (const rawFile of changedFiles) {
    let norm;
    try {
      norm = normalizeChangedFilePath(rawFile);
    } catch (err) {
      return buildFailClosedResult(
        err instanceof Error ? err.message : String(err),
        "invalid-changed-files",
      );
    }
    if (!seenFiles.has(norm)) {
      seenFiles.add(norm);
      normalizedFiles.push(norm);
    }
  }

  let routePaths;
  try {
    routePaths = resolveDeclaredRoutePaths(urls, config);
  } catch (err) {
    return buildFailClosedResult(
      err instanceof Error ? err.message : String(err),
      "invalid-declared-urls",
    );
  }

  let customGlobRegexes;
  try {
    customGlobRegexes = compileConfiguredGlobs(options, config ?? null);
  } catch (err) {
    return buildFailClosedResult(
      err instanceof Error ? err.message : String(err),
      "invalid-glob-pattern",
    );
  }

  const candidateFiles = normalizedFiles.filter((filePath) => !isNonUiExcludedPath(filePath));
  const driftHitSet = new Set(detectWebServingDrift(candidateFiles));

  const webServing = [];
  const urlRoutePaths = [];
  const configuredGlobs = [];
  const matchedFiles = [];

  for (const filePath of candidateFiles) {
    const isWebServing = driftHitSet.has(filePath) || matchesExtendedWebServingPath(filePath);
    const isRouteMatch = matchesDeclaredUrlRoute(filePath, routePaths);
    const isGlobMatch = customGlobRegexes.some((rx) => rx.test(filePath));

    if (isWebServing) webServing.push(filePath);
    if (isRouteMatch) urlRoutePaths.push(filePath);
    if (isGlobMatch) configuredGlobs.push(filePath);

    if (isWebServing || isRouteMatch || isGlobMatch) {
      matchedFiles.push(filePath);
    }
  }

  const reasons = [];
  if (webServing.length > 0) reasons.push("web-serving");
  if (urlRoutePaths.length > 0) reasons.push("url-route-paths");
  if (configuredGlobs.length > 0) reasons.push("configured-globs");

  return {
    ok: true,
    unknown: false,
    uiChanged: matchedFiles.length > 0,
    matchedFiles,
    matchesByReason: {
      webServing,
      urlRoutePaths,
      configuredGlobs,
    },
    reasons,
    error: null,
  };
}
