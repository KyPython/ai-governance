/**
 * Optional remediation comparison and separated evidence directory management (A11Y-10.5).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ALLOWED_PHASES = new Set(["baseline", "retest"]);
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const VOLATILE_READINESS_KEYS = new Set([
  "outcome", "status", "ok", "elapsedMs", "elapsed_ms", "durationMs", "duration_ms",
  "checkedAt", "checked_at", "timestamp", "pollCount", "poll_count", "error",
]);
const BLOCKING_AXE_IMPACTS = new Set(["critical", "serious"]);
const ADVISORY_AXE_IMPACTS = new Set(["moderate", "minor"]);
const PASSING_READINESS_OUTCOMES = new Set([
  "ready", "ok", "pass", "passed", "success", "succeeded", "complete", "completed", "loaded",
]);
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_SLUG_LEN = 64;
const HASH_LEN = 10;

const REPORT_SPECS = [
  { rawKey: "rawAxeReport", aliasKey: "axeReport", shortKey: "axe", digestKey: "axeReportSha256", pathKey: "axeReportPath", label: "axe" },
  { rawKey: "rawLighthouseReport", aliasKey: "lighthouseReport", shortKey: "lighthouse", digestKey: "lighthouseReportSha256", pathKey: "lighthouseReportPath", label: "Lighthouse" },
];

export const MIN_LIGHTHOUSE_SCORE = 0.95;
export const MAX_AXE_BLOCKING = 0;

/** Returns true when `value` is a plain object (Object.prototype or null prototype). */
function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Computes lowercase SHA-256 hex digest of `data`. */
function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Resolves effective `{ canonicalOrigin, ephemeralPort }` from record + options. */
function getUrlOpts(record, opts) {
  return {
    canonicalOrigin: opts?.canonicalOrigin ?? record?.canonicalOrigin,
    ephemeralPort: record?.ephemeralPort ?? opts?.ephemeralPort,
  };
}

/** Parses and validates an HTTP(S) URL without embedded credentials. */
function parseHttpUrl(rawUrl, label = "URL") {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "" || rawUrl.includes("\0")) {
    throw new TypeError(`${label} must be a non-empty string without null bytes.`);
  }
  const parsed = new URL(rawUrl.trim());
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new RangeError(`${label} must use http or https protocol (got ${parsed.protocol}).`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new RangeError(`${label} must not embed user credentials.`);
  }
  return parsed;
}

/**
 * Normalizes a page URL for deterministic comparison and slug derivation.
 *
 * @param {string} rawUrl
 * @param {{ canonicalOrigin?: string, ephemeralPort?: number | string }} [opts]
 * @returns {string}
 */
export function normalizePageUrl(rawUrl, opts = {}) {
  const url = parseHttpUrl(rawUrl, "page URL");
  if (opts?.canonicalOrigin !== undefined && opts.canonicalOrigin !== null && opts.canonicalOrigin !== "") {
    const canonical = parseHttpUrl(opts.canonicalOrigin, "canonicalOrigin");
    const rawEpPort = opts.ephemeralPort;
    const epPort = rawEpPort !== undefined && rawEpPort !== null && String(rawEpPort).trim() !== ""
      ? String(rawEpPort).trim()
      : null;
    const effectivePort = url.port || (url.protocol === "https:" ? "443" : "80");
    if (LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) && (epPort === null || url.port === epPort || effectivePort === epPort)) {
      url.protocol = canonical.protocol;
      url.hostname = canonical.hostname;
      url.port = canonical.port;
    }
  }
  url.searchParams.sort();
  return url.href;
}

/**
 * Sanitizes a raw slug or path fragment into a safe, bounded single directory segment.
 *
 * @param {string} rawSlug
 * @returns {string}
 */
export function sanitizeUrlSlug(rawSlug) {
  if (typeof rawSlug !== "string" || rawSlug.includes("\0")) {
    throw new TypeError("URL slug must be a string without null bytes.");
  }
  const trimmed = rawSlug.trim();
  if (trimmed === "" || trimmed === "." || trimmed === "..") {
    throw new RangeError("URL slug must not be empty or a dot traversal segment.");
  }
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    decoded = trimmed;
  }
  const scrubbed = decoded.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (scrubbed === "" || !/[a-z0-9]/.test(scrubbed)) {
    throw new RangeError("URL slug contains no valid alphanumeric characters.");
  }
  const needsHash = scrubbed !== trimmed || scrubbed.length > MAX_SLUG_LEN;
  const maxPrefix = needsHash ? MAX_SLUG_LEN - HASH_LEN - 1 : MAX_SLUG_LEN;
  const prefix = scrubbed.slice(0, maxPrefix).replace(/-+$/g, "") || "page";
  const slug = needsHash ? `${prefix}-${sha256Hex(trimmed).slice(0, HASH_LEN)}` : prefix;
  if (!SAFE_SLUG_RE.test(slug) || slug.includes("..")) {
    throw new RangeError(`Sanitized slug failed safety check: ${slug}`);
  }
  return slug;
}

/**
 * Derives a deterministic, filesystem-safe, collision-resistant slug from a page URL.
 *
 * @param {string} rawUrl
 * @param {{ canonicalOrigin?: string, ephemeralPort?: number | string }} [opts]
 * @returns {string}
 */
export function slugifyUrl(rawUrl, opts = {}) {
  const normalized = normalizePageUrl(rawUrl, opts);
  const url = new URL(normalized);
  const hostPart = url.port ? `${url.hostname}-${url.port}` : url.hostname;
  const rawReadable = `${hostPart}${url.pathname}${url.search}${url.hash}`;
  const maxPrefix = MAX_SLUG_LEN - HASH_LEN - 1;
  const prefix = rawReadable
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxPrefix)
    .replace(/-+$/g, "") || "page";
  return sanitizeUrlSlug(`${prefix}-${sha256Hex(normalized).slice(0, HASH_LEN)}`);
}

/**
 * Resolves separated `baseline/<url-slug>/` or `retest/<url-slug>/` paths inside an evidence root.
 *
 * @param {string} evidenceRoot
 * @param {"baseline" | "retest"} phase
 * @param {string} urlOrSlug
 * @param {{ canonicalOrigin?: string, ephemeralPort?: number | string, isUrl?: boolean }} [opts]
 * @returns {Record<string, string>}
 */
export function getRemediationPaths(evidenceRoot, phase, urlOrSlug, opts = {}) {
  if (typeof evidenceRoot !== "string" || evidenceRoot.trim() === "" || evidenceRoot.includes("\0")) {
    throw new TypeError("evidenceRoot must be a non-empty string without null bytes.");
  }
  if (typeof phase !== "string" || !ALLOWED_PHASES.has(phase)) {
    throw new RangeError(`phase must be "baseline" or "retest" (got ${String(phase)}).`);
  }
  const looksLikeUrl = opts?.isUrl === true || (typeof urlOrSlug === "string" && /^https?:\/\//i.test(urlOrSlug.trim()));
  const slug = looksLikeUrl ? slugifyUrl(urlOrSlug, opts) : sanitizeUrlSlug(urlOrSlug);

  const resolvedRoot = path.resolve(evidenceRoot);
  const phaseDir = path.resolve(resolvedRoot, phase);
  const targetDir = path.resolve(phaseDir, slug);
  const rel = path.relative(phaseDir, targetDir);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel) || path.dirname(targetDir) !== phaseDir) {
    throw new RangeError("Resolved remediation target escapes phase directory.");
  }

  return {
    evidenceRoot: resolvedRoot,
    phase,
    slug,
    phaseDir,
    targetDir,
    recordPath: path.join(targetDir, "record.json"),
    rawDir: path.join(targetDir, "raw"),
    axeReportPath: path.join(targetDir, "raw", "axe-report.json"),
    lighthouseReportPath: path.join(targetDir, "raw", "lighthouse-report.json"),
  };
}

/** Ensures no component at or below `rootDir` along `targetPath` is a symlink (live or dangling). */
function assertNoSymlinkInsideRoot(rootDir, targetPath) {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new RangeError(`Target path ${resolvedTarget} escapes evidence root ${resolvedRoot}.`);
  }
  let current = resolvedRoot;
  if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Evidence root ${current} must not be a symlink.`);
  }
  if (rel === "") {
    return;
  }
  for (const segment of rel.split(path.sep)) {
    current = path.join(current, segment);
    if (fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error(`Refusing symlink inside remediation evidence path: ${current}`);
    }
  }
}

/** Serializes a JSON value or validates a raw JSON string for raw report retention. */
function serializeReport(report, label = "raw") {
  if (typeof report === "string") {
    const parsed = JSON.parse(report);
    if (!isPlainObject(parsed)) {
      throw new TypeError(`${label} report JSON must be a plain object.`);
    }
    return report;
  }
  if (!isPlainObject(report)) {
    throw new TypeError(`${label} report must be a plain object.`);
  }
  return JSON.stringify(report, null, 2);
}

/** Validates and serializes raw reports in memory before writing to disk. */
function prepareRawReports(record, paths) {
  const digests = {};
  const prepared = [];
  const stalePaths = [];
  for (const spec of REPORT_SPECS) {
    const fallbackShort = isPlainObject(record[spec.shortKey]) ? record[spec.shortKey] : undefined;
    const rawReport = record[spec.rawKey] ?? record[spec.aliasKey] ?? fallbackShort;
    const reportPath = paths[spec.pathKey];
    if (rawReport === undefined || rawReport === null) {
      stalePaths.push(reportPath);
      continue;
    }
    const text = serializeReport(rawReport, spec.label);
    digests[spec.digestKey] = sha256Hex(text);
    prepared.push({ reportPath, fileName: path.basename(reportPath), text });
  }
  return { digests, prepared, stalePaths };
}

/** Removes stale or orphaned `raw/*.json` files on rewrite without allowing symlink traversal. */
function cleanStaleRawReports(paths, prepared, stalePaths) {
  assertNoSymlinkInsideRoot(paths.evidenceRoot, paths.rawDir);
  for (const stalePath of stalePaths) {
    assertNoSymlinkInsideRoot(paths.evidenceRoot, stalePath);
  }
  const rawStat = fs.lstatSync(paths.rawDir, { throwIfNoEntry: false });
  if (!rawStat || !rawStat.isDirectory()) {
    return;
  }
  const keepFiles = new Set(prepared.map((item) => item.fileName));
  const candidates = [];
  for (const entry of fs.readdirSync(paths.rawDir)) {
    if (!/\.json$/i.test(entry) || keepFiles.has(entry)) {
      continue;
    }
    const candidate = path.join(paths.rawDir, entry);
    assertNoSymlinkInsideRoot(paths.evidenceRoot, candidate);
    candidates.push(candidate);
  }
  for (const candidate of candidates) {
    fs.rmSync(candidate, { recursive: true, force: true });
  }
  if (prepared.length === 0 && fs.readdirSync(paths.rawDir).length === 0) {
    fs.rmdirSync(paths.rawDir);
  }
}

/**
 * Writes a remediation phase record and retained raw reports into `<evidenceRoot>/<phase>/<url-slug>/`.
 *
 * @param {string} evidenceRoot
 * @param {"baseline" | "retest"} phase
 * @param {Record<string, any>} record
 * @param {{ slug?: string, canonicalOrigin?: string, ephemeralPort?: number | string }} [opts]
 * @returns {{ paths: Record<string, string>, record: Record<string, any> }}
 */
export function writeRemediationRecord(evidenceRoot, phase, record, opts = {}) {
  if (!isPlainObject(record)) {
    throw new TypeError("Remediation record must be a plain object.");
  }
  const rawUrl = record.canonicalUrl ?? record.canonical_url ?? record.url ?? record.pageUrl ?? record.page_url;
  const rawActual = record.actualUrl ?? record.actual_url;
  const urlOpts = getUrlOpts(record, opts);

  // Validate URLs and raw reports before creating any directories or writing any files.
  let normalizedUrl;
  if (rawUrl !== undefined && rawUrl !== null) {
    normalizedUrl = normalizePageUrl(rawUrl, urlOpts);
  } else if (urlOpts.canonicalOrigin !== undefined && urlOpts.canonicalOrigin !== null && urlOpts.canonicalOrigin !== "") {
    parseHttpUrl(urlOpts.canonicalOrigin, "canonicalOrigin");
  }
  if (rawActual !== undefined && rawActual !== null && rawActual !== "") {
    normalizePageUrl(rawActual, urlOpts);
  }

  const slugSource = opts?.slug ?? record.slug ?? rawUrl;
  const isUrl = opts?.slug == null && record.slug == null;
  const paths = getRemediationPaths(evidenceRoot, phase, slugSource, { ...opts, ...urlOpts, isUrl });
  const { digests, prepared, stalePaths } = prepareRawReports(record, paths);

  assertNoSymlinkInsideRoot(paths.evidenceRoot, paths.targetDir);
  assertNoSymlinkInsideRoot(paths.evidenceRoot, paths.recordPath);
  assertNoSymlinkInsideRoot(paths.evidenceRoot, paths.rawDir);
  for (const item of prepared) {
    assertNoSymlinkInsideRoot(paths.evidenceRoot, item.reportPath);
  }
  for (const stalePath of stalePaths) {
    assertNoSymlinkInsideRoot(paths.evidenceRoot, stalePath);
  }

  fs.mkdirSync(paths.targetDir, { recursive: true });
  assertNoSymlinkInsideRoot(paths.evidenceRoot, paths.targetDir);

  cleanStaleRawReports(paths, prepared, stalePaths);

  if (prepared.length > 0) {
    assertNoSymlinkInsideRoot(paths.evidenceRoot, paths.rawDir);
    fs.mkdirSync(paths.rawDir, { recursive: true });
    for (const item of prepared) {
      assertNoSymlinkInsideRoot(paths.evidenceRoot, item.reportPath);
      fs.writeFileSync(item.reportPath, item.text, "utf8");
    }
  }

  const storedRecord = {
    ...record,
    phase,
    slug: paths.slug,
    normalizedUrl,
    digests,
  };
  for (const spec of REPORT_SPECS) {
    delete storedRecord[spec.rawKey];
    delete storedRecord[spec.aliasKey];
    if (isPlainObject(storedRecord[spec.shortKey])) {
      delete storedRecord[spec.shortKey];
    }
  }

  assertNoSymlinkInsideRoot(paths.evidenceRoot, paths.recordPath);
  fs.writeFileSync(paths.recordPath, JSON.stringify(storedRecord, null, 2), "utf8");
  return { paths, record: storedRecord };
}

/** Reads and verifies a stored record plus retained raw reports from resolved `paths`. */
function readRecordAtPaths(paths, phase) {
  assertNoSymlinkInsideRoot(paths.evidenceRoot, paths.recordPath);
  const parsedRecord = JSON.parse(fs.readFileSync(paths.recordPath, "utf8"));
  if (!isPlainObject(parsedRecord)) {
    throw new Error(`Invalid remediation record JSON in ${paths.recordPath}.`);
  }
  if (parsedRecord.phase !== phase) {
    throw new Error(`Remediation record phase mismatch: expected ${phase}, got ${String(parsedRecord.phase)}.`);
  }
  if (parsedRecord.slug !== undefined && parsedRecord.slug !== paths.slug) {
    throw new Error(`Remediation record slug mismatch: expected ${paths.slug}, got ${String(parsedRecord.slug)}.`);
  }
  if (parsedRecord.digests !== undefined && !isPlainObject(parsedRecord.digests)) {
    throw new Error(`Invalid remediation digests object in ${paths.recordPath}.`);
  }
  const digests = isPlainObject(parsedRecord.digests) ? parsedRecord.digests : {};
  for (const spec of REPORT_SPECS) {
    if (
      Object.hasOwn(parsedRecord, spec.rawKey) ||
      Object.hasOwn(parsedRecord, spec.aliasKey) ||
      (Object.hasOwn(parsedRecord, spec.shortKey) && isPlainObject(parsedRecord[spec.shortKey]))
    ) {
      throw new Error(`Unhashed inline ${spec.rawKey}/${spec.aliasKey}/${spec.shortKey} is not allowed in stored ${paths.recordPath}.`);
    }
    const reportPath = paths[spec.pathKey];
    assertNoSymlinkInsideRoot(paths.evidenceRoot, reportPath);
    const hasDigest = Object.hasOwn(digests, spec.digestKey);
    const fileExists = fs.lstatSync(reportPath, { throwIfNoEntry: false }) !== undefined;
    if (!hasDigest && !fileExists) {
      continue;
    }
    const expected = digests[spec.digestKey];
    if (typeof expected !== "string" || !SHA256_HEX_RE.test(expected)) {
      throw new Error(`Missing or invalid ${spec.label} report SHA-256 digest for ${reportPath}.`);
    }
    const text = fs.readFileSync(reportPath, "utf8");
    if (sha256Hex(text) !== expected.toLowerCase()) {
      throw new Error(`Raw ${spec.label} report SHA-256 digest mismatch at ${reportPath}.`);
    }
    const parsedReport = JSON.parse(text);
    if (!isPlainObject(parsedReport)) {
      throw new Error(`Raw ${spec.label} report must be a plain object at ${reportPath}.`);
    }
    parsedRecord[spec.rawKey] = parsedReport;
  }
  return parsedRecord;
}

/**
 * Reads and verifies a stored remediation phase record and its retained raw reports.
 *
 * @param {string} evidenceRoot
 * @param {"baseline" | "retest"} phase
 * @param {string} urlOrSlug
 * @param {{ canonicalOrigin?: string, ephemeralPort?: number | string, isUrl?: boolean }} [opts]
 * @returns {Record<string, any>}
 */
export function readRemediationRecord(evidenceRoot, phase, urlOrSlug, opts = {}) {
  return readRecordAtPaths(getRemediationPaths(evidenceRoot, phase, urlOrSlug, opts), phase);
}

/** Recursively canonicalizes plain objects (sorted own keys, omitting undefined). */
function canonicalizeValue(value) {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const out = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    if (Object.hasOwn(value, key) && value[key] !== undefined) {
      out[key] = canonicalizeValue(value[key]);
    }
  }
  return out;
}

/** Deep structural equality over canonicalized JSON-like values. */
function stableEqual(a, b) {
  if (Object.is(a, b)) {
    return true;
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => stableEqual(v, b[i]));
  }
  const keysA = Object.keys(a);
  return keysA.length === Object.keys(b).length && keysA.every((k) => Object.hasOwn(b, k) && stableEqual(a[k], b[k]));
}

function extractUrlMetadata(record, opts) {
  const rawUrl = record.canonicalUrl ?? record.canonical_url ?? record.url ?? record.pageUrl ?? record.page_url;
  const urlOpts = getUrlOpts(record, opts);
  try {
    const declaredUrl = normalizePageUrl(rawUrl, urlOpts);
    const rawActual = record.actualUrl ?? record.actual_url;
    const actualUrl = rawActual !== undefined && rawActual !== null && rawActual !== ""
      ? normalizePageUrl(rawActual, urlOpts)
      : null;
    const effectiveUrl = actualUrl ?? declaredUrl;
    return { ok: true, value: { declaredUrl, effectiveUrl }, metaValue: effectiveUrl };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function extractReadinessMetadata(record, opts) {
  const fromWaitOn =
    record.readinessCondition == null &&
    record.readiness_condition == null &&
    record.readiness == null;
  const raw = record.readinessCondition ?? record.readiness_condition ?? record.readiness ?? record.waitOn ?? record.wait_on;
  const urlOpts = getUrlOpts(record, opts);

  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") {
      return { ok: false, error: "readinessCondition must be non-empty." };
    }
    if (fromWaitOn || /^https?:\/\//i.test(trimmed)) {
      try {
        return { ok: true, value: normalizePageUrl(trimmed, urlOpts) };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    return { ok: true, value: trimmed };
  }
  if (isPlainObject(raw)) {
    const cleaned = Object.create(null);
    for (const key of Object.keys(raw).sort()) {
      if (!Object.hasOwn(raw, key) || VOLATILE_READINESS_KEYS.has(key) || raw[key] === undefined) {
        continue;
      }
      if (key === "waitOn" || key === "wait_on") {
        try {
          cleaned[key] = normalizePageUrl(raw[key], urlOpts);
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      } else {
        cleaned[key] = canonicalizeValue(raw[key]);
      }
    }
    return Object.keys(cleaned).length > 0
      ? { ok: true, value: cleaned }
      : { ok: false, error: "readinessCondition object has no condition fields." };
  }
  return { ok: false, error: "readinessCondition is required." };
}

function extractViewportMetadata(record) {
  const raw = record.viewport;
  if (raw === undefined || raw === null) {
    return { ok: true, value: null, present: false };
  }
  if (typeof raw === "string") {
    const match = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(raw.trim());
    if (!match) {
      return { ok: false, present: true, error: `Invalid viewport string: ${raw}` };
    }
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return { ok: false, present: true, error: "Viewport dimensions must be positive numbers." };
    }
    return { ok: true, value: canonicalizeValue({ width, height }), present: true };
  }
  if (isPlainObject(raw)) {
    const { width, height } = raw;
    if (typeof width !== "number" || typeof height !== "number" || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return { ok: false, present: true, error: "Viewport requires positive numeric width and height." };
    }
    return { ok: true, value: canonicalizeValue(raw), present: true };
  }
  return { ok: false, present: true, error: "Viewport must be an object or '<width>x<height>' string." };
}

function extractEmulationMetadata(record) {
  const raw = record.emulation;
  if (raw === undefined || raw === null) {
    return { ok: true, value: null, present: false };
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed === "" ? { ok: true, value: null, present: false } : { ok: true, value: trimmed, present: true };
  }
  if (isPlainObject(raw)) {
    const canonical = canonicalizeValue(raw);
    return Object.keys(canonical).length === 0
      ? { ok: true, value: null, present: false }
      : { ok: true, value: canonical, present: true };
  }
  return { ok: false, present: true, error: "Emulation settings must be a plain object or string." };
}

function extractStartingState(record) {
  const hasSnake = record.starting_state !== undefined && record.starting_state !== null;
  const hasCamel = record.startingState !== undefined && record.startingState !== null;
  if (hasSnake && hasCamel && String(record.starting_state).trim() !== String(record.startingState).trim()) {
    return { ok: false, error: "Conflicting starting_state and startingState values." };
  }
  const raw = record.starting_state ?? record.startingState;
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, error: "starting_state must be a non-empty string." };
  }
  return { ok: true, value: raw.trim() };
}

function formatUrlMismatchMessage(baseUrl, testUrl) {
  if (!baseUrl.ok || !testUrl.ok) {
    return "Invalid or missing page URL.";
  }
  const b = baseUrl.value;
  const t = testUrl.value;
  if (b.declaredUrl !== t.declaredUrl && b.effectiveUrl === t.effectiveUrl) {
    return `Declared page URL mismatch (baseline=${b.declaredUrl}, retest=${t.declaredUrl}; actual=${b.effectiveUrl}).`;
  }
  if (b.declaredUrl === t.declaredUrl && b.effectiveUrl !== t.effectiveUrl) {
    return `Normalized actual URL mismatch (baseline=${b.effectiveUrl}, retest=${t.effectiveUrl}; declared=${b.declaredUrl}).`;
  }
  if (b.declaredUrl === b.effectiveUrl && t.declaredUrl === t.effectiveUrl) {
    return `Normalized URL mismatch (baseline=${b.effectiveUrl}, retest=${t.effectiveUrl}).`;
  }
  return `Normalized URL mismatch (baseline declared=${b.declaredUrl}, actual=${b.effectiveUrl}; retest declared=${t.declaredUrl}, actual=${t.effectiveUrl}).`;
}

/** Compares required comparison metadata across baseline and retest records. */
function validateMetadataMatch(baselineRecord, retestRecord, opts) {
  const baseUrl = extractUrlMetadata(baselineRecord, opts);
  const testUrl = extractUrlMetadata(retestRecord, opts);
  const baseReady = extractReadinessMetadata(baselineRecord, opts);
  const testReady = extractReadinessMetadata(retestRecord, opts);
  const baseVp = extractViewportMetadata(baselineRecord);
  const testVp = extractViewportMetadata(retestRecord);
  const baseEmu = extractEmulationMetadata(baselineRecord);
  const testEmu = extractEmulationMetadata(retestRecord);
  const baseState = extractStartingState(baselineRecord);
  const testState = extractStartingState(retestRecord);

  const mismatchedFields = [];
  const reasons = [];
  const checks = [
    {
      field: "url",
      base: baseUrl,
      test: testUrl,
      missingMsg: "Invalid or missing page URL.",
      mismatchMsg: formatUrlMismatchMessage(baseUrl, testUrl),
    },
    {
      field: "readinessCondition",
      base: baseReady,
      test: testReady,
      missingMsg: "Missing readinessCondition.",
      mismatchMsg: "Readiness condition mismatch between baseline and retest.",
    },
    {
      field: "viewport",
      base: baseVp,
      test: testVp,
      extraInvalid: !((baseVp.ok && baseVp.present) || (baseEmu.ok && baseEmu.present)) ||
        !((testVp.ok && testVp.present) || (testEmu.ok && testEmu.present)),
      missingMsg: "Viewport/emulation settings are required.",
      mismatchMsg: "Viewport settings mismatch between baseline and retest.",
    },
    {
      field: "emulation",
      base: baseEmu,
      test: testEmu,
      missingMsg: "Invalid emulation settings.",
      mismatchMsg: "Emulation settings mismatch between baseline and retest.",
    },
    {
      field: "starting_state",
      base: baseState,
      test: testState,
      missingMsg: "starting_state is required.",
      mismatchMsg: `starting_state mismatch (baseline=${baseState.value}, retest=${testState.value}).`,
    },
  ];

  for (const check of checks) {
    if (!check.base.ok || !check.test.ok || check.extraInvalid) {
      mismatchedFields.push(check.field);
      reasons.push(check.base.error ?? check.test.error ?? check.missingMsg);
    } else if (!stableEqual(check.base.value, check.test.value)) {
      mismatchedFields.push(check.field);
      reasons.push(check.mismatchMsg);
    }
  }

  return {
    valid: mismatchedFields.length === 0,
    mismatchedFields,
    reasons,
    baselineMeta: {
      url: baseUrl.metaValue ?? null,
      readinessCondition: baseReady.value ?? null,
      viewport: baseVp.value ?? null,
      emulation: baseEmu.value ?? null,
      starting_state: baseState.value ?? null,
    },
    retestMeta: {
      url: testUrl.metaValue ?? null,
      readinessCondition: testReady.value ?? null,
      viewport: testVp.value ?? null,
      emulation: testEmu.value ?? null,
      starting_state: testState.value ?? null,
    },
  };
}

/** Validates effective thresholds and rejects weakening below spec floors. */
function resolveThresholds(opts) {
  let minLighthouseScore = MIN_LIGHTHOUSE_SCORE;
  if (opts?.minLighthouseScore !== undefined) {
    if (typeof opts.minLighthouseScore !== "number" || !Number.isFinite(opts.minLighthouseScore) || opts.minLighthouseScore < MIN_LIGHTHOUSE_SCORE || opts.minLighthouseScore > 1) {
      throw new RangeError(`Invalid threshold minLighthouseScore: must be in [${MIN_LIGHTHOUSE_SCORE}, 1].`);
    }
    minLighthouseScore = opts.minLighthouseScore;
  }
  let maxAxeBlocking = MAX_AXE_BLOCKING;
  if (opts?.maxAxeBlocking !== undefined) {
    if (!Number.isInteger(opts.maxAxeBlocking) || opts.maxAxeBlocking < 0 || opts.maxAxeBlocking > MAX_AXE_BLOCKING) {
      throw new RangeError(`Invalid threshold maxAxeBlocking: must be ${MAX_AXE_BLOCKING}.`);
    }
    maxAxeBlocking = opts.maxAxeBlocking;
  }
  return { minLighthouseScore, maxAxeBlocking };
}

function isValidScore(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

function collectReadinessErrors(record, errors) {
  const topError = record.readinessError ?? record.readiness_error;
  if (topError !== undefined && topError !== null && topError !== false && topError !== "") {
    errors.push(`readiness_failed:${String(topError)}`);
  }
  const checkOutcome = (val) => {
    if (val === undefined || val === null || val === true) {
      return;
    }
    if (val === false || typeof val !== "string" || !PASSING_READINESS_OUTCOMES.has(val.trim().toLowerCase())) {
      errors.push(`readiness_failed:${String(val)}`);
    }
  };
  for (const val of [
    record.readinessOutcome,
    record.readiness_outcome,
    record.readinessStatus,
    record.readiness_status,
  ]) {
    checkOutcome(val);
  }
  for (const field of [record.readinessCondition, record.readiness_condition, record.readiness]) {
    if (!isPlainObject(field)) {
      continue;
    }
    if (field.ok === false) {
      errors.push("readiness_failed:ok=false");
    } else if (field.ok !== undefined && field.ok !== null && field.ok !== true) {
      checkOutcome(field.ok);
    }
    const fieldError = field.error ?? field.readinessError ?? field.readiness_error;
    if (fieldError !== undefined && fieldError !== null && fieldError !== false && fieldError !== "") {
      errors.push(`readiness_failed:${String(fieldError)}`);
    }
    checkOutcome(field.outcome);
    checkOutcome(field.status);
  }
}

function collectRecordErrors(record, lhReport, axeReport) {
  const errors = [];
  const httpStatus = record.httpStatus ?? record.http_status;
  if (httpStatus !== undefined && httpStatus !== null && (!Number.isInteger(httpStatus) || httpStatus >= 400 || httpStatus < 100)) {
    errors.push(`http_error_status:${String(httpStatus)}`);
  }
  if ((record.emptyRenderedApp ?? record.empty_rendered_app) === true) {
    errors.push("empty_rendered_app");
  }
  collectReadinessErrors(record, errors);
  if (record.runtimeError || record.lighthouseError || record.axeError || record.scannerError || lhReport?.runtimeError || axeReport?.runtimeError || axeReport?.error) {
    errors.push("scanner_runtime_error");
  }
  return errors;
}

function extractLighthouseScore(record, lhReport, errors) {
  if (lhReport === null) {
    if (isValidScore(record.lighthouseScore)) {
      return record.lighthouseScore;
    }
    errors.push("lighthouse_score_missing_or_invalid");
    return null;
  }
  if (!isPlainObject(lhReport)) {
    errors.push("corrupt_lighthouse_report");
    return null;
  }
  const rawScore = lhReport.categories !== undefined ? lhReport.categories?.accessibility?.score : lhReport.score;
  if (!isValidScore(rawScore)) {
    errors.push("lighthouse_score_missing_or_invalid");
    return null;
  }
  if (record.lighthouseScore !== undefined && record.lighthouseScore !== null) {
    if (!isValidScore(record.lighthouseScore) || Math.abs(record.lighthouseScore - rawScore) > 1e-9) {
      errors.push("lighthouse_score_mismatch");
      return null;
    }
  }
  return rawScore;
}

function extractAxeOutcome(record, axeReport, errors) {
  const violations = axeReport !== null
    ? (Array.isArray(axeReport.violations) ? axeReport.violations : null)
    : (Array.isArray(record.violations) ? record.violations : null);
  if (axeReport !== null && violations === null) {
    errors.push("corrupt_axe_report");
  }

  let axeBlocking = null;
  const blockingFindings = [];
  const advisories = [];

  if (violations !== null) {
    let corruptViolation = false;
    for (const item of violations) {
      const impact = typeof item?.impact === "string" ? item.impact.toLowerCase() : "";
      if (!isPlainObject(item) || typeof item.id !== "string" || item.id.trim() === "") {
        corruptViolation = true;
        break;
      }
      if (BLOCKING_AXE_IMPACTS.has(impact)) {
        blockingFindings.push({ id: item.id, impact });
      } else if (ADVISORY_AXE_IMPACTS.has(impact)) {
        advisories.push({ id: item.id, impact });
      } else {
        corruptViolation = true;
        break;
      }
    }
    if (corruptViolation) {
      errors.push("corrupt_axe_violation_entry");
    } else {
      axeBlocking = blockingFindings.length;
    }
  }

  const explicitAxe =
    record.axeBlocking ??
    record.axeBlockingCount ??
    (typeof axeReport?.blockingCount === "number" ? axeReport.blockingCount : undefined) ??
    (typeof axeReport?.blocking === "number" ? axeReport.blocking : undefined);

  if (explicitAxe !== undefined && explicitAxe !== null) {
    if (!Number.isInteger(explicitAxe) || explicitAxe < 0) {
      errors.push("axe_blocking_count_invalid");
      axeBlocking = null;
    } else if (axeBlocking !== null && explicitAxe !== axeBlocking) {
      errors.push("axe_blocking_count_mismatch");
      axeBlocking = null;
    } else if (axeBlocking === null && !errors.includes("corrupt_axe_violation_entry") && !errors.includes("corrupt_axe_report")) {
      axeBlocking = explicitAxe;
    }
  }

  if (
    axeBlocking === null &&
    !errors.includes("corrupt_axe_report") &&
    !errors.includes("corrupt_axe_violation_entry") &&
    !errors.includes("axe_blocking_count_invalid") &&
    !errors.includes("axe_blocking_count_mismatch")
  ) {
    errors.push("axe_blocking_missing_or_invalid");
  }

  return { axeBlocking, blockingFindings, advisories };
}

function extractScanOutcome(record) {
  const lhReport = record.rawLighthouseReport ?? record.lighthouseReport ?? (isPlainObject(record.lighthouse) ? record.lighthouse : null);
  const axeReport = record.rawAxeReport ?? record.axeReport ?? (isPlainObject(record.axe) ? record.axe : null);
  const errors = collectRecordErrors(record, lhReport, axeReport);
  const lighthouseScore = extractLighthouseScore(record, lhReport, errors);
  const { axeBlocking, blockingFindings, advisories } = extractAxeOutcome(record, axeReport, errors);
  return { lighthouseScore, axeBlocking, blockingFindings, advisories, errors };
}

function evaluateRetestThresholds(retestOutcome, thresholds) {
  const thresholdFailures = [...retestOutcome.errors];
  if (retestOutcome.lighthouseScore !== null && retestOutcome.lighthouseScore < thresholds.minLighthouseScore) {
    thresholdFailures.push(`lighthouse_below_threshold:${retestOutcome.lighthouseScore}<${thresholds.minLighthouseScore}`);
  }
  if (retestOutcome.axeBlocking !== null && retestOutcome.axeBlocking > thresholds.maxAxeBlocking) {
    thresholdFailures.push(`axe_blocking_above_threshold:${retestOutcome.axeBlocking}>${thresholds.maxAxeBlocking}`);
  }
  return { passed: thresholdFailures.length === 0, thresholdFailures };
}

function computeDelta(baselineOutcome, retestOutcome) {
  const hasErrors = baselineOutcome.errors.length > 0 || retestOutcome.errors.length > 0;
  const lighthouseScore =
    baselineOutcome.lighthouseScore !== null && retestOutcome.lighthouseScore !== null
      ? Number((retestOutcome.lighthouseScore - baselineOutcome.lighthouseScore).toFixed(6))
      : null;
  const axeBlocking =
    baselineOutcome.axeBlocking !== null && retestOutcome.axeBlocking !== null
      ? retestOutcome.axeBlocking - baselineOutcome.axeBlocking
      : null;
  const regressed = (lighthouseScore !== null && lighthouseScore < 0) || (axeBlocking !== null && axeBlocking > 0);
  const improved =
    !hasErrors &&
    !regressed &&
    ((lighthouseScore !== null && lighthouseScore > 0) || (axeBlocking !== null && axeBlocking < 0));
  return { lighthouseScore, axeBlocking, improved, regressed };
}

function invalidComparisonResult(mismatchedFields, reasons, metadata) {
  return {
    valid: false,
    invalidComparison: true,
    passed: false,
    mismatchedFields,
    reasons,
    thresholdFailures: ["invalid_comparison"],
    ...(metadata ? { metadata } : {}),
    delta: null,
  };
}

/**
 * Compares baseline and retest remediation records under A11Y-10.5.
 * Requires matching normalized URL, readiness condition, viewport/emulation, and starting_state,
 * and enforces absolute thresholds (`lighthouse >= 0.95`, `axeBlocking === 0`) regardless of delta.
 *
 * @param {Record<string, any>} baselineRecord
 * @param {Record<string, any>} retestRecord
 * @param {{ canonicalOrigin?: string, ephemeralPort?: number | string, minLighthouseScore?: number, maxAxeBlocking?: number }} [opts]
 * @returns {Record<string, any>}
 */
export function compareRemediation(baselineRecord, retestRecord, opts = {}) {
  const thresholds = resolveThresholds(opts);
  if (!isPlainObject(baselineRecord) || !isPlainObject(retestRecord)) {
    return invalidComparisonResult(["record"], ["Both baselineRecord and retestRecord must be plain objects."]);
  }
  const metaCheck = validateMetadataMatch(baselineRecord, retestRecord, opts);
  if (!metaCheck.valid) {
    return invalidComparisonResult(metaCheck.mismatchedFields, metaCheck.reasons, {
      baseline: metaCheck.baselineMeta,
      retest: metaCheck.retestMeta,
    });
  }

  const baselineOutcome = extractScanOutcome(baselineRecord);
  const retestOutcome = extractScanOutcome(retestRecord);
  const delta = computeDelta(baselineOutcome, retestOutcome);
  const baselineSummary = {
    lighthouseScore: baselineOutcome.lighthouseScore,
    axeBlocking: baselineOutcome.axeBlocking,
    advisories: baselineOutcome.advisories,
    errors: baselineOutcome.errors,
  };
  const retestSummary = {
    lighthouseScore: retestOutcome.lighthouseScore,
    axeBlocking: retestOutcome.axeBlocking,
    blockingFindings: retestOutcome.blockingFindings,
    advisories: retestOutcome.advisories,
    errors: retestOutcome.errors,
  };

  const thresholdResult = evaluateRetestThresholds(retestOutcome, thresholds);
  if (baselineOutcome.errors.length > 0) {
    const baselineReasons = baselineOutcome.errors.map((err) => `baseline_${err}`);
    return {
      ...invalidComparisonResult(["baseline_evidence"], baselineReasons, {
        baseline: metaCheck.baselineMeta,
        retest: metaCheck.retestMeta,
      }),
      thresholdFailures: ["invalid_comparison", ...baselineReasons, ...thresholdResult.thresholdFailures],
      thresholds,
      baselineSummary,
      retestSummary,
      delta,
    };
  }

  return {
    valid: true,
    invalidComparison: false,
    passed: thresholdResult.passed,
    mismatchedFields: [],
    reasons: thresholdResult.thresholdFailures,
    thresholdFailures: thresholdResult.thresholdFailures,
    thresholds,
    metadata: { baseline: metaCheck.baselineMeta, retest: metaCheck.retestMeta },
    baselineSummary,
    retestSummary,
    delta,
  };
}

/**
 * Loads stored `baseline/<url-slug>/` and `retest/<url-slug>/` evidence from disk,
 * verifies retained raw report SHA-256 digests, and compares both revisions under A11Y-10.5.
 *
 * @param {string} evidenceRoot
 * @param {string} urlOrSlug
 * @param {{ canonicalOrigin?: string, ephemeralPort?: number | string, isUrl?: boolean, minLighthouseScore?: number, maxAxeBlocking?: number }} [opts]
 * @returns {Record<string, any>}
 */
export function compareRemediationFromDir(evidenceRoot, urlOrSlug, opts = {}) {
  const baselinePaths = getRemediationPaths(evidenceRoot, "baseline", urlOrSlug, opts);
  const retestPaths = getRemediationPaths(evidenceRoot, "retest", urlOrSlug, opts);
  const baselineRecord = readRecordAtPaths(baselinePaths, "baseline");
  const retestRecord = readRecordAtPaths(retestPaths, "retest");
  return {
    ...compareRemediation(baselineRecord, retestRecord, opts),
    paths: { baseline: baselinePaths, retest: retestPaths },
    revisions: {
      baseline: baselineRecord.commitSha ?? baselineRecord.revision ?? null,
      retest: retestRecord.commitSha ?? retestRecord.revision ?? null,
    },
  };
}
