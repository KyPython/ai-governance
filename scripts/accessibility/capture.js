/**
 * Accessibility enforcement — isolated container build/preview orchestration,
 * binary SHA-256 verification, readiness redirect-boundary polling, and
 * multi-URL `@axe-core/cli` + `@lhci/cli` deterministic capture.
 *
 * The host orchestrator uses Node 22 built-ins. Only scanner children load pinned packages.
 * Implements A11Y-1.5, A11Y-1.7, A11Y-1.8, A11Y-2.2, A11Y-2.4, A11Y-10.1, A11Y-10.2, A11Y-10.4.
 */

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_VIEWPORT,
  DEFAULT_WAIT_ON_TIMEOUT_MS,
  parseYaml,
  validateA11yConfig,
} from "./classify.js";
import {
  appendStageError,
  assertSafeEvidenceRoot,
  finalizeEvidenceManifest,
  formatEvidenceGithubOutputs,
  isSameOrInside,
  readRegularFileSafe,
  recordUrlEvidence,
  sha256Bytes,
  writeGithubOutputSafe,
  writeRegularFileSafe,
} from "./evidence.js";
import {
  UrlValidationError,
  normalizeTargetUrl,
  probeLocalUrlRedirectBoundary,
  validateLocalUrl,
  validateTargetUrls,
} from "./url-validate.js";

const CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CONTROL_OR_NEWLINE_RE = /[\x00-\x1f\x7f]/;
const SENSITIVE_ENV_KEY_RE =
  /^(?:GITHUB_|ACTIONS_|RUNNER_|GH_TOKEN$|NPM_TOKEN$|NODE_AUTH_TOKEN$|YARN_NPM_AUTH_TOKEN$|AWS_|GOOGLE_|GCP_|AZURE_|DOCKER_|SSH_|LD_PRELOAD$|LD_LIBRARY_PATH$|NODE_OPTIONS$|BASH_ENV$|ENV$|CDPATH$)|(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|API_KEY|ACCESS_KEY|AUTH_KEY|SIGNATURE)/i;

const FORBIDDEN_SECRET_SEGMENTS = new Set([
  ".ssh",
  ".aws",
  ".docker",
  ".kube",
  ".gnupg",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".git-credentials",
  ".env",
  "_github_workflow",
  "_runner_file_commands",
  "github_env",
  "github_path",
  "github_output",
  "github_state",
  "github_step_summary",
  "github_event_path",
  "github_action_path",
]);

const RUNNER_CONTROL_PATH_ENV_KEYS = new Set([
  "GITHUB_ENV",
  "GITHUB_PATH",
  "GITHUB_OUTPUT",
  "GITHUB_STATE",
  "GITHUB_STEP_SUMMARY",
  "GITHUB_EVENT_PATH",
  "GITHUB_ACTION_PATH",
]);

const FORBIDDEN_SYSTEM_PATHS = [
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/var/run",
  "/run",
  "/etc/shadow",
  "/etc/passwd",
  "/root",
  "/proc",
  "/sys",
  "/dev",
];

const DISALLOWED_EXTRA_FLAG_PREFIXES = [
  "--privileged",
  "--cap-add",
  "--network",
  "--net",
  "--pid",
  "--ipc",
  "--uts",
  "--userns",
  "--env-file",
  "--security-opt",
  "--volume",
  "--mount",
  "--user",
  "--publish",
  "--publish-all",
  "--env",
];

const DISALLOWED_EXTRA_SHORT_FLAGS = new Set(["-v", "-u", "-p", "-P", "-e"]);

/**
 * Error thrown on isolation, binary verification, or capture contract violations.
 */
export class CaptureError extends Error {
  /**
   * @param {string} message
   * @param {string} [code="ERR_CAPTURE"]
   */
  constructor(message, code = "ERR_CAPTURE") {
    super(message);
    this.name = "CaptureError";
    this.code = code;
  }
}

/**
 * Resolve a path through its deepest existing ancestor using `fs.realpathSync`,
 * failing closed on symlinks at the target path itself.
 *
 * @param {string} targetPath
 * @returns {string}
 */
function resolveRealishPath(targetPath) {
  if (typeof targetPath !== "string" || targetPath.trim() === "" || targetPath.includes("\0")) {
    throw new CaptureError("Path must be a non-empty string without null bytes", "ERR_INVALID_PATH");
  }
  const abs = path.resolve(targetPath);
  const tail = [];
  let cursor = abs;

  while (true) {
    try {
      const stat = fs.lstatSync(cursor);
      if (tail.length === 0 && stat.isSymbolicLink()) {
        throw new CaptureError(`Refusing symlink mount path '${targetPath}'`, "ERR_SYMLINK_MOUNT");
      }
      const realBase = fs.realpathSync(cursor);
      return tail.length === 0 ? realBase : path.join(realBase, ...tail.reverse());
    } catch (err) {
      if (err?.code === "EPERM" || err?.code === "EACCES") {
        throw new CaptureError(
          `Refusing inaccessible or protected mount path '${targetPath}' (${err.code})`,
          "ERR_FORBIDDEN_MOUNT",
        );
      }
      if (err?.code !== "ENOENT") {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Resolve all comparable canonical variants of a protected reference path, safely
 * handling paths whose leaf `lstat` returns `EPERM`/`EACCES` under OS sandboxes.
 *
 * @param {string} protectedPath
 * @returns {string[]}
 */
function resolveProtectedPathVariants(protectedPath) {
  const abs = path.resolve(protectedPath);
  const variants = new Set([abs]);
  const tail = [];
  let cursor = abs;

  while (true) {
    try {
      fs.lstatSync(cursor);
      const realBase = fs.realpathSync(cursor);
      variants.add(tail.length === 0 ? realBase : path.join(realBase, ...tail.reverse()));
      break;
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "EPERM" && err?.code !== "EACCES") {
        break;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        break;
      }
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }

  return [...variants];
}

/**
 * Validate a TCP port integer (1..65535).
 *
 * @param {unknown} port
 * @param {string} label
 * @returns {number}
 */
function assertValidPort(port, label = "port") {
  const num =
    typeof port === "number"
      ? port
      : typeof port === "string" && /^\d+$/.test(port.trim())
        ? Number(port.trim())
        : NaN;
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new CaptureError(`Invalid ${label}: ${String(port)}`, "ERR_INVALID_PORT");
  }
  return num;
}

/**
 * Pre-allocate an ephemeral free TCP port on loopback (`127.0.0.1`) before launching
 * any PR-controlled container (A11Y-1.8).
 *
 * @param {{ host?: string, portAllocator?: () => Promise<number> | number }} [options]
 * @returns {Promise<number>}
 */
export async function allocateLoopbackPort(options = {}) {
  const host = options?.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new CaptureError(`Loopback port allocation restricted to 127.0.0.1/localhost (got ${host})`, "ERR_INVALID_HOST");
  }
  if (typeof options?.portAllocator === "function") {
    const allocated = await options.portAllocator();
    return assertValidPort(allocated, "allocated loopback port");
  }

  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (err) => {
      reject(new CaptureError(`Failed to allocate loopback port: ${err.message}`, "ERR_PORT_ALLOCATION"));
    });
    server.listen(0, host, () => {
      const addr = server.address();
      const port = addr && typeof addr === "object" ? addr.port : null;
      server.close((closeErr) => {
        if (closeErr) {
          reject(new CaptureError(`Failed closing port probe socket: ${closeErr.message}`, "ERR_PORT_ALLOCATION"));
          return;
        }
        try {
          resolve(assertValidPort(port, "allocated loopback port"));
        } catch (err) {
          reject(err);
        }
      });
    });
  });
}

/**
 * Strip GitHub Actions runner control vars, `GITHUB_*`, `ACTIONS_*`, `RUNNER_*`,
 * tokens, secrets, credentials, and dangerous runtime injection vars from an env map
 * before passing into PR-controlled containers or child processes (A11Y-1.8).
 *
 * When `ambient` / `dropInvalid` is true (host `process.env` fallback for scanner
 * subprocesses), keys failing `ENV_KEY_RE` (e.g. `BASH_FUNC_*`) or values with control
 * characters are dropped cleanly; explicit `containerEnv` keeps strict fail-closed checks.
 *
 * @param {Record<string, unknown> | null | undefined} rawEnv
 * @param {{ ambient?: boolean, dropInvalid?: boolean }} [options]
 * @returns {Record<string, string>}
 */
export function sanitizeContainerEnv(rawEnv = {}, options = {}) {
  if (rawEnv === null || rawEnv === undefined) {
    return {};
  }
  if (typeof rawEnv !== "object" || Array.isArray(rawEnv)) {
    throw new TypeError("env must be a plain key-value object");
  }
  const tolerateAmbientInvalid = Boolean(options?.ambient || options?.dropInvalid);
  const clean = {};
  for (const [key, rawVal] of Object.entries(rawEnv)) {
    if (!ENV_KEY_RE.test(key)) {
      if (tolerateAmbientInvalid) {
        continue;
      }
      throw new CaptureError(`Invalid environment variable name '${key}'`, "ERR_INVALID_ENV");
    }
    if (SENSITIVE_ENV_KEY_RE.test(key)) {
      continue;
    }
    if (rawVal === undefined || rawVal === null) {
      continue;
    }
    const val = String(rawVal);
    if (CONTROL_OR_NEWLINE_RE.test(val)) {
      if (tolerateAmbientInvalid) {
        continue;
      }
      throw new CaptureError(`Environment variable '${key}' contains forbidden control characters`, "ERR_INVALID_ENV");
    }
    clean[key] = val;
  }
  return clean;
}

/**
 * Parse a bind-mount spec `{ source, target, readOnly }` or `"src:dst[:mode]"` and fail closed
 * if it touches `$RUNNER_TEMP/gate/`, `evidenceRoot`, `/var/run/docker.sock`, `GITHUB_*` files,
 * secrets, parent directories, or symlinks (A11Y-1.8).
 *
 * @param {{ source: string, target: string, readOnly?: boolean } | string} mountSpec
 * @param {{
 *   gateDir?: string | null,
 *   evidenceRoot?: string | null,
 *   runnerEnv?: Record<string, string | undefined>
 * }} [context]
 * @returns {{ source: string, target: string, readOnly: boolean }}
 */
export function validateContainerMount(mountSpec, context = {}) {
  let source;
  let target;
  let readOnly = false;

  if (typeof mountSpec === "string") {
    const parts = mountSpec.split(":");
    if (parts.length < 2 || parts.length > 3) {
      throw new CaptureError(`Malformed bind mount specification '${mountSpec}'`, "ERR_FORBIDDEN_MOUNT");
    }
    [source, target] = parts;
    readOnly = parts[2] === "ro";
  } else if (mountSpec && typeof mountSpec === "object" && !Array.isArray(mountSpec)) {
    source = mountSpec.source;
    target = mountSpec.target;
    readOnly = Boolean(mountSpec.readOnly);
  } else {
    throw new CaptureError("Mount specification must be an object or string", "ERR_FORBIDDEN_MOUNT");
  }

  for (const [label, p] of [["source", source], ["target", target]]) {
    if (
      typeof p !== "string" ||
      p.trim() === "" ||
      !path.isAbsolute(p) ||
      p.includes(",") ||
      CONTROL_OR_NEWLINE_RE.test(p)
    ) {
      throw new CaptureError(`Invalid mount ${label} path '${String(p)}'`, "ERR_FORBIDDEN_MOUNT");
    }
  }

  // Reject symlinks directly or via realpath redirection
  const absSource = path.resolve(source);
  const realSource = resolveRealishPath(absSource);
  if (absSource === "/" || realSource === "/") {
    throw new CaptureError("Refusing root filesystem '/' mount into container", "ERR_FORBIDDEN_MOUNT");
  }

  // Reject secret/credential segments in either raw or resolved path
  for (const candidatePath of [absSource, realSource]) {
    const segments = candidatePath.split(path.sep).filter(Boolean);
    for (const seg of segments) {
      const lower = seg.toLowerCase();
      if (FORBIDDEN_SECRET_SEGMENTS.has(lower) || lower.startsWith(".env")) {
        throw new CaptureError(
          `Refusing forbidden mount touching sensitive path segment '${seg}' (${source})`,
          "ERR_FORBIDDEN_MOUNT",
        );
      }
    }
  }

  const runnerEnv = context?.runnerEnv ?? process.env;
  const runnerTemp = runnerEnv?.RUNNER_TEMP ? String(runnerEnv.RUNNER_TEMP) : null;
  const forbiddenPaths = [...FORBIDDEN_SYSTEM_PATHS];

  if (context?.gateDir) {
    forbiddenPaths.push(context.gateDir);
  }
  if (context?.evidenceRoot) {
    forbiddenPaths.push(context.evidenceRoot);
  }
  if (runnerTemp) {
    forbiddenPaths.push(path.join(runnerTemp, "gate"));
    forbiddenPaths.push(path.join(runnerTemp, "evidence"));
  }

  for (const [key, val] of Object.entries(runnerEnv || {})) {
    if (
      RUNNER_CONTROL_PATH_ENV_KEYS.has(key.toUpperCase()) &&
      typeof val === "string" &&
      path.isAbsolute(val)
    ) {
      forbiddenPaths.push(val);
    }
  }

  for (const forbidden of forbiddenPaths) {
    for (const forbiddenVariant of resolveProtectedPathVariants(forbidden)) {
      if (
        isSameOrInside(forbiddenVariant, absSource) ||
        isSameOrInside(absSource, forbiddenVariant) ||
        isSameOrInside(forbiddenVariant, realSource) ||
        isSameOrInside(realSource, forbiddenVariant)
      ) {
        throw new CaptureError(
          `Refusing forbidden container bind mount '${source}' overlapping protected path '${forbidden}'`,
          "ERR_FORBIDDEN_MOUNT",
        );
      }
    }
  }

  return {
    source: realSource,
    target: path.posix.normalize(target),
    readOnly,
  };
}

/**
 * Return true if a UID/GID segment denotes root (`"root"` or numeric `0`, e.g. `"00"`).
 *
 * @param {string} part
 * @returns {boolean}
 */
function isRootPrincipalPart(part) {
  return part.toLowerCase() === "root" || (/^\d+$/.test(part) && Number(part) === 0);
}

/**
 * Resolve and validate non-root UID:GID for `--user`. Never allows root (`0`, `00`, or `root`).
 *
 * @param {string | undefined | null} requestedUser
 * @returns {string}
 */
function resolveNonRootContainerUser(requestedUser) {
  let candidate = requestedUser;
  if (candidate === undefined || candidate === null) {
    const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
    const gid = typeof process.getgid === "function" ? process.getgid() : 1000;
    candidate = uid > 0 && gid > 0 ? `${uid}:${gid}` : "65532:65532";
  }
  if (typeof candidate !== "string" || candidate.trim() === "" || CONTROL_OR_NEWLINE_RE.test(candidate)) {
    throw new CaptureError(`Invalid container user '${String(candidate)}'`, "ERR_ROOT_USER_FORBIDDEN");
  }
  const trimmed = candidate.trim();
  const [uidPart, gidPart] = trimmed.split(":");
  if (!uidPart || isRootPrincipalPart(uidPart)) {
    throw new CaptureError(`Container must run as non-root user (got '${trimmed}')`, "ERR_ROOT_USER_FORBIDDEN");
  }
  if (gidPart !== undefined && (gidPart === "" || isRootPrincipalPart(gidPart))) {
    throw new CaptureError(`Container must run with non-root group (got '${trimmed}')`, "ERR_ROOT_USER_FORBIDDEN");
  }
  if (!/^(?:\d+|[A-Za-z_][A-Za-z0-9_.-]*)(?::(?:\d+|[A-Za-z_][A-Za-z0-9_.-]*))?$/.test(trimmed)) {
    throw new CaptureError(`Malformed container user '${trimmed}'`, "ERR_ROOT_USER_FORBIDDEN");
  }
  return trimmed;
}

/**
 * Validate extra container flags do not introduce privilege escalation, mounts, or env leaks.
 *
 * @param {string[]} extraArgs
 */
function assertSafeExtraArgs(extraArgs) {
  if (!Array.isArray(extraArgs)) {
    throw new TypeError("extraArgs must be an array");
  }
  for (const arg of extraArgs) {
    if (typeof arg !== "string" || CONTROL_OR_NEWLINE_RE.test(arg)) {
      throw new CaptureError("Invalid container extra argument", "ERR_FORBIDDEN_FLAG");
    }
    const flagName = arg.split("=", 1)[0];
    if (DISALLOWED_EXTRA_SHORT_FLAGS.has(flagName)) {
      throw new CaptureError(`Forbidden container flag '${arg}'`, "ERR_FORBIDDEN_FLAG");
    }
    if (DISALLOWED_EXTRA_FLAG_PREFIXES.some((prefix) => flagName === prefix)) {
      throw new CaptureError(`Forbidden container flag '${arg}'`, "ERR_FORBIDDEN_FLAG");
    }
  }
}

/**
 * Build hardened `docker run` CLI arguments for executing PR-controlled `build` and `preview`
 * inside an unprivileged non-root container (`--cap-drop=ALL`, `--security-opt=no-new-privileges`,
 * `--read-only`, tmpfs scratch, `-p 127.0.0.1:<hostPort>:<containerPort>`, stripped env,
 * and fail-closed bind-mount verification) (A11Y-1.8).
 *
 * @param {{
 *   image: string,
 *   containerName: string,
 *   hostPort: number,
 *   containerPort: number,
 *   workspaceDir: string,
 *   targetWorkdir?: string,
 *   gateDir?: string | null,
 *   evidenceRoot?: string | null,
 *   user?: string,
 *   buildCommand: string,
 *   previewCommand: string,
 *   env?: Record<string, unknown>,
 *   extraMounts?: Array<{ source: string, target: string, readOnly?: boolean } | string>,
 *   extraArgs?: string[],
 *   runnerEnv?: Record<string, string | undefined>
 * }} opts
 * @returns {string[]}
 */
export function buildContainerRunArgs(opts) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    throw new TypeError("buildContainerRunArgs options must be a plain object");
  }
  const {
    image,
    containerName,
    hostPort,
    containerPort,
    workspaceDir,
    targetWorkdir = "/workspace",
    gateDir = null,
    evidenceRoot = null,
    user,
    buildCommand,
    previewCommand,
    env = {},
    extraMounts = [],
    extraArgs = [],
    runnerEnv = process.env,
  } = opts;

  if (
    typeof image !== "string" ||
    image.trim() === "" ||
    image.trim().startsWith("-") ||
    /\s/.test(image) ||
    CONTROL_OR_NEWLINE_RE.test(image)
  ) {
    throw new CaptureError(`Invalid container image '${String(image)}'`, "ERR_INVALID_IMAGE");
  }
  const cleanImage = image.trim();
  const lastSegment = cleanImage.split("/").pop() || "";
  if (
    !cleanImage.includes("@sha256:") &&
    (!lastSegment.includes(":") || lastSegment.endsWith(":latest"))
  ) {
    throw new CaptureError(
      `Container image '${cleanImage}' must use a pinned tag or @sha256 digest (not :latest)`,
      "ERR_UNPINNED_IMAGE",
    );
  }

  if (typeof containerName !== "string" || !CONTAINER_NAME_RE.test(containerName)) {
    throw new CaptureError(`Invalid containerName '${String(containerName)}'`, "ERR_INVALID_NAME");
  }

  const validHostPort = assertValidPort(hostPort, "hostPort");
  const validContainerPort = assertValidPort(containerPort, "containerPort");
  const resolvedUser = resolveNonRootContainerUser(user);

  if (typeof buildCommand !== "string" || buildCommand.trim() === "" || buildCommand.includes("\0")) {
    throw new CaptureError("buildCommand must be a non-empty string", "ERR_INVALID_COMMAND");
  }
  if (typeof previewCommand !== "string" || previewCommand.trim() === "" || previewCommand.includes("\0")) {
    throw new CaptureError("previewCommand must be a non-empty string", "ERR_INVALID_COMMAND");
  }

  assertSafeExtraArgs(extraArgs);

  const validWorkspace = validateContainerMount(
    { source: workspaceDir, target: targetWorkdir, readOnly: false },
    { gateDir, evidenceRoot, runnerEnv },
  );

  if (!Array.isArray(extraMounts)) {
    throw new TypeError("extraMounts must be an array");
  }
  const validatedExtras = extraMounts.map((m) =>
    validateContainerMount(m, { gateDir, evidenceRoot, runnerEnv }),
  );

  const sanitizedUserEnv = sanitizeContainerEnv(env);
  const mergedEnv = {
    CI: "true",
    HOME: "/tmp",
    npm_config_cache: "/tmp/.npm",
    ...sanitizedUserEnv,
    PORT: String(validContainerPort),
    HOST: "0.0.0.0",
  };

  const args = [
    "run",
    "-d",
    "--name",
    containerName,
    "--init",
    "--user",
    resolvedUser,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev",
    "--tmpfs",
    "/var/tmp:rw,nosuid,nodev",
    "-p",
    `127.0.0.1:${validHostPort}:${validContainerPort}`,
    "--mount",
    `type=bind,src=${validWorkspace.source},dst=${validWorkspace.target}${validWorkspace.readOnly ? ",readonly" : ""}`,
  ];

  for (const m of validatedExtras) {
    args.push(
      "--mount",
      `type=bind,src=${m.source},dst=${m.target}${m.readOnly ? ",readonly" : ""}`,
    );
  }

  args.push("--workdir", validWorkspace.target);

  for (const [k, v] of Object.entries(mergedEnv)) {
    args.push("--env", `${k}=${v}`);
  }

  args.push(...extraArgs);

  args.push(
    cleanImage,
    "sh",
    "-ec",
    'eval "$1" && exec sh -c "$2"',
    "a11y-container",
    buildCommand.trim(),
    previewCommand.trim(),
  );

  return args;
}

/**
 * Verify a browser or driver binary's SHA-256 digest and optional pinned version
 * BEFORE invoking any accessibility scanner (A11Y-1.7).
 *
 * @param {{
 *   name: string,
 *   binaryPath: string,
 *   expectedSha256: string,
 *   expectedVersion?: string | null,
 *   actualVersion?: string | null
 * }} params
 * @returns {{
 *   name: string,
 *   binaryPath: string,
 *   resolvedPath: string,
 *   sha256: string,
 *   version: string | null,
 *   verified: true
 * }}
 */
export function verifyBinaryDigest({
  name,
  binaryPath,
  expectedSha256,
  expectedVersion = null,
  actualVersion = null,
}) {
  if (typeof name !== "string" || name.trim() === "") {
    throw new CaptureError("Binary name must be a non-empty string", "ERR_INVALID_BINARY");
  }
  if (typeof binaryPath !== "string" || binaryPath.trim() === "") {
    throw new CaptureError(`Missing binary path for '${name}'`, "ERR_BINARY_MISSING");
  }
  if (typeof expectedSha256 !== "string" || !/^[0-9a-f]{64}$/i.test(expectedSha256.trim())) {
    throw new CaptureError(
      `Invalid expectedSha256 for '${name}'; expected 64-char hex digest`,
      "ERR_INVALID_DIGEST",
    );
  }

  const normalizedExpected = expectedSha256.trim().toLowerCase();
  let resolvedPath;
  let stat;
  try {
    resolvedPath = fs.realpathSync(binaryPath);
    stat = fs.statSync(resolvedPath);
  } catch (err) {
    throw new CaptureError(
      `Cannot access ${name} binary '${binaryPath}': ${err.message}`,
      "ERR_BINARY_MISSING",
    );
  }

  if (!stat.isFile()) {
    throw new CaptureError(
      `${name} binary path '${binaryPath}' does not resolve to a regular file`,
      "ERR_BINARY_MISSING",
    );
  }

  const bytes = fs.readFileSync(resolvedPath);
  const actualSha = crypto.createHash("sha256").update(bytes).digest("hex");
  const expectedBuf = Buffer.from(normalizedExpected, "hex");
  const actualBuf = Buffer.from(actualSha, "hex");

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new CaptureError(
      `${name} binary SHA-256 mismatch at '${binaryPath}': expected ${normalizedExpected}, got ${actualSha}`,
      "ERR_BINARY_DIGEST_MISMATCH",
    );
  }

  if (
    expectedVersion !== null &&
    expectedVersion !== undefined &&
    actualVersion !== null &&
    actualVersion !== undefined &&
    String(expectedVersion).trim() !== String(actualVersion).trim()
  ) {
    throw new CaptureError(
      `${name} version mismatch: expected ${expectedVersion}, got ${actualVersion}`,
      "ERR_BINARY_VERSION_MISMATCH",
    );
  }

  return {
    name: name.trim(),
    binaryPath,
    resolvedPath,
    sha256: actualSha,
    version: actualVersion !== null && actualVersion !== undefined
      ? String(actualVersion).trim()
      : expectedVersion !== null && expectedVersion !== undefined
        ? String(expectedVersion).trim()
        : null,
    verified: true,
  };
}

const REDIRECT_ABORT_CODES = new Set([
  "ERR_INVALID_URL",
  "ERR_DISALLOWED_PROTOCOL",
  "ERR_URL_CREDENTIALS",
  "ERR_DISALLOWED_HOST",
  "ERR_INVALID_PORT",
  "ERR_ORIGIN_MISMATCH",
  "ERR_PORT_MISMATCH",
  "ERR_MISSING_REDIRECT_LOCATION",
  "ERR_REDIRECT_BOUNDARY",
  "ERR_TOO_MANY_REDIRECTS",
]);

export const DEFAULT_CONTAINER_IMAGE = "node:22.14.0-bookworm-slim";
export const PINS_SCHEMA_VERSION = "a11y-pins/v1";
export const DEFAULT_WCAG_TAGS = Object.freeze(["wcag2a", "wcag21a", "wcag22a"]);
const DEFAULT_PINS_FILENAME = "pins.json";
const PIN_IDENTIFIER_RE = /^[a-z0-9-]+$/i;
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const RETRY_NUMERIC_ZERO_KEYS = [
  "retries",
  "retry",
  "maxRetries",
  "max_retries",
  "retryCount",
  "retry_count",
  "retryDelayMs",
  "retry_delay_ms",
];
const RETRY_BOOL_FALSE_KEYS = ["retryOnFailure", "retry_on_failure"];
const SINGLE_RUN_KEYS = ["numberOfRuns", "number_of_runs"];
const PIN_TOP_LEVEL_KEYS = new Set([
  "schemaVersion",
  ...RETRY_NUMERIC_ZERO_KEYS,
  ...RETRY_BOOL_FALSE_KEYS,
  ...SINGLE_RUN_KEYS,
  "axeVersion",
  "axeCliVersion",
  "axeCoreVersion",
  "lhciVersion",
  "lhciCliVersion",
  "tags",
  "axeTags",
  "rules",
  "axeRules",
  "disableRules",
  "disable_rules",
  "timings",
  "waitOnTimeoutMs",
  "wait_on_timeout",
  "pollIntervalMs",
  "poll_interval_ms",
  "urlProbeTimeoutMs",
  "url_probe_timeout_ms",
  "scanTimeoutMs",
  "scan_timeout_ms",
  "settleDelayMs",
  "settle_delay_ms",
  "emulation",
  "perUrl",
  "urls",
]);
const PIN_PER_URL_KEYS = new Set([
  ...RETRY_NUMERIC_ZERO_KEYS,
  ...RETRY_BOOL_FALSE_KEYS,
  ...SINGLE_RUN_KEYS,
  "axeVersion",
  "axeCliVersion",
  "axeCoreVersion",
  "lhciVersion",
  "lhciCliVersion",
  "tags",
  "axeTags",
  "rules",
  "axeRules",
  "disableRules",
  "disable_rules",
  "timings",
  "waitOnTimeoutMs",
  "wait_on_timeout",
  "pollIntervalMs",
  "poll_interval_ms",
  "urlProbeTimeoutMs",
  "url_probe_timeout_ms",
  "scanTimeoutMs",
  "scan_timeout_ms",
  "settleDelayMs",
  "settle_delay_ms",
  "emulation",
]);
const PIN_TIMING_KEYS = new Set([
  ...RETRY_NUMERIC_ZERO_KEYS,
  ...RETRY_BOOL_FALSE_KEYS,
  ...SINGLE_RUN_KEYS,
  "waitOnTimeoutMs",
  "wait_on_timeout",
  "pollIntervalMs",
  "poll_interval_ms",
  "urlProbeTimeoutMs",
  "url_probe_timeout_ms",
  "scanTimeoutMs",
  "scan_timeout_ms",
  "settleDelayMs",
  "settle_delay_ms",
]);

/**
 * Recursively canonicalize plain objects with sorted keys for deterministic JSON serialization.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function canonicalizeJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const entry = value[key];
      if (entry !== undefined) {
        out[key] = canonicalizeJsonValue(entry);
      }
    }
    return out;
  }
  return value;
}

/**
 * Reject any `__proto__`, `constructor`, or `prototype` own properties in parsed pin JSON.
 *
 * @param {unknown} value
 * @param {string} scopeLabel
 */
function assertNoPrototypePollution(value, scopeLabel) {
  if (!value || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoPrototypePollution(item, scopeLabel);
    }
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new CaptureError(
        `Forbidden prototype-pollution key '${key}' in ${scopeLabel}`,
        "ERR_INVALID_PINS",
      );
    }
    assertNoPrototypePollution(value[key], scopeLabel);
  }
}

/**
 * Enforce zero retries and single-run deterministic execution on a pin scope object.
 *
 * @param {Record<string, unknown>} obj
 * @param {string} scopeLabel
 */
function assertZeroRetriesBlock(obj, scopeLabel) {
  for (const key of RETRY_NUMERIC_ZERO_KEYS) {
    if (Object.hasOwn(obj, key) && obj[key] !== undefined) {
      if (obj[key] !== 0) {
        throw new CaptureError(
          `Silent retry-to-green is forbidden (${scopeLabel}.${key}=${String(obj[key])}; must be 0)`,
          "ERR_RETRY_FORBIDDEN",
        );
      }
    }
  }
  for (const key of RETRY_BOOL_FALSE_KEYS) {
    if (Object.hasOwn(obj, key) && obj[key] !== undefined) {
      if (obj[key] !== false) {
        throw new CaptureError(
          `Silent retry-to-green is forbidden (${scopeLabel}.${key}=${String(obj[key])}; must be false)`,
          "ERR_RETRY_FORBIDDEN",
        );
      }
    }
  }
  for (const key of SINGLE_RUN_KEYS) {
    if (Object.hasOwn(obj, key) && obj[key] !== undefined) {
      if (obj[key] !== 1) {
        throw new CaptureError(
          `Multi-run retry/averaging is forbidden (${scopeLabel}.${key}=${String(obj[key])}; must be 1)`,
          "ERR_RETRY_FORBIDDEN",
        );
      }
    }
  }
}

/**
 * Read a numeric timing field bounded within `[minMs, maxMs]`, checking two aliases for conflicts.
 *
 * @param {Record<string, unknown>} obj
 * @param {string[]} keys
 * @param {number} minMs
 * @param {number} maxMs
 * @param {string} scopeLabel
 * @returns {number | undefined}
 */
function readBoundedTimingMs(obj, keys, minMs, maxMs, scopeLabel) {
  let resolved;
  for (const key of keys) {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined || obj[key] === null) {
      continue;
    }
    const raw = obj[key];
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw < minMs || raw > maxMs) {
      throw new CaptureError(
        `Invalid timing '${scopeLabel}.${key}': expected number in [${minMs}, ${maxMs}]`,
        "ERR_INVALID_PINS",
      );
    }
    if (resolved !== undefined && resolved !== raw) {
      throw new CaptureError(
        `Conflicting timing aliases in '${scopeLabel}' (${keys.join("/")})`,
        "ERR_INVALID_PINS",
      );
    }
    resolved = raw;
  }
  return resolved;
}

/**
 * Parse and validate deterministic timing pins from an entry + optional `timings` sub-object.
 *
 * @param {Record<string, unknown>} entry
 * @param {string} scopeLabel
 * @param {boolean} isTopLevel
 */
function parsePinTimings(entry, scopeLabel, isTopLevel) {
  let nested = {};
  if (Object.hasOwn(entry, "timings") && entry.timings !== undefined) {
    if (!entry.timings || typeof entry.timings !== "object" || Array.isArray(entry.timings)) {
      throw new CaptureError(`'${scopeLabel}.timings' must be a plain object`, "ERR_INVALID_PINS");
    }
    for (const key of Object.keys(entry.timings)) {
      if (!PIN_TIMING_KEYS.has(key)) {
        throw new CaptureError(`Unknown timing pin key '${scopeLabel}.timings.${key}'`, "ERR_INVALID_PINS");
      }
    }
    assertZeroRetriesBlock(entry.timings, `${scopeLabel}.timings`);
    nested = entry.timings;
  }

  const pick = (keys, minMs, maxMs) => {
    const outerVal = readBoundedTimingMs(entry, keys, minMs, maxMs, scopeLabel);
    const innerVal = readBoundedTimingMs(nested, keys, minMs, maxMs, `${scopeLabel}.timings`);
    if (outerVal !== undefined && innerVal !== undefined && outerVal !== innerVal) {
      throw new CaptureError(
        `Conflicting timing values for '${keys[0]}' between '${scopeLabel}' and '${scopeLabel}.timings'`,
        "ERR_INVALID_PINS",
      );
    }
    return innerVal !== undefined ? innerVal : outerVal;
  };

  const waitOnTimeoutMs = pick(["waitOnTimeoutMs", "wait_on_timeout"], 1, 600000) ?? null;
  const pollIntervalMs = pick(["pollIntervalMs", "poll_interval_ms"], 1, 60000) ?? null;
  const urlProbeTimeoutMs = pick(["urlProbeTimeoutMs", "url_probe_timeout_ms"], 1, 600000) ?? null;
  const scanTimeoutMs = pick(["scanTimeoutMs", "scan_timeout_ms"], 1, 600000) ?? null;
  const settleDelayMsRaw = pick(["settleDelayMs", "settle_delay_ms"], 0, 30000);
  const settleDelayMs = settleDelayMsRaw !== undefined ? settleDelayMsRaw : isTopLevel ? 0 : null;

  return {
    waitOnTimeoutMs,
    pollIntervalMs,
    urlProbeTimeoutMs,
    scanTimeoutMs,
    settleDelayMs,
  };
}

/**
 * Parse and validate an identifier list (`tags` or `rules`), rejecting rule disabling.
 *
 * @param {unknown} primary
 * @param {unknown} alias
 * @param {string} fieldName
 * @param {string} scopeLabel
 * @param {{ nonEmpty?: boolean, allowEnabledMap?: boolean }} opts
 * @returns {string[] | null}
 */
function parsePinIdentifierList(primary, alias, fieldName, scopeLabel, { nonEmpty = false, allowEnabledMap = false } = {}) {
  const normalizeOne = (raw, label) => {
    if (raw === undefined || raw === null) return undefined;
    if (Array.isArray(raw)) {
      const seen = new Set();
      const out = [];
      for (const item of raw) {
        if (typeof item !== "string" || !PIN_IDENTIFIER_RE.test(item.trim())) {
          throw new CaptureError(`Invalid ${fieldName} entry '${String(item)}' in ${label}`, "ERR_INVALID_PINS");
        }
        const trimmed = item.trim();
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          out.push(trimmed);
        }
      }
      if (nonEmpty && out.length === 0) {
        throw new CaptureError(`${label} must not be empty`, "ERR_INVALID_PINS");
      }
      return out;
    }
    if (allowEnabledMap && typeof raw === "object") {
      const out = [];
      for (const [ruleId, cfg] of Object.entries(raw)) {
        if (!PIN_IDENTIFIER_RE.test(ruleId)) {
          throw new CaptureError(`Invalid rule ID '${ruleId}' in ${label}`, "ERR_INVALID_PINS");
        }
        if (cfg === false || (cfg && typeof cfg === "object" && cfg.enabled === false)) {
          throw new CaptureError(`Disabling rule '${ruleId}' in ${label} is forbidden`, "ERR_INVALID_PINS");
        }
        if (cfg !== true && (!cfg || typeof cfg !== "object" || cfg.enabled !== true)) {
          throw new CaptureError(`Rule '${ruleId}' in ${label} must set enabled: true`, "ERR_INVALID_PINS");
        }
        out.push(ruleId);
      }
      return out;
    }
    throw new CaptureError(`${label} must be an array of identifiers`, "ERR_INVALID_PINS");
  };

  const a = normalizeOne(primary, `${scopeLabel}.${fieldName}`);
  const b = normalizeOne(alias, `${scopeLabel}.axe${fieldName[0].toUpperCase()}${fieldName.slice(1)}`);
  if (a !== undefined && b !== undefined && JSON.stringify(a) !== JSON.stringify(b)) {
    throw new CaptureError(`Conflicting ${fieldName} aliases in ${scopeLabel}`, "ERR_INVALID_PINS");
  }
  return a !== undefined ? a : b !== undefined ? b : null;
}

/**
 * Parse and validate a pin scope (global root or per-URL entry).
 *
 * @param {Record<string, unknown>} rawEntry
 * @param {string} scopeLabel
 * @param {boolean} isTopLevel
 */
function parsePinScope(rawEntry, scopeLabel, isTopLevel) {
  const allowedKeys = isTopLevel ? PIN_TOP_LEVEL_KEYS : PIN_PER_URL_KEYS;
  for (const key of Object.keys(rawEntry)) {
    if (!allowedKeys.has(key)) {
      throw new CaptureError(`Unknown key '${key}' in ${scopeLabel}`, "ERR_INVALID_PINS");
    }
  }
  if (
    (Object.hasOwn(rawEntry, "disableRules") && rawEntry.disableRules !== undefined) ||
    (Object.hasOwn(rawEntry, "disable_rules") && rawEntry.disable_rules !== undefined)
  ) {
    throw new CaptureError(`Disabling rules via '${scopeLabel}' is forbidden`, "ERR_INVALID_PINS");
  }

  assertZeroRetriesBlock(rawEntry, scopeLabel);

  const readSemverAlias = (k1, k2) => {
    const v1 = Object.hasOwn(rawEntry, k1) && rawEntry[k1] !== undefined && rawEntry[k1] !== null
      ? String(rawEntry[k1]).trim()
      : null;
    const v2 = k2 && Object.hasOwn(rawEntry, k2) && rawEntry[k2] !== undefined && rawEntry[k2] !== null
      ? String(rawEntry[k2]).trim()
      : null;
    if (v1 !== null) parseSemverTuple(v1);
    if (v2 !== null) parseSemverTuple(v2);
    if (v1 !== null && v2 !== null && v1 !== v2) {
      throw new CaptureError(`Conflicting version pins '${k1}' vs '${k2}' in ${scopeLabel}`, "ERR_INVALID_PINS");
    }
    return v1 ?? v2;
  };

  const axeCoreVersion = readSemverAlias("axeCoreVersion", "axeVersion");
  const axeCliVersion = readSemverAlias("axeCliVersion", null);
  const lhciCliVersion = readSemverAlias("lhciCliVersion", "lhciVersion");

  const tags = parsePinIdentifierList(
    Object.hasOwn(rawEntry, "tags") ? rawEntry.tags : undefined,
    Object.hasOwn(rawEntry, "axeTags") ? rawEntry.axeTags : undefined,
    "tags",
    scopeLabel,
    { nonEmpty: true },
  );
  const rules = parsePinIdentifierList(
    Object.hasOwn(rawEntry, "rules") ? rawEntry.rules : undefined,
    Object.hasOwn(rawEntry, "axeRules") ? rawEntry.axeRules : undefined,
    "rules",
    scopeLabel,
    { allowEnabledMap: true },
  );

  let emulation = null;
  if (Object.hasOwn(rawEntry, "emulation") && rawEntry.emulation !== undefined && rawEntry.emulation !== null) {
    if (typeof rawEntry.emulation !== "object" || Array.isArray(rawEntry.emulation)) {
      throw new CaptureError(`'${scopeLabel}.emulation' must be a plain object`, "ERR_INVALID_PINS");
    }
    emulation = canonicalizeJsonValue(rawEntry.emulation);
  }

  return {
    axeCliVersion,
    axeCoreVersion,
    lhciCliVersion,
    tags: tags ?? (isTopLevel ? [...DEFAULT_WCAG_TAGS] : null),
    rules: rules ?? (isTopLevel ? [] : null),
    timings: parsePinTimings(rawEntry, scopeLabel, isTopLevel),
    emulation,
    retries: 0,
    numberOfRuns: 1,
  };
}

/**
 * Validate and normalize an already-loaded pin manifest object into canonical immutable form.
 *
 * @param {Record<string, unknown>} rawDoc
 * @param {{ source?: string, pinsPath?: string | null, rawPinsSha256?: string | null }} [meta]
 */
function validatePinManifestObject(rawDoc, meta = {}) {
  if (!rawDoc || typeof rawDoc !== "object" || Array.isArray(rawDoc)) {
    throw new CaptureError("Deterministic pins manifest must be a JSON object", "ERR_INVALID_PINS");
  }
  assertNoPrototypePollution(rawDoc, "pins");

  if (Object.hasOwn(rawDoc, "schemaVersion") && rawDoc.schemaVersion !== undefined) {
    if (rawDoc.schemaVersion !== PINS_SCHEMA_VERSION) {
      throw new CaptureError(
        `Unsupported pins schemaVersion '${String(rawDoc.schemaVersion)}'; expected '${PINS_SCHEMA_VERSION}'`,
        "ERR_INVALID_PINS",
      );
    }
  }

  const rootScope = parsePinScope(rawDoc, "pins", true);

  const hasPerUrl = Object.hasOwn(rawDoc, "perUrl") && rawDoc.perUrl !== undefined;
  const hasUrls = Object.hasOwn(rawDoc, "urls") && rawDoc.urls !== undefined;
  if (hasPerUrl && hasUrls) {
    throw new CaptureError("Pins manifest cannot specify both 'perUrl' and 'urls'", "ERR_INVALID_PINS");
  }

  const validatePinUrl = (rawUrl, label) => {
    try {
      return validateLocalUrl(rawUrl);
    } catch (err) {
      throw new CaptureError(`Invalid URL in ${label}: ${err.message}`, "ERR_INVALID_PINS");
    }
  };

  const rawPerUrl = hasPerUrl ? rawDoc.perUrl : hasUrls ? rawDoc.urls : {};
  const perUrl = {};
  if (Array.isArray(rawPerUrl)) {
    for (let i = 0; i < rawPerUrl.length; i += 1) {
      const item = rawPerUrl[i];
      if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.url !== "string") {
        throw new CaptureError(`pins.urls[${i}] must be an object with a 'url' string`, "ERR_INVALID_PINS");
      }
      const normalizedUrl = validatePinUrl(item.url, `pins.urls[${i}]`);
      if (Object.hasOwn(perUrl, normalizedUrl)) {
        throw new CaptureError(`Duplicate normalized URL '${normalizedUrl}' in pins`, "ERR_INVALID_PINS");
      }
      const rest = { ...item };
      delete rest.url;
      perUrl[normalizedUrl] = parsePinScope(rest, `pins.urls[${i}]`, false);
    }
  } else if (rawPerUrl && typeof rawPerUrl === "object") {
    for (const [rawUrl, entry] of Object.entries(rawPerUrl)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new CaptureError(`pins.perUrl['${rawUrl}'] must be a plain object`, "ERR_INVALID_PINS");
      }
      const normalizedUrl = validatePinUrl(rawUrl, `pins.perUrl['${rawUrl}']`);
      if (Object.hasOwn(perUrl, normalizedUrl)) {
        throw new CaptureError(`Duplicate normalized URL '${normalizedUrl}' in pins.perUrl`, "ERR_INVALID_PINS");
      }
      perUrl[normalizedUrl] = parsePinScope(entry, `pins.perUrl['${rawUrl}']`, false);
    }
  } else {
    throw new CaptureError("pins.perUrl must be a plain object or array", "ERR_INVALID_PINS");
  }

  const canonicalPayload = canonicalizeJsonValue({
    schemaVersion: PINS_SCHEMA_VERSION,
    ...rootScope,
    perUrl,
  });

  return {
    schemaVersion: PINS_SCHEMA_VERSION,
    source: meta.source || "explicit",
    pinsPath: meta.pinsPath ?? null,
    rawPinsSha256: meta.rawPinsSha256 ?? null,
    pinsDigest: sha256Bytes(JSON.stringify(canonicalPayload)),
    ...canonicalPayload,
  };
}

/**
 * Verify that `gateDir` (and optional `targetPath`) is non-symlinked and strictly isolated from `workspaceDir`.
 *
 * @param {string} gateDir
 * @param {string | null | undefined} workspaceDir
 * @param {string | null} [targetPath]
 * @returns {{ realGate: string, realTarget: string | null }}
 */
function assertPinPathIsolatedInGateDir(gateDir, workspaceDir, targetPath = null) {
  if (typeof gateDir !== "string" || gateDir.trim() === "" || gateDir.includes("\0")) {
    throw new CaptureError("gateDir is required to load committed deterministic pins", "ERR_PINS_MISSING");
  }
  const realGate = resolveRealishPath(gateDir);

  let realTarget = null;
  if (targetPath !== null && targetPath !== undefined) {
    if (typeof targetPath !== "string" || targetPath.trim() === "" || targetPath.includes("\0")) {
      throw new CaptureError("pinsPath must be a non-empty string", "ERR_INVALID_PINS");
    }
    const resolvedTarget = path.isAbsolute(targetPath)
      ? targetPath
      : path.resolve(realGate, targetPath);

    // Check symlink before resolving realpath
    try {
      const lstat = fs.lstatSync(resolvedTarget);
      if (lstat.isSymbolicLink()) {
        throw new CaptureError(`Refusing symlink pins file '${targetPath}'`, "ERR_SYMLINK_MOUNT");
      }
    } catch (err) {
      if (err?.code !== "ENOENT") {
        throw err;
      }
    }

    realTarget = resolveRealishPath(resolvedTarget);
    if (!isSameOrInside(realGate, realTarget)) {
      throw new CaptureError(
        `Refusing pins path '${targetPath}' outside pinned gate directory '${gateDir}'`,
        "ERR_PIN_OVERRIDE",
      );
    }
  }

  if (workspaceDir !== null && workspaceDir !== undefined && String(workspaceDir).trim() !== "") {
    const realWorkspace = resolveRealishPath(workspaceDir);
    if (isSameOrInside(realWorkspace, realGate) || isSameOrInside(realGate, realWorkspace)) {
      throw new CaptureError(
        `gateDir '${gateDir}' must remain separate from PR workspace '${workspaceDir}'`,
        "ERR_PIN_OVERRIDE",
      );
    }
    if (realTarget && (isSameOrInside(realWorkspace, realTarget) || isSameOrInside(realTarget, realWorkspace))) {
      throw new CaptureError(
        `Refusing PR workspace pins override '${targetPath}'`,
        "ERR_PIN_OVERRIDE",
      );
    }
  }

  return { realGate, realTarget };
}

/**
 * Load committed deterministic per-URL rule and timing pins exclusively from `gateDir`
 * (or pre-verified `pinnedRulesAndTimings`), rejecting PR workspace overrides, symlinks,
 * and retry-to-green configurations (`retries > 0`, `numberOfRuns > 1`) (A11Y-2.4).
 *
 * @param {{
 *   gateDir?: string | null,
 *   pinsPath?: string | null,
 *   workspaceDir?: string | null,
 *   pinnedRulesAndTimings?: Record<string, unknown> | null,
 *   allowMissing?: boolean
 * }} [options]
 */
export function loadDeterministicPins(options = {}) {
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("loadDeterministicPins options must be a plain object");
  }
  const {
    gateDir = null,
    pinsPath = null,
    workspaceDir = null,
    pinnedRulesAndTimings = null,
    allowMissing = false,
  } = options;

  if (pinnedRulesAndTimings !== null && pinnedRulesAndTimings !== undefined) {
    if (gateDir) {
      assertPinPathIsolatedInGateDir(gateDir, workspaceDir, pinsPath);
    }
    return validatePinManifestObject(pinnedRulesAndTimings, { source: "explicit" });
  }

  if (!gateDir) {
    if (pinsPath) {
      throw new CaptureError("pinsPath cannot be loaded without gateDir", "ERR_PIN_OVERRIDE");
    }
    if (allowMissing) {
      return validatePinManifestObject({ schemaVersion: PINS_SCHEMA_VERSION, retries: 0 }, { source: "default" });
    }
    throw new CaptureError("gateDir is required to load committed pins.json", "ERR_PINS_MISSING");
  }

  const candidatePath = pinsPath
    ? path.isAbsolute(pinsPath)
      ? pinsPath
      : path.resolve(gateDir, pinsPath)
    : path.join(gateDir, DEFAULT_PINS_FILENAME);

  const { realTarget } = assertPinPathIsolatedInGateDir(gateDir, workspaceDir, candidatePath);

  let stat;
  try {
    stat = fs.lstatSync(realTarget);
  } catch (err) {
    if (err?.code === "ENOENT") {
      if (allowMissing && !pinsPath) {
        return validatePinManifestObject({ schemaVersion: PINS_SCHEMA_VERSION, retries: 0 }, { source: "default" });
      }
      throw new CaptureError(
        `Committed deterministic pins file not found at '${candidatePath}'`,
        "ERR_PINS_MISSING",
      );
    }
    throw err;
  }

  if (stat.isSymbolicLink()) {
    throw new CaptureError(`Refusing symlink pins file '${candidatePath}'`, "ERR_SYMLINK_MOUNT");
  }
  if (!stat.isFile()) {
    throw new CaptureError(`Pins path '${candidatePath}' is not a regular file`, "ERR_INVALID_PINS");
  }

  const rawBytes = readRegularFileSafe(realTarget);
  let parsed;
  try {
    parsed = JSON.parse(rawBytes.toString("utf8"));
  } catch (err) {
    throw new CaptureError(`Malformed JSON in pins file '${candidatePath}': ${err.message}`, "ERR_INVALID_PINS");
  }

  return validatePinManifestObject(parsed, {
    source: "gate-file",
    pinsPath: realTarget,
    rawPinsSha256: sha256Bytes(rawBytes),
  });
}

const CONFIG_RETRY_OVERRIDE_KEYS = new Set([
  ...RETRY_NUMERIC_ZERO_KEYS,
  ...RETRY_BOOL_FALSE_KEYS,
  ...SINGLE_RUN_KEYS,
]);
const CONFIG_PIN_OVERRIDE_KEYS = new Set([
  "axeVersion",
  "axe_version",
  "axeCliVersion",
  "axe_cli_version",
  "axeCoreVersion",
  "axe_core_version",
  "lhciVersion",
  "lhci_version",
  "lhciCliVersion",
  "lhci_cli_version",
  "tags",
  "axeTags",
  "axe_tags",
  "rules",
  "axeRules",
  "axe_rules",
  "disableRules",
  "disable_rules",
  "pins",
  "pinsPath",
  "pins_path",
  "pinnedRulesAndTimings",
  "pollIntervalMs",
  "poll_interval_ms",
  "urlProbeTimeoutMs",
  "url_probe_timeout_ms",
  "scanTimeoutMs",
  "scan_timeout_ms",
  "settleDelayMs",
  "settle_delay_ms",
  "emulation",
]);
const OVERRIDING_ENV_KEY_RE =
  /^(?:(?:A11Y|AXE|LHCI)_(?:RETRIES|RETRY(?:_.*)?|MAX_RETRIES|RETRY_COUNT|RETRY_ON_FAILURE|RETRY_DELAY_MS|NUMBER_OF_RUNS|AXE_VERSION|AXE_CORE_VERSION|AXE_CLI_VERSION|LHCI_VERSION|LHCI_CLI_VERSION|TAGS|AXE_TAGS|RULES|AXE_RULES|DISABLE_RULES|TIMINGS?|WAIT_ON_TIMEOUT(?:_MS)?|POLL_INTERVAL(?:_MS)?|URL_PROBE_TIMEOUT(?:_MS)?|PROBE_TIMEOUT(?:_MS)?|SCAN_TIMEOUT(?:_MS)?|SETTLE_DELAY(?:_MS)?|PINS(?:_.*)?|EMULATION|SKIP_.*)|LHCI_(?:COLLECT|ASSERT)__.*|RETRY_COUNT|MAX_RETRIES)$/i;

/**
 * Reject any ad-hoc runtime env vars that attempt to mutate retries, scanner versions,
 * axe rules/tags, timings, or pin manifests (A11Y-2.4).
 *
 * @param {Record<string, unknown> | null | undefined} rawEnv
 * @param {string} envLabel
 */
function assertNoEnvPinOverrides(rawEnv, envLabel) {
  if (!rawEnv || typeof rawEnv !== "object") {
    return;
  }
  for (const [key, val] of Object.entries(rawEnv)) {
    if (!OVERRIDING_ENV_KEY_RE.test(key)) {
      continue;
    }
    if (val !== undefined && val !== null && String(val).trim() !== "") {
      throw new CaptureError(
        `Runtime ${envLabel} override '${key}' is forbidden; rule/timing pins must come from committed gate revision`,
        "ERR_PIN_OVERRIDE",
      );
    }
  }
}

/**
 * Verify a runtime tool version does not conflict with a committed pin value.
 *
 * @param {string} label
 * @param {string | null | undefined} pinnedVersion
 * @param {string | null | undefined} runtimeVersion
 */
function assertVersionPinMatch(label, pinnedVersion, runtimeVersion) {
  if (
    pinnedVersion !== null &&
    pinnedVersion !== undefined &&
    runtimeVersion !== null &&
    runtimeVersion !== undefined &&
    String(pinnedVersion).trim() !== "" &&
    String(runtimeVersion).trim() !== "" &&
    String(pinnedVersion).trim() !== String(runtimeVersion).trim()
  ) {
    throw new CaptureError(
      `Committed ${label} pin '${pinnedVersion}' cannot be overridden by runtime version '${runtimeVersion}'`,
      "ERR_PIN_OVERRIDE",
    );
  }
}

/**
 * Merge committed global + per-URL pins with validated PR target config and runtime tools,
 * enforcing zero retries (`retries === 0`, `numberOfRuns === 1`) and rejecting any PR `.a11y.yml`,
 * tool version, or ad-hoc env var override of committed pins (A11Y-2.4).
 *
 * @param {{
 *   config: Record<string, unknown>,
 *   pins?: ReturnType<typeof loadDeterministicPins> | Record<string, unknown> | null,
 *   tools?: Record<string, unknown>,
 *   runnerEnv?: Record<string, unknown>,
 *   containerEnv?: Record<string, unknown>,
 *   retries?: number,
 *   pollIntervalMs?: number,
 *   emulation?: Record<string, unknown> | null,
 *   configWaitOnTimeoutExplicit?: boolean
 * }} params
 */
export function resolveDeterministicScanPlan(params) {
  if (!params || typeof params !== "object" || Array.isArray(params)) {
    throw new TypeError("resolveDeterministicScanPlan params must be a plain object");
  }
  const {
    config,
    pins: rawPins = null,
    tools = {},
    runnerEnv = {},
    containerEnv = {},
    retries = 0,
    pollIntervalMs = undefined,
    emulation = null,
    configWaitOnTimeoutExplicit = false,
  } = params;

  if (!config || typeof config !== "object" || Array.isArray(config) || config.ui !== true) {
    throw new CaptureError("resolveDeterministicScanPlan requires a validated ui:true config", "ERR_INVALID_CONFIG");
  }
  if (retries !== undefined && retries !== 0) {
    throw new CaptureError(
      `Silent retry-to-green is forbidden (retries=${String(retries)}; must be 0)`,
      "ERR_RETRY_FORBIDDEN",
    );
  }

  for (const key of Object.keys(config)) {
    if (CONFIG_RETRY_OVERRIDE_KEYS.has(key) && config[key] !== undefined) {
      throw new CaptureError(
        `PR config field '${key}' is forbidden; zero retries are permitted (A11Y-2.4)`,
        "ERR_RETRY_FORBIDDEN",
      );
    }
    if (CONFIG_PIN_OVERRIDE_KEYS.has(key) && config[key] !== undefined) {
      throw new CaptureError(
        `PR config cannot override committed deterministic pin field '${key}'`,
        "ERR_PIN_OVERRIDE",
      );
    }
  }

  assertNoEnvPinOverrides(runnerEnv, "runnerEnv");
  assertNoEnvPinOverrides(containerEnv, "containerEnv");

  const pins =
    rawPins === null || rawPins === undefined
      ? validatePinManifestObject({ schemaVersion: PINS_SCHEMA_VERSION, retries: 0 }, { source: "default" })
      : typeof rawPins === "object" && rawPins.schemaVersion === PINS_SCHEMA_VERSION && rawPins.pinsDigest
        ? rawPins
        : validatePinManifestObject(rawPins, { source: "explicit" });

  assertZeroRetriesBlock(pins, "pins");

  assertVersionPinMatch("axeCliVersion", pins.axeCliVersion, tools?.axeCliVersion);
  assertVersionPinMatch("axeCoreVersion", pins.axeCoreVersion, tools?.axeCoreVersion);
  assertVersionPinMatch("lhciCliVersion", pins.lhciCliVersion, tools?.lhciCliVersion);

  const resolvedGlobalAxeCli = tools?.axeCliVersion ?? pins.axeCliVersion ?? null;
  const resolvedGlobalAxeCore = tools?.axeCoreVersion ?? pins.axeCoreVersion ?? null;
  const resolvedGlobalLhciCli = tools?.lhciCliVersion ?? pins.lhciCliVersion ?? null;

  if (
    pollIntervalMs !== undefined &&
    pins.timings.pollIntervalMs !== null &&
    pollIntervalMs !== pins.timings.pollIntervalMs
  ) {
    throw new CaptureError(
      `Runtime pollIntervalMs (${pollIntervalMs}) cannot override committed pin (${pins.timings.pollIntervalMs})`,
      "ERR_PIN_OVERRIDE",
    );
  }
  if (
    emulation !== null &&
    emulation !== undefined &&
    pins.emulation !== null &&
    JSON.stringify(canonicalizeJsonValue(emulation)) !== JSON.stringify(canonicalizeJsonValue(pins.emulation))
  ) {
    throw new CaptureError(
      "Runtime emulation override conflicts with committed pin emulation",
      "ERR_PIN_OVERRIDE",
    );
  }

  const validatedTargets = validateTargetUrls({
    urls: config.urls,
    wait_on: config.waitOn ?? config.wait_on ?? null,
  });
  const viewport = config.viewport || { ...DEFAULT_VIEWPORT };
  const declaredWaitOn = validatedTargets.waitOn ?? validatedTargets.urls[0];
  const waitOnPin = Object.hasOwn(pins.perUrl, declaredWaitOn) ? pins.perUrl[declaredWaitOn] : null;
  const hasExplicitConfigTimeout = Boolean(
    configWaitOnTimeoutExplicit ||
      config.waitOnTimeoutExplicit ||
      (config.waitOnTimeoutMs !== undefined &&
        config.waitOnTimeoutMs !== null &&
        config.waitOnTimeoutMs !== DEFAULT_WAIT_ON_TIMEOUT_MS),
  );

  const pinnedReadinessTimeout =
    waitOnPin?.timings?.waitOnTimeoutMs ?? pins.timings.waitOnTimeoutMs ?? null;
  if (
    pinnedReadinessTimeout !== null &&
    hasExplicitConfigTimeout &&
    config.waitOnTimeoutMs !== pinnedReadinessTimeout
  ) {
    throw new CaptureError(
      `PR config waitOnTimeoutMs (${config.waitOnTimeoutMs}) cannot override committed pin (${pinnedReadinessTimeout})`,
      "ERR_PIN_OVERRIDE",
    );
  }

  const readinessWaitOnTimeoutMs =
    pinnedReadinessTimeout ?? config.waitOnTimeoutMs ?? DEFAULT_WAIT_ON_TIMEOUT_MS;
  const readinessPollIntervalMs =
    waitOnPin?.timings?.pollIntervalMs ?? pins.timings.pollIntervalMs ?? pollIntervalMs ?? 200;

  const resolvedUrls = validatedTargets.urls.map((declaredUrl) => {
    const perUrlPin = Object.hasOwn(pins.perUrl, declaredUrl) ? pins.perUrl[declaredUrl] : null;
    if (perUrlPin) {
      assertZeroRetriesBlock(perUrlPin, `pins.perUrl['${declaredUrl}']`);
      assertVersionPinMatch("axeCliVersion", perUrlPin.axeCliVersion, tools?.axeCliVersion);
      assertVersionPinMatch("axeCoreVersion", perUrlPin.axeCoreVersion, tools?.axeCoreVersion);
      assertVersionPinMatch("lhciCliVersion", perUrlPin.lhciCliVersion, tools?.lhciCliVersion);
      if (
        pollIntervalMs !== undefined &&
        perUrlPin.timings.pollIntervalMs !== null &&
        pollIntervalMs !== perUrlPin.timings.pollIntervalMs
      ) {
        throw new CaptureError(
          `Runtime pollIntervalMs (${pollIntervalMs}) cannot override per-URL committed pin (${perUrlPin.timings.pollIntervalMs})`,
          "ERR_PIN_OVERRIDE",
        );
      }
      if (
        emulation !== null &&
        emulation !== undefined &&
        perUrlPin.emulation !== null &&
        JSON.stringify(canonicalizeJsonValue(emulation)) !==
          JSON.stringify(canonicalizeJsonValue(perUrlPin.emulation))
      ) {
        throw new CaptureError(
          `Runtime emulation override conflicts with committed per-URL pin for '${declaredUrl}'`,
          "ERR_PIN_OVERRIDE",
        );
      }
    }

    const urlWaitTimeoutPin = perUrlPin?.timings?.waitOnTimeoutMs ?? pins.timings.waitOnTimeoutMs ?? null;
    if (
      urlWaitTimeoutPin !== null &&
      hasExplicitConfigTimeout &&
      config.waitOnTimeoutMs !== urlWaitTimeoutPin
    ) {
      throw new CaptureError(
        `PR config waitOnTimeoutMs (${config.waitOnTimeoutMs}) cannot override per-URL committed pin (${urlWaitTimeoutPin}) for '${declaredUrl}'`,
        "ERR_PIN_OVERRIDE",
      );
    }

    const urlAxeCliVersion = perUrlPin?.axeCliVersion ?? resolvedGlobalAxeCli;
    const urlAxeCoreVersion = perUrlPin?.axeCoreVersion ?? resolvedGlobalAxeCore;
    const urlLhciCliVersion = perUrlPin?.lhciCliVersion ?? resolvedGlobalLhciCli;

    const effectiveTags = [...(perUrlPin?.tags ?? pins.tags ?? DEFAULT_WCAG_TAGS)];
    const baseRules = [...(perUrlPin?.rules ?? pins.rules ?? [])];
    if (
      urlAxeCoreVersion &&
      shouldEnableLabelContentNameMismatch(String(urlAxeCoreVersion)) &&
      !baseRules.includes("label-content-name-mismatch")
    ) {
      baseRules.push("label-content-name-mismatch");
    }

    const effectiveWaitTimeout =
      urlWaitTimeoutPin ?? config.waitOnTimeoutMs ?? DEFAULT_WAIT_ON_TIMEOUT_MS;
    const effectivePollInterval =
      perUrlPin?.timings?.pollIntervalMs ?? pins.timings.pollIntervalMs ?? pollIntervalMs ?? 200;
    const effectiveUrlProbeTimeout =
      perUrlPin?.timings?.urlProbeTimeoutMs ??
      pins.timings.urlProbeTimeoutMs ??
      Math.min(effectiveWaitTimeout, 10000);
    const effectiveScanTimeout =
      perUrlPin?.timings?.scanTimeoutMs ?? pins.timings.scanTimeoutMs ?? null;
    const effectiveSettleDelay =
      perUrlPin?.timings?.settleDelayMs ?? pins.timings.settleDelayMs ?? 0;

    const emulationSource = perUrlPin?.emulation ?? pins.emulation ?? emulation;

    return {
      declaredUrl,
      tags: effectiveTags,
      rules: baseRules,
      axeCliVersion: urlAxeCliVersion,
      axeCoreVersion: urlAxeCoreVersion,
      lhciCliVersion: urlLhciCliVersion,
      emulation: resolveEmulationSettings(viewport, emulationSource),
      timings: {
        waitOnTimeoutMs: effectiveWaitTimeout,
        pollIntervalMs: effectivePollInterval,
        urlProbeTimeoutMs: effectiveUrlProbeTimeout,
        scanTimeoutMs: effectiveScanTimeout,
        settleDelayMs: effectiveSettleDelay,
      },
      retries: 0,
      numberOfRuns: 1,
    };
  });

  return {
    pinsDigest: pins.pinsDigest,
    pinsSource: pins.source,
    retries: 0,
    numberOfRuns: 1,
    axeCliVersion: resolvedGlobalAxeCli,
    axeCoreVersion: resolvedGlobalAxeCore,
    lhciCliVersion: resolvedGlobalLhciCli,
    readiness: {
      waitOnUrl: declaredWaitOn,
      waitOnTimeoutMs: readinessWaitOnTimeoutMs,
      pollIntervalMs: readinessPollIntervalMs,
    },
    urls: resolvedUrls,
  };
}

/**
 * Safely read a relative report file inside `evidenceRoot` without symlinks or path traversal.
 *
 * @param {string} evidenceRoot
 * @param {string} relPath
 * @returns {string}
 */
function readEvidenceReportSafe(evidenceRoot, relPath) {
  if (
    typeof relPath !== "string" ||
    relPath.trim() === "" ||
    path.isAbsolute(relPath) ||
    relPath.includes("\\") ||
    relPath.includes("\0")
  ) {
    throw new CaptureError(`Invalid evidence report path '${String(relPath)}'`, "ERR_INVALID_PATH");
  }
  const segments = relPath.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) {
    throw new CaptureError(`Unsafe evidence report path '${relPath}'`, "ERR_INVALID_PATH");
  }
  const realRoot = fs.realpathSync(evidenceRoot);
  const absTarget = path.resolve(realRoot, ...segments);
  const lstat = fs.lstatSync(absTarget);
  if (lstat.isSymbolicLink()) {
    throw new CaptureError(`Refusing symlink evidence report '${relPath}'`, "ERR_SYMLINK_MOUNT");
  }
  const realTarget = fs.realpathSync(absTarget);
  if (!isSameOrInside(realRoot, realTarget)) {
    throw new CaptureError(`Evidence report '${relPath}' escaped evidenceRoot`, "ERR_INVALID_PATH");
  }
  return readRegularFileSafe(absTarget).toString("utf8");
}

/**
 * Replace ephemeral host ports, scratch/evidence paths, and ISO timestamps in diagnostic text
 * so identical semantic failures produce byte-identical canonical JSON.
 *
 * @param {string} text
 * @param {{
 *   ephemeralOrigins?: Array<{ ephemeralOrigin: string, canonicalOrigin: string }>,
 *   evidenceRoot?: string | null
 * }} [ctx]
 * @returns {string}
 */
function normalizeEphemeralText(text, ctx = {}) {
  let out = String(text ?? "");
  for (const mapping of ctx.ephemeralOrigins || []) {
    if (mapping.ephemeralOrigin && mapping.canonicalOrigin) {
      out = out.split(mapping.ephemeralOrigin).join(mapping.canonicalOrigin);
    }
  }
  if (ctx.evidenceRoot) {
    const absEv = path.resolve(ctx.evidenceRoot);
    let realEv = absEv;
    try {
      realEv = fs.realpathSync(absEv);
    } catch {
      // ignore if directory was already cleaned up
    }
    for (const candidate of new Set([realEv, absEv])) {
      if (candidate) {
        out = out.split(candidate).join("<evidence-root>");
      }
    }
  }
  const tmpPrefix = os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  out = out.replace(new RegExp(`${tmpPrefix}\\/a11y-(?:scan|ws)-[A-Za-z0-9_-]+`, "g"), "<ephemeral-scratch>");
  out = out.replace(/\/tmp\/a11y-(?:scan|ws)-[A-Za-z0-9_-]+/g, "<ephemeral-scratch>");
  out = out.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<timestamp>");
  return out;
}

/**
 * Normalize a single URL field inside a raw scanner report back to `declaredOrigin`.
 *
 * @param {unknown} raw
 * @param {string | null} declaredOrigin
 * @param {{ ephemeralOrigins?: Array<{ ephemeralOrigin: string, canonicalOrigin: string }>, evidenceRoot?: string | null }} textCtx
 * @returns {string | null}
 */
function normalizeOutcomeUrlField(raw, declaredOrigin, textCtx) {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    return declaredOrigin ? normalizeTargetUrl(raw, declaredOrigin) : validateLocalUrl(raw);
  } catch {
    return normalizeEphemeralText(raw, textCtx);
  }
}

/**
 * Load an inline or on-disk JSON scanner report and pass it through `normalizer`.
 *
 * @param {{
 *   inlineValue: unknown,
 *   relPath: unknown,
 *   evidenceRoot: string | null,
 *   normalizer: (parsed: unknown, declaredOrigin: string | null, textCtx: Record<string, unknown>) => unknown,
 *   declaredOrigin: string | null,
 *   textCtx: Record<string, unknown>
 * }} params
 */
function loadAndNormalizeUrlReport({
  inlineValue,
  relPath,
  evidenceRoot,
  normalizer,
  declaredOrigin,
  textCtx,
}) {
  if (inlineValue !== undefined && inlineValue !== null) {
    try {
      const parsed = typeof inlineValue === "string" ? JSON.parse(inlineValue) : inlineValue;
      return normalizer(parsed, declaredOrigin, textCtx);
    } catch (err) {
      return { parseError: true, error: normalizeEphemeralText(err.message, textCtx) };
    }
  }
  if (typeof relPath === "string" && evidenceRoot) {
    try {
      const rawText = readEvidenceReportSafe(evidenceRoot, relPath);
      return normalizer(JSON.parse(rawText), declaredOrigin, textCtx);
    } catch (err) {
      return { parseError: true, error: normalizeEphemeralText(err.message, textCtx) };
    }
  }
  return null;
}

/**
 * Normalize an axe-core JSON report, stripping timestamps/durations/ephemeral origins
 * and sorting violations/nodes/passes deterministically.
 *
 * @param {unknown} parsedAxe
 * @param {string | null} declaredOrigin
 * @param {{ ephemeralOrigins?: Array<{ ephemeralOrigin: string, canonicalOrigin: string }>, evidenceRoot?: string | null }} textCtx
 */
function normalizeAxeOutcome(parsedAxe, declaredOrigin, textCtx) {
  const runs = Array.isArray(parsedAxe) ? parsedAxe : [parsedAxe];
  const normalizeRuleArray = (items) => {
    if (!Array.isArray(items)) return [];
    const normalized = items
      .filter((r) => r && typeof r === "object")
      .map((r) => ({
        id: r.id ?? null,
        impact: r.impact ?? null,
        tags: Array.isArray(r.tags) ? [...r.tags].sort() : [],
        description: r.description ? normalizeEphemeralText(r.description, textCtx) : null,
        help: r.help ? normalizeEphemeralText(r.help, textCtx) : null,
        helpUrl: r.helpUrl ?? null,
        nodes: Array.isArray(r.nodes)
          ? r.nodes
              .filter((n) => n && typeof n === "object")
              .map((n) => ({
                impact: n.impact ?? null,
                target: Array.isArray(n.target)
                  ? n.target.map((t) => normalizeEphemeralText(t, textCtx))
                  : [],
                html: n.html ? normalizeEphemeralText(n.html, textCtx) : null,
                failureSummary: n.failureSummary
                  ? normalizeEphemeralText(n.failureSummary, textCtx)
                  : null,
              }))
              .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
          : [],
      }));
    return normalized.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  };

  return runs
    .filter((run) => run && typeof run === "object")
    .map((run) => ({
      url: normalizeOutcomeUrlField(run.url, declaredOrigin, textCtx),
      violations: normalizeRuleArray(run.violations),
      incomplete: normalizeRuleArray(run.incomplete),
      passes: Array.isArray(run.passes)
        ? [...new Set(run.passes.map((p) => (p && typeof p === "object" ? p.id : null)).filter(Boolean))].sort()
        : [],
    }));
}

/**
 * Normalize a Lighthouse LHR JSON object, stripping `fetchTime`, `timing`, and
 * numeric duration measurements while preserving deterministic verdict signals.
 *
 * @param {Record<string, unknown>} lhr
 * @param {string | null} declaredOrigin
 * @param {{ ephemeralOrigins?: Array<{ ephemeralOrigin: string, canonicalOrigin: string }>, evidenceRoot?: string | null }} textCtx
 */
function normalizeLighthouseOutcome(lhr, declaredOrigin, textCtx) {
  if (!lhr || typeof lhr !== "object" || Array.isArray(lhr)) {
    return { parseError: true, error: "Malformed Lighthouse LHR object" };
  }

  const a11yCategory =
    lhr.categories && typeof lhr.categories === "object" ? lhr.categories.accessibility : null;
  const auditRefs = Array.isArray(a11yCategory?.auditRefs)
    ? a11yCategory.auditRefs
        .filter((ref) => ref && typeof ref === "object" && typeof ref.id === "string")
        .map((ref) => ({
          id: ref.id,
          weight: typeof ref.weight === "number" ? ref.weight : null,
          group: typeof ref.group === "string" ? ref.group : null,
        }))
        .sort((a, b) => a.id.localeCompare(b.id))
    : [];

  const auditsObj = lhr.audits && typeof lhr.audits === "object" ? lhr.audits : {};
  const accessibilityAudits = auditRefs
    .filter((ref) => Object.hasOwn(auditsObj, ref.id) && auditsObj[ref.id] && typeof auditsObj[ref.id] === "object")
    .map((ref) => {
      const a = auditsObj[ref.id];
      return {
        id: ref.id,
        score: typeof a.score === "number" ? a.score : null,
        scoreDisplayMode: typeof a.scoreDisplayMode === "string" ? a.scoreDisplayMode : null,
      };
    });

  return {
    requestedUrl: normalizeOutcomeUrlField(lhr.requestedUrl, declaredOrigin, textCtx),
    finalDisplayedUrl: normalizeOutcomeUrlField(
      lhr.finalDisplayedUrl ?? lhr.finalUrl,
      declaredOrigin,
      textCtx,
    ),
    runtimeError:
      lhr.runtimeError && typeof lhr.runtimeError === "object"
        ? {
            code: lhr.runtimeError.code ?? null,
            message: normalizeEphemeralText(lhr.runtimeError.message ?? "", textCtx),
          }
        : null,
    accessibilityScore: typeof a11yCategory?.score === "number" ? a11yCategory.score : null,
    auditRefs,
    accessibilityAudits,
  };
}

/**
 * Produce a normalized, timestamp-free, ephemeral-port-free, key-sorted deterministic verdict input
 * from a capture result or manifest so identical commits + identical rendered output yield
 * byte-identical canonical JSON outcomes across runs (A11Y-2.4).
 *
 * @param {Record<string, unknown>} input
 * @param {{ evidenceRoot?: string | null, reportsByUrl?: Record<string, { axe?: unknown, lighthouse?: unknown }> | null }} [options]
 * @returns {Record<string, unknown>}
 */
export function normalizeDeterministicVerdictInput(input, options = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("normalizeDeterministicVerdictInput input must be an object");
  }
  const manifest =
    input.manifest && typeof input.manifest === "object" && !Array.isArray(input.manifest)
      ? input.manifest
      : input;
  const evidenceRoot = options?.evidenceRoot ?? input.evidenceRoot ?? null;
  const reportsByUrl = options?.reportsByUrl ?? input.reportsByUrl ?? null;
  const knownHostPort =
    options?.hostPort ?? (Number.isInteger(input.hostPort) ? input.hostPort : null);

  const rawRecords = Array.isArray(manifest.records) ? manifest.records : [];
  const ephemeralOrigins = [];
  for (const rec of rawRecords) {
    if (!rec || typeof rec !== "object" || typeof rec.declaredUrl !== "string") continue;
    let declaredOrigin;
    try {
      declaredOrigin = new URL(validateLocalUrl(rec.declaredUrl)).origin;
    } catch {
      continue;
    }
    for (const candidateUrl of [rec.targetUrl, rec.actualUrl]) {
      if (typeof candidateUrl !== "string") continue;
      try {
        const epOrigin = new URL(validateLocalUrl(candidateUrl)).origin;
        if (epOrigin !== declaredOrigin) {
          ephemeralOrigins.push({ ephemeralOrigin: epOrigin, canonicalOrigin: declaredOrigin });
          ephemeralOrigins.push({
            ephemeralOrigin: epOrigin.replace("://127.0.0.1:", "://localhost:"),
            canonicalOrigin: declaredOrigin,
          });
        }
      } catch {
        // ignore invalid intermediate URL
      }
    }
  }
  if (knownHostPort !== null) {
    ephemeralOrigins.push({
      ephemeralOrigin: `http://127.0.0.1:${knownHostPort}`,
      canonicalOrigin: "http://127.0.0.1:<ephemeral-port>",
    });
    ephemeralOrigins.push({
      ephemeralOrigin: `http://localhost:${knownHostPort}`,
      canonicalOrigin: "http://localhost:<ephemeral-port>",
    });
  }
  const globalTextCtx = { ephemeralOrigins, evidenceRoot };

  const normalizedStageErrors = (Array.isArray(manifest.stageErrors) ? manifest.stageErrors : [])
    .filter((entry) => entry && typeof entry === "object")
    .map((entry) => {
      const stageOrigins = [];
      if (knownHostPort !== null && typeof entry.url === "string") {
        try {
          const entryOrigin = new URL(validateLocalUrl(entry.url)).origin;
          stageOrigins.push({
            ephemeralOrigin: `http://127.0.0.1:${knownHostPort}`,
            canonicalOrigin: entryOrigin,
          });
          stageOrigins.push({
            ephemeralOrigin: `http://localhost:${knownHostPort}`,
            canonicalOrigin: entryOrigin,
          });
        } catch {
          // ignore
        }
      }
      const stageTextCtx = {
        ephemeralOrigins: [...stageOrigins, ...globalTextCtx.ephemeralOrigins],
        evidenceRoot,
      };
      return {
        stage: entry.stage ?? null,
        url: entry.url ?? null,
        exitCode: entry.exitCode ?? null,
        message: normalizeEphemeralText(entry.message ?? "", stageTextCtx),
      };
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

  const normalizedRecords = [...rawRecords]
    .filter((rec) => rec && typeof rec === "object")
    .map((rec) => {
      const declaredUrl =
        typeof rec.declaredUrl === "string" ? validateLocalUrl(rec.declaredUrl) : null;
      const declaredOrigin = declaredUrl ? new URL(declaredUrl).origin : null;

      const recEphemeralOrigins = [...ephemeralOrigins];
      if (declaredOrigin) {
        for (const candidateUrl of [rec.targetUrl, rec.actualUrl]) {
          if (typeof candidateUrl !== "string") continue;
          try {
            const epOrigin = new URL(validateLocalUrl(candidateUrl)).origin;
            recEphemeralOrigins.unshift({ ephemeralOrigin: epOrigin, canonicalOrigin: declaredOrigin });
          } catch {
            // ignore
          }
        }
      }
      const recTextCtx = { ephemeralOrigins: recEphemeralOrigins, evidenceRoot };

      const normalizedActualUrl =
        typeof rec.actualUrl === "string" && rec.actualUrl.trim() !== ""
          ? declaredOrigin
            ? normalizeTargetUrl(rec.actualUrl, declaredOrigin)
            : validateLocalUrl(rec.actualUrl)
          : null;

      const inlineReport =
        reportsByUrl && declaredUrl && Object.hasOwn(reportsByUrl, declaredUrl)
          ? reportsByUrl[declaredUrl]
          : null;

      const axeNormalized = loadAndNormalizeUrlReport({
        inlineValue: inlineReport?.axe,
        relPath: rec.rawAxeReportPath,
        evidenceRoot,
        normalizer: normalizeAxeOutcome,
        declaredOrigin,
        textCtx: recTextCtx,
      });

      const lhNormalized = loadAndNormalizeUrlReport({
        inlineValue: inlineReport?.lighthouse,
        relPath: rec.rawLighthouseReportPath,
        evidenceRoot,
        normalizer: normalizeLighthouseOutcome,
        declaredOrigin,
        textCtx: recTextCtx,
      });

      return {
        urlSlug: rec.urlSlug ?? null,
        declaredUrl,
        actualUrl: normalizedActualUrl,
        readinessStatus: rec.readinessStatus ?? null,
        readinessCondition: rec.readinessCondition ?? null,
        readinessPollOutcome: rec.readinessPollOutcome ?? null,
        renderedTextLength: rec.renderedTextLength ?? null,
        hasVisibleNonText: rec.hasVisibleNonText === true,
        axeExitCode: rec.axeExitCode ?? null,
        lighthouseExitCode: rec.lighthouseExitCode ?? null,
        axeCliVersion: rec.axeCliVersion ?? null,
        axeCoreVersion: rec.axeCoreVersion ?? null,
        lhciCliVersion: rec.lhciCliVersion ?? null,
        browserName: rec.browserName ?? null,
        browserVersion: rec.browserVersion ?? null,
        browserSha256: rec.browserSha256 ?? null,
        driverVersion: rec.driverVersion ?? null,
        driverSha256: rec.driverSha256 ?? null,
        viewport: rec.viewport ?? null,
        emulation: rec.emulation ?? null,
        startingState: rec.startingState ?? null,
        toolError: Boolean(rec.toolError),
        toolErrorReason: rec.toolErrorReason
          ? normalizeEphemeralText(rec.toolErrorReason, recTextCtx)
          : null,
        axe: axeNormalized,
        lighthouse: lhNormalized,
      };
    })
    .sort((a, b) => String(a.declaredUrl || "").localeCompare(String(b.declaredUrl || "")));

  const tv = manifest.toolVersions && typeof manifest.toolVersions === "object"
    ? manifest.toolVersions
    : null;

  return canonicalizeJsonValue({
    schemaVersion: "a11y-deterministic-verdict-input/v1",
    commitSha: manifest.commitSha ?? null,
    status: manifest.status ?? null,
    toolError: Boolean(manifest.toolError),
    toolVersions: tv
      ? {
          axeCliVersion: tv.axeCliVersion ?? null,
          axeCoreVersion: tv.axeCoreVersion ?? null,
          lhciCliVersion: tv.lhciCliVersion ?? null,
          browserName: tv.browserName ?? null,
          browserVersion: tv.browserVersion ?? null,
          browserSha256: tv.browserSha256 ?? null,
          driverVersion: tv.driverVersion ?? null,
          driverSha256: tv.driverSha256 ?? null,
          deterministicPins: tv.deterministicPins ?? null,
        }
      : null,
    stageErrors: normalizedStageErrors,
    records: normalizedRecords,
  });
}

/**
 * Parse a semver string `"major.minor.patch"` (ignoring leading `v` or prerelease suffix).
 *
 * @param {string} version
 * @returns {[number, number, number]}
 */
export function parseSemverTuple(version) {
  if (typeof version !== "string" || version.trim() === "") {
    throw new CaptureError(`Missing semver string '${String(version)}'`, "ERR_INVALID_VERSION");
  }
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (!match) {
    throw new CaptureError(`Invalid semver version '${version}'`, "ERR_INVALID_VERSION");
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Return true when `axe-core` is below `4.14.0`, requiring explicit enablement of
 * `label-content-name-mismatch` (SC 2.5.3) per A11Y-1.7 and A11Y-2.2.
 *
 * @param {string} axeCoreVersion
 * @returns {boolean}
 */
export function shouldEnableLabelContentNameMismatch(axeCoreVersion) {
  const [major, minor] = parseSemverTuple(axeCoreVersion);
  return major < 4 || (major === 4 && minor < 14);
}

/**
 * Resolve deterministic emulation settings synchronized with declared `viewport`.
 *
 * @param {{ width: number, height: number }} viewport
 * @param {Record<string, unknown> | null | undefined} [override]
 */
export function resolveEmulationSettings(viewport, override = null) {
  const baseScreen = {
    mobile: false,
    width: viewport.width,
    height: viewport.height,
    deviceScaleFactor: 1,
    disabled: false,
  };
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    return {
      formFactor: "desktop",
      screenEmulation: baseScreen,
      throttlingMethod: "provided",
    };
  }
  const customScreen =
    override.screenEmulation && typeof override.screenEmulation === "object"
      ? override.screenEmulation
      : {};
  return {
    formFactor: typeof override.formFactor === "string" ? override.formFactor : "desktop",
    screenEmulation: {
      ...baseScreen,
      ...customScreen,
      width: viewport.width,
      height: viewport.height,
    },
    throttlingMethod:
      typeof override.throttlingMethod === "string" ? override.throttlingMethod : "provided",
  };
}

/**
 * Build discrete `@axe-core/cli` invocation plans for a single URL (A11Y-1.5, A11Y-1.7, A11Y-2.2, A11Y-2.4).
 * Uses pinned WCAG tags (default `wcag2a,wcag21a,wcag22a`), never `--exit`, never `npx --yes`, never space-joined URLs,
 * and adds a dedicated `--rules` pass for pinned extra rules and `label-content-name-mismatch` when `axeCoreVersion < 4.14.0`.
 *
 * @param {{
 *   url: string,
 *   savePath: string,
 *   extraSavePath?: string,
 *   axeCoreVersion: string,
 *   chromePath?: string | null,
 *   chromedriverPath?: string | null,
 *   viewport?: { width: number, height: number } | null,
 *   tags?: string[] | null,
 *   extraRules?: string[] | null
 * }} params
 * @returns {Array<{ label: string, args: object, savePath: string }>}
 */
export function buildAxeInvocationPlans({
  url,
  savePath,
  extraSavePath,
  axeCoreVersion,
  chromePath = null,
  chromedriverPath = null,
  viewport = null,
  tags = null,
  extraRules = null,
}) {
  if (typeof url !== "string" || url.trim() === "") {
    throw new CaptureError("url is required for axe invocation", "ERR_INVALID_URL");
  }
  if (typeof savePath !== "string" || savePath.trim() === "") {
    throw new CaptureError("savePath is required for axe invocation", "ERR_INVALID_PATH");
  }

  const effectiveTags = Array.isArray(tags) && tags.length > 0 ? tags : [...DEFAULT_WCAG_TAGS];
  const needsMismatchRule = Boolean(
    axeCoreVersion && shouldEnableLabelContentNameMismatch(axeCoreVersion),
  );
  const resolvedExtraRules = Array.isArray(extraRules) ? [...extraRules] : [];
  if (needsMismatchRule && !resolvedExtraRules.includes("label-content-name-mismatch")) {
    resolvedExtraRules.push("label-content-name-mismatch");
  }

  const common = { url, chromePath, chromedriverPath, timeout: 90 };
  if (viewport && Number.isInteger(viewport.width) && Number.isInteger(viewport.height)) {
    // The CLI's string parser splits on commas, including the comma inside window-size.
    common.chromeOptions = [`window-size=${viewport.width},${viewport.height}`];
  }
  const plan = (label, file, filter) => ({
    label,
    savePath: file,
    args: { ...common, ...filter, save: path.basename(file), dir: path.dirname(file) },
  });
  const plans = [plan("wcag22a", savePath, { tags: effectiveTags })];

  if (resolvedExtraRules.length > 0) {
    if (typeof extraSavePath !== "string" || extraSavePath.trim() === "") {
      throw new CaptureError(
        "extraSavePath is required when supplemental axe rules or axeCoreVersion < 4.14.0 apply",
        "ERR_INVALID_PATH",
      );
    }
    plans.push(plan(resolvedExtraRules.join(","), extraSavePath, { rules: resolvedExtraRules }));
  }

  return plans;
}

/**
 * Build typed settings for a single @lhci/cli Node runner call (A11Y-2.4, A11Y-10.1).
 *
 * @param {{
 *   url: string,
 *   viewport: { width: number, height: number },
 *   emulation: ReturnType<typeof resolveEmulationSettings>,
 *   chromePath?: string | null,
 *   numberOfRuns?: number
 * }} params
 * @returns {{url: string, chromePath: string|null, numberOfRuns: number, settings: object}}
 */
export function buildLhciCollectArgs({
  url,
  viewport,
  emulation,
  chromePath = null,
  numberOfRuns = 1,
}) {
  if (typeof url !== "string" || url.trim() === "") {
    throw new CaptureError("url is required for lhci invocation", "ERR_INVALID_URL");
  }
  if (numberOfRuns !== 1) {
    throw new CaptureError(
      `LHCI numberOfRuns must remain pinned at 1 (got ${String(numberOfRuns)})`,
      "ERR_RETRY_FORBIDDEN",
    );
  }
  return {
    url, chromePath, numberOfRuns,
    settings: {
      onlyCategories: ["accessibility"],
      formFactor: emulation.formFactor,
      screenEmulation: { ...emulation.screenEmulation, width: viewport.width, height: viewport.height },
      throttlingMethod: emulation.throttlingMethod,
    },
  };
}

/**
 * Rewrite an approved local preview URL onto `http://127.0.0.1:<hostPort>` while preserving
 * exact pathname, query parameters, and hash route.
 *
 * @param {string} rawUrl
 * @param {number} hostPort
 * @returns {string}
 */
function rewriteUrlToLoopbackPort(rawUrl, hostPort) {
  const parsed = new URL(rawUrl);
  parsed.protocol = "http:";
  parsed.hostname = "127.0.0.1";
  parsed.port = String(hostPort);
  return parsed.href;
}

/**
 * Poll a readiness URL via `probeLocalUrlRedirectBoundary` up to `timeoutMs`, failing fast on
 * redirect-boundary violations or premature container exit (zero hardcoded `sleep 5`) (A11Y-1.5, A11Y-10.1).
 *
 * @param {{
 *   waitOnUrl: string,
 *   hostPort: number,
 *   timeoutMs: number,
 *   pollIntervalMs?: number,
 *   httpRequest?: typeof http.request,
 *   isContainerRunning?: () => Promise<{ running: boolean, exitCode?: number | null, logs?: string }>,
 *   sleepFn?: (ms: number) => Promise<void>,
 *   nowFn?: () => number
 * }} params
 */
export async function waitForReadiness({
  waitOnUrl,
  hostPort,
  timeoutMs,
  pollIntervalMs = 200,
  httpRequest = http.request,
  isContainerRunning = async () => ({ running: true, exitCode: null }),
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowFn = () => Date.now(),
}) {
  const probeUrl = rewriteUrlToLoopbackPort(waitOnUrl, hostPort);
  const expectedOrigin = `http://127.0.0.1:${hostPort}`;
  const startMs = nowFn();
  const deadlineMs = startMs + timeoutMs;

  let attempts = 0;
  let lastStatus = null;
  let lastActualUrl = null;
  let lastError = "Readiness probe timed out";

  while (nowFn() < deadlineMs) {
    const containerState = await isContainerRunning();
    if (containerState && containerState.running === false) {
      return {
        ready: false,
        status: lastStatus,
        actualUrl: lastActualUrl,
        pollOutcome: "container-exited",
        error: `Preview container exited before becoming ready (exit=${containerState.exitCode ?? "unknown"})`,
        containerExitCode: containerState.exitCode ?? null,
        containerLogs: containerState.logs ?? "",
        attempts,
      };
    }

    const remainingMs = deadlineMs - nowFn();
    if (remainingMs <= 0) break;
    attempts += 1;
    try {
      const probe = await probeLocalUrlRedirectBoundary(probeUrl, {
        expectedOrigin,
        expectedPort: hostPort,
        timeoutMs: Math.min(remainingMs, 5000),
        nowFn,
        httpRequest,
      });
      if (nowFn() >= deadlineMs) break;
      lastStatus = probe.status;
      lastActualUrl = probe.actualUrl;
      if (probe.status >= 200 && probe.status < 400) {
        return {
          ready: true,
          status: probe.status,
          actualUrl: probe.actualUrl,
          pollOutcome: "ready",
          attempts,
        };
      }
      lastError = `Readiness probe returned HTTP ${probe.status} for ${probe.actualUrl}`;
    } catch (err) {
      if (err instanceof UrlValidationError && REDIRECT_ABORT_CODES.has(err.code)) {
        return {
          ready: false,
          status: null,
          actualUrl: null,
          pollOutcome: "redirect-rejected",
          error: err.message,
          errorCode: err.code,
          attempts,
        };
      }
      lastError = err instanceof Error ? err.message : String(err);
    }

    const sleepMs = Math.min(pollIntervalMs, deadlineMs - nowFn());
    if (sleepMs > 0) await sleepFn(sleepMs);
  }
  return {
    ready: false,
    status: lastStatus,
    actualUrl: lastActualUrl,
    pollOutcome: lastStatus !== null && lastStatus >= 400 ? "http-error" : "timeout",
    error: lastError,
    attempts,
  };
}

/**
 * Default Docker CLI container runner using `execFileSync` with discrete argv arrays (`shell: false`).
 *
 * @param {typeof execFileSync} [runCommand]
 * @returns {{
 *   start: (dockerArgs: string[]) => Promise<{ containerId: string }>,
 *   inspect: (containerName: string) => Promise<{ running: boolean, exitCode: number | null }>,
 *   logs: (containerName: string) => Promise<string>,
 *   remove: (containerName: string) => Promise<void>
 * }}
 */
export function createDefaultContainerRunner(runCommand = execFileSync) {
  // The workflow's predictable container name can collide with a prior run.
  // On a lost launch response, only this label identifies our own preview.
  const owner = crypto.randomUUID();
  const options = { encoding: "utf8", shell: false, stdio: ["ignore", "pipe", "pipe"] };
  return {
    async start(dockerArgs) {
      const args = [dockerArgs[0], "--label", `a11y.capture=${owner}`, ...dockerArgs.slice(1)];
      const stdout = runCommand("docker", args, options);
      return { containerId: stdout.trim() };
    },
    async inspect(containerName) {
      const out = runCommand(
        "docker",
        ["inspect", "--format", "{{.State.Running}} {{.State.ExitCode}}", containerName],
        options,
      ).trim();
      const [runningRaw, exitRaw] = out.split(/\s+/);
      const exitCode = /^\d+$/.test(exitRaw || "") ? Number(exitRaw) : null;
      return { running: runningRaw === "true", exitCode };
    },
    async logs(containerName) {
      try {
        return runCommand("docker", ["logs", "--tail", "200", containerName], options);
      } catch {
        return "";
      }
    },
    async remove(containerName) {
      const format = '{{.Id}} {{index .Config.Labels "a11y.capture"}}';
      const identity = runCommand("docker", ["inspect", "--type=container", "--format", format, containerName], options).trim();
      const [id] = identity.split(" ");
      if (!/^[a-f0-9]{64}$/.test(id) || identity !== `${id} ${owner}`) {
        throw new CaptureError("Cannot confirm preview container ownership", "ERR_CONTAINER_OWNERSHIP");
      }
      // Remove by immutable ID so a replacement under the same name is safe.
      runCommand("docker", ["rm", "-f", id], options);
    },
  };
}

/**
 * Measure the page in the same navigation that axe inspects. A visible
 * icon button or image can be meaningful without any visible text. Ignore
 * generic layout nodes and retain no text, labels or element markup.
 */
export async function runAxeOnce(driver, url, analyze) {
  await driver.get(url);
  checkScannerUrl(await driver.getCurrentUrl(), url, "axe");
  const report = await analyze();
  checkScannerUrl(report.url, url, "axe");
  const body = await driver.findElement({ css: "body" });
  const renderedTextLength = (await body.getText()).trim().length;
  let hasVisibleNonText = false;
  if (renderedTextLength === 0) {
    const elements = await driver.findElements({
      css: "body :is(button, input:not([type=hidden]), select, textarea, a[href], img, svg[role=img], video, audio[controls], canvas, [role=button], [role=img])",
    });
    for (const element of elements) {
      if (await element.isDisplayed()) {
        hasVisibleNonText = true;
        break;
      }
    }
  }
  checkScannerUrl(await driver.getCurrentUrl(), url, "axe");
  return { report, renderedTextLength, hasVisibleNonText };
}

function readRenderedTextLength(result) {
  const length = result.renderedTextLength;
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new CaptureError("Missing or invalid rendered text measurement", "ERR_RENDERED_TEXT");
  }
  return length;
}

/**
 * LHCI 0.18.0's collect command calls runUntilSuccess even for numberOfRuns=1.
 * Use its single-attempt API so the first browser failure reaches the verdict.
 */
export async function runLighthouseOnce(runner, { url, settings, chromePath, numberOfRuns }, retainFailureReport) {
  if (numberOfRuns !== 1) throw new CaptureError("Expected one Lighthouse run", "ERR_RETRY_FORBIDDEN");
  try {
    return await runner.run(url, { settings, chromePath });
  } catch (err) {
    // LHCI can attach the original runtime-error report to a rejected run.
    // Keep that exact report in scratch, preserving the nonzero exit status.
    if (retainFailureReport && typeof err?.stdout === "string") {
      let report;
      try {
        report = JSON.parse(err.stdout);
      } catch {
        throw err;
      }
      if (report?.requestedUrl === url && typeof report.runtimeError?.code === "string") {
        retainFailureReport(err.stdout);
      }
    }
    throw err;
  }
}

/**
 * Chrome repeats the probe's request and may get a different redirect. Route
 * HTTP(S) through a local listener that only drops connections, with no DIRECT
 * fallback. Subtract Chrome's implicit loopback exceptions before permitting
 * exactly the preview origin. The driver and DevTools run outside this policy.
 * https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md
 */
export async function withPreviewNetwork(args, launch) {
  const url = validateLocalUrl(args.url);
  const target = new URL(url);
  if (target.hostname !== "127.0.0.1" ||
      args.chromeOptions?.some((option) => !/^window-size=\d+,\d+$/.test(option))) {
    throw new CaptureError("Expected a loopback scanner target and trusted browser options", "ERR_INVALID_CONFIG");
  }
  const deny = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    deny.once("error", reject);
    deny.listen(0, "127.0.0.1", resolve);
  });
  try {
    const policy = [
      `proxy-server=http://127.0.0.1:${deny.address().port}`,
      `proxy-bypass-list=<-loopback>;http://127.0.0.1:${target.port || "80"}`,
    ];
    return await launch({
      ...args,
      url,
      chromeOptions: [...(args.chromeOptions ?? []), ...policy],
      settings: { ...args.settings, chromeFlags: policy.map((flag) => `--${flag}`).join(" ") },
    });
  } finally {
    await new Promise((resolve) => deny.close(resolve));
  }
}

async function runScannerWorker(kind) {
  const args = JSON.parse(fs.readFileSync(0, "utf8"));
  return withPreviewNetwork(args, (locked) => runPinnedScanner(kind, locked));
}

/**
 * Load only the gate's locked packages. Both CLI entry points otherwise lose
 * information in their command-line parsers or retry a failed measurement.
 */
async function runPinnedScanner(kind, args) {
  const require = createRequire(import.meta.url);
  const { url } = args;
  if (kind === "axe") {
    const { startDriver } = require("./node_modules/@axe-core/cli/dist/src/lib/webdriver.js");
    const { saveOutcome } = require("./node_modules/@axe-core/cli");
    const AxeBuilder = require("./node_modules/@axe-core/webdriverjs");
    const { tags, rules, chromeOptions, chromePath, chromedriverPath, save, dir, timeout } = args;
    if (fs.realpathSync(dir) !== process.cwd() || !["axe-primary.json", "axe-extra.json"].includes(save)) {
      throw new CaptureError("Invalid axe scratch destination", "ERR_INVALID_PATH");
    }
    const driver = await startDriver({ browser: "chrome-headless", chromeOptions, chromePath, chromedriverPath, timeout });
    try {
      const axe = new AxeBuilder(driver);
      if (tags) axe.withTags(tags);
      else axe.withRules(rules);
      const { report, renderedTextLength, hasVisibleNonText } = await runAxeOnce(driver, url, () => axe.analyze());
      saveOutcome([report], save, dir);
      process.stdout.write(JSON.stringify({ renderedTextLength, hasVisibleNonText }));
    } finally {
      await driver.quit();
    }
  } else if (kind === "lighthouse") {
    const LighthouseRunner = require("./node_modules/@lhci/cli/src/collect/node-runner.js");
    const saveReport = (raw) => {
      fs.mkdirSync(".lighthouseci", { recursive: true });
      fs.writeFileSync(".lighthouseci/lhr-1.json", raw, { flag: "wx" });
    };
    const lhr = await runLighthouseOnce(new LighthouseRunner(), { ...args, url }, saveReport);
    saveReport(lhr);
  } else {
    throw new CaptureError("Unknown scanner", "ERR_INVALID_CONFIG");
  }
  return 0;
}

/**
 * Keep scanner modules in a child with its own empty home and local scratch
 * directory. Pass typed settings on stdin, never as executable input.
 */
function createDefaultScannerRunner() {
  const runProc = (kind, { args, cwd, timeoutMs = null }) => {
    const spawnOpts = {
      cwd,
      env: {
        HOME: cwd,
        TMPDIR: cwd,
        PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      },
      input: JSON.stringify(args),
      encoding: "utf8",
      shell: false,
    };
    if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      spawnOpts.timeout = timeoutMs;
    }
    const res = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--scanner-worker", kind], spawnOpts);
    if (res.error) {
      return {
        exitCode: typeof res.status === "number" && res.status !== 0 ? res.status : 1,
        stdout: res.stdout || "",
        stderr: res.stderr || res.error.message,
      };
    }
    return {
      exitCode: typeof res.status === "number" ? res.status : 1,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
    };
  };
  return {
    async runAxe(opts) {
      const result = runProc("axe", opts);
      if (result.exitCode === 0) {
        const measurement = JSON.parse(result.stdout);
        result.renderedTextLength = readRenderedTextLength(measurement);
        result.hasVisibleNonText = measurement.hasVisibleNonText === true;
      }
      return result;
    },
    async runLighthouse(opts) {
      return runProc("lighthouse", opts);
    },
  };
}

/**
 * Compare the actual page the scanner saw with the URL approved by the redirect probe.
 * Avoid echoing untrusted navigation targets (credentials, query strings) in diagnostics.
 */
function checkScannerUrl(reported, expected, label) {
  if (typeof reported !== "string" || reported !== expected) {
    throw new CaptureError(`${label} scanner URL is missing or differs from the approved page`, "ERR_SCANNER_URL");
  }
}

/**
 * Parse and validate axe-core JSON output, optionally merging a supplemental
 * `label-content-name-mismatch` run into the primary axe results array.
 *
 * @param {string} primaryRaw
 * @param {string | null} [extraRaw]
 * @param {string} expectedUrl
 * @returns {string}
 */
function parseAndMergeAxeJson(primaryRaw, extraRaw, expectedUrl) {
  let primaryParsed;
  try {
    primaryParsed = JSON.parse(primaryRaw);
  } catch (err) {
    throw new CaptureError(`Invalid axe JSON output: ${err.message}`, "ERR_CORRUPT_AXE_REPORT");
  }

  const normalizeRuns = (data, label) => {
    const runs = Array.isArray(data) ? data : [data];
    if (runs.length === 0 || runs.some((r) => !r || typeof r !== "object" || !Array.isArray(r.violations))) {
      throw new CaptureError(`Malformed ${label} report structure (missing violations array)`, "ERR_CORRUPT_AXE_REPORT");
    }
    for (const run of runs) checkScannerUrl(run.url, expectedUrl, label);
    return runs;
  };

  const primaryRuns = normalizeRuns(primaryParsed, "axe");
  if (extraRaw === null) {
    return JSON.stringify(primaryRuns);
  }

  let extraParsed;
  try {
    extraParsed = JSON.parse(extraRaw);
  } catch (err) {
    throw new CaptureError(`Invalid supplemental axe JSON output: ${err.message}`, "ERR_CORRUPT_AXE_REPORT");
  }
  const extraRuns = normalizeRuns(extraParsed, "axe supplemental");

  const mergedFirst = {
    ...primaryRuns[0],
    violations: [...primaryRuns[0].violations, ...extraRuns.flatMap((r) => r.violations || [])],
    passes: [...(primaryRuns[0].passes || []), ...extraRuns.flatMap((r) => r.passes || [])],
    incomplete: [...(primaryRuns[0].incomplete || []), ...extraRuns.flatMap((r) => r.incomplete || [])],
    inapplicable: [...(primaryRuns[0].inapplicable || []), ...extraRuns.flatMap((r) => r.inapplicable || [])],
  };

  return JSON.stringify([mergedFirst, ...primaryRuns.slice(1)]);
}

/**
 * Validate raw Lighthouse LHR JSON, failing closed on `runtimeError` or missing/non-numeric
 * accessibility category score (never substituting `'0'`).
 *
 * @param {string} rawJson
 */
function validateLighthouseJson(rawJson) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new CaptureError(`Invalid Lighthouse JSON output: ${err.message}`, "ERR_CORRUPT_LH_REPORT");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CaptureError("Malformed Lighthouse LHR object", "ERR_CORRUPT_LH_REPORT");
  }
  if (parsed.runtimeError) {
    const msg = parsed.runtimeError.message || parsed.runtimeError.code || "unknown runtimeError";
    throw new CaptureError(`Lighthouse runtimeError: ${msg}`, "ERR_LH_RUNTIME_ERROR");
  }
  const score = parsed?.categories?.accessibility?.score;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
    throw new CaptureError(
      `Lighthouse accessibility score missing or invalid: ${String(score)}`,
      "ERR_LH_MISSING_SCORE",
    );
  }
  return parsed;
}

/**
 * Resolve single container port shared across declared URLs (failing closed if URLs mix ports).
 *
 * @param {string[]} urls
 * @param {number | undefined} explicitPort
 * @returns {number}
 */
function resolveContainerPort(urls, explicitPort) {
  if (explicitPort !== undefined && explicitPort !== null) {
    return assertValidPort(explicitPort, "containerPort");
  }
  const ports = new Set(
    urls.map((u) => {
      const parsed = new URL(u);
      return Number(parsed.port || 80);
    }),
  );
  if (ports.size !== 1) {
    throw new CaptureError(
      `Declared URLs mix multiple container ports (${[...ports].join(", ")}); specify one preview origin port`,
      "ERR_MIXED_PORTS",
    );
  }
  return [...ports][0];
}

/**
 * Execute the full A11Y-1.8 / A11Y-10.1 / A11Y-10.2 isolated capture flow:
 * verify binary SHA-256 digests, pre-allocate loopback port, run PR build+preview inside
 * an unprivileged container, poll readiness with redirect boundary protection, scan EVERY
 * URL in `urls[]` with both `@axe-core/cli` and `@lhci/cli`, stop/remove container in
 * `finally` BEFORE hashing raw reports, and write `manifest.json` + `manifestSha256`.
 *
 * @param {Record<string, unknown>} opts
 */
export async function runCapture(opts) {
  if (!opts || typeof opts !== "object" || Array.isArray(opts)) {
    throw new TypeError("runCapture options must be a plain object");
  }

  const {
    config,
    evidenceRoot,
    runId,
    attempt,
    commitSha,
    workspaceDir = process.cwd(),
    gateDir = null,
    isolatedWorkspaceDir = null,
    copyWorkspace = true,
    port: preAllocatedPort = null,
    containerPort: explicitContainerPort = null,
    image = DEFAULT_CONTAINER_IMAGE,
    user,
    emulation: emulationOverride = null,
    pollIntervalMs = undefined,
    retentionDays = 14,
    runnerEnv = process.env,
    tools = {},
    pinsPath = null,
    pinnedRulesAndTimings = null,
    retries = 0,
    configWaitOnTimeoutExplicit = false,
    portAllocator,
    containerRunner = createDefaultContainerRunner(),
    httpRequest = http.request,
    scannerRunner = createDefaultScannerRunner(),
    sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timestamp = () => new Date().toISOString(),
    onEvent = () => {},
  } = opts;

  // Fail closed immediately if evidenceRoot itself is unsafe (inside workspace/gate or symlink)
  const safeEvidenceRoot = assertSafeEvidenceRoot(evidenceRoot, { workspaceDir, gateDir });

  const nowIso = () => (typeof timestamp === "function" ? timestamp() : String(timestamp));
  const stageErrors = [];
  const logStageFailure = (stage, message, extra = {}) => {
    const entry = appendStageError({
      evidenceRoot: safeEvidenceRoot,
      workspaceDir,
      gateDir,
      stage,
      message,
      url: extra.url ?? null,
      exitCode: extra.exitCode ?? null,
      stdout: extra.stdout ?? "",
      stderr: extra.stderr ?? "",
      timestamp: nowIso(),
    });
    stageErrors.push(entry);
    return entry;
  };

  let verifiedBrowser = null;
  let verifiedDriver = null;
  let hostPort = null;
  let teardownConfirmed = true;
  let tempWorkspaceCopy = null;
  let deterministicPins = null;
  let scanPlan = null;
  const scratchDirs = [];
  const pendingRecords = [];
  let records;
  const containerName = `a11y-preview-${String(runId).replace(/[^A-Za-z0-9_.-]/g, "_")}-${String(attempt)}`;

  let axeCliVersion = tools?.axeCliVersion ?? null;
  let axeCoreVersion = tools?.axeCoreVersion ?? null;
  let lhciCliVersion = tools?.lhciCliVersion ?? null;

  try {
    // 1. Validate ui:true config, target URLs, and committed deterministic pins (A11Y-2.4)
    if (!config || config.ui !== true) {
      throw new CaptureError("runCapture requires a validated ui:true configuration", "ERR_INVALID_CONFIG");
    }
    const validatedTargets = validateTargetUrls({
      urls: config.urls,
      wait_on: config.waitOn ?? config.wait_on ?? null,
    });
    try {
      deterministicPins = loadDeterministicPins({
        gateDir,
        pinsPath,
        workspaceDir,
        pinnedRulesAndTimings,
        allowMissing: !pinsPath && !pinnedRulesAndTimings,
      });
      scanPlan = resolveDeterministicScanPlan({
        config,
        pins: deterministicPins,
        tools,
        runnerEnv,
        containerEnv: opts.containerEnv ?? {},
        retries,
        pollIntervalMs,
        emulation: emulationOverride,
        configWaitOnTimeoutExplicit,
      });
      axeCliVersion = scanPlan.axeCliVersion;
      axeCoreVersion = scanPlan.axeCoreVersion;
      lhciCliVersion = scanPlan.lhciCliVersion;
      onEvent("pins.resolved", {
        pinsDigest: scanPlan.pinsDigest,
        pinsSource: scanPlan.pinsSource,
      });
    } catch (err) {
      logStageFailure("pins", err.message);
      throw err;
    }

    const viewport = config.viewport || { ...DEFAULT_VIEWPORT };
    const startingState = config.startingState ?? config.starting_state ?? null;
    const waitOnTimeoutMs = scanPlan.readiness.waitOnTimeoutMs;
    const effectivePollIntervalMs = scanPlan.readiness.pollIntervalMs;
    const declaredWaitOn = scanPlan.readiness.waitOnUrl;
    const readinessCondition = { url: declaredWaitOn, timeoutMs: waitOnTimeoutMs };

    // 2. Verify pinned browser & driver SHA-256 digests BEFORE launching scanners (A11Y-1.7)
    try {
      if (!tools?.browser?.binaryPath || !tools?.browser?.expectedSha256) {
        throw new CaptureError(
          "tools.browser.binaryPath and tools.browser.expectedSha256 are required",
          "ERR_BINARY_MISSING",
        );
      }
      if (!tools?.driver?.binaryPath || !tools?.driver?.expectedSha256) {
        throw new CaptureError(
          "tools.driver.binaryPath and tools.driver.expectedSha256 are required",
          "ERR_BINARY_MISSING",
        );
      }
      verifiedBrowser = verifyBinaryDigest({
        name: tools.browser.name || "chromium",
        binaryPath: tools.browser.binaryPath,
        expectedSha256: tools.browser.expectedSha256,
        expectedVersion: tools.browser.expectedVersion ?? null,
        actualVersion: tools.browser.actualVersion ?? null,
      });
      verifiedDriver = verifyBinaryDigest({
        name: "chromedriver",
        binaryPath: tools.driver.binaryPath,
        expectedSha256: tools.driver.expectedSha256,
        expectedVersion: tools.driver.expectedVersion ?? null,
        actualVersion: tools.driver.actualVersion ?? null,
      });
      onEvent("binaries.verified");
    } catch (err) {
      logStageFailure("verify-binaries", err.message);
      throw err;
    }

    // 3. Pre-allocate loopback port BEFORE launching PR container (A11Y-1.8)
    try {
      hostPort =
        preAllocatedPort !== null && preAllocatedPort !== undefined
          ? assertValidPort(preAllocatedPort, "port")
          : await allocateLoopbackPort({ portAllocator });
      onEvent("port.allocated", { hostPort });
    } catch (err) {
      logStageFailure("port-allocation", err.message);
      throw err;
    }

    const containerPort = resolveContainerPort(validatedTargets.urls, explicitContainerPort);

    // 4. Prepare isolated workspace copy (if not explicitly supplied)
    let mountWorkspace = isolatedWorkspaceDir;
    if (!mountWorkspace) {
      if (copyWorkspace) {
        tempWorkspaceCopy = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-ws-"));
        fs.cpSync(workspaceDir, tempWorkspaceCopy, { recursive: true, dereference: false, verbatimSymlinks: true });
        mountWorkspace = tempWorkspaceCopy;
      } else {
        mountWorkspace = workspaceDir;
      }
    }

    // 5. Build hardened unprivileged container args (validates mounts & strips secrets)
    let dockerArgs;
    try {
      dockerArgs = buildContainerRunArgs({
        image,
        containerName,
        hostPort,
        containerPort,
        workspaceDir: mountWorkspace,
        gateDir,
        evidenceRoot: safeEvidenceRoot,
        user,
        buildCommand: config.build,
        previewCommand: config.preview,
        env: opts.containerEnv ?? {},
        extraMounts: opts.extraMounts ?? [],
        runnerEnv,
      });
    } catch (err) {
      logStageFailure("container", err.message);
      throw err;
    }

    // 6. Start container, poll readiness, and scan EVERY URL
    try {
      // A disconnected Docker client may leave a running preview even if start throws.
      teardownConfirmed = false;
      await containerRunner.start(dockerArgs, {
        containerName,
        hostPort,
        containerPort,
        workspaceDir: mountWorkspace,
      });
      onEvent("container.started", { containerName, hostPort });
    } catch (err) {
      logStageFailure("container", `Failed to start preview container: ${err.message}`);
      throw err;
    }

    const readiness = await waitForReadiness({
      waitOnUrl: declaredWaitOn,
      hostPort,
      timeoutMs: waitOnTimeoutMs,
      pollIntervalMs: effectivePollIntervalMs,
      httpRequest,
      sleepFn,
      nowFn: opts.nowFn,
      isContainerRunning: async () => {
        const info = await containerRunner.inspect(containerName);
        if (info && info.running === false) {
          const logs = await containerRunner.logs(containerName);
          return { ...info, logs };
        }
        return info;
      },
    });

    if (!readiness.ready) {
      const containerLogs =
        readiness.containerLogs || (await containerRunner.logs(containerName).catch(() => ""));
      logStageFailure("readiness", readiness.error, {
        url: declaredWaitOn,
        exitCode: readiness.containerExitCode ?? null,
        stderr: containerLogs,
      });
    } else {
      onEvent("readiness.ready", { status: readiness.status, actualUrl: readiness.actualUrl });

      for (const urlPlan of scanPlan.urls) {
        const declaredUrl = urlPlan.declaredUrl;
        const urlEmulation = urlPlan.emulation;
        const urlAxeCliVersion = urlPlan.axeCliVersion;
        const urlAxeCoreVersion = urlPlan.axeCoreVersion;
        const urlLhciCliVersion = urlPlan.lhciCliVersion;
        const urlReadinessCondition = {
          url: declaredWaitOn,
          timeoutMs: urlPlan.timings.waitOnTimeoutMs,
        };
        const runtimeUrl = rewriteUrlToLoopbackPort(declaredUrl, hostPort);
        const expectedOrigin = `http://127.0.0.1:${hostPort}`;

        let urlProbe;
        try {
          urlProbe = await probeLocalUrlRedirectBoundary(runtimeUrl, {
            expectedOrigin,
            expectedPort: hostPort,
            timeoutMs: urlPlan.timings.urlProbeTimeoutMs,
            httpRequest,
          });
        } catch (err) {
          logStageFailure("readiness", `Per-URL probe failed for ${declaredUrl}: ${err.message}`, {
            url: declaredUrl,
          });
          pendingRecords.push(
            {
              evidenceRoot: safeEvidenceRoot,
              workspaceDir,
              gateDir,
              runId,
              attempt,
              commitSha,
              timestamp: nowIso(),
              declaredUrl,
              actualUrl: null,
              targetUrl: runtimeUrl,
              readinessStatus: null,
              readinessCondition: urlReadinessCondition,
              readinessPollOutcome:
                err instanceof UrlValidationError && REDIRECT_ABORT_CODES.has(err.code)
                  ? "redirect-rejected"
                  : "error",
              axeCliVersion: urlAxeCliVersion,
              axeCoreVersion: urlAxeCoreVersion,
              lhciCliVersion: urlLhciCliVersion,
              browserName: verifiedBrowser.name,
              browserVersion: verifiedBrowser.version,
              browserSha256: verifiedBrowser.sha256,
              driverVersion: verifiedDriver.version,
              driverSha256: verifiedDriver.sha256,
              viewport,
              emulation: urlEmulation,
              startingState,
              toolError: true,
              toolErrorReason: err.message,
              hashFiles: false,
            },
          );
          continue;
        }

        if (urlProbe.status >= 400) {
          const msg = `Declared URL ${declaredUrl} returned HTTP ${urlProbe.status} (post-redirect ${urlProbe.actualUrl})`;
          logStageFailure("readiness", msg, { url: declaredUrl });
          pendingRecords.push(
            {
              evidenceRoot: safeEvidenceRoot,
              workspaceDir,
              gateDir,
              runId,
              attempt,
              commitSha,
              timestamp: nowIso(),
              declaredUrl,
              actualUrl: urlProbe.actualUrl,
              targetUrl: runtimeUrl,
              readinessStatus: urlProbe.status,
              readinessCondition: urlReadinessCondition,
              readinessPollOutcome: "http-error",
              axeCliVersion: urlAxeCliVersion,
              axeCoreVersion: urlAxeCoreVersion,
              lhciCliVersion: urlLhciCliVersion,
              browserName: verifiedBrowser.name,
              browserVersion: verifiedBrowser.version,
              browserSha256: verifiedBrowser.sha256,
              driverVersion: verifiedDriver.version,
              driverSha256: verifiedDriver.sha256,
              viewport,
              emulation: urlEmulation,
              startingState,
              toolError: true,
              toolErrorReason: msg,
              hashFiles: false,
            },
          );
          continue;
        }

        if (urlPlan.timings.settleDelayMs > 0) {
          await sleepFn(urlPlan.timings.settleDelayMs);
        }

        const scanScratch = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-scan-"));
        scratchDirs.push(scanScratch);
        const scannerEnv = sanitizeContainerEnv(runnerEnv, { ambient: true });

        // Run @axe-core/cli for this URL (stage pass 1 in scratch before committing to evidence dir)
        const axeSaveAbs = path.join(scanScratch, "axe-report.json");
        const axePrimaryScratchAbs = path.join(scanScratch, "axe-primary.json");
        const axeExtraAbs = path.join(scanScratch, "axe-extra.json");
        let axeExitCode = null;
        let axeStdout = "";
        let axeStderr = "";
        let axeToolErr = null;
        let renderedTextLength = null;
        let hasVisibleNonText = false;
        let axeWritten = false;

        try {
          const plans = buildAxeInvocationPlans({
            url: urlProbe.actualUrl,
            savePath: axePrimaryScratchAbs,
            extraSavePath: axeExtraAbs,
            axeCoreVersion: String(urlAxeCoreVersion || ""),
            chromePath: verifiedBrowser.resolvedPath,
            chromedriverPath: verifiedDriver.resolvedPath,
            viewport,
            tags: urlPlan.tags,
            extraRules: urlPlan.rules,
          });
          const primaryRes = await scannerRunner.runAxe({
            args: plans[0].args,
            cwd: scanScratch,
            env: scannerEnv,
            timeoutMs: urlPlan.timings.scanTimeoutMs,
          });
          axeExitCode = primaryRes.exitCode;
          axeStdout += primaryRes.stdout || "";
          axeStderr += primaryRes.stderr || "";
          if (primaryRes.exitCode !== 0) {
            throw new CaptureError(
              `@axe-core/cli exited with code ${primaryRes.exitCode} for ${declaredUrl}`,
              "ERR_AXE_FAILED",
            );
          }
          if (!fs.existsSync(axePrimaryScratchAbs)) {
            throw new CaptureError(`@axe-core/cli did not produce ${axePrimaryScratchAbs}`, "ERR_AXE_NO_REPORT");
          }
          const primaryJson = readRegularFileSafe(axePrimaryScratchAbs).toString("utf8");
          renderedTextLength = readRenderedTextLength(primaryRes);
          hasVisibleNonText = primaryRes.hasVisibleNonText === true;

          let extraJson = null;
          if (plans.length > 1) {
            const extraRes = await scannerRunner.runAxe({
              args: plans[1].args,
              cwd: scanScratch,
              env: scannerEnv,
              timeoutMs: urlPlan.timings.scanTimeoutMs,
            });
            axeStdout += extraRes.stdout ? `\n${extraRes.stdout}` : "";
            axeStderr += extraRes.stderr ? `\n${extraRes.stderr}` : "";
            if (extraRes.exitCode !== 0) {
              axeExitCode = extraRes.exitCode;
              throw new CaptureError(
                `@axe-core/cli (${plans[1].label}) exited with code ${extraRes.exitCode} for ${declaredUrl}`,
                "ERR_AXE_FAILED",
              );
            }
            if (!fs.existsSync(axeExtraAbs)) {
              throw new CaptureError(
                `@axe-core/cli (${plans[1].label}) did not produce ${axeExtraAbs}`,
                "ERR_AXE_NO_REPORT",
              );
            }
            extraJson = readRegularFileSafe(axeExtraAbs).toString("utf8");
            // Every scan must see content. Evidence of an icon in one
            // navigation cannot excuse an empty shell in the other.
            const extraLength = readRenderedTextLength(extraRes);
            const bothRendered = (renderedTextLength > 0 || hasVisibleNonText) &&
              (extraLength > 0 || extraRes.hasVisibleNonText === true);
            renderedTextLength = Math.min(renderedTextLength, extraLength);
            hasVisibleNonText = renderedTextLength === 0 && bothRendered;
          }

          const mergedAxeJson = parseAndMergeAxeJson(primaryJson, extraJson, urlProbe.actualUrl);
          writeRegularFileSafe(axeSaveAbs, mergedAxeJson);
          axeWritten = true;
        } catch (err) {
          axeToolErr = err.message;
          logStageFailure("axe", err.message, {
            url: declaredUrl,
            exitCode: axeExitCode,
            stdout: axeStdout,
            stderr: axeStderr,
          });
        }

        // Run @lhci/cli for this URL (never skipped if axe ran, never falls back to '0')
        const lhSaveAbs = path.join(scanScratch, "lighthouse-report.json");
        let lighthouseExitCode = null;
        let lighthouseStdout = "";
        let lighthouseStderr = "";
        let lhToolErr = null;
        let lhWritten = false;

        try {
          const lhArgs = buildLhciCollectArgs({
            url: urlProbe.actualUrl,
            viewport,
            emulation: urlEmulation,
            chromePath: verifiedBrowser.resolvedPath,
            numberOfRuns: urlPlan.numberOfRuns,
          });
          const lhRes = await scannerRunner.runLighthouse({
            args: lhArgs,
            cwd: scanScratch,
            env: scannerEnv,
            timeoutMs: urlPlan.timings.scanTimeoutMs,
          });
          lighthouseExitCode = lhRes.exitCode;
          lighthouseStdout = lhRes.stdout || "";
          lighthouseStderr = lhRes.stderr || "";

          const lhciDir = path.join(scanScratch, ".lighthouseci");
          const lhrFile = fs.existsSync(lhciDir)
            ? fs.readdirSync(lhciDir).filter((f) => f.startsWith("lhr-") && f.endsWith(".json")).sort()[0] ?? null
            : null;
          if (lhrFile) {
            const rawLhr = readRegularFileSafe(path.join(lhciDir, lhrFile)).toString("utf8");
            writeRegularFileSafe(lhSaveAbs, rawLhr);
            lhWritten = true;
            const lhr = validateLighthouseJson(rawLhr);
            checkScannerUrl(lhr.finalDisplayedUrl ?? lhr.finalUrl, urlProbe.actualUrl, "Lighthouse");
          }

          if (lhRes.exitCode !== 0) {
            throw new CaptureError(
              `@lhci/cli exited with code ${lhRes.exitCode} for ${declaredUrl}`,
              "ERR_LHCI_FAILED",
            );
          }
          if (!lhrFile) {
            throw new CaptureError(`@lhci/cli did not produce an LHR JSON file for ${declaredUrl}`, "ERR_LHCI_NO_REPORT");
          }
        } catch (err) {
          lhToolErr = err.message;
          logStageFailure("lighthouse", err.message, {
            url: declaredUrl,
            exitCode: lighthouseExitCode,
            stdout: lighthouseStdout,
            stderr: lighthouseStderr,
          });
        }

        const hasUrlToolError = Boolean(axeToolErr || lhToolErr);
        const toolErrorReason = [axeToolErr, lhToolErr].filter(Boolean).join("; ") || null;

        pendingRecords.push(
          {
            evidenceRoot: safeEvidenceRoot,
            workspaceDir,
            gateDir,
            runId,
            attempt,
            commitSha,
            timestamp: nowIso(),
            declaredUrl,
            actualUrl: urlProbe.actualUrl,
            targetUrl: runtimeUrl,
            readinessStatus: urlProbe.status,
            readinessCondition: urlReadinessCondition,
            readinessPollOutcome: "ready",
            renderedTextLength,
            hasVisibleNonText,
            axeScratch: axeWritten ? axeSaveAbs : null,
            lighthouseScratch: lhWritten ? lhSaveAbs : null,
            axeExitCode,
            lighthouseExitCode,
            axeStdout,
            axeStderr,
            lighthouseStdout,
            lighthouseStderr,
            axeCliVersion: urlAxeCliVersion,
            axeCoreVersion: urlAxeCoreVersion,
            lhciCliVersion: urlLhciCliVersion,
            browserName: verifiedBrowser.name,
            browserVersion: verifiedBrowser.version,
            browserSha256: verifiedBrowser.sha256,
            driverVersion: verifiedDriver.version,
            driverSha256: verifiedDriver.sha256,
            viewport,
            emulation: urlEmulation,
            startingState,
            toolError: hasUrlToolError,
            toolErrorReason,
            hashFiles: false,
          },
        );
      }
      onEvent("scans.completed", { recordCount: pendingRecords.length });
    }
  } catch (err) {
    if (stageErrors.length === 0) {
      logStageFailure("capture", err instanceof Error ? err.message : String(err));
    }
  } finally {
    // The workflow always uploads the evidence directory. Keep raw reports
    // outside it until Docker confirms teardown, even if the scan succeeded.
    try {
      if (!teardownConfirmed) {
        try {
          await containerRunner.remove(containerName);
          teardownConfirmed = true;
          onEvent("container.removed", { containerName });
        } catch (err) {
          logStageFailure("cleanup", `Failed to remove container '${containerName}': ${err.message}`);
        }
      }
      records = pendingRecords.map(({ axeScratch, lighthouseScratch, ...metadata }) => {
        if (!teardownConfirmed) {
          // The evaluator still needs the failed run's identity and per-URL
          // diagnostics. Never read, copy or digest these scratch reports.
          return recordUrlEvidence({
            ...metadata,
            toolError: true,
            toolErrorReason: [metadata.toolErrorReason, "Preview teardown unconfirmed. Raw reports withheld."].filter(Boolean).join(" "),
          });
        }
        return recordUrlEvidence({
          ...metadata,
          rawAxeReportBytes: axeScratch ? readRegularFileSafe(axeScratch) : null,
          rawLighthouseReportBytes: lighthouseScratch ? readRegularFileSafe(lighthouseScratch) : null,
        });
      });
    } finally {
      // A PR build can leave unreadable paths in the copy. Record the error
      // without exposing those paths or losing other cleanups and outputs.
      for (const dir of [tempWorkspaceCopy, ...scratchDirs]) {
        if (!dir) continue;
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch (err) {
          const kind = dir === tempWorkspaceCopy ? "workspace copy" : "scanner directory";
          logStageFailure("cleanup", `Failed to remove ${kind} (${err?.code ?? "unknown error"})`);
        }
      }
    }
  }

  // Only a diagnostic log and a failed manifest can be hashed without teardown.
  onEvent(teardownConfirmed ? "digest.finalizing" : "diagnostics.finalizing");
  const finalized = finalizeEvidenceManifest({
    evidenceRoot: safeEvidenceRoot,
    workspaceDir,
    gateDir,
    runId,
    attempt,
    commitSha,
    timestamp: nowIso(),
    records,
    stageErrors,
    toolVersions: {
      axeCliVersion,
      axeCoreVersion,
      lhciCliVersion,
      browserName: verifiedBrowser?.name ?? null,
      browserVersion: verifiedBrowser?.version ?? null,
      browserSha256: verifiedBrowser?.sha256 ?? null,
      driverVersion: verifiedDriver?.version ?? null,
      driverSha256: verifiedDriver?.sha256 ?? null,
      deterministicPins: scanPlan
        ? {
            source: scanPlan.pinsSource,
            pinsDigest: scanPlan.pinsDigest,
            retries: 0,
            numberOfRuns: 1,
          }
        : null,
    },
    retentionDays,
  });
  onEvent("manifest.written", { manifestSha256: finalized.manifestSha256 });

  const ok = finalized.manifest.status === "complete" && finalized.manifest.toolError === false;

  return {
    ok,
    hostPort,
    containerName,
    evidenceRoot: safeEvidenceRoot,
    manifestPath: finalized.manifestPath,
    manifestSha256: finalized.manifestSha256,
    manifest: finalized.manifest,
    stageErrorsLogPath: finalized.stageErrorsLogPath,
    uploadMetadata: finalized.uploadMetadata,
    pins: deterministicPins,
    scanPlan,
  };
}

/**
 * CLI entrypoint for `node scripts/accessibility/capture.js`.
 *
 * @param {string[]} [argv]
 * @returns {Promise<number>}
 */
export async function runCli(argv = process.argv.slice(2)) {
  const opts = {
    configPath: ".a11y.yml",
    evidenceRoot: process.env.RUNNER_TEMP
      ? path.join(process.env.RUNNER_TEMP, "evidence")
      : null,
    workspaceDir: process.env.GITHUB_WORKSPACE || process.cwd(),
    gateDir: process.env.RUNNER_TEMP ? path.join(process.env.RUNNER_TEMP, "gate") : null,
    runId: process.env.GITHUB_RUN_ID || "local",
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT || "1"),
    commitSha: process.env.GITHUB_SHA || "0".repeat(40),
    port: null,
    githubOutput: process.env.GITHUB_OUTPUT || null,
    toolsJson: null,
    pinsPath: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      opts.help = true;
      continue;
    }
    const needVal = () => {
      if (i + 1 >= argv.length) {
        throw new CaptureError(`Missing value for option '${flag}'`, "ERR_CLI_ARGS");
      }
      i += 1;
      return argv[i];
    };
    switch (flag) {
      case "--config":
        opts.configPath = path.resolve(needVal());
        break;
      case "--evidence-root":
        opts.evidenceRoot = path.resolve(needVal());
        break;
      case "--workspace":
        opts.workspaceDir = path.resolve(needVal());
        break;
      case "--gate-dir":
        opts.gateDir = path.resolve(needVal());
        break;
      case "--run-id":
        opts.runId = needVal();
        break;
      case "--attempt":
        opts.attempt = Number(needVal());
        break;
      case "--commit-sha":
        opts.commitSha = needVal();
        break;
      case "--port":
        opts.port = Number(needVal());
        break;
      case "--github-output":
        opts.githubOutput = needVal();
        break;
      case "--tools-json":
        opts.toolsJson = path.resolve(needVal());
        break;
      case "--pins":
        opts.pinsPath = path.resolve(needVal());
        break;
      default:
        throw new CaptureError(`Unknown CLI option '${flag}'`, "ERR_CLI_ARGS");
    }
  }

  if (opts.help) {
    process.stdout.write(
      "Usage: capture.js --evidence-root <dir> [--config <path>] [--workspace <dir>] [--gate-dir <dir>] [--pins <path>] [--run-id <id>] [--attempt <n>] [--commit-sha <sha>] [--port <port>] [--tools-json <path>] [--github-output <path>]\n",
    );
    return 0;
  }

  if (!opts.evidenceRoot) {
    throw new CaptureError("--evidence-root (or RUNNER_TEMP) is required", "ERR_CLI_ARGS");
  }

  const rawCfg = readRegularFileSafe(opts.configPath).toString("utf8");
  const classified = validateA11yConfig(rawCfg);
  if (classified.mode !== "ui:true" || !classified.valid) {
    throw new CaptureError(
      `Cannot capture non-UI or undeclared config: ${classified.error || classified.mode}`,
      "ERR_INVALID_CONFIG",
    );
  }
  const parsedRawDoc = parseYaml(rawCfg);
  const configWaitOnTimeoutExplicit = Boolean(
    parsedRawDoc &&
      typeof parsedRawDoc === "object" &&
      (Object.hasOwn(parsedRawDoc, "wait_on_timeout") ||
        Object.hasOwn(parsedRawDoc, "timeout") ||
        (parsedRawDoc.wait_on &&
          typeof parsedRawDoc.wait_on === "object" &&
          (Object.hasOwn(parsedRawDoc.wait_on, "timeout") ||
            Object.hasOwn(parsedRawDoc.wait_on, "timeout_ms")))),
  );
  const tools = opts.toolsJson
    ? JSON.parse(readRegularFileSafe(opts.toolsJson).toString("utf8"))
    : {};

  const result = await runCapture({
    config: classified.config,
    evidenceRoot: opts.evidenceRoot,
    workspaceDir: opts.workspaceDir,
    gateDir: opts.gateDir,
    pinsPath: opts.pinsPath,
    configWaitOnTimeoutExplicit,
    runId: opts.runId,
    attempt: opts.attempt,
    commitSha: opts.commitSha,
    port: opts.port,
    tools,
  });

  if (opts.githubOutput) {
    writeGithubOutputSafe(
      opts.githubOutput,
      formatEvidenceGithubOutputs({
        manifestSha256: result.manifestSha256,
        uploadMetadata: result.uploadMetadata,
        status: result.manifest.status,
        stageErrorsCount: result.manifest.stageErrors.length,
      }),
    );
  }

  process.stdout.write(`${JSON.stringify(result.manifest, null, 2)}\n`);
  return result.ok ? 0 : 1;
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const action = process.argv[2] === "--scanner-worker" ? runScannerWorker(process.argv[3]) : runCli();
  action
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${msg}\n`);
      process.exitCode = 1;
    });
}
