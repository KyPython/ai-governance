/**
 * Accessibility enforcement — §7 manual-check evaluator (Task 32).
 *
 * Evaluates `a11y-human-review` evidence for one PR head SHA without executing
 * PR code: classifies the base..head diff (via classify.js), applies the
 * Task 31 UI-change filter, and verifies Spec ID OSA owner proof
 * (canonical JSON decision record + SSHSIG in namespace
 * `ai-governance-a11y-review@v1`) for UI-changing, waiver-changing, and
 * UI-downgrade PRs. Fails closed as UNVERIFIABLE_APPROVER until OSA B1 key
 * enrollment (A11Y-7.5); no key is generated, stored, or enrolled here.
 *
 * Pure ESM, zero external dependencies (Node built-ins only). Signature
 * verification is native Ed25519 via node:crypto over the PROTOCOL.sshsig
 * message envelope; SSHSIG armor it cannot parse is rejected, never skipped.
 */

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { classifyConfigChange } from "./classify.js";
import { filterChangedFiles } from "./ui-change-filter.js";

export const HUMAN_REVIEW_NAMESPACE = "ai-governance-a11y-review@v1";
export const OWNER_LOGIN = "KyPython";
/**
 * Pinned key locations, read from the trusted base ref tip (never PR head).
 * These files do not exist on main yet (no OSA B1 enrollment), so every
 * proof evaluates UNVERIFIABLE_APPROVER until Ky enrolls them. Exact paths
 * are a Ky-confirmable choice recorded here.
 */
export const SIGNERS_PATH = ".a11y-allowed-signers";
export const REVOCATIONS_PATH = ".a11y-revocations";
/** Proof directory for evidence form (b), on the base ref (never PR head). */
export const PROOF_DIR = ".a11y-proof";

const SHA_HEX_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/i;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const NONCE_RE = /^[A-Za-z0-9_-]{8,128}$/;
const MAX_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

const REQUIRED_RECORD_FIELDS = Object.freeze([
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

/**
 * Canonical JSON: sorted top-level keys (byte order), compact separators,
 * UTF-8. Signers must produce byte-identical output; anything else fails.
 * @param {Record<string, unknown>} record
 * @returns {string}
 */
export function canonicalizeRecord(record) {
  const sorted = {};
  for (const key of Object.keys(record).sort()) sorted[key] = record[key];
  return JSON.stringify(sorted);
}

/**
 * Parse CLI `--key value` / `--key=value` args.
 * @param {string[]} argv
 * @returns {Record<string, string>}
 */
export function parseCliArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) throw new Error(`Unexpected positional argument: ${token}`);
    const eq = token.indexOf("=");
    if (eq !== -1) {
      const key = token.slice(2, eq);
      if (!key) throw new Error("Invalid empty CLI flag key");
      parsed[key] = token.slice(eq + 1);
    } else {
      const key = token.slice(2);
      if (!key) throw new Error("Invalid empty CLI flag key");
      if (i + 1 >= argv.length) throw new Error(`Missing value for --${key}`);
      parsed[key] = argv[i + 1];
      i += 1;
    }
  }
  return parsed;
}

/**
 * Run git in the evidence repo. Throws on failure (fail closed by caller).
 * Large outputs are allowed: a padded config must never become "absent".
 * @param {string} repoDir
 * @param {string[]} args
 * @returns {string}
 */
export function runEvidenceGit(repoDir, args) {
  return execFileSync("git", ["-C", repoDir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

/**
 * Raw-byte variant for artifacts whose digest must cover stored bytes exactly
 * (binary evidence must not pass through UTF-8 decoding or trimming).
 * @param {string} repoDir
 * @param {string[]} args
 * @returns {Buffer}
 */
export function runEvidenceGitRaw(repoDir, args) {
  return execFileSync("git", ["-C", repoDir, ...args], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** SSH string framing helpers (PROTOCOL.sshsig / RFC 4251 §5). */
function sshString(buf) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length);
  return Buffer.concat([len, buf]);
}

function readSshString(buf, offset) {
  if (offset + 4 > buf.length) throw new Error("SSH string overruns buffer");
  const len = buf.readUInt32BE(offset);
  const start = offset + 4;
  if (start + len > buf.length) throw new Error("SSH string overruns buffer");
  return { value: buf.subarray(start, start + len), next: start + len };
}

/**
 * Parse an SSHSIG armor block into its envelope fields.
 * @param {string} armor
 * @returns {{ publicKey: Buffer, namespace: string, hashAlg: string, signature: Buffer }}
 */
export function parseSshSignature(armor) {
  const lines = String(armor).split(/\r?\n/);
  const begin = lines.findIndex((l) => l.trim() === "-----BEGIN SSH SIGNATURE-----");
  const end = lines.findIndex((l) => l.trim() === "-----END SSH SIGNATURE-----");
  if (begin === -1 || end === -1 || end <= begin + 1) {
    throw new Error("SSHSIG armor block is missing or empty");
  }
  const b64 = lines
    .slice(begin + 1, end)
    .filter((l) => !l.includes(":") && l.trim() !== "")
    .join("");
  let blob;
  try {
    blob = Buffer.from(b64, "base64");
  } catch {
    throw new Error("SSHSIG armor is not valid base64");
  }
  if (blob.length === 0) throw new Error("SSHSIG armor decodes to empty");
  // Blob layout: raw byte[6] magic (no length prefix), then version + strings.
  if (blob.length < 10 || blob.subarray(0, 6).toString("utf8") !== "SSHSIG") {
    throw new Error("SSHSIG magic mismatch");
  }
  let off = 6;
  if (blob.readUInt32BE(off) !== 1) {
    throw new Error("SSHSIG version must be 1");
  }
  off += 4;
  let part = readSshString(blob, off);
  const publicKey = Buffer.from(part.value);
  off = part.next;
  part = readSshString(blob, off);
  const namespace = part.value.toString("utf8");
  off = part.next;
  part = readSshString(blob, off);
  off = part.next; // reserved, ignored
  part = readSshString(blob, off);
  const hashAlg = part.value.toString("utf8");
  off = part.next;
  part = readSshString(blob, off);
  // The signature field is a nested blob: string algorithm name +
  // string signature bytes (PROTOCOL.sshsig §3.2).
  const inner = part.value;
  const algPart = readSshString(inner, 0);
  if (algPart.value.toString("utf8") !== "ssh-ed25519") {
    throw new Error("SSHSIG signature algorithm is not ssh-ed25519");
  }
  const sigPart = readSshString(inner, algPart.next);
  if (sigPart.value.length !== 64 || sigPart.next !== inner.length) {
    throw new Error("SSHSIG signature bytes are malformed");
  }
  return {
    publicKey,
    namespace,
    hashAlg,
    signature: Buffer.from(sigPart.value),
  };
}

/**
 * Rebuild the exact bytes an SSHSIG signature covers (PROTOCOL.sshsig §3):
 * raw magic, then namespace / reserved / hash-algorithm strings and H(message).
 * Note: no version and no public key in the signed data (those live in the §2 blob only).
 * @param {string} namespace
 * @param {string} canonicalMessage already-canonicalized record JSON
 * @returns {Buffer}
 */
export function buildSshsigSignedMessage(namespace, canonicalMessage) {
  const digest = crypto.createHash("sha512").update(canonicalMessage, "utf8").digest();
  return Buffer.concat([
    Buffer.from("SSHSIG", "utf8"),
    sshString(Buffer.from(namespace, "utf8")),
    sshString(Buffer.alloc(0)),
    sshString(Buffer.from("sha512", "utf8")),
    sshString(digest),
  ]);
}

/**
 * Extract the raw 32-byte Ed25519 key from an OpenSSH public-key blob.
 * @param {Buffer} publicKey
 * @returns {Buffer}
 */
export function extractEd25519Raw(publicKey) {
  let off = 0;
  let part = readSshString(publicKey, off);
  if (part.value.toString("utf8") !== "ssh-ed25519") {
    throw new Error("allowed_signers key is not ssh-ed25519");
  }
  off = part.next;
  part = readSshString(publicKey, off);
  if (part.value.length !== 32 || part.next !== publicKey.length) {
    throw new Error("ssh-ed25519 public key blob is malformed");
  }
  return Buffer.from(part.value);
}

/** SPKI DER prefix for Ed25519 (RFC 8410) so node:crypto can import raw keys. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Verify one SSHSIG against one raw key. Returns false (never throws) when
 * the envelope, namespace, hash, or signature does not check out.
 * @param {string} armor
 * @param {Buffer} rawKey 32-byte Ed25519 public key
 * @param {string} canonicalMessage
 * @returns {boolean}
 */
export function verifySshsig(armor, rawKey, canonicalMessage) {
  try {
    if (!Buffer.isBuffer(rawKey) || rawKey.length !== 32) return false;
    const env = parseSshSignature(armor);
    if (env.namespace !== HUMAN_REVIEW_NAMESPACE) return false;
    if (env.hashAlg !== "sha512") return false;
    const presented = extractEd25519Raw(env.publicKey);
    if (!presented.equals(rawKey)) return false;
    const publicKey = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, rawKey]),
      format: "der",
      type: "spki",
    });
    const signed = buildSshsigSignedMessage(env.namespace, canonicalMessage);
    return crypto.verify(null, signed, publicKey, env.signature);
  } catch {
    return false;
  }
}

/**
 * Parse an allowed_signers file (public keys only). Requires the
 * `namespaces=` option pinning our namespace (OSA-2.2); keys without it are
 * not eligible and are reported, never used.
 * @param {string} text
 * @returns {{ eligible: { principals: string, rawKey: Buffer }[], ineligible: number }}
 */
export function parseAllowedSigners(text) {
  const eligible = [];
  let ineligible = 0;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) {
      ineligible += 1;
      continue;
    }
    const [principals, second, ...rest] = parts;
    let options = "";
    let keyType;
    let keyB64;
    if (second.includes("=")) {
      options = second;
      [keyType, keyB64] = rest;
    } else {
      [keyType, keyB64] = [second, ...rest];
    }
    if (keyType !== "ssh-ed25519" || !keyB64) {
      ineligible += 1;
      continue;
    }
    const nsMatch = options.match(/(?:^|,)namespaces="([^"]*)"/);
    const namespaces = nsMatch ? nsMatch[1].split(",") : [];
    if (!namespaces.includes(HUMAN_REVIEW_NAMESPACE)) {
      ineligible += 1;
      continue;
    }
    // OSA-3.2: the pinned file must contain an entry for the owner identity.
    // A namespaced key enrolled for any other principal is not eligible here.
    const ownerListed = String(principals)
      .split(",")
      .map((p) => p.trim().toLowerCase())
      .some((p) => p === "*" || p === OWNER_LOGIN.toLowerCase());
    if (!ownerListed) {
      ineligible += 1;
      continue;
    }
    let blob;
    try {
      blob = Buffer.from(keyB64, "base64");
      extractEd25519Raw(blob);
    } catch {
      ineligible += 1;
      continue;
    }
    const rawKey = extractEd25519Raw(blob);
    eligible.push({ principals, rawKey });
  }
  return { eligible, ineligible };
}

/**
 * Parse a revocation list (OSA-5.1): revoked keys as bare base64 or
 * `ssh-ed25519 <base64>`; revoked decision nonces as bare nonce tokens.
 * Unknown lines are ignored (never fail closed here; an unparseable entry
 * cannot match, and key parsing already fails closed elsewhere).
 * @param {string} text
 * @returns {{ keys: Set<string>, nonces: Set<string> }}
 */
export function parseRevocations(text) {
  const keys = new Set();
  const nonces = new Set();
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const candidate = extractKeyBody(line.split(/\s+/));
    if (candidate !== null) {
      keys.add(candidate);
      continue;
    }
    if (NONCE_RE.test(line)) nonces.add(line);
  }
  return { keys, nonces };
}

/**
 * Extract the single fenced record + armor from a review body. Zero or
 * multiple candidates of either kind is ambiguous and rejected.
 * @param {string} body
 * @returns {{ recordText: string, armor: string }}
 */
export function extractProofBlocks(body) {
  const text = String(body);
  const records = [...text.matchAll(/```a11y-decision\s*\r?\n([\s\S]*?)```/g)].map((m) => m[1]);
  const armors = [...text.matchAll(/```sshsig\s*\r?\n([\s\S]*?)```/g)].map((m) => m[1]);
  if (records.length === 0 && armors.length === 0) {
    throw new Error("no proof blocks in review body");
  }
  if (records.length !== 1 || armors.length !== 1) {
    throw new Error(
      `review body must carry exactly one a11y-decision block and one sshsig block (found ${records.length}/${armors.length})`,
    );
  }
  return { recordText: records[0].trim(), armor: armors[0].trim() };
}

/**
 * Validate a parsed decision record against the current evaluation context.
 * @param {unknown} record
 * @param {{ repository: string, pr: number, headSha: string, nowMs: number }} ctx
 * @returns {{ ok: boolean, reason?: string, canonical?: string }}
 */
export function validateRecord(record, ctx) {
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    return { ok: false, reason: "decision record is not a JSON object" };
  }
  for (const field of REQUIRED_RECORD_FIELDS) {
    if (!Object.hasOwn(record, field)) return { ok: false, reason: `record misses ${field}` };
  }
  const r = /** @type {Record<string, unknown>} */ (record);
  if (r.purpose !== "a11y-human-review") return { ok: false, reason: "wrong purpose" };
  if (r.repository !== ctx.repository) return { ok: false, reason: "record repository mismatch" };
  if (r.pr !== ctx.pr) return { ok: false, reason: "record pr mismatch" };
  if (r.head_sha !== ctx.headSha) return { ok: false, reason: "record head_sha mismatch" };
  if (r.decision !== "approve") return { ok: false, reason: "decision is not approve" };
  if (!Array.isArray(r.checks) || r.checks.some((c) => typeof c !== "string")) {
    return { ok: false, reason: "checks must be string list" };
  }
  const issued = Date.parse(/** @type {string} */ (r.issued_at));
  const expires = Date.parse(/** @type {string} */ (r.expires_at));
  if (!Number.isFinite(issued) || !Number.isFinite(expires)) {
    return { ok: false, reason: "issued_at/expires_at are not timestamps" };
  }
  if (expires <= issued) return { ok: false, reason: "expires_at not after issued_at" };
  if (expires - issued > MAX_LIFETIME_MS) return { ok: false, reason: "lifetime exceeds 7 days" };
  if (issued > ctx.nowMs + CLOCK_SKEW_MS) return { ok: false, reason: "issued_at is in the future" };
  if (expires <= ctx.nowMs) return { ok: false, reason: "record expired" };
  if (typeof r.nonce !== "string" || !NONCE_RE.test(r.nonce)) {
    return { ok: false, reason: "nonce malformed" };
  }
  return { ok: true, canonical: canonicalizeRecord(r) };
}

/**
 * Read a file at a git ref. Absent/non-blob paths return present:false;
 * any command failure throws (fail closed — a failed read must never
 * masquerade as an absent file). Symlinks are not followed.
 * @param {string} repoDir
 * @param {string} sha 40/64-hex commit
 * @param {string} rel repo-relative path (no leading slash, no ..)
 * @returns {{ present: boolean, text: string|null }}
 */
export function readFileAtRef(repoDir, sha, rel) {
  if (rel.startsWith("/") || rel.split("/").includes("..")) {
    throw new Error(`refusing unsafe path '${rel}'`);
  }
  const listing = runEvidenceGit(repoDir, ["ls-tree", sha, "--", rel]);
  const match = listing.match(/^(\d{6}) blob /m);
  if (!match || (match[1] !== "100644" && match[1] !== "100755")) {
    return { present: false, text: null };
  }
  const text = runEvidenceGit(repoDir, ["show", `${sha}:${rel}`]);
  return { present: true, text };
}

/**
 * Byte-exact variant of readFileAtRef for digest-covered artifacts.
 * @param {string} repoDir
 * @param {string} sha 40/64-hex commit
 * @param {string} rel repo-relative path (no leading slash, no ..)
 * @returns {{ present: boolean, bytes: Buffer|null }}
 */
export function readFileBytesAtRef(repoDir, sha, rel) {
  if (rel.startsWith("/") || rel.split("/").includes("..")) {
    throw new Error(`refusing unsafe path '${rel}'`);
  }
  const listing = runEvidenceGit(repoDir, ["ls-tree", sha, "--", rel]);
  const match = listing.match(/^(\d{6}) blob /m);
  if (!match || (match[1] !== "100644" && match[1] !== "100755")) {
    return { present: false, bytes: null };
  }
  const bytes = runEvidenceGitRaw(repoDir, ["show", `${sha}:${rel}`]);
  return { present: true, bytes };
}

/**
 * Verify a canonical record against enrolled, non-revoked keys.
 * @param {string} armor
 * @param {string} canonical
 * @param {{ principals: string, rawKey: Buffer }[]} eligible
 * @param {Set<string>} revoked revoked base64 key bodies
 * @param {Map<string, string>} keyBodyByRaw base64 body per key (for revocation check)
 * @returns {{ verified: boolean, principals: string|null }}
 */
export function verifyAgainstKeys(armor, canonical, eligible, revoked, keyBodyByRaw) {
  for (const { principals, rawKey } of eligible) {
    const body = keyBodyByRaw.get(rawKey.toString("base64"));
    if (body && revoked.has(body)) continue;
    if (verifySshsig(armor, rawKey, canonical)) return { verified: true, principals };
  }
  return { verified: false, principals: null };
}

/**
 * Find the key body in a split line: the part after a key-type token, or the
 * lone part. Never mistakes a trailing comment for the key.
 * @param {string[]} parts
 * @returns {string|null}
 */
export function extractKeyBody(parts) {
  if (parts.length === 1) return /^[A-Za-z0-9+/]{40,}={0,2}$/.test(parts[0]) ? parts[0] : null;
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (/^[A-Za-z][A-Za-z0-9.+_-]*$/.test(parts[i]) && !parts[i].includes("=")) {
      const candidate = parts[i + 1];
      if (/^[A-Za-z0-9+/]{40,}={0,2}$/.test(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Map raw-key base64 back to its allowed_signers body for revocation checks.
 * @param {string} signersText
 * @returns {Map<string, string>}
 */
export function buildKeyBodyMap(signersText) {
  const map = new Map();
  for (const rawLine of String(signersText).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const b64 = extractKeyBody(line.split(/\s+/));
    if (b64 === null) continue;
    try {
      const raw = extractEd25519Raw(Buffer.from(b64, "base64"));
      map.set(raw.toString("base64"), b64);
    } catch {
      /* ineligible key; parseAllowedSigners already excluded it */
    }
  }
  return map;
}

/**
 * Evaluate evidence form (a): current KyPython APPROVED review at head_sha.
 * @param {object} opts
 * @returns {{ ok: boolean, reason: string, detail?: string }}
 */
export function evaluateFormA(opts) {
  const { reviews, ctx, signersText, revocationsText } = opts;
  if (!Array.isArray(reviews)) return { ok: false, reason: "reviews payload is not a list" };
  const mine = reviews
    .filter(
      (r) =>
        r &&
        r.user &&
        r.user.login === OWNER_LOGIN &&
        r.state === "APPROVED" &&
        r.commit_id === ctx.headSha,
    )
    .sort((a, b) => Date.parse(b.submitted_at) - Date.parse(a.submitted_at));
  if (mine.length === 0) return { ok: false, reason: "no current KyPython approval at head_sha" };
  const review = mine[0];
  if (signersText === null) return { ok: false, reason: "UNVERIFIABLE_APPROVER" };
  let blocks;
  try {
    blocks = extractProofBlocks(review.body || "");
  } catch (err) {
    if (/^no proof blocks/.test(err.message)) {
      return { ok: false, reason: "approval carries no owner proof" };
    }
    return { ok: false, reason: `proof blocks unreadable: ${err.message}` };
  }
  let record;
  try {
    record = JSON.parse(blocks.recordText);
  } catch {
    return { ok: false, reason: "decision record is not JSON" };
  }
  const checked = validateRecord(record, ctx);
  if (!checked.ok) return { ok: false, reason: checked.reason };
  const { eligible } = parseAllowedSigners(signersText);
  if (eligible.length === 0) return { ok: false, reason: "UNVERIFIABLE_APPROVER" };
  const { keys: revokedKeys, nonces: revokedNonces } = parseRevocations(revocationsText ?? "");
  if (revokedNonces.has(record.nonce)) return { ok: false, reason: "decision nonce revoked" };
  const keyBodyByRaw = buildKeyBodyMap(signersText);
  const hit = verifyAgainstKeys(blocks.armor, checked.canonical, eligible, revokedKeys, keyBodyByRaw);
  if (!hit.verified) return { ok: false, reason: "OWNER_SIGNATURE_INVALID" };
  return { ok: true, reason: "verified KyPython approval", detail: hit.principals };
}

/**
 * Evaluate evidence form (b): signed record + signature + evidence artifact
 * committed on the BASE ref under `.a11y-proof/<pr>/<head_sha>/` (never on PR
 * head, so head_sha cannot mutate). The record's `evidence_digest` must equal
 * the sha256 of `evidence.bin`.
 * @param {object} opts
 * @returns {{ ok: boolean, reason: string }}
 */
export function evaluateFormB(opts) {
  const { repoDir, baseSha, ctx, signersText, revocationsText } = opts;
  const dir = `${PROOF_DIR}/${ctx.pr}/${ctx.headSha}`;
  let recordFile;
  let sigFile;
  let evidenceFile;
  try {
    recordFile = readFileAtRef(repoDir, baseSha, `${dir}/record.json`);
    sigFile = readFileAtRef(repoDir, baseSha, `${dir}/record.sig`);
    evidenceFile = readFileBytesAtRef(repoDir, baseSha, `${dir}/evidence.bin`);
  } catch {
    return { ok: false, reason: "EVIDENCE_FETCH_FAILED" };
  }
  if (!recordFile.present || !sigFile.present || !evidenceFile.present) {
    return { ok: false, reason: "no base-ref proof artifact" };
  }
  if (signersText === null) return { ok: false, reason: "UNVERIFIABLE_APPROVER" };
  let record;
  try {
    record = JSON.parse(recordFile.text);
  } catch {
    return { ok: false, reason: "proof record is not JSON" };
  }
  const withDigest = /** @type {Record<string, unknown>} */ ({
    ...record,
  });
  const checked = validateRecord(withDigest, ctx);
  if (!checked.ok) return { ok: false, reason: checked.reason };
  const evidenceDigest = crypto.createHash("sha256").update(evidenceFile.bytes).digest("hex");
  if (record.evidence_digest !== evidenceDigest) {
    return { ok: false, reason: "evidence digest mismatch" };
  }
  const canonical = canonicalizeRecord({ ...withDigest, evidence_digest: record.evidence_digest });
  const { eligible } = parseAllowedSigners(signersText);
  if (eligible.length === 0) return { ok: false, reason: "UNVERIFIABLE_APPROVER" };
  const { keys: revokedKeys, nonces: revokedNonces } = parseRevocations(revocationsText ?? "");
  if (revokedNonces.has(record.nonce)) return { ok: false, reason: "decision nonce revoked" };
  const keyBodyByRaw = buildKeyBodyMap(signersText);
  const hit = verifyAgainstKeys(sigFile.text.trim(), canonical, eligible, revokedKeys, keyBodyByRaw);
  if (!hit.verified) return { ok: false, reason: "OWNER_SIGNATURE_INVALID" };
  return { ok: true, reason: "verified out-of-band artifact" };
}

/**
 * Combine form (a)/(b) failures into one blocking verdict. Absent evidence on
 * both sides is OWNER_APPROVAL_ABSENT; missing keys anywhere is
 * UNVERIFIABLE_APPROVER; otherwise the side that got furthest decides.
 * @param {{ ok: boolean, reason: string }} formA
 * @param {{ ok: boolean, reason: string }} formB
 * @param {string} absentDetail
 * @param {(reason: string, detail?: string) => object} block
 * @returns {object}
 */
const ABSENT_EQUIVALENT_REASONS = new Set([
  "no current KyPython approval at head_sha",
  "approval carries no owner proof",
]);

export function combineFormFailures(formA, formB, absentDetail, block) {
  if (ABSENT_EQUIVALENT_REASONS.has(formA.reason) &&
      formB.reason === "no base-ref proof artifact") {
    return block("OWNER_APPROVAL_ABSENT", absentDetail);
  }
  if (formA.reason === "UNVERIFIABLE_APPROVER" || formB.reason === "UNVERIFIABLE_APPROVER") {
    return block("UNVERIFIABLE_APPROVER", `form (a): ${formA.reason}; form (b): ${formB.reason}`);
  }
  const reason = !ABSENT_EQUIVALENT_REASONS.has(formA.reason)
    ? formA.reason
    : formB.reason;
  return block(reason, `form (a): ${formA.reason}; form (b): ${formB.reason}`);
}

/**
 * Escape a value for a GitHub Actions multiline output heredoc.
 * @param {string} name
 * @param {string} value
 * @returns {string}
 */
export function formatMultilineOutput(name, value) {
  const delimiter = `EOF_${crypto.createHash("sha256").update(name).digest("hex").slice(0, 16)}`;
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
}

/**
 * Full §7 evaluation. Never throws for evaluation outcomes (fail closed with
 * a blocking verdict); throws only for unusable inputs/environment.
 * @param {object} args parsed CLI args
 * @param {number} [nowMs]
 * @returns {{ ok: boolean, conclusion: string, headSha: string, checkRun: object, summary: string, reason: string }}
 */
export function evaluate(args, nowMs = Date.now()) {
  for (const key of [
    "repo-dir",
    "base-ref",
    "head-ref",
    "repository",
    "pr",
    "head-sha",
    "pr-author",
    "actor",
    "reviews-file",
    "github-output",
    "step-summary",
  ]) {
    if (args[key] === undefined || args[key] === "") throw new Error(`missing --${key}`);
  }
  const headSha = args["head-sha"];
  if (!SHA_HEX_RE.test(headSha)) throw new Error("head-sha is not a hex commit SHA");
  if (!REPO_RE.test(args.repository)) throw new Error("repository must be owner/name");
  const pr = Number(args.pr);
  if (!Number.isInteger(pr) || pr <= 0) throw new Error("pr must be a positive integer");
  const repoDir = args["repo-dir"];
  const baseRef = (() => {
    const raw = String(args["base-ref"]).replace(/^origin\//, "");
    if (!/^[A-Za-z0-9_][A-Za-z0-9._/-]*$/.test(raw) || raw.includes("..")) {
      throw new Error(`unsafe base-ref '${args["base-ref"]}'`);
    }
    return `refs/remotes/origin/${raw}`;
  })();

  const ctx = { repository: args.repository, pr, headSha, nowMs };
  const block = (reason, detail) => ({
    ok: false,
    conclusion: "action_required",
    headSha,
    reason,
    checkRun: {
      output: {
        title: "a11y-human-review: BLOCKED",
        summary: `No verified owner proof for ${args.repository}#${pr} @ ${headSha}: ${reason}.`,
        text: detail ?? "",
      },
    },
    summary: `## a11y-human-review\n\n- Verdict: **BLOCKED** (${reason})\n- head: \`${headSha}\`\n`,
  });
  const pass = (title, summaryLine, detail) => ({
    ok: true,
    conclusion: "success",
    headSha,
    reason: "verified",
    checkRun: {
      output: { title, summary: summaryLine, text: detail ?? "" },
    },
    summary: `## a11y-human-review\n\n- Verdict: **SUCCESS**\n- ${summaryLine}\n- head: \`${headSha}\`\n`,
  });

  let fetchedHead;
  try {
    fetchedHead = runEvidenceGit(repoDir, ["rev-parse", "--verify", "refs/remotes/pr/head^{commit}"]);
  } catch {
    return block("EVIDENCE_FETCH_FAILED", "pr head ref is absent; reevaluation will retry");
  }
  if (fetchedHead.toLowerCase() !== headSha.toLowerCase()) {
    return block("HEAD_MOVED", "pr head moved during evaluation; reevaluation will retry");
  }
  let baseSha;
  try {
    baseSha = runEvidenceGit(repoDir, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
  } catch {
    return block("EVIDENCE_FETCH_FAILED", "base ref is absent; reevaluation will retry");
  }
  // PR-introduced files come from the merge-base, so base-only landings can
  // never turn a docs-only PR UI-changing (A11Y-7.4). Config comparisons
  // still read the base tip. Filenames travel NUL-delimited and untrimmed so
  // quoted/odd names cannot slip past the filter.
  let changedFiles;
  let mergeBase;
  try {
    mergeBase = runEvidenceGit(repoDir, ["merge-base", baseSha, headSha]);
    const raw = runEvidenceGitRaw(repoDir, [
      "diff",
      "--no-renames",
      "--name-only",
      "-z",
      mergeBase,
      headSha,
    ]);
    changedFiles = raw
      .toString("utf8")
      .split("\0")
      .filter((l) => l !== "");
  } catch {
    return block("EVIDENCE_FETCH_FAILED", "diff enumeration failed; reevaluation will retry");
  }
  // Config and key reads fail closed as blocking verdicts (never as
  // "absent", and never as a silent empty revocation list).
  let baseA11y;
  let headA11y;
  let signersText;
  let revocationsText;
  try {
    baseA11y = readFileAtRef(repoDir, baseSha, ".a11y.yml").text;
    headA11y = readFileAtRef(repoDir, headSha, ".a11y.yml").text;
    const signersFile = readFileAtRef(repoDir, baseSha, SIGNERS_PATH);
    const revocationsFile = readFileAtRef(repoDir, baseSha, REVOCATIONS_PATH);
    signersText = signersFile.present ? signersFile.text : null;
    revocationsText = revocationsFile.present ? revocationsFile.text : "";
  } catch {
    return block("EVIDENCE_FETCH_FAILED", "config or key read failed; reevaluation will retry");
  }
  const classification = classifyConfigChange({
    baseConfigRaw: baseA11y,
    headConfigRaw: headA11y,
    changedFiles,
  });

  const usableKey = signersText !== null && parseAllowedSigners(signersText).eligible.length > 0;
  if (classification.requiresOwnerProof) {
    const trigger = classification.reasons.includes("ui-downgrade")
      ? "ui-downgrade"
      : "waiver-change";
    if (!usableKey) {
      return block("UNVERIFIABLE_APPROVER", "no usable owner key pinned on base; fails closed until OSA B1");
    }
    let reviews;
    try {
      reviews = JSON.parse(fs.readFileSync(args["reviews-file"], "utf8"));
    } catch {
      return block("EVIDENCE_FETCH_FAILED", "reviews payload unreadable; reevaluation will retry");
    }
    const shared = { reviews, ctx, signersText, revocationsText };
    const formA = evaluateFormA(shared);
    if (formA.ok) {
      return pass(
        "a11y-human-review: VERIFIED",
        `Owner proof verified (${formA.reason}) for ${trigger}.`,
        `principals: ${formA.detail ?? "n/a"}`,
      );
    }
    const formB = evaluateFormB({ repoDir, baseSha, ...shared });
    if (formB.ok) {
      return pass(
        "a11y-human-review: VERIFIED",
        `Owner proof verified (${formB.reason}) for ${trigger}.`,
      );
    }
    return combineFormFailures(formA, formB, `no owner proof for ${trigger}`, block);
  }

  const { matched } = filterChangedFiles(changedFiles, {});
  if (matched.length === 0) {
    const why =
      classification.mode === "ui:false"
        ? "ui:false with zero front-end filter matches"
        : "non-UI-only diff";
    return pass("a11y-human-review: N/A", `N/A — ${why}; no waiver change or downgrade.`);
  }
  let reviews;
  try {
    reviews = JSON.parse(fs.readFileSync(args["reviews-file"], "utf8"));
  } catch {
    return block("EVIDENCE_FETCH_FAILED", "reviews payload unreadable; reevaluation will retry");
  }
  if (!usableKey) {
    return block("UNVERIFIABLE_APPROVER", "no usable owner key pinned on base; fails closed until OSA B1");
  }
  const shared = { reviews, ctx, signersText, revocationsText };
  const formA = evaluateFormA(shared);
  if (formA.ok) {
    return pass(
      "a11y-human-review: VERIFIED",
      `Owner proof verified (${formA.reason}) for UI-changing diff.`,
      `principals: ${formA.detail ?? "n/a"}`,
    );
  }
  const formB = evaluateFormB({ repoDir, baseSha, ...shared });
  if (formB.ok) {
    return pass(
      "a11y-human-review: VERIFIED",
      `Owner proof verified (${formB.reason}) for UI-changing diff.`,
    );
  }
  return combineFormFailures(formA, formB, "UI-changing diff without owner proof", block);
}

/**
 * CLI entry: evaluates, writes $GITHUB_OUTPUT + step summary, exits 0 on any
 * verdict (success or blocking) and 2 only when evaluation itself is unusable.
 * @param {string[]} argv
 * @param {number} [nowMs]
 * @returns {number}
 */
export function runCli(argv = process.argv.slice(2), nowMs = Date.now()) {
  let args;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`manual-check: ${err.message}\n`);
    return 2;
  }
  let result;
  try {
    result = evaluate(args, nowMs);
  } catch (err) {
    process.stderr.write(`manual-check: unusable inputs: ${err.message}\n`);
    return 2;
  }
  const out = [
    `ok=${result.ok}`,
    `conclusion=${result.conclusion}`,
    `head_sha=${result.headSha}`,
    formatMultilineOutput("check_run_json", JSON.stringify(result.checkRun)),
  ].join("\n");
  fs.appendFileSync(args["github-output"], out, "utf8");
  fs.appendFileSync(args["step-summary"], `${result.summary}\n`, "utf8");
  return 0;
}

const invokedAsCli =
  typeof process !== "undefined" &&
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsCli) {
  process.exitCode = runCli();
}
