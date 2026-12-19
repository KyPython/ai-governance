/**
 * Accessibility enforcement — U-2 UI-change path filter (`Task 31`).
 *
 * Pure ESM, zero external dependencies (Node 22 built-ins only).
 * Implements A11Y-7.3 and A11Y-7.4 path classification. U-2 pattern (confirmed by Ky):
 * declared `.a11y.yml` `urls[]`-serving directories plus
 * `*.{html,htm,css,scss,jsx,tsx,vue,svelte,astro}`, `public/**`, and
 * `src/{components,pages,app,views}/**`, extended with front-end entry/style/asset
 * patterns and safe custom globs.
 *
 * Precedence: positive UI signals win over the non-UI allowlist, which is anchored at
 * the repository root. All matching is case-sensitive. Outside `mode: "ui:false"`, any
 * changed file that is neither a positive UI match nor on the non-UI allowlist marks the
 * PR as UI-changing (fail closed).
 */

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const MAX_CHANGED_PATH_LENGTH = 1024;
const MAX_CHANGED_PATH_SEGMENTS = 64;
const VALID_MODES = new Set(["ui:true", "ui:false", "undeclared"]);

const NON_UI_ROOT_DIR_RE = /^(?:docs?|tests?|__tests__|specs|\.kiro\/specs|\.github)\//;
const NON_UI_ROOT_FILE_RE =
  /^(?:(?:README|LICENSE|CHANGELOG)(?:\.[^/]+)?|[^/]+\.(?:md|markdown|rst|txt|adoc))$/;
const GOVERNANCE_CONFIG_FILES = new Set([".a11y.yml", ".a11y-exempt.yml"]);

const UI_FILE_EXT_RE =
  /\.(?:html?|xhtml|jsx|tsx|vue|svelte|astro|mdx|css|scss|sass|less|styl|ejs|hbs|handlebars|pug|njk|liquid|erb)$/;
const WEB_FRAMEWORK_FILE_RE =
  /(?:^|\/)(?:index\.html?|(?:next|vite|astro|svelte|nuxt|tailwind|webpack)\.config\.[^/]+|nginx\.conf|Caddyfile)$/;
const UI_DIR_RE =
  /^(?:src\/)?(?:public|static|pages|app|views|templates|components|frontend|web|client)\//;
const FRONTEND_ENTRY_RE =
  /^src\/(?:App|main)\.(?:[cm]?[jt]sx?|vue|svelte|astro|html?|css|scss|sass|less|styl)$/;
const INDEX_JSX_TSX_RE = /(?:^|\/)index\.[jt]sx$/;

const UI_DIR_CODE_STYLE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|html?|xhtml|vue|svelte|astro|ejs|hbs|handlebars|pug|njk|liquid|erb|mdx|css|scss|sass|less|styl)$/;
const UI_ASSET_EXT_RE =
  /\.(?:svg|woff2?|ttf|eot|otf|png|jpe?g|webp|avif|gif|ico|wasm)$/;
const FRONTEND_SOURCE_DIR_RE =
  /^(?:src\/routes|src\/styles|src\/assets|src\/theme|styles|theme)\//;
const UI_ASSET_CONTAINER_DIR_RE =
  /^(?:src|public|static|web|frontend|client|pages|app|routes|views|templates|components|styles|assets|themes?|fonts|images|img|icons|ui)\//;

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
    unclassifiedFiles: [],
    nonUiFiles: [],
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
 * Normalize and validate a repository-relative changed file path. Paths longer than
 * `MAX_CHANGED_PATH_LENGTH` or deeper than `MAX_CHANGED_PATH_SEGMENTS` are rejected so
 * glob matching runs only on bounded input.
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
  if (rawPath === "") {
    throw new TypeError("changedFiles entries must be non-empty strings");
  }
  if (rawPath !== rawPath.trim()) {
    throw new TypeError(
      `changedFiles entry ${JSON.stringify(rawPath)} has leading or trailing whitespace`,
    );
  }
  if (rawPath.length > MAX_CHANGED_PATH_LENGTH) {
    throw new TypeError(
      `changedFiles entry exceeds maximum length (${MAX_CHANGED_PATH_LENGTH} characters)`,
    );
  }
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    normalized === "" ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//.test(normalized)
  ) {
    throw new TypeError(`changedFiles entry '${rawPath}' must be repository-relative`);
  }
  const segments = normalized.split("/");
  if (segments.length > MAX_CHANGED_PATH_SEGMENTS) {
    throw new TypeError(
      `changedFiles entry exceeds maximum depth (${MAX_CHANGED_PATH_SEGMENTS} path segments)`,
    );
  }
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    throw new TypeError(`changedFiles entry '${rawPath}' contains unsafe path segments`);
  }
  return normalized;
}

/**
 * Check whether a normalized repository path is on the root-anchored non-UI allowlist:
 * top-level `docs/`, `doc/`, `test/`, `tests/`, `__tests__/`, `specs/`, `.kiro/specs/`,
 * `.github/`, root-level README/LICENSE/CHANGELOG or prose files, and `.a11y*.yml`.
 * Only consulted for paths with no positive UI signal.
 * @param {string} relPath
 * @returns {boolean}
 */
function isNonUiAllowlistedPath(relPath) {
  return (
    GOVERNANCE_CONFIG_FILES.has(relPath) ||
    NON_UI_ROOT_DIR_RE.test(relPath) ||
    NON_UI_ROOT_FILE_RE.test(relPath)
  );
}

/**
 * Check whether a repository path matches a built-in front-end signal: UI file extension,
 * web framework/server config, UI directory, front-end entry, style, or UI asset.
 * @param {string} relPath
 * @returns {boolean}
 */
function matchesBuiltInUiPath(relPath) {
  if (UI_FILE_EXT_RE.test(relPath) || WEB_FRAMEWORK_FILE_RE.test(relPath)) {
    return true;
  }
  if (UI_DIR_RE.test(relPath)) {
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
      out.push(stripped);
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
 * Check whether a repository path lies inside a declared URL route-serving directory or
 * is a route file stem (`<prefix><route>.<ext>`). Matching is case-sensitive.
 * @param {string} relPath
 * @param {string[]} routePaths
 * @returns {boolean}
 */
function matchesDeclaredUrlRoute(relPath, routePaths) {
  if (routePaths.length === 0) {
    return false;
  }
  for (const route of routePaths) {
    for (const prefix of URL_ROUTE_PREFIXES) {
      const dirPrefix = `${prefix}${route}/`;
      if (relPath.startsWith(dirPrefix)) {
        return true;
      }
      const stemPrefix = `${prefix}${route}.`;
      if (relPath.startsWith(stemPrefix) && !relPath.slice(stemPrefix.length).includes("/")) {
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

const DOUBLE_STAR = Symbol("globstar");

/**
 * Compile a single non-`**` glob path segment into a RegExp fragment whose wildcards never
 * cross `/`. Matching is not linear-time: with up to `MAX_STARS_PER_SEGMENT` wildcards it
 * backtracks polynomially in the segment length, which `MAX_CHANGED_PATH_LENGTH` bounds.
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
 * Validate and compile a repository-relative glob pattern into a case-sensitive matcher.
 * Each non-`**` glob segment is an anchored RegExp tested against exactly one path segment,
 * and `**` placement is resolved by memoized dynamic programming over segment indices, so
 * cost is bounded by (glob segments x path segments^2) single-segment tests rather than
 * whole-path regex backtracking. A leading or middle `**` matches zero or more segments; a
 * trailing `**` matches one or more.
 * Rejects nested quantifiers, NUL/control characters, backslash/parent-dir traversal,
 * absolute paths, and malformed brackets/braces fail-closed.
 *
 * @param {unknown} rawGlob
 * @returns {{ glob: string, test(relPath: string): boolean }}
 */
export function compileGlobMatcher(rawGlob) {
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

  const parts = segments.map((seg) =>
    seg === "**" ? DOUBLE_STAR : new RegExp(`^${compileGlobSegment(seg)}$`),
  );
  const lastIdx = parts.length - 1;

  return Object.freeze({
    glob: normalized,
    test(relPath) {
      if (typeof relPath !== "string" || relPath === "") {
        return false;
      }
      const pathSegs = relPath.split("/");
      const segCount = pathSegs.length;
      const width = segCount + 1;
      const memo = new Int8Array((parts.length + 1) * width);
      const matchFrom = (gi, pi) => {
        const key = gi * width + pi;
        if (memo[key] !== 0) {
          return memo[key] === 1;
        }
        let result = false;
        if (gi === parts.length) {
          result = pi === segCount;
        } else if (parts[gi] === DOUBLE_STAR) {
          const minSegs = gi === lastIdx ? 1 : 0;
          for (let k = pi + minSegs; k <= segCount && !result; k += 1) {
            result = matchFrom(gi + 1, k);
          }
        } else {
          result = pi < segCount && parts[gi].test(pathSegs[pi]) && matchFrom(gi + 1, pi + 1);
        }
        memo[key] = result ? 1 : -1;
        return result;
      };
      return matchFrom(0, 0);
    },
  });
}

/**
 * Resolve and compile custom `uiPaths` and `extraGlobs` from options and optional config.
 * @param {Record<string, unknown>} options
 * @param {Record<string, unknown> | null} config
 * @returns {Array<{ glob: string, test(relPath: string): boolean }>}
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
      compiled.push(compileGlobMatcher(glob));
    }
  }
  return compiled;
}

/**
 * Evaluate whether a set of changed repository files affects served UI (`A11Y-7.3`, `A11Y-7.4`).
 * Fails closed (`ok: false`, `unknown: true`, `uiChanged: true`) on malformed inputs.
 * With `mode: "ui:false"`, `uiChanged` is true only when a file matches a positive UI
 * signal; for `ui:true`, `undeclared`, or omitted mode, `uiChanged` is false only when
 * every changed file is on the root-anchored non-UI allowlist.
 *
 * @param {{
 *   changedFiles?: string[],
 *   mode?: "ui:true" | "ui:false" | "undeclared" | null,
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
  const mode = options.mode ?? null;
  if (mode !== null && !VALID_MODES.has(mode)) {
    return buildFailClosedResult(
      `mode must be one of ${[...VALID_MODES].join(", ")} when provided`,
      "invalid-filter-options",
    );
  }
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

  let customGlobMatchers;
  try {
    customGlobMatchers = compileConfiguredGlobs(options, config ?? null);
  } catch (err) {
    return buildFailClosedResult(
      err instanceof Error ? err.message : String(err),
      "invalid-glob-pattern",
    );
  }

  const webServing = [];
  const urlRoutePaths = [];
  const configuredGlobs = [];
  const matchedFiles = [];
  const unclassifiedFiles = [];
  const nonUiFiles = [];

  for (const filePath of normalizedFiles) {
    const isWebServing = matchesBuiltInUiPath(filePath);
    const isRouteMatch = matchesDeclaredUrlRoute(filePath, routePaths);
    const isGlobMatch = customGlobMatchers.some((rx) => rx.test(filePath));

    if (isWebServing) webServing.push(filePath);
    if (isRouteMatch) urlRoutePaths.push(filePath);
    if (isGlobMatch) configuredGlobs.push(filePath);

    if (isWebServing || isRouteMatch || isGlobMatch) {
      matchedFiles.push(filePath);
    } else if (isNonUiAllowlistedPath(filePath)) {
      nonUiFiles.push(filePath);
    } else {
      unclassifiedFiles.push(filePath);
    }
  }

  const failClosedOnUnclassified = mode !== "ui:false";
  const reasons = [];
  if (webServing.length > 0) reasons.push("web-serving");
  if (urlRoutePaths.length > 0) reasons.push("url-route-paths");
  if (configuredGlobs.length > 0) reasons.push("configured-globs");
  if (failClosedOnUnclassified && unclassifiedFiles.length > 0) {
    reasons.push("unclassified-fail-closed");
  }

  return {
    ok: true,
    unknown: false,
    mode,
    uiChanged:
      matchedFiles.length > 0 || (failClosedOnUnclassified && unclassifiedFiles.length > 0),
    matchedFiles,
    unclassifiedFiles,
    nonUiFiles,
    matchesByReason: {
      webServing,
      urlRoutePaths,
      configuredGlobs,
    },
    reasons,
    error: null,
  };
}
