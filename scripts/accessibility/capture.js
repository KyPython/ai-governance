/**
 * Accessibility enforcement — isolated container build/preview orchestration,
 * binary SHA-256 verification, readiness redirect-boundary polling, and
 * multi-URL `@axe-core/cli` + `@lhci/cli` deterministic capture.
 *
 * Pure ESM, zero external dependencies (Node 22 built-ins only).
 * Implements A11Y-1.5, A11Y-1.7, A11Y-1.8, A11Y-2.2, A11Y-2.4, A11Y-10.1, A11Y-10.2, A11Y-10.4.
 */

import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_VIEWPORT,
  DEFAULT_WAIT_ON_TIMEOUT_MS,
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
  resolveUrlEvidenceDir,
  writeGithubOutputSafe,
  writeRegularFileSafe,
} from "./evidence.js";
import {
  UrlValidationError,
  probeLocalUrlRedirectBoundary,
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
        throw new CaptureError(`Refusing symlink path '${targetPath}'`, "ERR_SYMLINK_MOUNT");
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
 * @param {Record<string, unknown> | null | undefined} rawEnv
 * @returns {Record<string, string>}
 */
export function sanitizeContainerEnv(rawEnv = {}) {
  if (rawEnv === null || rawEnv === undefined) {
    return {};
  }
  if (typeof rawEnv !== "object" || Array.isArray(rawEnv)) {
    throw new TypeError("env must be a plain key-value object");
  }
  const clean = {};
  for (const [key, rawVal] of Object.entries(rawEnv)) {
    if (!ENV_KEY_RE.test(key)) {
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
 * Resolve and validate non-root UID:GID for `--user`. Never allows root (`0` or `root`).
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
  if (!uidPart || uidPart === "0" || uidPart.toLowerCase() === "root") {
    throw new CaptureError(`Container must run as non-root user (got '${trimmed}')`, "ERR_ROOT_USER_FORBIDDEN");
  }
  if (gidPart !== undefined && (gidPart === "" || gidPart === "0" || gidPart.toLowerCase() === "root")) {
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

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONTAINER_IMAGE = "node:22.14.0-bookworm-slim";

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
 * Build discrete `@axe-core/cli` invocation plans for a single URL (A11Y-1.5, A11Y-1.7, A11Y-2.2).
 * Uses `--tags wcag2a,wcag21a,wcag22a`, never `--exit`, never `npx --yes`, never space-joined URLs,
 * and adds a dedicated `--rules label-content-name-mismatch` pass when `axeCoreVersion < 4.14.0`.
 *
 * @param {{
 *   url: string,
 *   savePath: string,
 *   extraSavePath?: string,
 *   axeCoreVersion: string,
 *   chromePath?: string | null,
 *   chromedriverPath?: string | null,
 *   viewport?: { width: number, height: number } | null
 * }} params
 * @returns {Array<{ label: string, args: string[], savePath: string }>}
 */
export function buildAxeInvocationPlans({
  url,
  savePath,
  extraSavePath,
  axeCoreVersion,
  chromePath = null,
  chromedriverPath = null,
  viewport = null,
}) {
  if (typeof url !== "string" || url.trim() === "") {
    throw new CaptureError("url is required for axe invocation", "ERR_INVALID_URL");
  }
  if (typeof savePath !== "string" || savePath.trim() === "") {
    throw new CaptureError("savePath is required for axe invocation", "ERR_INVALID_PATH");
  }

  const commonTail = [];
  if (chromedriverPath) {
    commonTail.push("--chromedriver-path", chromedriverPath);
  }
  if (chromePath) {
    commonTail.push("--chrome-path", chromePath);
  }
  if (viewport && Number.isInteger(viewport.width) && Number.isInteger(viewport.height)) {
    commonTail.push(`--chrome-options=window-size=${viewport.width},${viewport.height}`);
  }

  const plans = [
    {
      label: "wcag22a",
      savePath,
      args: [url, "--tags", "wcag2a,wcag21a,wcag22a", "--save", savePath, ...commonTail],
    },
  ];

  if (shouldEnableLabelContentNameMismatch(axeCoreVersion)) {
    if (typeof extraSavePath !== "string" || extraSavePath.trim() === "") {
      throw new CaptureError(
        "extraSavePath is required when axeCoreVersion < 4.14.0",
        "ERR_INVALID_PATH",
      );
    }
    plans.push({
      label: "label-content-name-mismatch",
      savePath: extraSavePath,
      args: [url, "--rules", "label-content-name-mismatch", "--save", extraSavePath, ...commonTail],
    });
  }

  return plans;
}

/**
 * Build discrete `@lhci/cli collect` arguments matching `viewport` and `emulation` (A11Y-2.4, A11Y-10.1).
 *
 * @param {{
 *   url: string,
 *   viewport: { width: number, height: number },
 *   emulation: ReturnType<typeof resolveEmulationSettings>,
 *   chromePath?: string | null
 * }} params
 * @returns {string[]}
 */
export function buildLhciCollectArgs({ url, viewport, emulation, chromePath = null }) {
  if (typeof url !== "string" || url.trim() === "") {
    throw new CaptureError("url is required for lhci invocation", "ERR_INVALID_URL");
  }
  const args = [
    "collect",
    `--url=${url}`,
    "--numberOfRuns=1",
    "--settings.onlyCategories=accessibility",
    `--settings.formFactor=${emulation.formFactor}`,
    `--settings.screenEmulation.mobile=${String(emulation.screenEmulation.mobile)}`,
    `--settings.screenEmulation.width=${String(viewport.width)}`,
    `--settings.screenEmulation.height=${String(viewport.height)}`,
    `--settings.screenEmulation.deviceScaleFactor=${String(emulation.screenEmulation.deviceScaleFactor)}`,
    `--settings.screenEmulation.disabled=${String(emulation.screenEmulation.disabled)}`,
  ];
  if (chromePath) {
    args.push(`--chromePath=${chromePath}`);
  }
  return args;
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

  while (true) {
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

    attempts += 1;
    const remainingMs = Math.max(50, deadlineMs - nowFn());
    try {
      const probe = await probeLocalUrlRedirectBoundary(probeUrl, {
        expectedOrigin,
        expectedPort: hostPort,
        timeoutMs: Math.min(remainingMs, 5000),
        httpRequest,
      });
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

    if (nowFn() >= deadlineMs) {
      return {
        ready: false,
        status: lastStatus,
        actualUrl: lastActualUrl,
        pollOutcome: lastStatus !== null && lastStatus >= 400 ? "http-error" : "timeout",
        error: lastError,
        attempts,
      };
    }

    await sleepFn(pollIntervalMs);
  }
}

/**
 * Default Docker CLI container runner using `execFileSync` with discrete argv arrays (`shell: false`).
 *
 * @returns {{
 *   start: (dockerArgs: string[]) => Promise<{ containerId: string }>,
 *   inspect: (containerName: string) => Promise<{ running: boolean, exitCode: number | null }>,
 *   logs: (containerName: string) => Promise<string>,
 *   remove: (containerName: string) => Promise<void>
 * }}
 */
function createDefaultContainerRunner() {
  return {
    async start(dockerArgs) {
      const stdout = execFileSync("docker", dockerArgs, {
        encoding: "utf8",
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { containerId: stdout.trim() };
    },
    async inspect(containerName) {
      const out = execFileSync(
        "docker",
        ["inspect", "--format", "{{.State.Running}} {{.State.ExitCode}}", containerName],
        { encoding: "utf8", shell: false, stdio: ["ignore", "pipe", "pipe"] },
      ).trim();
      const [runningRaw, exitRaw] = out.split(/\s+/);
      const exitCode = /^\d+$/.test(exitRaw || "") ? Number(exitRaw) : null;
      return { running: runningRaw === "true", exitCode };
    },
    async logs(containerName) {
      try {
        return execFileSync("docker", ["logs", "--tail", "200", containerName], {
          encoding: "utf8",
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        return "";
      }
    },
    async remove(containerName) {
      execFileSync("docker", ["rm", "-f", containerName], {
        encoding: "utf8",
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    },
  };
}

/**
 * Default scanner runner invoking pinned local binaries via `spawnSync(..., { shell: false })`.
 *
 * @returns {{
 *   runAxe: (opts: { bin: string, args: string[], cwd: string, env: Record<string, string> }) => Promise<{ exitCode: number, stdout: string, stderr: string }>,
 *   runLighthouse: (opts: { bin: string, args: string[], cwd: string, env: Record<string, string> }) => Promise<{ exitCode: number, stdout: string, stderr: string }>
 * }}
 */
function createDefaultScannerRunner() {
  const runProc = ({ bin, args, cwd, env }) => {
    const res = spawnSync(bin, args, {
      cwd,
      env,
      encoding: "utf8",
      shell: false,
    });
    if (res.error) {
      return {
        exitCode: typeof res.status === "number" ? res.status : 1,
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
      return runProc(opts);
    },
    async runLighthouse(opts) {
      return runProc(opts);
    },
  };
}

/**
 * Parse and validate axe-core JSON output, optionally merging a supplemental
 * `label-content-name-mismatch` run into the primary axe results array.
 *
 * @param {string} primaryRaw
 * @param {string | null} [extraRaw]
 * @returns {string}
 */
function parseAndMergeAxeJson(primaryRaw, extraRaw = null) {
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
    pollIntervalMs = 200,
    retentionDays = 14,
    runnerEnv = process.env,
    tools = {},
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
  let containerStarted = false;
  let tempWorkspaceCopy = null;
  const scratchDirs = [];
  const pendingRecords = [];
  const containerName = `a11y-preview-${String(runId).replace(/[^A-Za-z0-9_.-]/g, "_")}-${String(attempt)}`;

  const axeCliVersion = tools?.axeCliVersion ?? null;
  const axeCoreVersion = tools?.axeCoreVersion ?? null;
  const lhciCliVersion = tools?.lhciCliVersion ?? null;
  const axeBin = tools?.axeBin ?? path.join(MODULE_DIR, "node_modules", ".bin", "axe");
  const lhciBin = tools?.lhciBin ?? path.join(MODULE_DIR, "node_modules", ".bin", "lhci");

  try {
    // 1. Validate ui:true config & target URLs
    if (!config || config.ui !== true) {
      throw new CaptureError("runCapture requires a validated ui:true configuration", "ERR_INVALID_CONFIG");
    }
    const validatedTargets = validateTargetUrls({
      urls: config.urls,
      wait_on: config.waitOn ?? config.wait_on ?? null,
    });
    const viewport = config.viewport || { ...DEFAULT_VIEWPORT };
    const emulation = resolveEmulationSettings(viewport, emulationOverride);
    const startingState = config.startingState ?? config.starting_state ?? null;
    const waitOnTimeoutMs = config.waitOnTimeoutMs ?? DEFAULT_WAIT_ON_TIMEOUT_MS;
    const declaredWaitOn = validatedTargets.waitOn ?? validatedTargets.urls[0];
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
        fs.cpSync(workspaceDir, tempWorkspaceCopy, { recursive: true, dereference: false });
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
      await containerRunner.start(dockerArgs, {
        containerName,
        hostPort,
        containerPort,
        workspaceDir: mountWorkspace,
      });
      containerStarted = true;
      onEvent("container.started", { containerName, hostPort });
    } catch (err) {
      logStageFailure("container", `Failed to start preview container: ${err.message}`);
      throw err;
    }

    const readiness = await waitForReadiness({
      waitOnUrl: declaredWaitOn,
      hostPort,
      timeoutMs: waitOnTimeoutMs,
      pollIntervalMs,
      httpRequest,
      sleepFn,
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

      for (const declaredUrl of validatedTargets.urls) {
        const runtimeUrl = rewriteUrlToLoopbackPort(declaredUrl, hostPort);
        const expectedOrigin = `http://127.0.0.1:${hostPort}`;

        const dirInfo = resolveUrlEvidenceDir({
          evidenceRoot: safeEvidenceRoot,
          url: declaredUrl,
          runId,
          attempt,
          workspaceDir,
          gateDir,
        });

        let urlProbe;
        try {
          urlProbe = await probeLocalUrlRedirectBoundary(runtimeUrl, {
            expectedOrigin,
            expectedPort: hostPort,
            timeoutMs: Math.min(waitOnTimeoutMs, 10000),
            httpRequest,
          });
        } catch (err) {
          logStageFailure("readiness", `Per-URL probe failed for ${declaredUrl}: ${err.message}`, {
            url: declaredUrl,
          });
          pendingRecords.push(
            recordUrlEvidence({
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
              readinessCondition,
              readinessPollOutcome:
                err instanceof UrlValidationError && REDIRECT_ABORT_CODES.has(err.code)
                  ? "redirect-rejected"
                  : "error",
              axeCliVersion,
              axeCoreVersion,
              lhciCliVersion,
              browserName: verifiedBrowser.name,
              browserVersion: verifiedBrowser.version,
              browserSha256: verifiedBrowser.sha256,
              driverVersion: verifiedDriver.version,
              driverSha256: verifiedDriver.sha256,
              viewport,
              emulation,
              startingState,
              toolError: true,
              toolErrorReason: err.message,
              hashFiles: false,
            }),
          );
          continue;
        }

        if (urlProbe.status >= 400) {
          const msg = `Declared URL ${declaredUrl} returned HTTP ${urlProbe.status} (post-redirect ${urlProbe.actualUrl})`;
          logStageFailure("readiness", msg, { url: declaredUrl });
          pendingRecords.push(
            recordUrlEvidence({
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
              readinessCondition,
              readinessPollOutcome: "http-error",
              axeCliVersion,
              axeCoreVersion,
              lhciCliVersion,
              browserName: verifiedBrowser.name,
              browserVersion: verifiedBrowser.version,
              browserSha256: verifiedBrowser.sha256,
              driverVersion: verifiedDriver.version,
              driverSha256: verifiedDriver.sha256,
              viewport,
              emulation,
              startingState,
              toolError: true,
              toolErrorReason: msg,
              hashFiles: false,
            }),
          );
          continue;
        }

        const scanScratch = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-scan-"));
        scratchDirs.push(scanScratch);

        // Run @axe-core/cli for this URL
        const axeSaveAbs = path.join(dirInfo.absDir, "axe-report.json");
        const axeExtraAbs = path.join(scanScratch, "axe-extra.json");
        let axeExitCode = null;
        let axeStdout = "";
        let axeStderr = "";
        let axeToolErr = null;
        let axeWritten = false;

        try {
          const plans = buildAxeInvocationPlans({
            url: runtimeUrl,
            savePath: axeSaveAbs,
            extraSavePath: axeExtraAbs,
            axeCoreVersion: String(axeCoreVersion || ""),
            chromePath: verifiedBrowser.resolvedPath,
            chromedriverPath: verifiedDriver.resolvedPath,
            viewport,
          });
          const primaryRes = await scannerRunner.runAxe({
            bin: axeBin,
            args: plans[0].args,
            cwd: scanScratch,
            env: sanitizeContainerEnv(runnerEnv),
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
          if (!fs.existsSync(axeSaveAbs)) {
            throw new CaptureError(`@axe-core/cli did not produce ${axeSaveAbs}`, "ERR_AXE_NO_REPORT");
          }
          const primaryJson = readRegularFileSafe(axeSaveAbs).toString("utf8");

          let extraJson = null;
          if (plans.length > 1) {
            const extraRes = await scannerRunner.runAxe({
              bin: axeBin,
              args: plans[1].args,
              cwd: scanScratch,
              env: sanitizeContainerEnv(runnerEnv),
            });
            axeStdout += extraRes.stdout ? `\n${extraRes.stdout}` : "";
            axeStderr += extraRes.stderr ? `\n${extraRes.stderr}` : "";
            if (extraRes.exitCode !== 0) {
              axeExitCode = extraRes.exitCode;
              throw new CaptureError(
                `@axe-core/cli (label-content-name-mismatch) exited with code ${extraRes.exitCode} for ${declaredUrl}`,
                "ERR_AXE_FAILED",
              );
            }
            if (!fs.existsSync(axeExtraAbs)) {
              throw new CaptureError(
                `@axe-core/cli (label-content-name-mismatch) did not produce ${axeExtraAbs}`,
                "ERR_AXE_NO_REPORT",
              );
            }
            extraJson = readRegularFileSafe(axeExtraAbs).toString("utf8");
          }

          const mergedAxeJson = parseAndMergeAxeJson(primaryJson, extraJson);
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
        const lhSaveAbs = path.join(dirInfo.absDir, "lighthouse-report.json");
        let lighthouseExitCode = null;
        let lighthouseStdout = "";
        let lighthouseStderr = "";
        let lhToolErr = null;
        let lhWritten = false;

        try {
          const lhArgs = buildLhciCollectArgs({
            url: runtimeUrl,
            viewport,
            emulation,
            chromePath: verifiedBrowser.resolvedPath,
          });
          const lhRes = await scannerRunner.runLighthouse({
            bin: lhciBin,
            args: lhArgs,
            cwd: scanScratch,
            env: sanitizeContainerEnv(runnerEnv),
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
            validateLighthouseJson(rawLhr);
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
          recordUrlEvidence({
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
            readinessCondition,
            readinessPollOutcome: "ready",
            rawAxeReportFile: axeWritten ? axeSaveAbs : null,
            rawLighthouseReportFile: lhWritten ? lhSaveAbs : null,
            axeExitCode,
            lighthouseExitCode,
            axeStdout,
            axeStderr,
            lighthouseStdout,
            lighthouseStderr,
            axeCliVersion,
            axeCoreVersion,
            lhciCliVersion,
            browserName: verifiedBrowser.name,
            browserVersion: verifiedBrowser.version,
            browserSha256: verifiedBrowser.sha256,
            driverVersion: verifiedDriver.version,
            driverSha256: verifiedDriver.sha256,
            viewport,
            emulation,
            startingState,
            toolError: hasUrlToolError,
            toolErrorReason,
            hashFiles: false,
          }),
        );
      }
      onEvent("scans.completed", { recordCount: pendingRecords.length });
    }
  } catch (err) {
    if (stageErrors.length === 0) {
      logStageFailure("capture", err instanceof Error ? err.message : String(err));
    }
  } finally {
    // CRITICAL A11Y-1.8: Stop & remove preview container (`docker rm -f`) BEFORE hashing raw reports!
    if (containerStarted) {
      try {
        await containerRunner.remove(containerName);
        onEvent("container.removed", { containerName });
      } catch (err) {
        logStageFailure("cleanup", `Failed to remove container '${containerName}': ${err.message}`);
      }
    }
    if (tempWorkspaceCopy) {
      fs.rmSync(tempWorkspaceCopy, { recursive: true, force: true });
    }
    for (const d of scratchDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }

  // Compute raw report SHA-256 digests and write manifest.json AFTER container removal
  onEvent("digest.finalizing");
  const finalized = finalizeEvidenceManifest({
    evidenceRoot: safeEvidenceRoot,
    workspaceDir,
    gateDir,
    runId,
    attempt,
    commitSha,
    timestamp: nowIso(),
    records: pendingRecords,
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
      default:
        throw new CaptureError(`Unknown CLI option '${flag}'`, "ERR_CLI_ARGS");
    }
  }

  if (opts.help) {
    process.stdout.write(
      "Usage: capture.js --evidence-root <dir> [--config <path>] [--workspace <dir>] [--gate-dir <dir>] [--run-id <id>] [--attempt <n>] [--commit-sha <sha>] [--port <port>] [--tools-json <path>] [--github-output <path>]\n",
    );
    return 0;
  }

  if (!opts.evidenceRoot) {
    throw new CaptureError("--evidence-root (or RUNNER_TEMP) is required", "ERR_CLI_ARGS");
  }

  const rawCfg = fs.readFileSync(opts.configPath, "utf8");
  const classified = validateA11yConfig(rawCfg);
  if (classified.mode !== "ui:true" || !classified.valid) {
    throw new CaptureError(
      `Cannot capture non-UI or undeclared config: ${classified.error || classified.mode}`,
      "ERR_INVALID_CONFIG",
    );
  }
  const tools = opts.toolsJson ? JSON.parse(fs.readFileSync(opts.toolsJson, "utf8")) : {};

  const result = await runCapture({
    config: classified.config,
    evidenceRoot: opts.evidenceRoot,
    workspaceDir: opts.workspaceDir,
    gateDir: opts.gateDir,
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
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`${msg}\n`);
      process.exitCode = 1;
    });
}
