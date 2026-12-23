import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const FULL_SHA_RE = /^[0-9a-f]{40}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const REPOSITORY_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?\/[A-Za-z0-9._-]+$/;
const SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/** Default trusted central workflow repository. */
export const DEFAULT_WORKFLOW_REPOSITORY = 'KyPython/ai-governance';

/**
 * Error thrown when any pin-integrity verification fails closed.
 */
export class PinIntegrityError extends Error {
  /**
   * @param {string} code - Machine-readable failure code.
   * @param {string} message - Human-readable failure reason.
   * @param {Record<string, unknown>} [details] - Optional diagnostic metadata.
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PinIntegrityError';
    this.code = code;
    this.details = details;
  }
}

/**
 * Return true iff value is a full 40-character lowercase hex commit SHA.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isFullCommitSha(value) {
  return typeof value === 'string' && FULL_SHA_RE.test(value);
}

/**
 * Return true iff value is a 64-character lowercase hex SHA-256 digest.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSha256(value) {
  return typeof value === 'string' && SHA256_RE.test(value);
}

/**
 * Validate a GitHub `owner/repo` slug without path traversal or extra segments.
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidRepositorySlug(value) {
  if (typeof value !== 'string' || !REPOSITORY_RE.test(value)) {
    return false;
  }
  const [owner, repo] = value.split('/');
  return owner !== '.' && owner !== '..' && repo !== '.' && repo !== '..';
}

/**
 * Return true iff targetPath stays strictly inside rootRealPath.
 *
 * @param {string} rootRealPath
 * @param {string} targetPath
 * @returns {boolean}
 */
function isStrictlyInsideDir(rootRealPath, targetPath) {
  const rel = path.relative(rootRealPath, targetPath);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Return true iff targetPath equals rootRealPath or is strictly inside it.
 *
 * @param {string} rootRealPath
 * @param {string} targetPath
 * @returns {boolean}
 */
function isWithinOrEqualDir(rootRealPath, targetPath) {
  return targetPath === rootRealPath || isStrictlyInsideDir(rootRealPath, targetPath);
}

/**
 * Validate a relative POSIX script path inside a manifest.
 *
 * @param {unknown} relPath
 * @returns {string}
 */
function validateManifestScriptPath(relPath) {
  if (
    typeof relPath !== 'string' ||
    relPath.trim() === '' ||
    relPath.includes('\0') ||
    relPath.includes('\\') ||
    path.isAbsolute(relPath)
  ) {
    throw new PinIntegrityError('E_PATH_TRAVERSAL', `Invalid manifest script path: ${String(relPath)}.`, {
      scriptPath: relPath,
    });
  }

  const segments = relPath.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new PinIntegrityError(
      'E_PATH_TRAVERSAL',
      `Manifest script path must not traverse directories or contain empty/dot segments: ${relPath}.`,
      { scriptPath: relPath },
    );
  }
  return relPath;
}

/**
 * Read exact bytes of a regular file strictly inside rootRealPath (rejecting symlinks and escapes).
 *
 * @param {string} rootRealPath
 * @param {string} relPath
 * @returns {Buffer}
 */
function readContainedRegularFile(rootRealPath, relPath) {
  const candidatePath = path.resolve(rootRealPath, relPath);
  if (!isStrictlyInsideDir(rootRealPath, candidatePath)) {
    throw new PinIntegrityError('E_PATH_TRAVERSAL', `Script path escapes gate directory: ${relPath}.`, {
      scriptPath: relPath,
    });
  }

  let lstat;
  try {
    lstat = fs.lstatSync(candidatePath);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new PinIntegrityError('E_SYMLINK_ESCAPE', `Staged gate script traverses a symlink loop: ${relPath}.`, {
        scriptPath: relPath,
      });
    }
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      throw new PinIntegrityError('E_MISSING_SCRIPT', `Staged gate script missing: ${relPath}.`, {
        scriptPath: relPath,
      });
    }
    throw err;
  }

  if (lstat.isSymbolicLink()) {
    throw new PinIntegrityError('E_SYMLINK_ESCAPE', `Staged gate script must not be a symlink: ${relPath}.`, {
      scriptPath: relPath,
    });
  }

  const parentRealPath = fs.realpathSync(path.dirname(candidatePath));
  if (!isWithinOrEqualDir(rootRealPath, parentRealPath)) {
    throw new PinIntegrityError(
      'E_SYMLINK_ESCAPE',
      `Staged gate script parent directory resolves outside gateDir: ${relPath}.`,
      { scriptPath: relPath },
    );
  }

  if (!lstat.isFile()) {
    throw new PinIntegrityError('E_NOT_REGULAR_FILE', `Staged gate script is not a regular file: ${relPath}.`, {
      scriptPath: relPath,
    });
  }

  const realFilePath = fs.realpathSync(candidatePath);
  if (!isStrictlyInsideDir(rootRealPath, realFilePath)) {
    throw new PinIntegrityError('E_SYMLINK_ESCAPE', `Staged gate script resolves outside gateDir: ${relPath}.`, {
      scriptPath: relPath,
    });
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(realFilePath, flags);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new PinIntegrityError('E_NOT_REGULAR_FILE', `Opened gate script is not a regular file: ${relPath}.`, {
        scriptPath: relPath,
      });
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Verify called reusable workflow identity from GitHub `job.workflow_repository`
 * and `job.workflow_sha`, resolving script source strictly to that trusted pin.
 *
 * @param {object} context
 * @param {string} context.workflowRepository - GitHub `job.workflow_repository`.
 * @param {string} context.workflowSha - GitHub `job.workflow_sha`.
 * @param {string} [context.callerSha=""] - Caller repository `github.sha`.
 * @param {string} [context.governanceRef=""] - Optional legacy `governance-ref` input.
 * @param {string} [context.expectedRepository=DEFAULT_WORKFLOW_REPOSITORY] - Trusted workflow repository.
 * @returns {{
 *   ok: true,
 *   repository: string,
 *   ref: string,
 *   source: { repository: string, ref: string },
 *   callerSha: string,
 *   governanceRef: string,
 * }}
 */
export function verifyWorkflowIdentity(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    throw new PinIntegrityError('E_INVALID_CONTEXT', 'Workflow identity context must be a plain object.');
  }

  const {
    workflowRepository,
    workflowSha,
    callerSha = '',
    governanceRef = '',
    expectedRepository = DEFAULT_WORKFLOW_REPOSITORY,
  } = context;

  if (!isValidRepositorySlug(expectedRepository)) {
    throw new PinIntegrityError('E_INVALID_EXPECTED_REPOSITORY', 'Expected trusted workflow repository must be a valid owner/repo slug.', {
      expectedRepository,
    });
  }

  if (!isValidRepositorySlug(workflowRepository) || workflowRepository !== expectedRepository) {
    throw new PinIntegrityError(
      'E_UNTRUSTED_REPOSITORY',
      `Untrusted workflow repository ${String(workflowRepository)}; expected ${expectedRepository}.`,
      { workflowRepository, expectedRepository },
    );
  }

  if (!isFullCommitSha(workflowSha)) {
    throw new PinIntegrityError(
      'E_INVALID_WORKFLOW_SHA',
      'workflowSha must be a valid 40-character lowercase hex commit SHA.',
      { workflowSha },
    );
  }

  if (typeof callerSha !== 'string') {
    throw new PinIntegrityError('E_INVALID_CALLER_SHA', 'callerSha must be a string when provided.');
  }

  if (typeof governanceRef !== 'string') {
    throw new PinIntegrityError('E_INVALID_GOVERNANCE_REF', 'governanceRef must be a string when provided.');
  }

  const trimmedGovernanceRef = governanceRef.trim();
  if (trimmedGovernanceRef !== '' && governanceRef !== workflowSha) {
    throw new PinIntegrityError(
      'E_GOVERNANCE_REF_CONFLICT',
      `Conflicting governance-ref (${governanceRef}) does not match workflowSha (${workflowSha}).`,
      { governanceRef, workflowSha },
    );
  }

  return {
    ok: true,
    repository: workflowRepository,
    ref: workflowSha,
    source: {
      repository: workflowRepository,
      ref: workflowSha,
    },
    callerSha,
    governanceRef: trimmedGovernanceRef,
  };
}

/**
 * Verify exact SHA-256 digests over every staged gate script declared in expectedManifest.
 * Fails closed on invalid/empty manifest, path traversal, symlink escapes, missing files,
 * or 1-byte digest mismatch.
 *
 * @param {string} gateDir - Directory holding checked-out gate scripts.
 * @param {Record<string, string>} expectedManifest - Map of relative script paths to expected SHA-256 hex digests.
 * @returns {{ ok: true, gateDir: string, verifiedCount: number, digests: Record<string, string> }}
 */
export function verifyScriptDigests(gateDir, expectedManifest) {
  if (typeof gateDir !== 'string' || gateDir.trim() === '' || gateDir.includes('\0')) {
    throw new PinIntegrityError('E_INVALID_GATE_DIR', 'gateDir must be a non-empty directory path.');
  }

  let rootRealPath;
  try {
    rootRealPath = fs.realpathSync(gateDir);
    if (!fs.statSync(rootRealPath).isDirectory()) {
      throw new Error('not a directory');
    }
  } catch {
    throw new PinIntegrityError('E_INVALID_GATE_DIR', `gateDir does not exist or is not a directory: ${gateDir}.`, {
      gateDir,
    });
  }

  if (
    !expectedManifest ||
    typeof expectedManifest !== 'object' ||
    Array.isArray(expectedManifest) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(expectedManifest))
  ) {
    throw new PinIntegrityError('E_INVALID_MANIFEST', 'expectedManifest must be a plain object mapping paths to SHA-256 digests.');
  }

  const entries = Object.entries(expectedManifest);
  if (entries.length === 0) {
    throw new PinIntegrityError('E_EMPTY_MANIFEST', 'expectedManifest must declare at least one gate script.');
  }

  const digests = Object.create(null);

  for (const [rawRelPath, expectedDigest] of entries) {
    const relPath = validateManifestScriptPath(rawRelPath);
    if (!isValidSha256(expectedDigest)) {
      throw new PinIntegrityError(
        'E_INVALID_DIGEST',
        `Expected SHA-256 digest for ${relPath} must be 64 lowercase hex characters.`,
        { scriptPath: relPath, expectedDigest },
      );
    }

    const fileBytes = readContainedRegularFile(rootRealPath, relPath);
    const actualDigest = createHash('sha256').update(fileBytes).digest('hex');

    const actualBuf = Buffer.from(actualDigest, 'hex');
    const expectedBuf = Buffer.from(expectedDigest, 'hex');
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      throw new PinIntegrityError(
        'E_DIGEST_MISMATCH',
        `SHA-256 mismatch for ${relPath}: expected ${expectedDigest}, got ${actualDigest}.`,
        { scriptPath: relPath, expectedDigest, actualDigest },
      );
    }

    digests[relPath] = actualDigest;
  }

  return {
    ok: true,
    gateDir: rootRealPath,
    verifiedCount: entries.length,
    digests,
  };
}

/**
 * Parse and validate an external GitHub Actions `uses:` reference pinned to a
 * full 40-character lowercase hex commit SHA (`<owner>/<repo>[/<subpath>]@[0-9a-f]{40}`).
 *
 * @param {unknown} uses
 * @returns {{ ok: true, uses: string, repository: string, subpath: string, sha: string } | null}
 */
function parseActionShaPin(uses) {
  if (typeof uses !== 'string' || uses === '') {
    return null;
  }

  const atParts = uses.split('@');
  if (atParts.length !== 2) {
    return null;
  }

  const [target, sha] = atParts;
  if (!isFullCommitSha(sha)) {
    return null;
  }

  const segments = target.split('/');
  if (
    segments.length < 2 ||
    segments.some((seg) => !SEGMENT_RE.test(seg) || seg === '.' || seg === '..')
  ) {
    return null;
  }

  const repository = `${segments[0]}/${segments[1]}`;
  if (!isValidRepositorySlug(repository)) {
    return null;
  }

  return {
    ok: true,
    uses,
    repository,
    subpath: segments.slice(2).join('/'),
    sha,
  };
}

/**
 * Return true iff an action `uses:` string is pinned to a full 40-character lowercase hex SHA.
 *
 * @param {unknown} uses
 * @returns {boolean}
 */
export function isActionShaPinned(uses) {
  return parseActionShaPin(uses) !== null;
}

/**
 * Verify that an action `uses:` string is pinned to `@[0-9a-f]{40}` and return its parsed fields.
 * Fails closed with `PinIntegrityError` otherwise.
 *
 * @param {unknown} uses
 * @returns {{ ok: true, uses: string, repository: string, subpath: string, sha: string }}
 */
export function verifyActionShaPin(uses) {
  const parsed = parseActionShaPin(uses);
  if (!parsed) {
    throw new PinIntegrityError(
      'E_UNPINNED_ACTION',
      `Action reference must be pinned to @[0-9a-f]{40}: ${String(uses)}.`,
      { uses },
    );
  }
  return parsed;
}

/**
 * Parse inline JSON manifest or JSON manifest file for CLI digest verification.
 *
 * @param {string | undefined} manifestJson
 * @param {string | undefined} manifestFile
 * @returns {Record<string, string>}
 */
function loadManifestFromCli(manifestJson, manifestFile) {
  if (manifestJson !== undefined && manifestFile !== undefined) {
    throw new PinIntegrityError(
      'E_CONFLICTING_MANIFEST_FLAGS',
      'Pass either --manifest or --manifest-file, not both.',
    );
  }

  let rawText;
  if (manifestFile !== undefined) {
    try {
      rawText = fs.readFileSync(manifestFile, 'utf8');
    } catch (err) {
      throw new PinIntegrityError(
        'E_INVALID_MANIFEST',
        `Unable to read manifest file ${manifestFile}: ${err?.message || String(err)}.`,
        { manifestFile },
      );
    }
  } else {
    rawText = manifestJson;
  }

  try {
    return JSON.parse(rawText);
  } catch (err) {
    throw new PinIntegrityError(
      'E_INVALID_MANIFEST',
      `Manifest must be valid JSON: ${err?.message || String(err)}.`,
    );
  }
}

/**
 * CLI entrypoint for reusable workflow bootstrap verification.
 *
 * @param {string[]} [argv]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ stdout?: { write: (chunk: string) => unknown }, stderr?: { write: (chunk: string) => unknown } } | null} [io]
 * @returns {number} Exit code (0 on success, 1 on fail-closed error).
 */
export function runCli(
  argv = process.argv.slice(2),
  env = process.env,
  io = { stdout: process.stdout, stderr: process.stderr },
) {
  const stdout = io?.stdout ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;
  try {
    const { values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        'workflow-repository': { type: 'string' },
        'workflow-sha': { type: 'string' },
        'caller-sha': { type: 'string' },
        'governance-ref': { type: 'string' },
        'expected-repository': { type: 'string' },
        'gate-dir': { type: 'string' },
        manifest: { type: 'string' },
        'manifest-file': { type: 'string' },
        'action-pin': { type: 'string', multiple: true },
        help: { type: 'boolean', short: 'h' },
      },
    });

    if (values.help) {
      stdout.write(
        'Usage: pin-integrity.js --workflow-repository <owner/repo> --workflow-sha <40-hex> [--caller-sha <sha>] [--governance-ref <ref>] [--expected-repository <owner/repo>] [--gate-dir <dir> (--manifest <json> | --manifest-file <path>)] [--action-pin <uses>]\n',
      );
      return 0;
    }

    const workflowRepository =
      values['workflow-repository'] ?? env.WORKFLOW_REPOSITORY ?? env.GITHUB_WORKFLOW_REPOSITORY;
    const workflowSha = values['workflow-sha'] ?? env.WORKFLOW_SHA ?? env.GITHUB_WORKFLOW_SHA;
    const callerSha = values['caller-sha'] ?? env.CALLER_SHA ?? env.GITHUB_SHA ?? '';
    const governanceRef = values['governance-ref'] ?? env.GOVERNANCE_REF ?? '';
    const expectedRepository =
      values['expected-repository'] ?? env.EXPECTED_WORKFLOW_REPOSITORY ?? DEFAULT_WORKFLOW_REPOSITORY;

    const identity = verifyWorkflowIdentity({
      workflowRepository,
      workflowSha,
      callerSha,
      governanceRef,
      expectedRepository,
    });

    const gateDir = values['gate-dir'] ?? env.GATE_DIR;
    const manifestJson = values.manifest ?? env.GATE_MANIFEST;
    const manifestFile = values['manifest-file'] ?? env.GATE_MANIFEST_FILE;
    const hasGateDir = gateDir !== undefined;
    const hasManifest = manifestJson !== undefined || manifestFile !== undefined;

    if (hasGateDir !== hasManifest) {
      throw new PinIntegrityError(
        'E_INCOMPLETE_DIGEST_ARGS',
        'Both --gate-dir and either --manifest or --manifest-file are required together.',
      );
    }

    let digestResult = null;
    if (hasGateDir) {
      const expectedManifest = loadManifestFromCli(manifestJson, manifestFile);
      digestResult = verifyScriptDigests(gateDir, expectedManifest);
    }

    const actionPins = values['action-pin'] ?? [];
    const verifiedActions = actionPins.length > 0 ? actionPins.map(verifyActionShaPin) : undefined;

    const output = {
      ...identity,
      ...(digestResult
        ? {
            gateDir: digestResult.gateDir,
            verifiedCount: digestResult.verifiedCount,
            digests: digestResult.digests,
          }
        : {}),
      ...(verifiedActions ? { verifiedActions } : {}),
    };

    stdout.write(`${JSON.stringify(output)}\n`);
    return 0;
  } catch (err) {
    const line =
      err instanceof PinIntegrityError
        ? `[${err.code}] ${err.message}`
        : `[E_CLI_ERROR] ${err?.message || String(err)}`;
    stderr.write(`${line}\n`);
    return 1;
  }
}

/**
 * Return true iff this module was invoked directly as the Node entrypoint.
 *
 * @returns {boolean}
 */
function isExecutedDirectly() {
  if (!process.argv[1]) {
    return false;
  }
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  process.exitCode = runCli();
}
