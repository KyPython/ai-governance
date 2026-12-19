/**
 * Accessibility enforcement — §7 Manual Verification Check Run verifier (`a11y-human-review`).
 *
 * Pure ESM, zero external npm dependencies (Node 22 built-ins + `/usr/bin/ssh-keygen`).
 * Implements A11Y-1.10, A11Y-3.3, A11Y-4.1, A11Y-7.2, A11Y-7.3, A11Y-7.4, A11Y-7.5,
 * aligned with `Spec ID: OSA`.
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  classifyRepository,
  detectWebServingDrift,
  escapeWorkflowCommandValue,
  parseYaml,
} from "./classify.js";
import { formatAnnotations, renderSummary } from "./summary.js";
import { evaluateUiChangeFilter } from "./ui-change-filter.js";
import { assessExemptFileChange } from "./waivers.js";

export const A11Y_REVIEW_NAMESPACE = "ai-governance-a11y-review@v1";
export const A11Y_REVIEW_PURPOSE = "a11y-human-review";
export const DEFAULT_OWNER_GITHUB_LOGIN = "KyPython";
export const DEFAULT_SSH_KEYGEN_PATH = "/usr/bin/ssh-keygen";
export const MAX_REVIEW_TTL_MS = 24 * 60 * 60 * 1000;

export const SECTION_7_PROCEDURES = Object.freeze([
  "keyboard-only-pass",
  "nvda-voiceover-spot-check",
  "visual-media-timing-cognitive-spot-check",
]);

export const SECTION_7_PROCEDURE_STEP_COUNTS = Object.freeze({
  "keyboard-only-pass": 9,
  "nvda-voiceover-spot-check": 8,
  "visual-media-timing-cognitive-spot-check": 19,
});

const SECTION_7_ACTIVE_STEP_MINIMUMS = Object.freeze({
  "keyboard-only-pass": 8,
  "nvda-voiceover-spot-check": 7,
  "visual-media-timing-cognitive-spot-check": 19,
});

export const GOVERNANCE_ACK_CHECKS = Object.freeze({
  EXEMPT_CHANGE: "waiver-approval",
  UI_DOWNGRADE: "ui-downgrade-approval",
  CONFIG_DELETED: "config-deletion-approval",
});

export const REQUIRED_PROTECTED_SKILL_IDS = Object.freeze([
  "qa-attention-detail",
  "technical-evaluation-qa",
  "bug-identification-reporting",
]);

const CANONICAL_RECORD_FIELDS = Object.freeze([
  "purpose",
  "repository",
  "pr",
  "head_sha",
  "decision",
  "checks",
  "issued_at",
  "expires_at",
  "nonce",
]);
const CANONICAL_RECORD_FIELD_SET = new Set(CANONICAL_RECORD_FIELDS);
const GOVERNANCE_ACK_CHECK_SET = new Set(Object.values(GOVERNANCE_ACK_CHECKS));
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const CHECK_RUN_NAME = "a11y-human-review";
const SSHSIG_BEGIN = "-----BEGIN SSH SIGNATURE-----";
const SSHSIG_END = "-----END SSH SIGNATURE-----";
const A11Y_ARMOR_BEGIN = "-----BEGIN A11Y REVIEW SIGNATURE-----";
const A11Y_ARMOR_END = "-----END A11Y REVIEW SIGNATURE-----";
const HEX_SHA_RE = /^[0-9a-f]{40,64}$/i;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const RFC3339_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_SIGNATURE_ARMOR_BYTES = 64 * 1024;
const MAX_INPUT_FILE_BYTES = 1024 * 1024;
const ALLOWED_SSH_KEY_TYPES = new Set([
  "ssh-ed25519",
  "ecdsa-sha2-nistp256",
  "ecdsa-sha2-nistp384",
  "ecdsa-sha2-nistp521",
  "ssh-rsa",
  "sk-ssh-ed25519@openssh.com",
  "sk-ecdsa-sha2-nistp256@openssh.com",
]);

/**
 * Check whether `candidateRealPath` lies inside `repoDir` (untrusted PR workspace).
 *
 * @param {string} realTarget
 * @param {string} repoDir
 * @returns {boolean}
 */
function isInsideRepoWorkspace(realTarget, repoDir) {
  let realRepoDir;
  try {
    realRepoDir = fs.realpathSync(path.resolve(repoDir));
  } catch {
    realRepoDir = path.resolve(repoDir);
  }
  const rel = path.relative(realRepoDir, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Safely read a regular, non-symlink file using `O_NOFOLLOW` and `fstatSync`,
 * optionally enforcing exclusion from `repoDir`.
 *
 * @param {string} candidatePath
 * @param {{ label: string, repoDir?: string | null, allowMissing?: boolean, rejectInsideRepo?: boolean, maxBytes?: number }} opts
 * @returns {{ exists: boolean, path: string, content: string | null, error: string | null }}
 */
function readRegularFileSafe(
  candidatePath,
  {
    label,
    repoDir = null,
    allowMissing = false,
    rejectInsideRepo = false,
    maxBytes = MAX_INPUT_FILE_BYTES,
  },
) {
  if (typeof candidatePath !== "string" || candidatePath.trim() === "" || candidatePath.includes("\0")) {
    return { exists: false, path: "", content: null, error: `Invalid ${label} path` };
  }
  const resolved = path.resolve(candidatePath);

  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      return {
        exists: false,
        path: resolved,
        content: null,
        error: `Refusing symlinked ${label} at '${resolved}' (symlinks are untrusted)`,
      };
    }
    if (!stat.isFile()) {
      return {
        exists: false,
        path: resolved,
        content: null,
        error: `${label} at '${resolved}' must be a regular file`,
      };
    }
  } catch (err) {
    if (err?.code === "ENOENT" && allowMissing) {
      return { exists: false, path: resolved, content: null, error: null };
    }
    return {
      exists: false,
      path: resolved,
      content: null,
      error: `${rejectInsideRepo ? "Pinned " : ""}${label} is missing or unreadable at '${resolved}'`,
    };
  }

  let realTargetDir;
  try {
    const parentDir = path.dirname(resolved);
    const parentStat = fs.lstatSync(parentDir);
    if (parentStat.isSymbolicLink()) {
      return {
        exists: false,
        path: resolved,
        content: null,
        error: `Refusing ${label} inside symlinked directory '${parentDir}'`,
      };
    }
    realTargetDir = fs.realpathSync(parentDir);
  } catch {
    return {
      exists: false,
      path: resolved,
      content: null,
      error: `Unable to resolve parent directory for ${label} at '${resolved}'`,
    };
  }

  if (rejectInsideRepo && repoDir !== undefined && repoDir !== null) {
    const realTarget = path.join(realTargetDir, path.basename(resolved));
    if (isInsideRepoWorkspace(realTarget, repoDir)) {
      return {
        exists: false,
        path: resolved,
        content: null,
        error: `Refusing ${label} inside untrusted PR workspace '${repoDir}' (PR-branch keys are untrusted; use pinned main governance directory outside workspace)`,
      };
    }
  }

  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      return {
        exists: false,
        path: resolved,
        content: null,
        error: `Refusing non-regular ${label} at '${resolved}'`,
      };
    }
    if (fstat.size > maxBytes) {
      return {
        exists: false,
        path: resolved,
        content: null,
        error: `${label} at '${resolved}' exceeds maximum allowed size (${maxBytes} bytes)`,
      };
    }
    const content = fs.readFileSync(fd, "utf8");
    return { exists: true, path: resolved, content, error: null };
  } catch (err) {
    return {
      exists: false,
      path: resolved,
      content: null,
      error: `Refusing or unable to read ${label} at '${resolved}': ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/**
 * Verify `candidatePath` is NOT inside `repoDir` (untrusted PR workspace) and read it
 * as a non-symlink regular file using `O_NOFOLLOW`.
 *
 * @param {string} candidatePath
 * @param {{ label: string, repoDir?: string | null, allowMissing?: boolean }} opts
 * @returns {{ exists: boolean, path: string, content: string | null, error: string | null }}
 */
function readPinnedGovernanceFile(candidatePath, { label, repoDir = null, allowMissing = false }) {
  return readRegularFileSafe(candidatePath, {
    label,
    repoDir,
    allowMissing,
    rejectInsideRepo: true,
  });
}

/**
 * Split an `allowed_signers` line into whitespace-separated tokens while preserving
 * quoted option strings.
 *
 * @param {string} line
 * @returns {string[] | null}
 */
function tokenizeAllowedSignersLine(line) {
  const tokens = [];
  let cur = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      cur += ch;
    } else if (!inQuotes && /\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
    } else {
      cur += ch;
    }
  }
  if (inQuotes) {
    return null;
  }
  if (cur.length > 0) {
    tokens.push(cur);
  }
  return tokens;
}

/**
 * Parse OpenSSH `allowed_signers` content into validated signer entries.
 * Fails closed (`entries.length === 0`) when empty, comments-only, or malformed.
 *
 * @param {string} content
 * @returns {{ entries: Array<{ principals: string[], keyType: string, keyBase64: string, namespaces: string[] | null }>, principals: Set<string>, error: string | null }}
 */
function parseAllowedSigners(content) {
  const entries = [];
  const principals = new Set();
  const lines = String(content).replace(/\r\n?/g, "\n").split("\n");

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const tokens = tokenizeAllowedSignersLine(trimmed);
    if (!tokens || tokens.length < 3) {
      return {
        entries: [],
        principals: new Set(),
        error: `Malformed allowed_signers entry on line ${i + 1}: expected principal, key type, and public key`,
      };
    }

    const rawPrincipals = tokens[0];
    const linePrincipals = rawPrincipals
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (linePrincipals.length === 0 || linePrincipals.some((p) => /[*?]/.test(p))) {
      return {
        entries: [],
        principals: new Set(),
        error: `Invalid principal specification on allowed_signers line ${i + 1}`,
      };
    }

    let keyTypeIdx = -1;
    for (let j = 1; j < tokens.length - 1; j += 1) {
      if (ALLOWED_SSH_KEY_TYPES.has(tokens[j])) {
        keyTypeIdx = j;
        break;
      }
    }
    if (keyTypeIdx === -1 || keyTypeIdx + 1 >= tokens.length) {
      return {
        entries: [],
        principals: new Set(),
        error: `Unsupported or missing OpenSSH key type on allowed_signers line ${i + 1}`,
      };
    }

    const keyType = tokens[keyTypeIdx];
    const keyBase64 = tokens[keyTypeIdx + 1];
    if (!/^[A-Za-z0-9+/]+=*$/.test(keyBase64) || Buffer.from(keyBase64, "base64").length < 16) {
      return {
        entries: [],
        principals: new Set(),
        error: `Malformed base64 public key on allowed_signers line ${i + 1}`,
      };
    }

    const optionsStr = tokens.slice(1, keyTypeIdx).join(",");
    let namespaces = null;
    const nsMatch = /(?:^|,)namespaces=(?:"([^"]*)"|([^,\s]+))/i.exec(optionsStr);
    if (nsMatch) {
      const rawNs = nsMatch[1] ?? nsMatch[2] ?? "";
      namespaces = rawNs
        .split(",")
        .map((n) => n.trim())
        .filter(Boolean);
      if (!namespaces.includes(A11Y_REVIEW_NAMESPACE)) {
        continue;
      }
    }

    for (const p of linePrincipals) {
      principals.add(p);
    }
    entries.push({ principals: linePrincipals, keyType, keyBase64, namespaces });
  }

  if (entries.length === 0) {
    return {
      entries: [],
      principals: new Set(),
      error: `Pinned allowed_signers contains zero valid entries for namespace '${A11Y_REVIEW_NAMESPACE}' (OSA B1 key enrollment required)`,
    };
  }

  return { entries, principals, error: null };
}

/**
 * Extract normalized role identity sets from a validated `roles.yml` document.
 *
 * @param {unknown} rolesDoc
 * @returns {{ ok: boolean, owner: string, approvers: Set<string>, coders: Set<string>, specAuthors: Set<string>, nonSelfApproval: boolean, error: string | null }}
 */
function normalizeRolesPolicy(rolesDoc) {
  if (!isPlainObject(rolesDoc)) {
    return { ok: false, owner: "", approvers: new Set(), coders: new Set(), specAuthors: new Set(), nonSelfApproval: false, error: "Pinned roles.yml root must be a YAML mapping" };
  }
  const owner = typeof rolesDoc.owner === "string" ? rolesDoc.owner.trim() : "";
  if (!owner || /[*?]/.test(owner)) {
    return { ok: false, owner: "", approvers: new Set(), coders: new Set(), specAuthors: new Set(), nonSelfApproval: false, error: "Pinned roles.yml requires a non-empty exact owner" };
  }
  const roles = rolesDoc.roles;
  if (!isPlainObject(roles)) {
    return { ok: false, owner: "", approvers: new Set(), coders: new Set(), specAuthors: new Set(), nonSelfApproval: false, error: "Pinned roles.yml requires a 'roles' mapping" };
  }

  const readIdentities = (roleName, required) => {
    const entry = roles[roleName];
    if (entry === undefined) {
      if (required) {
        throw new Error(`Pinned roles.yml missing required role '${roleName}'`);
      }
      return new Set();
    }
    if (!isPlainObject(entry) || !Array.isArray(entry.identities) || entry.identities.length === 0) {
      throw new Error(`Pinned roles.yml role '${roleName}.identities' must be a non-empty list`);
    }
    const set = new Set();
    for (const id of entry.identities) {
      if (typeof id !== "string" || !id.trim() || /[*?]/.test(id)) {
        throw new Error(`Pinned roles.yml role '${roleName}' must list exact non-wildcard identities`);
      }
      set.add(id.trim().toLowerCase());
    }
    return set;
  };

  try {
    const approvers = readIdentities("approver", true);
    const coders = readIdentities("coder", false);
    const specAuthors = readIdentities("spec-author", false);
    const nonSelfApproval =
      rolesDoc.non_self_approval === true ||
      roles.approver?.non_self_approval === true;
    return { ok: true, owner: owner.toLowerCase(), approvers, coders, specAuthors, nonSelfApproval, error: null };
  } catch (err) {
    return {
      ok: false,
      owner: "",
      approvers: new Set(),
      coders: new Set(),
      specAuthors: new Set(),
      nonSelfApproval: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Load pinned trust root (`allowed_signers`, optional `revoked_keys`, optional `roles.yml`,
 * optional `delegations.yml`) strictly from outside the untrusted PR workspace.
 *
 * @param {Record<string, unknown>} options
 * @param {string | null} repoDir
 */
function loadPinnedTrustRoot(options, repoDir) {
  const gateDir = typeof options.gateDir === "string" && options.gateDir.trim()
    ? options.gateDir.trim()
    : null;
  const allowedSignersPath =
    typeof options.allowedSignersPath === "string" && options.allowedSignersPath.trim()
      ? options.allowedSignersPath.trim()
      : gateDir
        ? path.join(gateDir, "allowed_signers")
        : null;

  if (!allowedSignersPath) {
    return {
      ok: false,
      error:
        "No pinned allowed_signers file configured outside PR workspace (PR-branch keys are untrusted; B1 key pinning on KyPython/ai-governance main is required).",
    };
  }

  if (gateDir) {
    try {
      const resolvedGateDir = path.resolve(gateDir);
      const gateStat = fs.lstatSync(resolvedGateDir);
      if (gateStat.isSymbolicLink() || !gateStat.isDirectory()) {
        return {
          ok: false,
          error: `Pinned governance directory '${gateDir}' must be a non-symlink directory`,
        };
      }
      if (repoDir !== undefined && repoDir !== null) {
        const realGateDir = fs.realpathSync(resolvedGateDir);
        if (isInsideRepoWorkspace(realGateDir, repoDir)) {
          return {
            ok: false,
            error: `Refusing governance directory inside untrusted PR workspace '${repoDir}'`,
          };
        }
      }
    } catch {
      return {
        ok: false,
        error: `Pinned governance directory '${gateDir}' does not exist or is unreadable`,
      };
    }
  }

  const signersFile = readPinnedGovernanceFile(allowedSignersPath, {
    label: "allowed_signers",
    repoDir,
    allowMissing: false,
  });
  if (!signersFile.exists || signersFile.error) {
    return { ok: false, error: signersFile.error || "Pinned allowed_signers unavailable" };
  }

  const parsedSigners = parseAllowedSigners(signersFile.content);
  if (parsedSigners.error || parsedSigners.entries.length === 0) {
    return { ok: false, error: parsedSigners.error || "Pinned allowed_signers has no valid entries" };
  }

  // Optional revoked_keys (OpenSSH key revocation file or KRL)
  const explicitRevokedPath =
    typeof options.revokedKeysPath === "string" && options.revokedKeysPath.trim()
      ? options.revokedKeysPath.trim()
      : null;
  const candidateRevokedPath =
    explicitRevokedPath ?? (gateDir ? path.join(gateDir, "revoked_keys") : null);

  let revokedKeysPath = null;
  let hasActiveRevokedKeys = false;
  if (candidateRevokedPath) {
    const revFile = readPinnedGovernanceFile(candidateRevokedPath, {
      label: "revoked_keys",
      repoDir,
      allowMissing: !explicitRevokedPath,
    });
    if (revFile.error) {
      return { ok: false, error: revFile.error };
    }
    if (revFile.exists) {
      revokedKeysPath = revFile.path;
      hasActiveRevokedKeys = revFile.content
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .some((line) => {
          const t = line.trim();
          return Boolean(t) && !t.startsWith("#");
        });
    }
  }

  // Optional pinned roles.yml
  const explicitRolesPath =
    typeof options.rolesPath === "string" && options.rolesPath.trim()
      ? options.rolesPath.trim()
      : null;
  const candidateRolesPath =
    explicitRolesPath ?? (gateDir ? path.join(gateDir, "roles.yml") : null);
  let rolesDoc = null;
  let rolesPolicy = null;
  if (candidateRolesPath) {
    const rolesFile = readPinnedGovernanceFile(candidateRolesPath, {
      label: "roles.yml",
      repoDir,
      allowMissing: !explicitRolesPath,
    });
    if (rolesFile.error) {
      return { ok: false, error: rolesFile.error };
    }
    if (rolesFile.exists) {
      try {
        rolesDoc = parseYaml(rolesFile.content);
      } catch (err) {
        return {
          ok: false,
          error: `Pinned roles.yml is invalid YAML: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      rolesPolicy = normalizeRolesPolicy(rolesDoc);
      if (!rolesPolicy.ok) {
        return { ok: false, error: rolesPolicy.error };
      }
    }
  }

  // Optional pinned delegations.yml (validates SAD file custody; never grants §7 approver authority)
  const explicitDelegationsPath =
    typeof options.delegationsPath === "string" && options.delegationsPath.trim()
      ? options.delegationsPath.trim()
      : null;
  const candidateDelegationsPath =
    explicitDelegationsPath ?? (gateDir ? path.join(gateDir, "delegations.yml") : null);
  let delegationsDoc = null;
  if (candidateDelegationsPath) {
    const delFile = readPinnedGovernanceFile(candidateDelegationsPath, {
      label: "delegations.yml",
      repoDir,
      allowMissing: !explicitDelegationsPath,
    });
    if (delFile.error) {
      return { ok: false, error: delFile.error };
    }
    if (delFile.exists) {
      try {
        delegationsDoc = parseYaml(delFile.content);
      } catch (err) {
        return {
          ok: false,
          error: `Pinned delegations.yml is invalid YAML: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  return {
    ok: true,
    allowedSignersPath: signersFile.path,
    signers: parsedSigners,
    revokedKeysPath: hasActiveRevokedKeys ? revokedKeysPath : null,
    rolesDoc,
    rolesPolicy,
    delegationsDoc,
    error: null,
  };
}

/**
 * Check whether `value` is a non-null plain object.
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
 * Assert no prototype-pollution own properties exist on an object.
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
 * Recursively normalize a JSON-compatible value with sorted object keys matching
 * `json.dumps(..., sort_keys=True, separators=(",", ":"))` (`OSA-1.2`).
 *
 * @param {unknown} value
 * @returns {unknown}
 */
function canonicalizeJsonValue(value) {
  if (value === null) return null;
  if (typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Canonical JSON cannot serialize non-finite numbers");
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (isPlainObject(value)) {
    assertNoForbiddenKeys(value, "canonicalJson");
    const sorted = {};
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const key of keys) {
      const prop = value[key];
      if (prop === undefined) {
        throw new TypeError(`Canonical JSON object key '${key}' must not be undefined`);
      }
      sorted[key] = canonicalizeJsonValue(prop);
    }
    return sorted;
  }
  throw new TypeError(`Unsupported value type '${typeof value}' for canonical JSON`);
}

/**
 * Serialize a value as compact canonical JSON (sorted keys, UTF-8, no trailing newline).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  return JSON.stringify(canonicalizeJsonValue(value));
}

/**
 * Normalize a repository-relative path with forward slashes and no leading `./`.
 * @param {string} relPath
 * @returns {string}
 */
function normalizeRepoPath(relPath) {
  return String(relPath).replace(/\\/g, "/").replace(/^\.\//, "");
}

/**
 * Determine classification state (either from git `repoDir` against `origin/<base_ref>`
 * or explicit caller classification inputs).
 *
 * @param {Record<string, unknown>} options
 */
function resolveClassificationState(options) {
  const {
    repoDir = undefined,
    baseRef = "main",
    headRef = "HEAD",
    mode = undefined,
    baseMode = undefined,
    changedFiles = undefined,
    exemptChanged = undefined,
    uiDowngrade = undefined,
    configDeleted = undefined,
  } = options;

  if (repoDir !== undefined && repoDir !== null) {
    const cls = classifyRepository({ repoDir, baseRef, headRef });
    const hasExplicitChangedFiles = Object.hasOwn(options, "changedFiles") && changedFiles !== undefined;
    const validExplicitArray = Array.isArray(changedFiles);
    const rawChangedFiles = hasExplicitChangedFiles ? changedFiles : cls.changedFiles;
    const normalizedChanged = hasExplicitChangedFiles
      ? validExplicitArray
        ? changedFiles.filter((f) => typeof f === "string").map(normalizeRepoPath)
        : []
      : cls.changedFiles;
    const changedFilesKnown = hasExplicitChangedFiles ? validExplicitArray : true;
    const exemptStatus = assessExemptFileChange({
      changedFiles: normalizedChanged,
      exemptChanged: exemptChanged !== undefined ? exemptChanged : cls.reasons?.includes("exempt-file-changed"),
    });
    const isDeleted =
      Boolean(configDeleted) ||
      (cls.baseMode !== "absent" &&
        cls.mode === "undeclared" &&
        normalizedChanged.includes(".a11y.yml"));
    const isDowngrade =
      Boolean(uiDowngrade) || cls.reasons?.includes("ui-downgrade") || (cls.baseMode === "ui:true" && cls.mode === "ui:false");
    const reasons = new Set(cls.reasons ?? []);
    if (isDeleted) reasons.add("a11y-config-deleted");
    if (exemptStatus.exemptFileChanged) reasons.add("exempt-file-changed");
    if (isDowngrade) reasons.add("ui-downgrade");

    return {
      mode: cls.mode,
      valid: cls.valid,
      baseMode: cls.baseMode,
      headConfig: Object.hasOwn(options, "config") && options.config !== undefined ? options.config : (cls.config ?? null),
      changedFiles: normalizedChanged,
      rawChangedFiles,
      changedFilesKnown,
      invalidChangedFiles: hasExplicitChangedFiles && !validExplicitArray,
      addedFiles: cls.addedFiles ?? [],
      headCommit: cls.headCommit,
      baseCommit: cls.baseCommit,
      exemptChanged: exemptStatus.exemptFileChanged,
      isUiDowngrade: isDowngrade,
      isConfigDeleted: isDeleted,
      classificationErrors: cls.errors ?? [],
      reasons: [...reasons],
    };
  }

  const normalizedMode = typeof mode === "string" ? mode.trim().toLowerCase() : "undeclared";
  const normalizedBaseMode = typeof baseMode === "string" ? baseMode.trim().toLowerCase() : "absent";
  const hasExplicitChangedFiles =
    Object.hasOwn(options, "changedFiles") && changedFiles !== undefined && changedFiles !== null;
  const validExplicitArray = Array.isArray(changedFiles);
  const rawChangedFiles = hasExplicitChangedFiles ? changedFiles : null;
  const normalizedChanged = validExplicitArray
    ? changedFiles.filter((f) => typeof f === "string").map(normalizeRepoPath)
    : null;
  const exemptStatus = assessExemptFileChange({
    changedFiles: normalizedChanged,
    exemptChanged,
  });
  const isDowngrade =
    Boolean(uiDowngrade) || (normalizedBaseMode === "ui:true" && normalizedMode === "ui:false");
  const isDeleted =
    Boolean(configDeleted) ||
    (normalizedBaseMode !== "absent" &&
      normalizedMode === "undeclared" &&
      Boolean(normalizedChanged?.includes(".a11y.yml")));

  const reasons = [];
  if (normalizedMode === "undeclared") reasons.push("undeclared-config");
  if (isDeleted) reasons.push("a11y-config-deleted");
  if (exemptStatus.exemptFileChanged) reasons.push("exempt-file-changed");
  if (isDowngrade) reasons.push("ui-downgrade");

  return {
    mode: normalizedMode,
    valid: normalizedMode === "ui:true" || normalizedMode === "ui:false",
    baseMode: normalizedBaseMode,
    headConfig: Object.hasOwn(options, "config") && options.config !== undefined ? options.config : null,
    changedFiles: normalizedChanged ?? [],
    rawChangedFiles,
    changedFilesKnown: validExplicitArray,
    invalidChangedFiles: hasExplicitChangedFiles && !validExplicitArray,
    addedFiles: [],
    headCommit: null,
    baseCommit: null,
    exemptChanged: exemptStatus.exemptFileChanged,
    isUiDowngrade: isDowngrade,
    isConfigDeleted: isDeleted,
    classificationErrors: normalizedMode === "undeclared" ? ["undeclared .a11y.yml configuration"] : [],
    reasons,
  };
}

/**
 * Resolve `U-2` UI-change detection via explicit `uiChanged`, `uiChangeResult`,
 * injected `uiChangeDetector`, or the default `evaluateUiChangeFilter` when
 * `changedFiles` status is known (preserving fail-closed behavior when omitted).
 *
 * @param {Record<string, unknown>} options
 * @param {ReturnType<typeof resolveClassificationState>} cls
 * @returns {{ known: boolean, invalidInput?: boolean, uiChanged: boolean | undefined, matchedFiles: string[], error: string | null }}
 */
function resolveUiChangeSignal(options, cls) {
  const { uiChanged = undefined, uiChangeResult = undefined, uiChangeDetector = undefined } = options;

  if (typeof uiChanged === "boolean") {
    return { known: true, uiChanged, matchedFiles: [], error: null };
  }
  if (uiChanged !== undefined) {
    return {
      known: false,
      invalidInput: true,
      uiChanged: undefined,
      matchedFiles: [],
      error: "uiChanged must be a boolean when provided",
    };
  }

  if (uiChangeResult !== undefined && uiChangeResult !== null) {
    if (!isPlainObject(uiChangeResult) || typeof uiChangeResult.uiChanged !== "boolean") {
      return {
        known: false,
        invalidInput: true,
        uiChanged: undefined,
        matchedFiles: [],
        error: "uiChangeResult must be an object with boolean 'uiChanged'",
      };
    }
    assertNoForbiddenKeys(uiChangeResult, "uiChangeResult");
    const matchedFiles = Array.isArray(uiChangeResult.matchedFiles)
      ? uiChangeResult.matchedFiles.map(String)
      : [];
    return { known: true, uiChanged: uiChangeResult.uiChanged, matchedFiles, error: null };
  }

  if (typeof uiChangeDetector === "function") {
    try {
      const detected = uiChangeDetector({
        changedFiles: cls.changedFiles,
        mode: cls.mode,
        baseMode: cls.baseMode,
      });
      if (typeof detected === "boolean") {
        return { known: true, uiChanged: detected, matchedFiles: [], error: null };
      }
      if (isPlainObject(detected) && typeof detected.uiChanged === "boolean") {
        assertNoForbiddenKeys(detected, "uiChangeDetector result");
        const matchedFiles = Array.isArray(detected.matchedFiles)
          ? detected.matchedFiles.map(String)
          : [];
        return { known: true, uiChanged: detected.uiChanged, matchedFiles, error: null };
      }
      return {
        known: false,
        invalidInput: true,
        uiChanged: undefined,
        matchedFiles: [],
        error: "uiChangeDetector returned invalid result (expected boolean or { uiChanged: boolean })",
      };
    } catch (err) {
      return {
        known: false,
        invalidInput: true,
        uiChanged: undefined,
        matchedFiles: [],
        error: `uiChangeDetector failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (cls.invalidChangedFiles) {
    return {
      known: false,
      invalidInput: true,
      uiChanged: undefined,
      matchedFiles: [],
      error: "changedFiles must be an array of repository-relative file strings",
    };
  }

  if (!cls.changedFilesKnown) {
    return {
      known: false,
      invalidInput: false,
      uiChanged: undefined,
      matchedFiles: [],
      error:
        cls.mode === "ui:false"
          ? "Changed files status is unknown for ui:false evaluation (pass repoDir, changedFiles, uiChanged, or uiChangeResult)"
          : "UI-change filter result omitted for ui:true repository (pass repoDir, changedFiles, uiChanged, uiChangeResult, or uiChangeDetector)",
    };
  }

  const filterRes = evaluateUiChangeFilter({
    changedFiles: cls.rawChangedFiles,
    mode: cls.mode === "ui:false" ? "ui:false" : "ui:true",
    config: cls.headConfig,
    urls: options.urls ?? null,
    uiPaths: options.uiPaths ?? null,
    extraGlobs: options.extraGlobs ?? null,
  });

  if (!filterRes.ok || filterRes.unknown === true) {
    return {
      known: false,
      invalidInput: true,
      uiChanged: undefined,
      matchedFiles: [],
      error: filterRes.error || "UI-change filter failed closed",
    };
  }

  if (cls.mode === "ui:false") {
    const driftHits = detectWebServingDrift(cls.changedFiles);
    const matchedFiles = [...new Set([...driftHits, ...filterRes.matchedFiles])];
    return {
      known: true,
      uiChanged: matchedFiles.length > 0,
      matchedFiles,
      error: null,
    };
  }

  return {
    known: true,
    uiChanged: filterRes.uiChanged,
    matchedFiles: filterRes.matchedFiles,
    error: null,
  };
}

/**
 * Determine required manual verification / governance acknowledgement IDs from trigger reasons.
 * @param {{ uiChanged: boolean | undefined, exemptChanged: boolean, isUiDowngrade: boolean, isConfigDeleted: boolean, customRequiredChecks?: string[] }} params
 * @returns {string[]}
 */
function computeRequiredChecks({
  uiChanged,
  exemptChanged,
  isUiDowngrade,
  isConfigDeleted,
  customRequiredChecks,
}) {
  if (Array.isArray(customRequiredChecks) && customRequiredChecks.length > 0) {
    return [...customRequiredChecks];
  }
  const required = [];
  if (uiChanged !== false) {
    required.push(...SECTION_7_PROCEDURES);
  }
  if (exemptChanged) {
    required.push(GOVERNANCE_ACK_CHECKS.EXEMPT_CHANGE);
  }
  if (isUiDowngrade) {
    required.push(GOVERNANCE_ACK_CHECKS.UI_DOWNGRADE);
  }
  if (isConfigDeleted) {
    required.push(GOVERNANCE_ACK_CHECKS.CONFIG_DELETED);
  }
  return required;
}

/**
 * Recursively verify no prototype-pollution own properties exist inside parsed values.
 * @param {unknown} value
 * @param {string} label
 */
function assertNoForbiddenKeysDeep(value, label) {
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoForbiddenKeysDeep(item, label);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    assertNoForbiddenKeys(value, label);
    for (const key of Object.keys(value)) {
      assertNoForbiddenKeysDeep(value[key], label);
    }
  }
}

/**
 * Parse JSON text fail-closed, rejecting `__proto__`, `constructor`, and `prototype` keys.
 * @param {string} raw
 * @param {string} label
 * @returns {unknown}
 */
function parseSafeJson(raw, label = "JSON") {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new SyntaxError(`${label} must be a non-empty JSON string`);
  }
  const parsed = JSON.parse(raw, (key, val) => {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new SyntaxError(`${label} contains forbidden key '${key}'`);
    }
    return val;
  });
  assertNoForbiddenKeysDeep(parsed, label);
  return parsed;
}

/**
 * Validate a real Gregorian UTC calendar date.
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @returns {boolean}
 */
function isRealCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

/**
 * Parse strict RFC3339 timestamp with explicit timezone (`Z` or `±HH:MM`).
 * Rejects bare dates, calendar rollovers, and whitespace padding.
 *
 * @param {unknown} rawTs
 * @param {string} fieldName
 * @returns {{ iso: string, epochMs: number }}
 */
function parseStrictRfc3339(rawTs, fieldName) {
  if (typeof rawTs !== "string") {
    throw new TypeError(`${fieldName} must be an RFC3339 timestamp string with timezone`);
  }
  if (rawTs !== rawTs.trim() || rawTs.length === 0) {
    throw new TypeError(`${fieldName} must be a trimmed RFC3339 timestamp`);
  }
  const match = RFC3339_RE.exec(rawTs);
  if (!match) {
    throw new TypeError(`${fieldName} '${rawTs}' must be RFC3339 with explicit timezone`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const frac = match[7] ?? "";
  const tzToken = match[8];

  if (!isRealCalendarDate(year, month, day) || hour > 23 || minute > 59 || second > 59) {
    throw new TypeError(`${fieldName} '${rawTs}' contains invalid calendar date or time`);
  }

  let offsetMinutes = 0;
  if (tzToken !== "Z") {
    const sign = match[9] === "-" ? -1 : 1;
    const tzH = Number(match[10]);
    const tzM = Number(match[11]);
    if (tzH > 23 || tzM > 59) {
      throw new TypeError(`${fieldName} '${rawTs}' has invalid timezone offset`);
    }
    offsetMinutes = sign * (tzH * 60 + tzM);
  }

  const millis = Number(frac.padEnd(3, "0").slice(0, 3));
  const epochMs = Date.UTC(year, month - 1, day, hour, minute, second, millis) - offsetMinutes * 60_000;
  return { iso: rawTs, epochMs };
}

/**
 * Resolve `now` input into epoch milliseconds.
 * @param {Date | string | number | undefined} now
 * @returns {number}
 */
function resolveNowMs(now) {
  if (now === undefined || now === null) {
    return Date.now();
  }
  if (now instanceof Date) {
    const ms = now.getTime();
    if (!Number.isFinite(ms)) {
      throw new TypeError("now must be a valid Date");
    }
    return ms;
  }
  if (typeof now === "number") {
    if (!Number.isFinite(now)) {
      throw new TypeError("now must be a finite epoch millisecond timestamp");
    }
    return now;
  }
  if (typeof now === "string") {
    return parseStrictRfc3339(now, "now").epochMs;
  }
  throw new TypeError("now must be a Date, RFC3339 timestamp string, or finite epoch ms");
}

/**
 * Normalize a positive integer PR number from number or numeric string.
 * @param {unknown} rawPr
 * @returns {number | null}
 */
function normalizePositiveInt(rawPr) {
  if (typeof rawPr === "number") {
    return Number.isInteger(rawPr) && rawPr > 0 ? rawPr : null;
  }
  if (typeof rawPr === "string") {
    const trimmed = rawPr.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
  }
  return null;
}

/**
 * Validate OpenSSH SSHSIG armor boundaries and strip surrounding whitespace.
 * @param {unknown} rawSig
 * @returns {string | null}
 */
function normalizeSshSigArmor(rawSig) {
  if (typeof rawSig !== "string") return null;
  const trimmed = rawSig.replace(/\r\n?/g, "\n").trim();
  if (!trimmed || trimmed.includes("\0") || Buffer.byteLength(trimmed, "utf8") > MAX_SIGNATURE_ARMOR_BYTES) {
    return null;
  }
  if (!trimmed.startsWith(SSHSIG_BEGIN) || !trimmed.endsWith(SSHSIG_END)) {
    return null;
  }
  const secondBegin = trimmed.indexOf(SSHSIG_BEGIN, SSHSIG_BEGIN.length);
  if (secondBegin !== -1) {
    return null;
  }
  return `${trimmed}\n`;
}

/**
 * Extract all `-----BEGIN SSH SIGNATURE----- ... -----END SSH SIGNATURE-----` blocks from text.
 * @param {string} text
 * @returns {string[]}
 */
function extractSshSigBlocks(text) {
  const normalized = text.replace(/\r\n?/g, "\n");
  const matches = [];
  let cursor = 0;
  while (cursor < normalized.length) {
    const start = normalized.indexOf(SSHSIG_BEGIN, cursor);
    if (start === -1) break;
    const end = normalized.indexOf(SSHSIG_END, start + SSHSIG_BEGIN.length);
    if (end === -1) {
      return ["__UNTERMINATED__"];
    }
    matches.push(normalized.slice(start, end + SSHSIG_END.length));
    cursor = end + SSHSIG_END.length;
  }
  return matches;
}

/**
 * Validate an optional declared principal field without throwing on non-string values.
 * @param {unknown} rawPrincipal
 * @param {string} label
 * @returns {{ ok: boolean, value: string | null, error?: string }}
 */
function validateOptionalPrincipalField(rawPrincipal, label) {
  if (rawPrincipal === undefined || rawPrincipal === null) {
    return { ok: true, value: null };
  }
  if (typeof rawPrincipal !== "string" || !rawPrincipal.trim() || CONTROL_CHAR_RE.test(rawPrincipal)) {
    return { ok: false, value: null, error: `${label} principal must be a non-empty single-line string` };
  }
  return { ok: true, value: rawPrincipal.trim() };
}

/**
 * Extract signed JSON record + SSHSIG armor from PR review body or raw signed text bundle.
 * Rejects plain-text, YAML, checkboxes, and ambiguous multi-block payloads.
 *
 * @param {string} rawText
 * @returns {{ hasPayload: boolean, malformed?: boolean, error?: string, record?: unknown, signature?: string, declaredDigest?: string | null, declaredPrincipal?: string | null }}
 */
function extractSignedTextBundle(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) {
    return { hasPayload: false };
  }
  const text = rawText.replace(/\r\n?/g, "\n");

  // 1. Dedicated A11Y REVIEW SIGNATURE armor block
  const armorStart = text.indexOf(A11Y_ARMOR_BEGIN);
  let scanText = text;
  if (armorStart !== -1) {
    const secondArmor = text.indexOf(A11Y_ARMOR_BEGIN, armorStart + A11Y_ARMOR_BEGIN.length);
    const armorEnd = text.indexOf(A11Y_ARMOR_END, armorStart + A11Y_ARMOR_BEGIN.length);
    if (secondArmor !== -1 || armorEnd === -1) {
      return { hasPayload: true, malformed: true, error: "Malformed or duplicate A11Y REVIEW SIGNATURE block" };
    }
    scanText = text.slice(armorStart + A11Y_ARMOR_BEGIN.length, armorEnd).trim();
  }

  const sigBlocks = extractSshSigBlocks(scanText);
  if (sigBlocks.includes("__UNTERMINATED__") || sigBlocks.length > 1) {
    return { hasPayload: true, malformed: true, error: "Unterminated or multiple SSH SIGNATURE blocks" };
  }

  // Extract fenced JSON blocks (```json ... ``` or ``` ... ```)
  const fencedJsonMatches = [];
  const fenceRe = /```([^\n`]*)\n([\s\S]*?)```/g;
  let fenceMatch;
  while ((fenceMatch = fenceRe.exec(scanText)) !== null) {
    const lang = fenceMatch[1].trim().toLowerCase();
    const content = fenceMatch[2].trim();
    if (lang === "json") {
      fencedJsonMatches.push(content);
    } else if (lang === "" && content.startsWith("{") && content.endsWith("}")) {
      fencedJsonMatches.push(content);
    }
  }

  let jsonCandidateText = null;
  if (fencedJsonMatches.length > 1) {
    return { hasPayload: true, malformed: true, error: "Multiple JSON blocks in signed review body" };
  }
  if (fencedJsonMatches.length === 1) {
    jsonCandidateText = fencedJsonMatches[0];
  } else {
    // Strip SSHSIG block and check if remaining trimmed payload (or embedded JSON inside armor) is JSON
    const withoutSig = sigBlocks.length === 1 ? scanText.replace(sigBlocks[0], "").trim() : scanText.trim();
    if (withoutSig.startsWith("{") && withoutSig.endsWith("}")) {
      jsonCandidateText = withoutSig;
    } else if (armorStart !== -1 && sigBlocks.length === 0) {
      // Envelope JSON inside A11Y armor: { record, signature }
      jsonCandidateText = withoutSig;
    }
  }

  if (sigBlocks.length === 0 && !jsonCandidateText) {
    return { hasPayload: false };
  }
  if (sigBlocks.length === 1 && !jsonCandidateText) {
    return { hasPayload: true, malformed: true, error: "SSHSIG armor present without canonical JSON decision record" };
  }

  let parsed;
  try {
    parsed = parseSafeJson(jsonCandidateText, "signed decision record");
  } catch (err) {
    if (sigBlocks.length === 0 && armorStart === -1) {
      return { hasPayload: false };
    }
    return { hasPayload: true, malformed: true, error: `Invalid signed JSON payload: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (!isPlainObject(parsed)) {
    return { hasPayload: true, malformed: true, error: "Signed payload must be a JSON object" };
  }

  // Envelope format inside armor or text: { record, signature, evidence_digest? }
  if (Object.hasOwn(parsed, "record") && isPlainObject(parsed.record)) {
    const sig = normalizeSshSigArmor(parsed.signature ?? sigBlocks[0] ?? null);
    if (!sig) {
      return { hasPayload: true, malformed: true, error: "Signed payload envelope missing valid SSHSIG armor" };
    }
    const rawPrincipal = Object.hasOwn(parsed, "principal")
      ? parsed.principal
      : Object.hasOwn(parsed, "signerPrincipal")
        ? parsed.signerPrincipal
        : null;
    const principalRes = validateOptionalPrincipalField(rawPrincipal, "Signed payload envelope");
    if (!principalRes.ok) {
      return { hasPayload: true, malformed: true, error: principalRes.error };
    }
    return {
      hasPayload: true,
      malformed: false,
      record: parsed.record,
      signature: sig,
      declaredDigest: parsed.evidence_digest ?? parsed.evidenceDigest ?? null,
      declaredPrincipal: principalRes.value,
    };
  }

  if (sigBlocks.length === 0) {
    return { hasPayload: false };
  }
  const sig = normalizeSshSigArmor(sigBlocks[0]);
  if (!sig) {
    return { hasPayload: true, malformed: true, error: "Malformed SSHSIG armor" };
  }

  return {
    hasPayload: true,
    malformed: false,
    record: parsed,
    signature: sig,
    declaredDigest: null,
    declaredPrincipal: null,
  };
}

/**
 * Pick only the 9 canonical fields from an object when unwrapping a flat artifact envelope.
 * @param {Record<string, unknown>} obj
 * @returns {Record<string, unknown>}
 */
function pickCanonicalFieldsOnly(obj) {
  const out = {};
  for (const field of CANONICAL_RECORD_FIELDS) {
    if (Object.hasOwn(obj, field)) {
      out[field] = obj[field];
    }
  }
  return out;
}

/**
 * Load Form (b) out-of-band signed artifact from `options.artifact` or `options.artifactPath`.
 *
 * @param {Record<string, unknown>} options
 * @returns {{ present: boolean, malformed?: boolean, error?: string, record?: unknown, signature?: string, declaredDigest?: string | null, declaredPrincipal?: string | null, isEnvelope?: boolean }}
 */
function loadArtifactCandidate(options) {
  let rawArtifact = options.artifact ?? null;

  if (typeof options.artifactPath === "string" && options.artifactPath.trim()) {
    const fileRes = readRegularFileSafe(options.artifactPath.trim(), {
      label: "signed artifact",
      rejectInsideRepo: false,
    });
    if (!fileRes.exists || fileRes.error) {
      return { present: true, malformed: true, error: fileRes.error || "Unable to read signed artifact" };
    }
    rawArtifact = fileRes.content;
  }

  let externalSig = null;
  if (typeof options.artifactSignature === "string" && options.artifactSignature.trim()) {
    externalSig = options.artifactSignature;
  } else if (typeof options.signaturePath === "string" && options.signaturePath.trim()) {
    const sigRes = readRegularFileSafe(options.signaturePath.trim(), {
      label: "artifact signature",
      rejectInsideRepo: false,
    });
    if (!sigRes.exists || sigRes.error) {
      return { present: true, malformed: true, error: sigRes.error || "Unable to read artifact signature" };
    }
    externalSig = sigRes.content;
  }

  if (rawArtifact === null || rawArtifact === undefined) {
    return { present: false };
  }

  if (typeof rawArtifact === "string") {
    const trimmed = rawArtifact.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        rawArtifact = parseSafeJson(trimmed, "signed artifact");
      } catch (err) {
        return { present: true, malformed: true, error: `Invalid artifact JSON: ${err instanceof Error ? err.message : String(err)}` };
      }
    } else {
      const bundle = extractSignedTextBundle(trimmed);
      if (!bundle.hasPayload || bundle.malformed) {
        return { present: true, malformed: true, error: bundle.error || "Malformed text artifact bundle" };
      }
      return { present: true, ...bundle, isEnvelope: false };
    }
  }

  if (!isPlainObject(rawArtifact)) {
    return { present: true, malformed: true, error: "Signed artifact must be a plain JSON object or signed bundle" };
  }
  assertNoForbiddenKeysDeep(rawArtifact, "artifact");

  if (Object.hasOwn(rawArtifact, "record")) {
    if (!isPlainObject(rawArtifact.record)) {
      return { present: true, malformed: true, error: "Artifact 'record' field must be a plain object" };
    }
    const sig = normalizeSshSigArmor(rawArtifact.signature ?? externalSig);
    if (!sig) {
      return { present: true, malformed: true, error: "Signed artifact is missing valid SSHSIG armor" };
    }
    const rawPrincipal = Object.hasOwn(rawArtifact, "principal")
      ? rawArtifact.principal
      : Object.hasOwn(rawArtifact, "signerPrincipal")
        ? rawArtifact.signerPrincipal
        : null;
    const principalRes = validateOptionalPrincipalField(rawPrincipal, "Signed artifact");
    if (!principalRes.ok) {
      return { present: true, malformed: true, error: principalRes.error };
    }
    return {
      present: true,
      malformed: false,
      record: rawArtifact.record,
      signature: sig,
      declaredDigest: rawArtifact.evidence_digest ?? rawArtifact.evidenceDigest ?? rawArtifact.digest ?? null,
      declaredPrincipal: principalRes.value,
      isEnvelope: false,
    };
  }

  // Flat artifact object: { purpose, repository, ..., signature?, evidence_digest?, review_id? }
  const sig = normalizeSshSigArmor(rawArtifact.signature ?? externalSig);
  if (!sig) {
    return { present: true, malformed: true, error: "Signed artifact is missing valid SSHSIG armor" };
  }
  const rawPrincipal = Object.hasOwn(rawArtifact, "principal")
    ? rawArtifact.principal
    : Object.hasOwn(rawArtifact, "signerPrincipal")
      ? rawArtifact.signerPrincipal
      : null;
  const principalRes = validateOptionalPrincipalField(rawPrincipal, "Signed artifact");
  if (!principalRes.ok) {
    return { present: true, malformed: true, error: principalRes.error };
  }
  return {
    present: true,
    malformed: false,
    record: pickCanonicalFieldsOnly(rawArtifact),
    signature: sig,
    declaredDigest: rawArtifact.evidence_digest ?? rawArtifact.evidenceDigest ?? rawArtifact.digest ?? null,
    declaredPrincipal: principalRes.value,
    isEnvelope: true,
  };
}

/**
 * Validate a step-map entry value in `entry.steps` when provided as an object map.
 * Allows `true`, `"pass"`, `"passed"`, `"verified"`, or justified `"na"` (`{ status: "na", justification }`).
 *
 * @param {unknown} val
 * @returns {boolean}
 */
function isValidStepEntryValue(val) {
  if (val === true) return true;
  if (typeof val === "string") {
    const norm = val.trim().toLowerCase();
    return norm === "pass" || norm === "passed" || norm === "verified";
  }
  if (isPlainObject(val)) {
    const s = typeof val.status === "string" ? val.status.trim().toLowerCase() : "";
    if (s === "pass" || s === "passed" || s === "verified") {
      return true;
    }
    if (s === "na" || s === "n/a") {
      const justification = val.justification ?? val.reason ?? val.rationale ?? "";
      return typeof justification === "string" && justification.trim().length > 0;
    }
  }
  return false;
}

/**
 * Parse a step-coverage specification (`"1-9"`, `"1,2,..."`, `[1..9]`, or object map)
 * and verify steps `1..minRequiredCount` are covered without out-of-range or failing values.
 *
 * @param {unknown} rawSteps
 * @param {number} expectedCount
 * @param {number} [minRequiredCount=expectedCount]
 * @returns {boolean}
 */
function coversAllProcedureSteps(rawSteps, expectedCount, minRequiredCount = expectedCount) {
  const covered = new Set();

  if (typeof rawSteps === "string") {
    const trimmed = rawSteps.trim();
    if (!trimmed) return false;
    for (const part of trimmed.split(",")) {
      const token = part.trim();
      const range = /^(\d+)\s*(?:-|\.\.|–)\s*(\d+)$/.exec(token);
      if (range) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > expectedCount) {
          return false;
        }
        for (let n = start; n <= end; n += 1) covered.add(n);
      } else if (/^\d+$/.test(token)) {
        const n = Number(token);
        if (n < 1 || n > expectedCount) return false;
        covered.add(n);
      } else {
        return false;
      }
    }
  } else if (Array.isArray(rawSteps)) {
    for (const item of rawSteps) {
      const n = typeof item === "number" ? item : typeof item === "string" && /^\d+$/.test(item.trim()) ? Number(item.trim()) : NaN;
      if (!Number.isInteger(n) || n < 1 || n > expectedCount) return false;
      covered.add(n);
    }
  } else if (isPlainObject(rawSteps)) {
    for (const [key, val] of Object.entries(rawSteps)) {
      if (!/^\d+$/.test(key)) return false;
      const n = Number(key);
      if (n < 1 || n > expectedCount) return false;
      if (!isValidStepEntryValue(val)) return false;
      covered.add(n);
    }
  } else {
    return false;
  }

  for (let n = 1; n <= minRequiredCount; n += 1) {
    if (!covered.has(n)) return false;
  }
  return true;
}

/**
 * Validate `skills` / `protected_skills` entry lists all `REQUIRED_PROTECTED_SKILL_IDS`.
 * @param {unknown} rawSkills
 * @returns {boolean}
 */
function hasAllProtectedSkills(rawSkills) {
  if (!Array.isArray(rawSkills)) return false;
  const set = new Set(rawSkills.filter((s) => typeof s === "string").map((s) => s.trim()));
  return REQUIRED_PROTECTED_SKILL_IDS.every((id) => set.has(id));
}

/**
 * Validate `record.checks` structure, statuses, N/A justifications, §7 step coverage,
 * and required checks (`A11Y-7.1`, `A11Y-7.2`).
 *
 * @param {unknown} checks
 * @param {string[]} requiredChecks
 * @param {{ requireProtectedSkills?: boolean }} [opts]
 * @returns {{ ok: boolean, code?: string, error?: string }}
 */
function validateDecisionChecks(checks, requiredChecks, opts = {}) {
  if (!isPlainObject(checks)) {
    return { ok: false, code: "OWNER_SIGNATURE_INVALID", error: "Decision record 'checks' must be a plain object" };
  }
  assertNoForbiddenKeysDeep(checks, "checks");

  for (const reqCheck of requiredChecks) {
    if (!Object.hasOwn(checks, reqCheck)) {
      return {
        ok: false,
        code: "OWNER_SIGNATURE_WRONG_SUBJECT",
        error: `Decision record 'checks' is missing required check '${reqCheck}'`,
      };
    }
  }

  let sawExplicitSkills = false;
  for (const [checkId, entry] of Object.entries(checks)) {
    if (checkId === "protected_skills" || checkId === "skills") {
      if (!hasAllProtectedSkills(entry)) {
        return {
          ok: false,
          code: "OWNER_CHECK_FAILED",
          error: `Decision record '${checkId}' must include all required protected skill IDs: ${REQUIRED_PROTECTED_SKILL_IDS.join(", ")}`,
        };
      }
      sawExplicitSkills = true;
      continue;
    }

    if (!isPlainObject(entry)) {
      return {
        ok: false,
        code: "OWNER_SIGNATURE_INVALID",
        error: `Decision record check '${checkId}' must be an object with 'status'`,
      };
    }

    const rawStatus = typeof entry.status === "string" ? entry.status.trim().toLowerCase() : "";
    if (rawStatus === "fail" || rawStatus === "failed" || rawStatus === "reject" || rawStatus === "blocked") {
      return {
        ok: false,
        code: "OWNER_CHECK_FAILED",
        error: `Manual check '${checkId}' reported status '${rawStatus}'`,
      };
    }

    if (rawStatus === "na" || rawStatus === "n/a") {
      if (GOVERNANCE_ACK_CHECK_SET.has(checkId)) {
        return {
          ok: false,
          code: "OWNER_CHECK_FAILED",
          error: `Triggered governance check '${checkId}' cannot be marked N/A`,
        };
      }
      const justification = entry.justification ?? entry.reason ?? entry.rationale ?? "";
      if (typeof justification !== "string" || justification.trim().length === 0) {
        return {
          ok: false,
          code: "OWNER_CHECK_FAILED",
          error: `Manual check '${checkId}' marked N/A without justification`,
        };
      }
    } else if (rawStatus === "pass") {
      if (Object.hasOwn(SECTION_7_PROCEDURE_STEP_COUNTS, checkId)) {
        const expectedSteps = SECTION_7_PROCEDURE_STEP_COUNTS[checkId];
        const minSteps = SECTION_7_ACTIVE_STEP_MINIMUMS[checkId] ?? expectedSteps;
        if (!Object.hasOwn(entry, "steps") || entry.steps === undefined || entry.steps === null) {
          return {
            ok: false,
            code: "OWNER_CHECK_FAILED",
            error: `Manual check '${checkId}' with status 'pass' must record explicit §7 'steps' covering ${minSteps === expectedSteps ? expectedSteps : `${minSteps}-${expectedSteps}`} steps`,
          };
        }
        if (!coversAllProcedureSteps(entry.steps, expectedSteps, minSteps)) {
          return {
            ok: false,
            code: "OWNER_CHECK_FAILED",
            error: `Manual check '${checkId}' steps do not cover all ${minSteps === expectedSteps ? expectedSteps : `${minSteps}-${expectedSteps}`} required §7 steps`,
          };
        }
      }
    } else {
      return {
        ok: false,
        code: "OWNER_SIGNATURE_INVALID",
        error: `Manual check '${checkId}' has invalid status '${String(entry.status)}'`,
      };
    }

    if (Object.hasOwn(entry, "protected_skills") || Object.hasOwn(entry, "skills")) {
      const rawSkills = Object.hasOwn(entry, "protected_skills") ? entry.protected_skills : entry.skills;
      if (!hasAllProtectedSkills(rawSkills)) {
        return {
          ok: false,
          code: "OWNER_CHECK_FAILED",
          error: `Manual check '${checkId}' must include all required protected skill IDs: ${REQUIRED_PROTECTED_SKILL_IDS.join(", ")}`,
        };
      }
      sawExplicitSkills = true;
    }
  }

  if (opts.requireProtectedSkills && !sawExplicitSkills) {
    return {
      ok: false,
      code: "OWNER_CHECK_FAILED",
      error: `Decision record must include protected skill IDs: ${REQUIRED_PROTECTED_SKILL_IDS.join(", ")}`,
    };
  }

  return { ok: true, protectedSkillsVerified: sawExplicitSkills };
}

/**
 * Check if a candidate OpenSSH principal is allowed by pinned `rolesPolicy` and `allowedPrincipals`.
 * Rejects principals belonging exclusively to `coder` or `spec-author` roles (`roles.yml`).
 *
 * @param {string} principal
 * @param {{ rolesPolicy: ReturnType<typeof normalizeRolesPolicy> | null, allowedPrincipals: Set<string> | null }} policy
 * @returns {boolean}
 */
function isPrincipalRoleAuthorized(principal, { rolesPolicy, allowedPrincipals }) {
  if (!principal || typeof principal !== "string") return false;
  const norm = principal.trim().toLowerCase();
  if (allowedPrincipals && !allowedPrincipals.has(principal) && !allowedPrincipals.has(norm)) {
    return false;
  }
  if (!rolesPolicy) {
    return true;
  }
  if ((rolesPolicy.coders.has(norm) || rolesPolicy.specAuthors.has(norm)) && !rolesPolicy.approvers.has(norm)) {
    return false;
  }
  return rolesPolicy.approvers.has(norm) || norm === rolesPolicy.owner || norm === "ky-owner";
}

/**
 * Cryptographically verify `canonicalBytes` + `signatureArmor` via `/usr/bin/ssh-keygen -Y verify`.
 * Uses `spawnSync` with explicit argument arrays (`shell: false`), `0700` tmpdir, and `0600` sig file.
 *
 * @param {{
 *   canonicalBytes: Buffer,
 *   signatureArmor: string,
 *   trustRoot: ReturnType<typeof loadPinnedTrustRoot>,
 *   sshKeygenPath: string,
 *   explicitPrincipal?: string | null,
 *   rolesPolicy: ReturnType<typeof normalizeRolesPolicy> | null,
 *   allowedPrincipals: Set<string> | null
 * }} params
 * @returns {{ ok: boolean, status?: string, code?: string, principal?: string, keyFingerprint?: string | null, error?: string }}
 */
function verifySshSignature({
  canonicalBytes,
  signatureArmor,
  trustRoot,
  sshKeygenPath,
  explicitPrincipal = null,
  rolesPolicy = null,
  allowedPrincipals = null,
}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-osa-verify-"));
  try {
    fs.chmodSync(tmpDir, 0o700);
    const sigPath = path.join(tmpDir, "approval.sig");
    fs.writeFileSync(sigPath, signatureArmor, { encoding: "utf8", mode: 0o600 });

    let candidatePrincipals;
    if (explicitPrincipal) {
      if (!trustRoot.signers.principals.has(explicitPrincipal)) {
        return {
          ok: false,
          code: "OWNER_SIGNATURE_INVALID",
          error: `Signer principal '${explicitPrincipal}' is not enrolled in pinned allowed_signers`,
        };
      }
      candidatePrincipals = [explicitPrincipal];
    } else {
      const fpRes = spawnSync(
        sshKeygenPath,
        ["-Y", "find-principals", "-f", trustRoot.allowedSignersPath, "-s", sigPath],
        { encoding: "utf8", shell: false },
      );
      if (fpRes.error || fpRes.signal !== null || fpRes.status === null) {
        return {
          ok: false,
          status: "HOLD",
          code: "VERIFIER_UNAVAILABLE",
          error: `VERIFIER_UNAVAILABLE: ssh-keygen failed (${fpRes.error?.message || fpRes.signal || "null status"})`,
        };
      }
      if (fpRes.status !== 0) {
        return {
          ok: false,
          code: "OWNER_SIGNATURE_INVALID",
          error: "Signature does not match any pinned key in allowed_signers or signature armor is invalid",
        };
      }
      candidatePrincipals = String(fpRes.stdout || "")
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((p) => p.trim())
        .filter((p) => p && trustRoot.signers.principals.has(p));
    }

    if (candidatePrincipals.length === 0) {
      return {
        ok: false,
        code: "OWNER_SIGNATURE_INVALID",
        error: "No pinned principal in allowed_signers matched signature",
      };
    }

    const authorizedPrincipals = candidatePrincipals.filter((p) =>
      isPrincipalRoleAuthorized(p, { rolesPolicy, allowedPrincipals }),
    );
    if (authorizedPrincipals.length === 0) {
      return {
        ok: false,
        code: "OWNER_APPROVER_UNAUTHORIZED",
        error: `Signer principal '${candidatePrincipals.join(", ")}' is not authorized as a §7 approver under pinned roles policy`,
      };
    }

    let sawRevoked = false;
    let lastErr = "";
    for (const principal of authorizedPrincipals) {
      const verifyArgs = [
        "-Y",
        "verify",
        "-f",
        trustRoot.allowedSignersPath,
        "-I",
        principal,
        "-n",
        A11Y_REVIEW_NAMESPACE,
        "-s",
        sigPath,
      ];
      if (trustRoot.revokedKeysPath) {
        verifyArgs.push("-r", trustRoot.revokedKeysPath);
      }

      const verifyRes = spawnSync(sshKeygenPath, verifyArgs, {
        input: canonicalBytes,
        encoding: "utf8",
        shell: false,
      });

      if (verifyRes.error || verifyRes.signal !== null || verifyRes.status === null) {
        return {
          ok: false,
          status: "HOLD",
          code: "VERIFIER_UNAVAILABLE",
          error: `VERIFIER_UNAVAILABLE: ssh-keygen -Y verify failed to execute (${verifyRes.error?.message || verifyRes.signal || "null status"})`,
        };
      }

      if (verifyRes.status === 0) {
        const stdout = String(verifyRes.stdout || "");
        const fpMatch = /\bkey\s+(SHA256:[^\s]+)/.exec(stdout);
        return {
          ok: true,
          principal,
          keyFingerprint: fpMatch ? fpMatch[1] : null,
        };
      }

      lastErr = String(verifyRes.stderr || verifyRes.stdout || "").trim();

      // If -r revoked_keys was supplied, classify whether the signature was cryptographically valid
      // under allowed_signers and specifically rejected due to key revocation (OSA-5.2).
      if (trustRoot.revokedKeysPath) {
        const withoutRevArgs = verifyArgs.slice(0, -2);
        const noRevRes = spawnSync(sshKeygenPath, withoutRevArgs, {
          input: canonicalBytes,
          encoding: "utf8",
          shell: false,
        });
        if (!noRevRes.error && noRevRes.signal === null && noRevRes.status === 0) {
          sawRevoked = true;
        }
      }
    }

    if (sawRevoked) {
      return {
        ok: false,
        code: "OWNER_SIGNATURE_REVOKED",
        error: "Signing key is revoked in pinned revoked_keys list (OSA-5.2)",
      };
    }

    return {
      ok: false,
      code: "OWNER_SIGNATURE_INVALID",
      error: lastErr || "OpenSSH signature verification failed",
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Verify one extracted candidate (Form a review or Form b artifact) through the complete
 * OSA-4.4 + §7 pipeline: digest check -> OpenSSH verify -> strict 9-field schema ->
 * subject match -> RFC3339 & 24h TTL -> nonce & replay -> non-self-approval -> decision.
 *
 * @param {Record<string, unknown>} candidate
 * @param {Record<string, unknown>} ctx
 */
function verifyCandidateEvidence(candidate, ctx) {
  if (!isPlainObject(candidate.record)) {
    return { ok: false, code: "OWNER_SIGNATURE_INVALID", error: "Signed decision record must be a JSON object" };
  }
  assertNoForbiddenKeysDeep(candidate.record, "decision record");

  let canonicalStr;
  try {
    canonicalStr = canonicalJson(candidate.record);
  } catch (err) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_INVALID",
      error: `Unable to canonicalize decision record: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const canonicalBytes = Buffer.from(canonicalStr, "utf8");
  const computedHex = crypto.createHash("sha256").update(canonicalBytes).digest("hex");
  const computedDigest = `sha256:${computedHex}`;

  const checkDeclaredDigest = (rawDigest, label) => {
    if (rawDigest === null || rawDigest === undefined) return null;
    if (typeof rawDigest !== "string" || !rawDigest.trim()) {
      return `${label} must be a non-empty sha256 digest string`;
    }
    const norm = rawDigest.trim().toLowerCase();
    const expected = norm.startsWith("sha256:") ? computedDigest : HEX_SHA256_RE.test(norm) ? computedHex : null;
    if (!expected || norm !== expected) {
      return `${label} mismatch: expected '${computedDigest}', got '${rawDigest}'`;
    }
    return null;
  };

  const digestErr =
    checkDeclaredDigest(candidate.declaredDigest, "artifact evidence_digest") ??
    checkDeclaredDigest(ctx.expectedEvidenceDigest, "expectedEvidenceDigest");
  if (digestErr) {
    return { ok: false, code: "OWNER_SIGNATURE_INVALID", error: digestErr };
  }

  // OSA-1.2 / OSA-4.4 step 3: cryptographically verify canonical bytes before trusting fields
  const sigResult = verifySshSignature({
    canonicalBytes,
    signatureArmor: candidate.signature,
    trustRoot: ctx.trustRoot,
    sshKeygenPath: ctx.sshKeygenPath,
    explicitPrincipal: candidate.declaredPrincipal || ctx.explicitPrincipal,
    rolesPolicy: ctx.trustRoot.rolesPolicy,
    allowedPrincipals: ctx.allowedPrincipals,
  });
  if (!sigResult.ok) {
    return sigResult;
  }

  // OSA-4.4 step 4: strict 9-field schema and purpose validation
  const rec = candidate.record;
  const keys = Object.keys(rec);
  const missing = CANONICAL_RECORD_FIELDS.filter((f) => !Object.hasOwn(rec, f));
  const extra = keys.filter((k) => !CANONICAL_RECORD_FIELD_SET.has(k));
  if (missing.length > 0 || extra.length > 0) {
    const parts = [];
    if (missing.length > 0) parts.push(`missing field(s): ${missing.join(", ")}`);
    if (extra.length > 0) parts.push(`unexpected field(s): ${extra.join(", ")}`);
    return {
      ok: false,
      code: "OWNER_SIGNATURE_INVALID",
      error: `Signed decision record schema invalid (${parts.join("; ")})`,
    };
  }

  if (rec.purpose !== A11Y_REVIEW_PURPOSE) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_INVALID",
      error: `Invalid decision record purpose '${String(rec.purpose)}' (expected '${A11Y_REVIEW_PURPOSE}')`,
    };
  }

  if (rec.decision !== "approve" && rec.decision !== "reject") {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_INVALID",
      error: `Invalid decision value '${String(rec.decision)}' (expected 'approve' or 'reject')`,
    };
  }

  // OSA-4.4 step 5: exact subject binding (repository, pr, head_sha, checks)
  if (!ctx.repository || typeof rec.repository !== "string" || rec.repository.trim().toLowerCase() !== ctx.repository.toLowerCase()) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_WRONG_SUBJECT",
      error: `Decision record repository '${String(rec.repository)}' does not match '${ctx.repository || "(missing)"}'`,
    };
  }

  const recordPr = typeof rec.pr === "number" && Number.isInteger(rec.pr) && rec.pr > 0 ? rec.pr : null;
  if (!ctx.prNumber || recordPr !== ctx.prNumber) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_WRONG_SUBJECT",
      error: `Decision record PR '${String(rec.pr)}' does not match PR #${ctx.prNumber || "(missing)"}`,
    };
  }

  if (
    !ctx.headSha ||
    !HEX_SHA_RE.test(ctx.headSha) ||
    typeof rec.head_sha !== "string" ||
    !HEX_SHA_RE.test(rec.head_sha) ||
    rec.head_sha.toLowerCase() !== ctx.headSha.toLowerCase()
  ) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_WRONG_SUBJECT",
      error: `Decision record head_sha '${String(rec.head_sha)}' does not match current PR head '${ctx.headSha || "(missing)"}'`,
    };
  }

  // Validate time window (strict RFC3339 with timezone, TTL <= 24h, now in [issued_at, expires_at))
  let issuedParsed;
  let expiresParsed;
  try {
    issuedParsed = parseStrictRfc3339(rec.issued_at, "issued_at");
    expiresParsed = parseStrictRfc3339(rec.expires_at, "expires_at");
  } catch (err) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_EXPIRED",
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (expiresParsed.epochMs <= issuedParsed.epochMs) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_EXPIRED",
      error: "Decision record expires_at must be strictly greater than issued_at",
    };
  }
  if (expiresParsed.epochMs - issuedParsed.epochMs > MAX_REVIEW_TTL_MS) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_EXPIRED",
      error: `Decision record lifetime exceeds maximum 24h TTL (${MAX_REVIEW_TTL_MS}ms)`,
    };
  }
  if (ctx.nowMs < issuedParsed.epochMs || ctx.nowMs >= expiresParsed.epochMs) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_EXPIRED",
      error: `Decision record is outside validity window [${rec.issued_at}, ${rec.expires_at})`,
    };
  }

  // Validate nonce, record-level revocation, and replay
  if (typeof rec.nonce !== "string" || rec.nonce.trim().length === 0 || rec.nonce !== rec.nonce.trim() || CONTROL_CHAR_RE.test(rec.nonce)) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_INVALID",
      error: "Decision record 'nonce' must be a non-empty trimmed single-line string",
    };
  }
  if (ctx.revokedNonces.has(rec.nonce)) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_REVOKED",
      error: `Decision record nonce '${rec.nonce}' is revoked`,
    };
  }
  if (ctx.usedNonces.has(rec.nonce)) {
    return {
      ok: false,
      code: "OWNER_SIGNATURE_REPLAYED",
      error: `Decision record nonce '${rec.nonce}' has already been consumed (replay rejected)`,
    };
  }

  // Non-self-approval enforcement when disallowed (via options or pinned roles.yml),
  // mapping canonical owner principal alias "ky-owner" to the configured owner login.
  if (ctx.nonSelfApproval && ctx.prAuthor) {
    const ownerLogin = ctx.trustRoot.rolesPolicy?.owner || DEFAULT_OWNER_GITHUB_LOGIN.toLowerCase();
    const resolveCanonicalIdentity = (id) => {
      const norm = id.trim().toLowerCase();
      return norm === "ky-owner" ? ownerLogin : norm;
    };
    const authorCanonical = resolveCanonicalIdentity(ctx.prAuthor);
    const reviewActorCanonical = candidate.reviewAuthor ? resolveCanonicalIdentity(candidate.reviewAuthor) : null;
    const signerCanonical = resolveCanonicalIdentity(sigResult.principal);
    const actorCanonical = ctx.actor ? resolveCanonicalIdentity(ctx.actor) : null;
    if (
      (reviewActorCanonical && reviewActorCanonical === authorCanonical) ||
      signerCanonical === authorCanonical ||
      (actorCanonical && actorCanonical === authorCanonical && candidate.form === "signed-artifact")
    ) {
      return {
        ok: false,
        code: "SELF_APPROVAL_DISALLOWED",
        error: `Self-approval is disallowed for PR author '${ctx.prAuthor}'`,
      };
    }
  }

  // Validate checks (applicable procedures, justified N/A, governance acks, protected skills)
  const checksResult = validateDecisionChecks(rec.checks, ctx.requiredChecks, {
    requireProtectedSkills: ctx.requireProtectedSkills,
  });
  if (!checksResult.ok) {
    return checksResult;
  }

  // Explicit signed "reject" blocks fail-closed even when validly signed
  if (rec.decision === "reject") {
    return {
      ok: false,
      code: "OWNER_DECISION_REJECTED",
      error: `Signed owner decision on ${ctx.headSha} is 'reject' (principal=${sigResult.principal}, key=${sigResult.keyFingerprint || "unknown"})`,
      principal: sigResult.principal,
      keyFingerprint: sigResult.keyFingerprint,
      evidenceForm: candidate.form,
      evidenceDigest: computedDigest,
      checks: rec.checks,
      protectedSkillsVerified: checksResult.protectedSkillsVerified,
    };
  }

  return {
    ok: true,
    principal: sigResult.principal,
    keyFingerprint: sigResult.keyFingerprint,
    evidenceForm: candidate.form,
    evidenceDigest: computedDigest,
    checks: rec.checks,
    protectedSkillsVerified: checksResult.protectedSkillsVerified,
    issuedMs: issuedParsed.epochMs,
    submittedMs: candidate.submittedMs ?? issuedParsed.epochMs,
  };
}

/**
 * Determine failure priority when multiple candidates fail and none succeed.
 * @param {string} code
 * @returns {number}
 */
function failureCodePriority(code) {
  switch (code) {
    case "VERIFIER_UNAVAILABLE":
      return 100;
    case "OWNER_DECISION_REJECTED":
      return 90;
    case "OWNER_SIGNATURE_REVOKED":
      return 80;
    case "OWNER_SIGNATURE_REPLAYED":
      return 70;
    case "OWNER_SIGNATURE_EXPIRED":
      return 60;
    case "SELF_APPROVAL_DISALLOWED":
      return 55;
    case "OWNER_APPROVER_UNAUTHORIZED":
      return 50;
    case "OWNER_CHECK_FAILED":
      return 45;
    case "OWNER_SIGNATURE_WRONG_SUBJECT":
      return 40;
    case "OWNER_SIGNATURE_INVALID":
      return 30;
    default:
      return 10;
  }
}

/**
 * Resolve optional string/Set policy lists from `options`.
 * @param {unknown} raw
 * @returns {Set<string>}
 */
function toStringSet(raw, lowercase = false) {
  const out = new Set();
  const items = raw instanceof Set ? [...raw] : Array.isArray(raw) ? raw : [];
  for (const item of items) {
    if (typeof item === "string" && item.trim()) {
      out.add(lowercase ? item.trim().toLowerCase() : item.trim());
    }
  }
  return out;
}

/**
 * Build final structured result with `checkRun`, `summaryMarkdown`, and `annotations` (`A11Y-1.10`).
 */
function finalizeOutcome({
  ok,
  status,
  code,
  verdict,
  conclusion,
  required,
  requiresReview,
  reason,
  remediation = null,
  mode,
  baseMode,
  repository = null,
  pr = null,
  headSha = null,
  reasons = [],
  requiredChecks = [],
  signerPrincipal = null,
  keyFingerprint = null,
  evidenceForm = null,
  evidenceDigest = null,
  checks = null,
  protectedSkillIds = null,
  automatedComplete = undefined,
}) {
  const mvStatus =
    status === "NOT_APPLICABLE"
      ? "na"
      : status === "VERIFIED"
        ? "verified"
        : "action_required";

  const summaryMode = mode === "ui:true" || mode === "ui:false" ? mode : "undeclared";
  const summaryInput = {
    mode: summaryMode,
    passed: ok,
    pr: repository || pr ? { repository, number: pr } : undefined,
    classificationError: mode === "undeclared" ? reason : undefined,
    completeness: {
      ...(typeof automatedComplete === "boolean" ? { automatedComplete } : {}),
      manualVerification: {
        status: mvStatus,
        code,
        reason,
      },
    },
    stageErrors: !ok && mode !== "undeclared" ? [{ stage: "manual-check", message: reason }] : [],
  };

  const summaryMarkdown = renderSummary(summaryInput);
  const annotations = formatAnnotations(summaryInput);
  const checkSummary = remediation ? `${reason}\n\nRemediation: ${remediation}` : reason;

  return {
    ok,
    passed: ok,
    required,
    requiresReview,
    status,
    code,
    verdict,
    conclusion,
    reason,
    remediation,
    mode,
    baseMode,
    repository,
    pr,
    headSha,
    reasons,
    requiredChecks,
    protectedSkillIds: Array.isArray(protectedSkillIds) ? protectedSkillIds : [],
    signerPrincipal,
    keyFingerprint,
    evidenceForm,
    evidenceDigest,
    checks,
    checkRun: {
      name: CHECK_RUN_NAME,
      head_sha: headSha,
      status: "completed",
      conclusion,
      output: {
        title: `${CHECK_RUN_NAME}: ${code}`,
        summary: checkSummary,
        text: summaryMarkdown,
      },
    },
    summaryMarkdown,
    annotations,
  };
}

/**
 * Evaluate §7 manual verification / `Spec ID: OSA` owner proof status for a PR.
 * Completely stateless per call (`A11Y-7.3`).
 *
 * @param {Record<string, unknown>} [options]
 */
export function evaluateManualCheck(options = {}) {
  if (!isPlainObject(options)) {
    throw new TypeError("evaluateManualCheck options must be a plain object");
  }
  assertNoForbiddenKeys(options, "options");

  const repository = typeof options.repository === "string" ? options.repository.trim() || null : null;
  const prNumber = normalizePositiveInt(options.pr);
  const pr = prNumber ?? (options.pr !== undefined && options.pr !== null ? options.pr : null);

  const cls = resolveClassificationState(options);
  const headSha =
    typeof options.headSha === "string" && options.headSha.trim()
      ? options.headSha.trim()
      : cls.headCommit;

  const uiSignal = resolveUiChangeSignal(options, cls);
  const governanceTriggered = cls.exemptChanged || cls.isUiDowngrade || cls.isConfigDeleted;
  const reasons = [...cls.reasons];
  if (uiSignal.uiChanged === true && !reasons.includes("ui-paths-changed")) {
    reasons.push("ui-paths-changed");
  }

  // Undeclared / deleted .a11y.yml always fails closed (A11Y-1.4, OD-3).
  if (cls.mode === "undeclared") {
    const deleteNote = cls.isConfigDeleted
      ? ".a11y.yml deleted relative to origin/<base_ref> and head configuration is undeclared"
      : cls.classificationErrors[0] || "Repository .a11y.yml is missing or schema-invalid (undeclared)";
    return finalizeOutcome({
      ok: false,
      status: "BLOCKED",
      code: "UNDECLARED_CONFIG",
      verdict: "fail",
      conclusion: "action_required",
      required: true,
      requiresReview: true,
      reason: deleteNote,
      remediation: "Restore or add a schema-valid .a11y.yml on PR head (ui:true or ui:false with rationale).",
      mode: cls.mode,
      baseMode: cls.baseMode,
      repository,
      pr,
      headSha,
      reasons,
      automatedComplete: options.automatedComplete,
    });
  }

  // Fail closed when UI-change / changed-files signal is omitted or invalid.
  if (!uiSignal.known && (!governanceTriggered || uiSignal.invalidInput)) {
    return finalizeOutcome({
      ok: false,
      status: "BLOCKED",
      code: "UI_CHANGE_STATUS_UNKNOWN",
      verdict: "fail",
      conclusion: "action_required",
      required: true,
      requiresReview: true,
      reason: uiSignal.error || "UI change status is unknown; failing closed.",
      remediation: "Supply repoDir, valid changedFiles, or explicit --ui-changed / uiChangeResult / uiChangeDetector.",
      mode: cls.mode,
      baseMode: cls.baseMode,
      repository,
      pr,
      headSha,
      reasons,
      automatedComplete: options.automatedComplete,
    });
  }

  const requiresReview = governanceTriggered || uiSignal.uiChanged === true;
  if (!requiresReview) {
    const naReason =
      cls.mode === "ui:false"
        ? "N/A: trusted .a11y.yml classifies repository as ui:false with no web-serving paths, waiver changes, or downgrades."
        : "N/A: PR touches only non-UI paths (uiChanged=false) with no waiver changes or UI downgrades.";
    return finalizeOutcome({
      ok: true,
      status: "NOT_APPLICABLE",
      code: "NOT_APPLICABLE",
      verdict: "na",
      conclusion: "success",
      required: false,
      requiresReview: false,
      reason: naReason,
      mode: cls.mode,
      baseMode: cls.baseMode,
      repository,
      pr,
      headSha,
      reasons,
      automatedComplete: options.automatedComplete,
    });
  }

  const requiredChecks = computeRequiredChecks({
    uiChanged: uiSignal.uiChanged,
    exemptChanged: cls.exemptChanged,
    isUiDowngrade: cls.isUiDowngrade,
    isConfigDeleted: cls.isConfigDeleted,
    customRequiredChecks: Array.isArray(options.requiredChecks) ? options.requiredChecks : undefined,
  });

  const repoWorkspaceDir =
    typeof options.repoDir === "string" && options.repoDir.trim() ? options.repoDir.trim() : null;
  const trustRoot = loadPinnedTrustRoot(options, repoWorkspaceDir);
  if (!trustRoot.ok) {
    return finalizeOutcome({
      ok: false,
      status: "UNVERIFIABLE_APPROVER",
      code: "UNVERIFIABLE_APPROVER",
      verdict: "blocked",
      conclusion: "action_required",
      required: true,
      requiresReview: true,
      reason: `UNVERIFIABLE_APPROVER: ${trustRoot.error}`,
      remediation:
        "PR-branch keys are untrusted; pin owner public keys in allowed_signers on KyPython/ai-governance main outside PR workspace and complete OSA B1.",
      mode: cls.mode,
      baseMode: cls.baseMode,
      repository,
      pr,
      headSha,
      reasons,
      requiredChecks,
      automatedComplete: options.automatedComplete,
    });
  }

  let nowMs;
  try {
    nowMs = resolveNowMs(options.now);
  } catch (err) {
    return finalizeOutcome({
      ok: false,
      status: "BLOCKED",
      code: "INVALID_EVALUATION_TIME",
      verdict: "fail",
      conclusion: "action_required",
      required: true,
      requiresReview: true,
      reason: err instanceof Error ? err.message : String(err),
      mode: cls.mode,
      baseMode: cls.baseMode,
      repository,
      pr,
      headSha,
      reasons,
      requiredChecks,
      automatedComplete: options.automatedComplete,
    });
  }

  const allowedApprovers = options.allowedApprovers !== undefined
    ? toStringSet(options.allowedApprovers, true)
    : trustRoot.rolesPolicy
      ? trustRoot.rolesPolicy.approvers
      : new Set([DEFAULT_OWNER_GITHUB_LOGIN.toLowerCase()]);

  const allowedPrincipals = options.allowedPrincipals !== undefined
    ? toStringSet(options.allowedPrincipals, false)
    : null;

  const nonSelfApproval =
    options.nonSelfApproval === true ||
    options.disallowSelfApproval === true ||
    Boolean(trustRoot.rolesPolicy?.nonSelfApproval);

  const principalOptRes = validateOptionalPrincipalField(options.signerPrincipal, "options.signerPrincipal");
  if (!principalOptRes.ok) {
    return finalizeOutcome({
      ok: false,
      status: "BLOCKED",
      code: "OWNER_SIGNATURE_INVALID",
      verdict: "fail",
      conclusion: "action_required",
      required: true,
      requiresReview: true,
      reason: `OWNER_SIGNATURE_INVALID: ${principalOptRes.error}`,
      mode: cls.mode,
      baseMode: cls.baseMode,
      repository,
      pr,
      headSha,
      reasons,
      requiredChecks,
      automatedComplete: options.automatedComplete,
    });
  }

  const ctx = {
    trustRoot,
    sshKeygenPath:
      typeof options.sshKeygenPath === "string" && options.sshKeygenPath.trim()
        ? options.sshKeygenPath.trim()
        : DEFAULT_SSH_KEYGEN_PATH,
    explicitPrincipal: principalOptRes.value,
    allowedPrincipals,
    repository,
    prNumber,
    headSha,
    nowMs,
    usedNonces: toStringSet(options.usedNonces, false),
    revokedNonces: toStringSet(options.revokedNonces, false),
    requiredChecks,
    requireProtectedSkills: options.requireProtectedSkills !== false,
    expectedEvidenceDigest: options.expectedEvidenceDigest ?? null,
    nonSelfApproval,
    prAuthor: typeof options.prAuthor === "string" && options.prAuthor.trim() ? options.prAuthor.trim() : null,
    actor: typeof options.actor === "string" && options.actor.trim() ? options.actor.trim() : null,
  };

  const candidates = [];
  const failures = [];

  // Form (a): PR reviews (ignore dismissed and pending; PR body / YAML checkboxes are never accepted)
  const rawReviews = Array.isArray(options.reviews) ? options.reviews : [];
  for (let idx = 0; idx < rawReviews.length; idx += 1) {
    const review = rawReviews[idx];
    if (!isPlainObject(review)) continue;
    assertNoForbiddenKeysDeep(review, `reviews[${idx}]`);

    const state = typeof review.state === "string" ? review.state.trim().toUpperCase() : "";
    if (review.dismissed === true || state === "DISMISSED" || state === "PENDING") {
      continue;
    }

    const reviewAuthor =
      typeof review.user?.login === "string"
        ? review.user.login.trim()
        : typeof review.author === "string"
          ? review.author.trim()
          : "";
    const commitId =
      typeof review.commit_id === "string"
        ? review.commit_id.trim()
        : typeof review.commitId === "string"
          ? review.commitId.trim()
          : "";

    const bundle = extractSignedTextBundle(typeof review.body === "string" ? review.body : "");
    if (!bundle.hasPayload) {
      continue;
    }
    if (bundle.malformed) {
      if (state === "APPROVED" && reviewAuthor && allowedApprovers.has(reviewAuthor.toLowerCase())) {
        failures.push({ code: "OWNER_SIGNATURE_INVALID", error: bundle.error || "Malformed signed review body" });
      }
      continue;
    }

    if (!reviewAuthor || !allowedApprovers.has(reviewAuthor.toLowerCase())) {
      failures.push({
        code: "OWNER_APPROVER_UNAUTHORIZED",
        error: `GitHub review author '${reviewAuthor || "(unknown)"}' is not an authorized §7 approver`,
      });
      continue;
    }

    if (!commitId || !headSha || commitId.toLowerCase() !== headSha.toLowerCase()) {
      failures.push({
        code: "OWNER_SIGNATURE_WRONG_SUBJECT",
        error: `GitHub review commit_id '${commitId || "(missing)"}' predates or mismatches current head_sha '${headSha || "(missing)"}'`,
      });
      continue;
    }

    const recDecision = isPlainObject(bundle.record) ? bundle.record.decision : null;
    if (state !== "APPROVED" && recDecision !== "reject") {
      continue;
    }

    let submittedMs = idx;
    if (typeof review.submitted_at === "string" && review.submitted_at.trim()) {
      try {
        submittedMs = parseStrictRfc3339(review.submitted_at.trim(), "submitted_at").epochMs;
      } catch {
        submittedMs = idx;
      }
    }

    candidates.push({
      form: "github-review",
      reviewAuthor,
      submittedMs,
      order: idx,
      ...bundle,
    });
  }

  // Form (b): out-of-band signed artifact
  const artifact = loadArtifactCandidate(options);
  if (artifact.present) {
    if (artifact.malformed) {
      failures.push({
        code: "OWNER_SIGNATURE_INVALID",
        error: artifact.error || "Malformed out-of-band signed artifact",
      });
    } else {
      candidates.push({
        form: "signed-artifact",
        reviewAuthor: null,
        submittedMs: Number.MAX_SAFE_INTEGER,
        order: rawReviews.length,
        ...artifact,
      });
    }
  }

  let latestApproval = null;
  for (const candidate of candidates) {
    const verdict = verifyCandidateEvidence(candidate, ctx);
    if (verdict.status === "HOLD" || verdict.code === "VERIFIER_UNAVAILABLE") {
      return finalizeOutcome({
        ok: false,
        status: "HOLD",
        code: "VERIFIER_UNAVAILABLE",
        verdict: "blocked",
        conclusion: "action_required",
        required: true,
        requiresReview: true,
        reason: verdict.error,
        remediation: "Ensure /usr/bin/ssh-keygen is present and executable; verifier outage fails closed as HOLD.",
        mode: cls.mode,
        baseMode: cls.baseMode,
        repository,
        pr,
        headSha,
        reasons,
        requiredChecks,
        automatedComplete: options.automatedComplete,
      });
    }
    if (!verdict.ok) {
      if (verdict.code === "OWNER_DECISION_REJECTED") {
        return finalizeOutcome({
          ok: false,
          status: "BLOCKED",
          code: "OWNER_DECISION_REJECTED",
          verdict: "fail",
          conclusion: "action_required",
          required: true,
          requiresReview: true,
          reason: verdict.error,
          remediation: "Address the owner's signed rejection findings and obtain a fresh signed approval on current head_sha.",
          mode: cls.mode,
          baseMode: cls.baseMode,
          repository,
          pr,
          headSha,
          reasons,
          requiredChecks,
          signerPrincipal: verdict.principal,
          keyFingerprint: verdict.keyFingerprint,
          evidenceForm: verdict.evidenceForm,
          evidenceDigest: verdict.evidenceDigest,
          checks: verdict.checks,
          protectedSkillIds: verdict.protectedSkillsVerified ? REQUIRED_PROTECTED_SKILL_IDS : [],
          automatedComplete: options.automatedComplete,
        });
      }
      failures.push(verdict);
      continue;
    }

    if (
      !latestApproval ||
      verdict.submittedMs > latestApproval.submittedMs ||
      (verdict.submittedMs === latestApproval.submittedMs && candidate.order >= latestApproval.order)
    ) {
      latestApproval = { ...verdict, order: candidate.order };
    }
  }

  if (latestApproval) {
    const fpNote = latestApproval.keyFingerprint ? ` (${latestApproval.keyFingerprint})` : "";
    const skillsNote = latestApproval.protectedSkillsVerified
      ? ` (protected skills: ${REQUIRED_PROTECTED_SKILL_IDS.join(", ")})`
      : "";
    return finalizeOutcome({
      ok: true,
      status: "VERIFIED",
      code: "VERIFIED",
      verdict: "pass",
      conclusion: "success",
      required: true,
      requiresReview: true,
      reason: `signature verified against the key pinned on main for principal '${latestApproval.principal}'${fpNote} via ${latestApproval.evidenceForm}${skillsNote}.`,
      mode: cls.mode,
      baseMode: cls.baseMode,
      repository,
      pr,
      headSha,
      reasons,
      requiredChecks,
      signerPrincipal: latestApproval.principal,
      keyFingerprint: latestApproval.keyFingerprint,
      evidenceForm: latestApproval.evidenceForm,
      evidenceDigest: latestApproval.evidenceDigest,
      checks: latestApproval.checks,
      protectedSkillIds: latestApproval.protectedSkillsVerified ? REQUIRED_PROTECTED_SKILL_IDS : [],
      automatedComplete: options.automatedComplete,
    });
  }

  if (failures.length > 0) {
    failures.sort((a, b) => failureCodePriority(b.code) - failureCodePriority(a.code));
    const topFailure = failures[0];
    return finalizeOutcome({
      ok: false,
      status: "BLOCKED",
      code: topFailure.code,
      verdict: "fail",
      conclusion: "action_required",
      required: true,
      requiresReview: true,
      reason: `${topFailure.code}: ${topFailure.error}`,
      remediation:
        "Submit a current @KyPython approving review or out-of-band artifact with a valid, non-expired, unrevoked, non-replayed OSA signature bound to this repository, PR, and head_sha.",
      mode: cls.mode,
      baseMode: cls.baseMode,
      repository,
      pr,
      headSha,
      reasons,
      requiredChecks,
      automatedComplete: options.automatedComplete,
    });
  }

  return finalizeOutcome({
    ok: false,
    status: "BLOCKED",
    code: "OWNER_SIGNATURE_MISSING",
    verdict: "fail",
    conclusion: "action_required",
    required: true,
    requiresReview: true,
    reason:
      `OWNER_SIGNATURE_MISSING: no current @KyPython approving review with canonical OSA signature or out-of-band signed artifact provided (required skills: ${REQUIRED_PROTECTED_SKILL_IDS.join(", ")}).`,
    remediation:
      "Submit a current @KyPython approving review carrying the canonical JSON decision record and SSHSIG armor (or an out-of-band signed artifact).",
    mode: cls.mode,
    baseMode: cls.baseMode,
    repository,
    pr,
    headSha,
    reasons,
    requiredChecks,
    automatedComplete: options.automatedComplete,
  });
}

/**
 * Format a single `$GITHUB_OUTPUT` entry with CSPRNG heredoc delimiters when multiline
 * or explicitly requested for untrusted fields (`classify.js` pattern).
 *
 * @param {string} key
 * @param {unknown} value
 * @param {boolean} [forceHeredoc=false]
 * @returns {string}
 */
function formatGithubOutputEntry(key, value, forceHeredoc = false) {
  const normalized = String(value ?? "").replace(/\r\n?/g, "\n");
  if (!forceHeredoc && !normalized.includes("\n")) {
    return `${key}=${normalized}`;
  }
  let delimiter;
  do {
    delimiter = `ghadelimiter_${crypto.randomBytes(16).toString("hex")}`;
  } while (normalized.includes(delimiter));
  return `${key}<<${delimiter}\n${normalized}\n${delimiter}`;
}

/**
 * Format `evaluateManualCheck` output fields safely for `$GITHUB_OUTPUT`.
 * @param {ReturnType<typeof evaluateManualCheck>} result
 * @returns {string}
 */
export function formatManualCheckGithubOutputs(result) {
  const entries = [
    formatGithubOutputEntry("ok", String(Boolean(result.ok))),
    formatGithubOutputEntry("passed", String(Boolean(result.passed))),
    formatGithubOutputEntry("required", String(Boolean(result.required))),
    formatGithubOutputEntry("requires_review", String(Boolean(result.requiresReview))),
    formatGithubOutputEntry("status", result.status ?? "BLOCKED"),
    formatGithubOutputEntry("code", result.code ?? "BLOCKED"),
    formatGithubOutputEntry("verdict", result.verdict ?? "fail"),
    formatGithubOutputEntry("conclusion", result.conclusion ?? "action_required"),
    formatGithubOutputEntry("reason", result.reason ?? "", Boolean(result.reason)),
    formatGithubOutputEntry("remediation", result.remediation ?? "", Boolean(result.remediation)),
    formatGithubOutputEntry("mode", result.mode ?? "undeclared"),
    formatGithubOutputEntry("base_mode", result.baseMode ?? "absent"),
    formatGithubOutputEntry("repository", result.repository ?? ""),
    formatGithubOutputEntry("pr", result.pr ?? ""),
    formatGithubOutputEntry("head_sha", result.headSha ?? ""),
    formatGithubOutputEntry("reasons", JSON.stringify(result.reasons ?? [])),
    formatGithubOutputEntry("required_checks", JSON.stringify(result.requiredChecks ?? [])),
    formatGithubOutputEntry("signer_principal", result.signerPrincipal ?? ""),
    formatGithubOutputEntry("key_fingerprint", result.keyFingerprint ?? ""),
    formatGithubOutputEntry("evidence_form", result.evidenceForm ?? ""),
    formatGithubOutputEntry("evidence_digest", result.evidenceDigest ?? ""),
    formatGithubOutputEntry("check_run_json", JSON.stringify(result.checkRun ?? {}), true),
    formatGithubOutputEntry("summary_markdown", result.summaryMarkdown ?? "", true),
  ];
  return `${entries.join("\n")}\n`;
}

/**
 * Safely append UTF-8 text to `$GITHUB_OUTPUT` or `$GITHUB_STEP_SUMMARY`,
 * refusing live and dangling symlinks via `lstatSync`, `O_NOFOLLOW`, and `fstatSync`.
 *
 * @param {string} targetPath
 * @param {string} payload
 * @param {string} label
 */
function writeSafeAppendFile(targetPath, payload, label) {
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
    throw new Error(`Invalid ${label} path`);
  }
  const resolved = path.resolve(targetPath);
  try {
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write ${label} through symlink '${targetPath}'`);
    }
    if (!stat.isFile()) {
      throw new Error(`Refusing to write ${label} to non-regular file '${targetPath}'`);
    }
  } catch (err) {
    if (err?.code !== "ENOENT") {
      throw err;
    }
  }

  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags, 0o600);
    const fstat = fs.fstatSync(fd);
    if (!fstat.isFile()) {
      throw new Error(`Refusing to write ${label} to non-regular file '${targetPath}'`);
    }
    const buf = Buffer.from(payload, "utf8");
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
  } catch (err) {
    if (err?.code === "ELOOP") {
      throw new Error(`Refusing to write ${label} through symlink '${targetPath}'`);
    }
    throw err;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

/**
 * Parse a strict boolean CLI option value (`"true"` or `"false"`).
 * @param {string} raw
 * @param {string} flag
 * @returns {boolean}
 */
function parseStrictBooleanArg(raw, flag) {
  const norm = String(raw).trim().toLowerCase();
  if (norm === "true") return true;
  if (norm === "false") return false;
  throw new Error(`Invalid boolean value '${raw}' for ${flag} (expected 'true' or 'false')`);
}

/**
 * Parse a JSON array of strings from CLI argument.
 * @param {string} raw
 * @param {string} flag
 * @returns {string[]}
 */
function parseStringArrayJsonArg(raw, flag) {
  const parsed = parseSafeJson(raw, flag);
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
    throw new Error(`${flag} must be a JSON array of strings`);
  }
  return parsed;
}

/**
 * Parse CLI arguments for `scripts/accessibility/manual-check.js`.
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  const opts = {
    evalOptions: {},
    githubOutput: process.env.GITHUB_OUTPUT || null,
    stepSummary: process.env.GITHUB_STEP_SUMMARY || null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      opts.help = true;
      continue;
    }
    if (flag === "--non-self-approval") {
      opts.evalOptions.nonSelfApproval = true;
      continue;
    }
    if (flag === "--require-protected-skills") {
      opts.evalOptions.requireProtectedSkills = true;
      continue;
    }

    const eqIdx = flag.indexOf("=");
    const flagName = eqIdx === -1 ? flag : flag.slice(0, eqIdx);
    const needValue = () => {
      if (eqIdx !== -1) {
        return flag.slice(eqIdx + 1);
      }
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option '${flagName}'`);
      }
      i += 1;
      return argv[i];
    };

    switch (flagName) {
      case "--repo-dir":
      case "--repo":
        opts.evalOptions.repoDir = path.resolve(needValue());
        break;
      case "--base-ref":
        opts.evalOptions.baseRef = needValue();
        break;
      case "--head-ref":
        opts.evalOptions.headRef = needValue();
        break;
      case "--repository":
        opts.evalOptions.repository = needValue();
        break;
      case "--pr": {
        const rawPr = needValue();
        const prNum = normalizePositiveInt(rawPr);
        if (!prNum) {
          throw new Error(`Invalid --pr '${rawPr}' (expected positive integer)`);
        }
        opts.evalOptions.pr = prNum;
        break;
      }
      case "--head-sha":
        opts.evalOptions.headSha = needValue();
        break;
      case "--pr-author":
        opts.evalOptions.prAuthor = needValue();
        break;
      case "--actor":
        opts.evalOptions.actor = needValue();
        break;
      case "--non-self-approval":
        opts.evalOptions.nonSelfApproval = parseStrictBooleanArg(needValue(), flagName);
        break;
      case "--require-protected-skills":
        opts.evalOptions.requireProtectedSkills = parseStrictBooleanArg(needValue(), flagName);
        break;
      case "--ui-changed":
        opts.evalOptions.uiChanged = parseStrictBooleanArg(needValue(), flagName);
        break;
      case "--changed-files-json":
        opts.evalOptions.changedFiles = parseStringArrayJsonArg(needValue(), flagName);
        break;
      case "--ui-paths-json":
        opts.evalOptions.uiPaths = parseStringArrayJsonArg(needValue(), flagName);
        break;
      case "--extra-globs-json":
        opts.evalOptions.extraGlobs = parseStringArrayJsonArg(needValue(), flagName);
        break;
      case "--urls-json":
        opts.evalOptions.urls = parseStringArrayJsonArg(needValue(), flagName);
        break;
      case "--mode":
        opts.evalOptions.mode = needValue();
        break;
      case "--base-mode":
        opts.evalOptions.baseMode = needValue();
        break;
      case "--gate-dir":
        opts.evalOptions.gateDir = path.resolve(needValue());
        break;
      case "--allowed-signers":
        opts.evalOptions.allowedSignersPath = path.resolve(needValue());
        break;
      case "--revoked-keys":
        opts.evalOptions.revokedKeysPath = path.resolve(needValue());
        break;
      case "--roles-path":
        opts.evalOptions.rolesPath = path.resolve(needValue());
        break;
      case "--delegations-path":
        opts.evalOptions.delegationsPath = path.resolve(needValue());
        break;
      case "--signer-principal":
        opts.evalOptions.signerPrincipal = needValue();
        break;
      case "--reviews-json": {
        const parsed = parseSafeJson(needValue(), "--reviews-json");
        if (!Array.isArray(parsed)) {
          throw new Error("--reviews-json must be a JSON array");
        }
        opts.evalOptions.reviews = parsed;
        break;
      }
      case "--reviews-file": {
        const res = readRegularFileSafe(needValue(), { label: "reviews file", rejectInsideRepo: false });
        if (!res.exists || res.error) {
          throw new Error(res.error || "Unable to read --reviews-file");
        }
        const parsed = parseSafeJson(res.content, "--reviews-file");
        if (!Array.isArray(parsed)) {
          throw new Error("--reviews-file must contain a JSON array");
        }
        opts.evalOptions.reviews = parsed;
        break;
      }
      case "--artifact-path":
        opts.evalOptions.artifactPath = path.resolve(needValue());
        break;
      case "--artifact-json":
        opts.evalOptions.artifact = needValue();
        break;
      case "--signature-path":
        opts.evalOptions.signaturePath = path.resolve(needValue());
        break;
      case "--now":
        opts.evalOptions.now = needValue();
        break;
      case "--required-checks-json":
        opts.evalOptions.requiredChecks = parseStringArrayJsonArg(needValue(), flagName);
        break;
      case "--used-nonces-json":
        opts.evalOptions.usedNonces = parseStringArrayJsonArg(needValue(), flagName);
        break;
      case "--revoked-nonces-json":
        opts.evalOptions.revokedNonces = parseStringArrayJsonArg(needValue(), flagName);
        break;
      case "--ssh-keygen-path":
        opts.evalOptions.sshKeygenPath = needValue();
        break;
      case "--github-output":
        opts.githubOutput = needValue();
        break;
      case "--step-summary":
        opts.stepSummary = needValue();
        break;
      default:
        throw new Error(`Unknown CLI option '${flag}'`);
    }
  }

  return opts;
}

/**
 * CLI entrypoint for `node scripts/accessibility/manual-check.js`.
 * @param {string[]} [argv]
 * @returns {number}
 */
export function runCli(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    process.stdout.write(
      "Usage: manual-check.js [--repo-dir <dir>] [--base-ref <ref>] [--head-ref <ref>] [--repository <owner/repo>] [--pr <n>] [--head-sha <sha>] [--mode <ui:true|ui:false|undeclared>] [--ui-changed <true|false>] [--gate-dir <dir>] [--allowed-signers <path>] [--revoked-keys <path>] [--reviews-json <json>] [--artifact-path <path>] [--github-output <path>] [--step-summary <path>]\n",
    );
    return 0;
  }

  const result = evaluateManualCheck(opts.evalOptions);

  if (opts.githubOutput) {
    writeSafeAppendFile(opts.githubOutput, formatManualCheckGithubOutputs(result), "GITHUB_OUTPUT");
  }
  if (opts.stepSummary) {
    writeSafeAppendFile(opts.stepSummary, result.summaryMarkdown, "GITHUB_STEP_SUMMARY");
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

  if (process.env.GITHUB_ACTIONS === "true" && Array.isArray(result.annotations)) {
    for (const annotation of result.annotations) {
      process.stdout.write(`${annotation}\n`);
    }
  }

  return result.ok ? 0 : 1;
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  try {
    process.exitCode = runCli();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${escapeWorkflowCommandValue(message)}\n`);
    process.exitCode = 1;
  }
}
