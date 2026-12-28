import http from "node:http";

const ALLOWED_HOSTNAMES = new Set(["localhost", "127.0.0.1"]);
const LITERAL_HOST_RE = /^(localhost|127\.0\.0\.1)$/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WHITESPACE_RE = /\s/;
const HTTP_AUTHORITY_RE = /^http:\/\/([^/?#]+)/i;
const EXPLICIT_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const ALLOWED_PROBE_METHODS = new Set(["GET", "HEAD"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 5000;

/**
 * Error thrown when a URL or redirect violates local preview URL validation rules.
 */
export class UrlValidationError extends Error {
  /**
   * @param {string} message
   * @param {string} [code="ERR_INVALID_URL"]
   */
  constructor(message, code = "ERR_INVALID_URL") {
    super(message);
    this.name = "UrlValidationError";
    this.code = code;
  }
}

/**
 * Format an arbitrary value safely without throwing on null-prototype objects or custom getters.
 *
 * @param {unknown} value
 * @returns {string}
 */
function safeDescribe(value) {
  if (typeof value === "string") {
    return value;
  }
  if (value === null || typeof value !== "object") {
    try {
      return String(value);
    } catch {
      return "[unprintable]";
    }
  }
  try {
    return Object.prototype.toString.call(value) === "[object Object]" && Object.getPrototypeOf(value) === null
      ? "[Object: null prototype]"
      : String(value);
  } catch {
    return "[unprintable object]";
  }
}

/**
 * Validate and parse a port option into its canonical string form ("1".."65535").
 *
 * @param {number|string} port
 * @returns {string}
 */
function parseExpectedPort(port) {
  const portStr = typeof port === "number" ? String(port) : typeof port === "string" ? port.trim() : "";
  if (!/^\d+$/.test(portStr)) {
    throw new UrlValidationError(`Invalid expectedPort: ${safeDescribe(port)}`, "ERR_INVALID_PORT");
  }
  const portNum = Number(portStr);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new UrlValidationError(`Out-of-range expectedPort: ${safeDescribe(port)}`, "ERR_INVALID_PORT");
  }
  return String(portNum);
}

/**
 * Parse a single URL strictly with `new URL()` and enforce the A11Y-1.5 local HTTP boundary.
 *
 * @param {string} rawUrl
 * @param {{ expectedOrigin?: string, expectedPort?: number|string }} [options]
 * @returns {{ parsed: URL, href: string, origin: string, effectivePort: string }}
 */
function parseAndVerifyLocalUrl(rawUrl, options = {}) {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    throw new UrlValidationError("URL must be a non-empty string", "ERR_INVALID_URL");
  }
  if (CONTROL_CHAR_RE.test(rawUrl) || WHITESPACE_RE.test(rawUrl)) {
    throw new UrlValidationError("URL must not contain control characters or whitespace", "ERR_INVALID_URL");
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UrlValidationError("Malformed URL", "ERR_INVALID_URL");
  }

  if (parsed.protocol !== "http:") {
    throw new UrlValidationError(`Disallowed protocol ${parsed.protocol}; only http: is permitted`, "ERR_DISALLOWED_PROTOCOL");
  }

  const authorityMatch = HTTP_AUTHORITY_RE.exec(rawUrl);
  if (!authorityMatch) {
    throw new UrlValidationError("URL must include explicit // authority", "ERR_INVALID_URL");
  }
  const rawAuthority = authorityMatch[1];

  if (parsed.username !== "" || parsed.password !== "" || /[@\\\s]/.test(rawAuthority)) {
    throw new UrlValidationError("Embedded credentials or authority delimiters are not permitted in URLs", "ERR_URL_CREDENTIALS");
  }

  if (rawAuthority.startsWith("[")) {
    throw new UrlValidationError(`Disallowed IPv6 host in URL: ${rawUrl}`, "ERR_DISALLOWED_HOST");
  }

  const authorityParts = rawAuthority.split(":");
  if (authorityParts.length > 2) {
    throw new UrlValidationError(`Malformed authority in URL: ${rawUrl}`, "ERR_INVALID_URL");
  }

  const [rawHost, rawPort] = authorityParts;
  if (!LITERAL_HOST_RE.test(rawHost) || !ALLOWED_HOSTNAMES.has(parsed.hostname)) {
    throw new UrlValidationError(`Disallowed host ${parsed.hostname}; only localhost or 127.0.0.1 is permitted`, "ERR_DISALLOWED_HOST");
  }

  if (rawPort !== undefined) {
    if (!/^\d+$/.test(rawPort)) {
      throw new UrlValidationError(`Invalid port in URL: ${rawUrl}`, "ERR_INVALID_PORT");
    }
    const portNum = Number(rawPort);
    if (portNum < 1 || portNum > 65535) {
      throw new UrlValidationError(`Invalid port ${rawPort} in URL: ${rawUrl}`, "ERR_INVALID_PORT");
    }
  }

  const effectivePort = parsed.port || "80";

  if (options?.expectedOrigin !== undefined && options.expectedOrigin !== null) {
    const expected = parseAndVerifyLocalUrl(options.expectedOrigin);
    if (parsed.origin !== expected.origin) {
      throw new UrlValidationError(
        `URL origin ${parsed.origin} does not match approved local origin ${expected.origin}`,
        "ERR_ORIGIN_MISMATCH",
      );
    }
  }

  if (options?.expectedPort !== undefined && options.expectedPort !== null) {
    const expectedPort = parseExpectedPort(options.expectedPort);
    if (effectivePort !== expectedPort) {
      throw new UrlValidationError(
        `URL port ${effectivePort} does not match expected preview port ${expectedPort}`,
        "ERR_PORT_MISMATCH",
      );
    }
  }

  return {
    parsed,
    href: parsed.href,
    origin: parsed.origin,
    effectivePort,
  };
}

/**
 * Validate a single local preview URL and return its normalized href string.
 *
 * @param {string} rawUrl
 * @param {{ expectedOrigin?: string, expectedPort?: number|string }} [options]
 * @returns {string}
 */
export function validateLocalUrl(rawUrl, options = {}) {
  return parseAndVerifyLocalUrl(rawUrl, options).href;
}

/**
 * Validate a non-empty list of local preview URLs and return an array of separate normalized URL strings.
 *
 * @param {string[]} urls
 * @param {{ expectedOrigin?: string, expectedPort?: number|string }} [options]
 * @returns {string[]}
 */
export function validateUrlList(urls, options = {}) {
  if (!Array.isArray(urls) || urls.length === 0) {
    throw new UrlValidationError("urls must be a non-empty array of local HTTP URLs", "ERR_INVALID_URL_LIST");
  }
  const normalized = Array.from(urls, (entry) => validateLocalUrl(entry, options));
  if (new Set(normalized).size !== normalized.length) {
    throw new UrlValidationError("Duplicate normalized preview URL in urls[]", "ERR_DUPLICATE_TARGET");
  }
  return normalized;
}

/**
 * Validate `urls[]` and optional `wait_on` from a preview target configuration, returning
 * discrete normalized URL string arrays safe for argv invocation.
 *
 * @param {{ urls?: string[], wait_on?: string|null, waitOn?: string|null }} config
 * @param {{ expectedOrigin?: string, expectedPort?: number|string }} [options]
 * @returns {{ urls: string[], urlArgs: string[], waitOn: string|null, waitOnArgs: string[] }}
 */
export function validateTargetUrls(config, options = {}) {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new UrlValidationError("Target URL config must be an object", "ERR_INVALID_CONFIG");
  }

  const urls = validateUrlList(Object.hasOwn(config, "urls") ? config.urls : undefined, options);
  const rawWaitOn = Object.hasOwn(config, "wait_on")
    ? config.wait_on
    : Object.hasOwn(config, "waitOn")
      ? config.waitOn
      : undefined;
  const waitOn = rawWaitOn === undefined || rawWaitOn === null
    ? null
    : validateLocalUrl(rawWaitOn, options);

  return {
    urls,
    urlArgs: [...urls],
    waitOn,
    waitOnArgs: waitOn === null ? [] : [waitOn],
  };
}

/**
 * Canonicalize an approved local preview URL, optionally rewriting an ephemeral loopback host/port
 * back to `declaredOrigin` while preserving the exact path, query string, and client hash route.
 *
 * @param {string} rawUrl
 * @param {string|null} [declaredOrigin]
 * @returns {string}
 */
export function normalizeTargetUrl(rawUrl, declaredOrigin = undefined) {
  const { parsed } = parseAndVerifyLocalUrl(rawUrl);

  if (declaredOrigin === undefined || declaredOrigin === null) {
    return parsed.href;
  }

  const targetOrigin = parseAndVerifyLocalUrl(declaredOrigin);
  const canonical = new URL(parsed.href);
  canonical.protocol = targetOrigin.parsed.protocol;
  canonical.hostname = targetOrigin.parsed.hostname;
  canonical.port = targetOrigin.parsed.port;
  return canonical.href;
}

/**
 * Read an HTTP header value without traversing object prototypes.
 *
 * @param {Record<string, string|string[]|undefined>|undefined} headers
 * @param {string} name
 * @returns {string|string[]|undefined}
 */
function readHeader(headers, name) {
  if (!headers || typeof headers !== "object") {
    return undefined;
  }
  if (Object.hasOwn(headers, name)) {
    return headers[name];
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

/**
 * Resolve and validate a `Location` redirect header against the approved local preview origin.
 *
 * @param {string|string[]|undefined} rawLocation
 * @param {URL} currentParsed
 * @param {{ expectedOrigin: string, expectedPort?: number|string }} boundaryOptions
 * @returns {{ url: string, parsed: URL }}
 */
function resolveRedirectTarget(rawLocation, currentParsed, boundaryOptions) {
  if (typeof rawLocation !== "string" || rawLocation.length === 0) {
    throw new UrlValidationError("Redirect response is missing a valid Location header", "ERR_MISSING_REDIRECT_LOCATION");
  }
  if (CONTROL_CHAR_RE.test(rawLocation) || WHITESPACE_RE.test(rawLocation)) {
    throw new UrlValidationError("Redirect Location contains control characters or whitespace", "ERR_REDIRECT_BOUNDARY");
  }

  let verified;
  if (EXPLICIT_SCHEME_RE.test(rawLocation)) {
    verified = parseAndVerifyLocalUrl(rawLocation, boundaryOptions);
  } else if (rawLocation.startsWith("//")) {
    verified = parseAndVerifyLocalUrl(`http:${rawLocation}`, boundaryOptions);
  } else {
    let resolved;
    try {
      resolved = new URL(rawLocation, currentParsed.href);
    } catch {
      throw new UrlValidationError("Malformed redirect Location", "ERR_REDIRECT_BOUNDARY");
    }
    verified = parseAndVerifyLocalUrl(resolved.href, boundaryOptions);
  }

  if (!rawLocation.includes("#") && currentParsed.hash) {
    const withHash = new URL(verified.href);
    withHash.hash = currentParsed.hash;
    verified = parseAndVerifyLocalUrl(withHash.href, boundaryOptions);
  }

  return {
    url: verified.href,
    parsed: verified.parsed,
  };
}

/**
 * Perform a single non-redirect-following HTTP request using an injectable `http.request`-compatible transport.
 *
 * @param {URL} targetUrl
 * @param {{ method: string, timeoutMs: number, httpRequest: typeof http.request }} options
 * @returns {Promise<{ status: number, location: string|string[]|undefined }>}
 */
function requestSingleHttpHop(targetUrl, { method, timeoutMs, httpRequest }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let cleanedUp = false;
    let req = null;
    let resRef = null;
    let wallTimer = null;

    const cleanup = () => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      if (wallTimer !== null) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
      if (resRef && typeof resRef.destroy === "function" && !resRef.destroyed) {
        resRef.destroy();
      }
      if (req && typeof req.destroy === "function" && !req.destroyed) {
        req.destroy();
      }
    };

    const finishError = (err) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(err);
    };

    const finishSuccess = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve(result);
    };

    const finishTransportError = (err) => {
      if (err instanceof UrlValidationError) {
        finishError(err);
        return;
      }
      const msg = err?.message || err?.code || safeDescribe(err);
      finishError(new UrlValidationError(`HTTP probe failed for ${targetUrl.href}: ${msg}`, "ERR_REQUEST_FAILED"));
    };

    const onTimeout = () => {
      const timeoutErr = new UrlValidationError(
        `HTTP probe timed out after ${timeoutMs}ms for ${targetUrl.href}`,
        "ERR_REQUEST_TIMEOUT",
      );
      if (req && typeof req.destroy === "function" && !req.destroyed) {
        req.destroy(timeoutErr);
      }
      finishError(timeoutErr);
    };

    wallTimer = setTimeout(onTimeout, timeoutMs);

    try {
      req = httpRequest(
        {
          protocol: "http:",
          hostname: targetUrl.hostname,
          port: Number(targetUrl.port || 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method,
          agent: false,
          headers: { Connection: "close" },
          timeout: timeoutMs,
        },
        (res) => {
          resRef = res;
          if (res && typeof res.on === "function") {
            res.on("error", () => {});
          }
          if (settled) {
            if (res && typeof res.destroy === "function" && !res.destroyed) {
              res.destroy();
            }
            return;
          }
          const status = typeof res?.statusCode === "number" ? res.statusCode : 0;
          const location = readHeader(res?.headers, "location");
          finishSuccess({ status, location });
        },
      );
    } catch (err) {
      finishTransportError(err);
      return;
    }

    if (!req || typeof req.on !== "function" || typeof req.end !== "function") {
      finishError(new UrlValidationError(`HTTP transport returned an invalid ClientRequest for ${targetUrl.href}`, "ERR_REQUEST_FAILED"));
      return;
    }

    req.on("error", finishTransportError);
    req.on("timeout", onTimeout);

    if (settled) {
      if (typeof req.destroy === "function" && !req.destroyed) {
        req.destroy();
      }
      return;
    }

    req.end();
  });
}

/**
 * Probe a local preview URL using manual HTTP redirect inspection, allowing redirects only to
 * `http:` on the exact approved local preview origin and port, enforcing max redirect hops,
 * and returning the resolved post-redirect `actualUrl` and HTTP status.
 *
 * @param {string} rawUrl
 * @param {{
 *   expectedOrigin?: string,
 *   expectedPort?: number|string,
 *   maxRedirects?: number,
 *   timeoutMs?: number,
 *   nowFn?: () => number,
 *   method?: "GET"|"HEAD",
 *   httpRequest?: typeof http.request
 * }} [opts]
 * @returns {Promise<{
 *   actualUrl: string,
 *   status: number,
 *   ok: boolean,
 *   redirectCount: number,
 *   redirectChain: Array<{ from: string, to: string, status: number }>
 * }>}
 */
export async function probeLocalUrlRedirectBoundary(rawUrl, opts = {}) {
  if (opts !== undefined && opts !== null && (typeof opts !== "object" || Array.isArray(opts))) {
    throw new UrlValidationError(`Invalid probe options: ${safeDescribe(opts)}`, "ERR_INVALID_OPTIONS");
  }

  const maxRedirects = opts?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
    throw new UrlValidationError(`Invalid maxRedirects: ${safeDescribe(maxRedirects)}`, "ERR_INVALID_OPTIONS");
  }

  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new UrlValidationError(`Invalid timeoutMs: ${safeDescribe(timeoutMs)}`, "ERR_INVALID_OPTIONS");
  }

  const rawMethod = opts?.method === undefined || opts?.method === null ? "GET" : opts.method;
  const method = typeof rawMethod === "string" ? rawMethod.toUpperCase() : "";
  if (!ALLOWED_PROBE_METHODS.has(method)) {
    throw new UrlValidationError(`Unsupported HTTP probe method: ${safeDescribe(opts?.method)}`, "ERR_INVALID_OPTIONS");
  }

  const httpRequest = opts?.httpRequest === undefined ? http.request : opts.httpRequest;
  if (typeof httpRequest !== "function") {
    throw new UrlValidationError("httpRequest option must be a function", "ERR_INVALID_OPTIONS");
  }

  const initial = parseAndVerifyLocalUrl(rawUrl, {
    expectedOrigin: opts?.expectedOrigin,
    expectedPort: opts?.expectedPort,
  });
  const boundaryOptions = {
    expectedOrigin: opts?.expectedOrigin ?? initial.origin,
    expectedPort: opts?.expectedPort,
  };

  let current = initial;
  const redirectChain = [];
  const now = opts?.nowFn ?? Date.now;
  const deadline = now() + timeoutMs;
  const remaining = () => {
    const ms = deadline - now();
    if (ms <= 0) {
      throw new UrlValidationError(`HTTP probe timed out after ${timeoutMs}ms for ${initial.origin}`, "ERR_REQUEST_TIMEOUT");
    }
    return ms;
  };

  while (true) {
    const { status, location } = await requestSingleHttpHop(current.parsed, {
      method,
      timeoutMs: remaining(),
      httpRequest,
    });
    remaining(); // A delayed callback can be delivered before the wall timer fires.

    if (REDIRECT_STATUSES.has(status)) {
      if (redirectChain.length >= maxRedirects) {
        throw new UrlValidationError(
          `Exceeded maximum redirect hops (${maxRedirects}) starting from ${initial.href}`,
          "ERR_TOO_MANY_REDIRECTS",
        );
      }

      const nextTarget = resolveRedirectTarget(location, current.parsed, boundaryOptions);
      redirectChain.push({ from: current.href, to: nextTarget.url, status });
      current = { href: nextTarget.url, parsed: nextTarget.parsed };
      continue;
    }

    return {
      actualUrl: current.href,
      status,
      ok: status >= 200 && status < 400,
      redirectCount: redirectChain.length,
      redirectChain,
    };
  }
}
