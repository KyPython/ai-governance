// Manual-check evaluator tests (Task 33, A11Y-3.3/A11Y-4.1/A11Y-7.2-A11Y-7.5).
// Covers the nine spec cases plus filter, canonicalization, signers parsing,
// and fail-closed behavior. Signing uses real `ssh-keygen -Y sign` against
// throwaway keys generated in a temp directory (OSA-6.4): test keys are
// labeled, never enrolled, and round-tripped through actual SSHSIG armor so a
// naive always-accept verifier cannot pass.
//
// Requires git + ssh-keygen on PATH (skipped otherwise).

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { filterChangedFiles } from "../../scripts/accessibility/ui-change-filter.js";
import {
  HUMAN_REVIEW_NAMESPACE,
  OWNER_LOGIN,
  canonicalizeRecord,
  evaluate,
  extractProofBlocks,
  parseAllowedSigners,
  parseRevocations,
  parseSshSignature,
  runCli,
  validateRecord,
  verifySshsig,
} from "../../scripts/accessibility/manual-check.js";

const HAVE_TOOLS = ["git", "ssh-keygen"].every(
  (t) => spawnSync("sh", ["-c", `command -v ${t}`], { stdio: "ignore" }).status === 0,
);

const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: os.devnull,
  GIT_CONFIG_SYSTEM: os.devnull,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t.t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t.t",
};

function sh(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: GIT_ENV }).trim();
}

/**
 * Runtime-generated OpenSSH ed25519 public-key body (no key material committed).
 * @returns {string}
 */
function makeKeyBody() {
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const framed = (/** @type {Buffer} */ b) =>
    Buffer.concat([Buffer.from([0, 0, 0, b.length]), b]);
  return Buffer.concat([framed(Buffer.from("ssh-ed25519")), framed(raw)]).toString("base64");
}

/** Generate a throwaway ed25519 keypair (OSA-6.4); returns { privatePath, publicOpenSsh }. */
function makeThrowawayKey(dir, name) {
  const privatePath = path.join(dir, name);
  execFileSync("ssh-keygen", ["-t", "ed25519", "-f", privatePath, "-N", "", "-C", "a11y-test-key"], {
    stdio: "ignore",
  });
  const publicOpenSsh = fs.readFileSync(`${privatePath}.pub`, "utf8").trim();
  return { privatePath, publicOpenSsh };
}

/** Sign bytes with ssh-keygen in the human-review namespace; returns armor text. */
function sshSign(privatePath, filePath, namespace = HUMAN_REVIEW_NAMESPACE) {
  execFileSync("ssh-keygen", ["-Y", "sign", "-f", privatePath, "-n", namespace, filePath], {
    stdio: "ignore",
  });
  return fs.readFileSync(`${filePath}.sig`, "utf8");
}

/** allowed_signers line for a test key, restricted to our namespace. */
function signersLine(publicOpenSsh, principals = "KyPython") {
  const [keyType, keyB64] = publicOpenSsh.split(/\s+/);
  return `${principals} namespaces="${HUMAN_REVIEW_NAMESPACE}" ${keyType} ${keyB64} a11y-test-key`;
}

/** Build a minimal decision record; overrides replace fields. */
function makeRecord(ctx, overrides = {}) {
  return {
    purpose: "a11y-human-review",
    repository: ctx.repository,
    pr: ctx.pr,
    head_sha: ctx.headSha,
    decision: "approve",
    checks: ["ai-governance / policy", "ai-governance / security"],
    issued_at: new Date(ctx.nowMs - 60_000).toISOString(),
    expires_at: new Date(ctx.nowMs + 3_600_000).toISOString(),
    nonce: "test-nonce-001",
    ...overrides,
  };
}

/** Review body carrying exactly one record + armor block. */
function reviewBodyWithProof(record, armor) {
  return [
    "Owner approval for the accessibility check.",
    "",
    "```a11y-decision",
    JSON.stringify(record, null, 2),
    "```",
    "",
    "```sshsig",
    armor.trim(),
    "```",
  ].join("\n");
}

const A11Y_UI_FALSE = ["ui: false", 'rationale: "docs-only fixture"'].join("\n") + "\n";
const A11Y_UI_TRUE = ["ui: true", "build: make site", 'preview: "npm start"', "urls:", "  - http://localhost:3000/"].join("\n") + "\n";

/**
 * Populate dir as an evidence repo: base commit (a11y config + baseFiles),
 * head commit (headFiles on top), refs refs/remotes/origin/main and
 * refs/remotes/pr/head. Caller owns dir lifecycle. Returns { baseSha, headSha }.
 */
function makeEvidenceRepo(dir, { baseA11y = A11Y_UI_FALSE, headA11y = null, baseFiles = {}, headFiles = {} } = {}) {
  sh(dir, "init", "-q");
  const put = (files) => {
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
  };
  put({ ".a11y.yml": baseA11y, ...baseFiles });
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", "base");
  const baseSha = sh(dir, "rev-parse", "HEAD");
  put({ ".a11y.yml": headA11y ?? baseA11y, ...headFiles });
  sh(dir, "add", "-A");
  const status = execFileSync("git", ["-C", dir, "status", "--porcelain"], {
    encoding: "utf8",
    env: GIT_ENV,
  }).trim();
  if (status !== "") sh(dir, "commit", "-qm", "head");
  const headSha = sh(dir, "rev-parse", "HEAD");
  sh(dir, "update-ref", "refs/remotes/origin/main", baseSha);
  sh(dir, "update-ref", "refs/remotes/pr/head", headSha);
  return { baseSha, headSha };
}

/** Fresh temp dir removed after the test. */
function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "manual-check-test-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const NOW = Date.now();
const CTX = { repository: "KyPython/ai-governance", pr: 7 };

function evalArgs(dir, headSha, { reviews = [], pr = CTX.pr } = {}) {
  const reviewsFile = path.join(dir, "reviews.json");
  fs.writeFileSync(reviewsFile, JSON.stringify(reviews));
  const outFile = path.join(dir, "github-output.txt");
  const summaryFile = path.join(dir, "step-summary.md");
  fs.writeFileSync(outFile, "");
  fs.writeFileSync(summaryFile, "");
  return {
    "repo-dir": dir,
    "base-ref": "main",
    "head-ref": "refs/remotes/pr/head",
    repository: CTX.repository,
    pr: String(pr),
    "head-sha": headSha,
    "pr-author": "someone",
    actor: "someone",
    "reviews-file": reviewsFile,
    "github-output": outFile,
    "step-summary": summaryFile,
  };
}

function approvalReview(headSha, body, overrides = {}) {
  return {
    id: 101,
    user: { login: OWNER_LOGIN },
    state: "APPROVED",
    commit_id: headSha,
    submitted_at: new Date(NOW - 30_000).toISOString(),
    body,
    ...overrides,
  };
}

/** Sign a record with a throwaway key; returns { canonical, armor }. */
function signRecord(keysDir, privatePath, record, namespace = HUMAN_REVIEW_NAMESPACE) {
  const canonical = canonicalizeRecord(record);
  const msgFile = path.join(keysDir, `msg-${record.nonce}.json`);
  fs.writeFileSync(msgFile, canonical);
  const armor = sshSign(privatePath, msgFile, namespace);
  return { canonical, armor };
}

/** Base commit files enrolling one test key (never on main; temp repos only). */
function signerBaseFiles(publicOpenSsh, revocations = "") {
  return {
    ".a11y-allowed-signers": `${signersLine(publicOpenSsh)}\n`,
    ".a11y-revocations": revocations,
  };
}

describe("Task 31: UI-change path filter (confirmed U-2 pattern)", () => {
  it("matches front-end extensions case-insensitively", () => {
    const { uiChanging, matched } = filterChangedFiles(["site/Index.HTML", "src/app.ts", "a/b/c.vue"]);
    assert.equal(uiChanging, true);
    assert.deepEqual(matched, ["site/Index.HTML", "src/app.ts", "a/b/c.vue"]);
  });

  it("ignores docs, backend, and config paths", () => {
    const { uiChanging, matched } = filterChangedFiles([
      "docs/notes.md",
      "src/server.py",
      "scripts/check.sh",
      ".github/workflows/x.yml",
    ]);
    assert.equal(uiChanging, false);
    assert.deepEqual(matched, []);
  });

  it("matches configured serving prefixes and normalizes separators", () => {
    const { uiChanging, matched } = filterChangedFiles(["public\\\\logo.png", "./public/app.bin"], {
      servingPaths: ["public/"],
    });
    assert.equal(uiChanging, true);
    assert.deepEqual(matched, ["public/logo.png", "public/app.bin"]);
  });

  it("skips empties, non-strings, and duplicates", () => {
    const { uiChanging, matched } = filterChangedFiles(["", null, "a.js", "a.js", 42]);
    assert.equal(uiChanging, true);
    assert.deepEqual(matched, ["a.js"]);
  });

  it("matches across newlines and normalizes mixed-case serving prefixes", () => {
    const { matched } = filterChangedFiles(["site/a\nb/app.html"]);
    assert.deepEqual(matched, ["site/a\nb/app.html"]);
    const { uiChanging } = filterChangedFiles(["Public/logo.png"], { servingPaths: ["Public/"] });
    assert.equal(uiChanging, true);
  });
});

describe("Task 32 internals: canonicalization, signers, armor", () => {
  it("canonicalizes with bytewise-sorted keys and compact separators", () => {
    assert.equal(canonicalizeRecord({ b: 1, a: [1, 2] }), '{"a":[1,2],"b":1}');
  });

  it("rejects keys without the pinned namespace (OSA-2.2)", () => {
    const noNs = `KyPython ssh-ed25519 ${makeKeyBody()} test`;
    const { eligible, ineligible } = parseAllowedSigners(`${noNs}\nnot-a-key\n`);
    assert.equal(eligible.length, 0);
    assert.equal(ineligible, 2);
  });

  it("rejects namespaced keys not enrolled for the owner (OSA-3.2)", () => {
    const body = makeKeyBody();
    const other = `someone-else namespaces="ai-governance-a11y-review@v1" ssh-ed25519 ${body} x`;
    const res = parseAllowedSigners(`${other}\n* namespaces="ai-governance-a11y-review@v1" ssh-ed25519 ${body} y\n`);
    assert.equal(res.eligible.length, 1);
    assert.equal(res.eligible[0].principals, "*");
    assert.equal(res.ineligible, 1);
  });

  it("splits revocations into revoked keys and revoked nonces (OSA-5.1)", () => {
    const keyB64 = makeKeyBody();
    const { keys, nonces } = parseRevocations(`${keyB64}\ntest-nonce-001\n# comment\nnot a key line here\n`);
    assert.ok(keys.has(keyB64));
    assert.ok(nonces.has("test-nonce-001"));
    assert.equal(nonces.size, 1);
  });

  it("rejects malformed armor and tampered messages", () => {
    assert.throws(() => parseSshSignature("not armor"), /SSHSIG armor/);
    const fakeKey = Buffer.alloc(32, 7);
    assert.equal(verifySshsig("-----BEGIN SSH SIGNATURE-----\nAAAA\n-----END SSH SIGNATURE-----", fakeKey, "{}"), false);
  });

  it("requires exactly one record and one armor block", () => {
    assert.throws(() => extractProofBlocks("no blocks here"), /no proof blocks/);
    const two = "```a11y-decision\n{}\n```\n```a11y-decision\n{}\n```\n```sshsig\nX\n```";
    assert.throws(() => extractProofBlocks(two), /exactly one/);
  });

  it("validates record bindings, lifetime, and nonce", () => {
    const ctx = { ...CTX, headSha: "a".repeat(40), nowMs: NOW };
    const good = makeRecord(ctx);
    assert.equal(validateRecord(good, ctx).ok, true);
    const cases = [
      [{ ...good, purpose: "other" }, /wrong purpose/],
      [{ ...good, repository: "x/y" }, /repository mismatch/],
      [{ ...good, pr: 8 }, /pr mismatch/],
      [{ ...good, head_sha: "b".repeat(40) }, /head_sha mismatch/],
      [{ ...good, decision: "reject" }, /not approve/],
      [{ ...good, expires_at: good.issued_at }, /not after/],
      [{ ...good, expires_at: new Date(NOW + 8 * 86400_000).toISOString() }, /exceeds 7 days/],
      [{ ...good, expires_at: new Date(NOW - 1000).toISOString() }, /expired/],
      [{ ...good, nonce: "short" }, /nonce/],
      [{ ...good, checks: "x" }, /checks/],
    ];
    for (const [rec, re] of cases) {
      const res = validateRecord(rec, ctx);
      assert.equal(res.ok, false, JSON.stringify(rec));
      assert.match(res.reason, re);
    }
  });
});

describe("Task 33: manual-check evidence evaluation", { skip: !HAVE_TOOLS && "requires git + ssh-keygen" }, () => {
  it("(1) blocking transitions to success on current KyPython approval with test-key signature", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { privatePath, publicOpenSsh } = makeThrowawayKey(keysDir, "t1");
    const { headSha } = makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_TRUE,
      headFiles: { "site/index.html": "<html></html>\n" },
      baseFiles: signerBaseFiles(publicOpenSsh),
    });
    const ctx = { ...CTX, headSha, nowMs: NOW };
    const before = evaluate(evalArgs(dir, headSha), NOW);
    assert.equal(before.ok, false);
    assert.equal(before.reason, "OWNER_APPROVAL_ABSENT");

    const record = makeRecord(ctx);
    const { armor } = signRecord(keysDir, privatePath, record);
    const reviews = [approvalReview(headSha, reviewBodyWithProof(record, armor))];
    const after = evaluate(evalArgs(dir, headSha, { reviews }), NOW);
    assert.equal(after.ok, true);
    assert.equal(after.conclusion, "success");
  });

  it("(2) success reverts on dismissal, expiry, revocation, or replay", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { privatePath, publicOpenSsh } = makeThrowawayKey(keysDir, "t2");
    const { headSha } = makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_TRUE,
      headFiles: { "site/app.js": "ui();\n" },
      baseFiles: signerBaseFiles(publicOpenSsh),
    });
    const ctx = { ...CTX, headSha, nowMs: NOW };
    const record = makeRecord(ctx);
    const { armor } = signRecord(keysDir, privatePath, record);
    const good = [approvalReview(headSha, reviewBodyWithProof(record, armor))];
    assert.equal(evaluate(evalArgs(dir, headSha, { reviews: good }), NOW).ok, true);

    const dismissed = [{ ...good[0], state: "DISMISSED" }];
    assert.equal(evaluate(evalArgs(dir, headSha, { reviews: dismissed }), NOW).reason, "OWNER_APPROVAL_ABSENT");

    const expiredRecord = makeRecord(ctx, {
      nonce: "test-nonce-002",
      issued_at: new Date(NOW - 7200_000).toISOString(),
      expires_at: new Date(NOW - 3600_000).toISOString(),
    });
    const expiredArmor = signRecord(keysDir, privatePath, expiredRecord).armor;
    const expired = [approvalReview(headSha, reviewBodyWithProof(expiredRecord, expiredArmor))];
    assert.match(evaluate(evalArgs(dir, headSha, { reviews: expired }), NOW).reason, /expired/);

    const replayedRecord = makeRecord(ctx, { nonce: "test-nonce-003", head_sha: "c".repeat(40) });
    const replayedArmor = signRecord(keysDir, privatePath, replayedRecord).armor;
    const replayed = [approvalReview(headSha, reviewBodyWithProof(replayedRecord, replayedArmor))];
    assert.match(evaluate(evalArgs(dir, headSha, { reviews: replayed }), NOW).reason, /head_sha mismatch/);
  });

  it("(2c) expiry-triggered reevaluation: success reverts past expires_at with no new commit; non-expired approvals are unaffected", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { privatePath, publicOpenSsh } = makeThrowawayKey(keysDir, "t2c");
    const { headSha } = makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_TRUE,
      headFiles: { "site/app.js": "ui();\n" },
      baseFiles: signerBaseFiles(publicOpenSsh),
    });
    const ctx = { ...CTX, headSha, nowMs: NOW };
    const record = makeRecord(ctx, { nonce: "test-nonce-2c01" });
    const { armor } = signRecord(keysDir, privatePath, record);
    const reviews = [approvalReview(headSha, reviewBodyWithProof(record, armor))];
    const args = evalArgs(dir, headSha, { reviews });
    const fresh = evaluate(args, NOW);
    assert.equal(fresh.ok, true);
    assert.equal(fresh.conclusion, "success");

    // Issue #382: the same head SHA and reviews, re-evaluated after expires_at
    // with no new commit, must revert to blocking.
    const pastExpiry = evaluate(args, NOW + 3_600_000 + 60_000);
    assert.equal(pastExpiry.ok, false);
    assert.match(pastExpiry.reason, /expired/);
    assert.equal(pastExpiry.conclusion, "action_required");

    // Before expiry the same approval still verifies (no false revert).
    const beforeExpiry = evaluate(args, NOW + 1_800_000);
    assert.equal(beforeExpiry.ok, true);
    assert.equal(beforeExpiry.conclusion, "success");
  });

  it("(2b) revoked keys cannot verify even with a valid signature", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { privatePath, publicOpenSsh } = makeThrowawayKey(keysDir, "t2b");
    const revokedB64 = publicOpenSsh.split(/\s+/)[1];
    const { headSha } = makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_TRUE,
      headFiles: { "site/app.js": "ui();\n" },
      baseFiles: signerBaseFiles(publicOpenSsh, `${revokedB64}\n`),
    });
    const ctx = { ...CTX, headSha, nowMs: NOW };
    const record = makeRecord(ctx);
    const { armor } = signRecord(keysDir, privatePath, record);
    const res = evaluate(evalArgs(dir, headSha, { reviews: [approvalReview(headSha, reviewBodyWithProof(record, armor))] }), NOW);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "OWNER_SIGNATURE_INVALID");
  });

  it("(3) success reverts on new commit; (4) stale reviews are absent", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { privatePath, publicOpenSsh } = makeThrowawayKey(keysDir, "t3");
    const built = makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_TRUE,
      headFiles: { "site/a.html": "a\n" },
      baseFiles: signerBaseFiles(publicOpenSsh),
    });
    const ctx = { ...CTX, headSha: built.headSha, nowMs: NOW };
    const record = makeRecord(ctx);
    const { armor } = signRecord(keysDir, privatePath, record);
    const reviews = [approvalReview(built.headSha, reviewBodyWithProof(record, armor))];
    assert.equal(evaluate(evalArgs(dir, built.headSha, { reviews }), NOW).ok, true);

    fs.writeFileSync(path.join(dir, "site", "b.html"), "b\n");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "head2");
    const head2 = sh(dir, "rev-parse", "HEAD");
    sh(dir, "update-ref", "refs/remotes/pr/head", head2);
    const stale = evaluate(evalArgs(dir, head2, { reviews }), NOW);
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, "OWNER_APPROVAL_ABSENT");
  });

  it("(5) rejects PR-body YAML, checkboxes, and ambiguous blocks", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { publicOpenSsh } = makeThrowawayKey(keysDir, "t5");
    const { headSha } = makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_TRUE,
      headFiles: { "site/a.html": "a\n" },
      baseFiles: signerBaseFiles(publicOpenSsh),
    });
    const yamlBody = ["```yaml", "decision: approve", "```", "", "- [x] owner approves"].join("\n");
    const res = evaluate(evalArgs(dir, headSha, { reviews: [approvalReview(headSha, yamlBody)] }), NOW);
    assert.equal(res.ok, false);
    assert.equal(res.reason, "OWNER_APPROVAL_ABSENT");
  });

  it("(6) UNVERIFIABLE_APPROVER without pinned keys; username-only approval rejected", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { privatePath } = makeThrowawayKey(keysDir, "t6");
    const { headSha } = makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_TRUE,
      headFiles: { "site/a.html": "a\n" },
    });
    const ctx = { ...CTX, headSha, nowMs: NOW };
    const record = makeRecord(ctx);
    const { armor } = signRecord(keysDir, privatePath, record);
    const signed = [approvalReview(headSha, reviewBodyWithProof(record, armor))];
    const unverifiable = evaluate(evalArgs(dir, headSha, { reviews: signed }), NOW);
    assert.equal(unverifiable.ok, false);
    assert.equal(unverifiable.reason, "UNVERIFIABLE_APPROVER");

    const impostor = [{ ...signed[0], user: { login: "someone-else" } }];
    const rejected = evaluate(evalArgs(dir, headSha, { reviews: impostor }), NOW);
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, "UNVERIFIABLE_APPROVER");
  });

  it("(7) N/A success for ui:false non-UI and undeclared docs-only diffs", (t) => {
    const dir = tempDir(t);
    makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_FALSE,
      headFiles: { "docs/notes.md": "notes\n" },
    });
    const headSha = sh(dir, "rev-parse", "refs/remotes/pr/head");
    const na = evaluate(evalArgs(dir, headSha), NOW);
    assert.equal(na.ok, true);
    assert.match(na.checkRun.output.title, /N\/A/);

    const dir2 = tempDir(t);
    makeEvidenceRepo(dir2, {
      baseA11y: "",
      headFiles: { "scripts/check.sh": "true\n" },
    });
    const head2 = sh(dir2, "rev-parse", "refs/remotes/pr/head");
    const na2 = evaluate(evalArgs(dir2, head2), NOW);
    assert.equal(na2.ok, true);
  });

  it("(8) waiver changes and UI downgrades block without proof", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { publicOpenSsh } = makeThrowawayKey(keysDir, "t8");
    const { headSha } = makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_FALSE,
      headFiles: { ".a11y-exempt.yml": "exemptions: []\n" },
      baseFiles: signerBaseFiles(publicOpenSsh),
    });
    const waiver = evaluate(evalArgs(dir, headSha), NOW);
    assert.equal(waiver.ok, false);
    assert.equal(waiver.reason, "OWNER_APPROVAL_ABSENT");

    const dir2 = tempDir(t);
    makeEvidenceRepo(dir2, {
      baseA11y: A11Y_UI_TRUE,
      headA11y: A11Y_UI_FALSE,
      headFiles: { "docs/notes.md": "notes\n" },
      baseFiles: signerBaseFiles(publicOpenSsh),
    });
    const head2 = sh(dir2, "rev-parse", "refs/remotes/pr/head");
    const downgrade = evaluate(evalArgs(dir2, head2), NOW);
    assert.equal(downgrade.ok, false);
    assert.equal(downgrade.reason, "OWNER_APPROVAL_ABSENT");
  });

  it("(10) form (b): base-branch proof artifact verifies; digest mismatch blocks", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { privatePath, publicOpenSsh } = makeThrowawayKey(keysDir, "t10");
    // B1: code + pinned test key. H1 (PR head): UI file. B2 (new base tip,
    // sibling of H1): proof bundle for H1. Diff B2..H1 carries the UI change.
    sh(dir, "init", "-q");
    fs.writeFileSync(path.join(dir, ".a11y.yml"), A11Y_UI_TRUE);
    fs.writeFileSync(path.join(dir, ".a11y-allowed-signers"), `${signersLine(publicOpenSsh)}\n`);
    fs.writeFileSync(path.join(dir, ".a11y-revocations"), "");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "base-code");
    const base1 = sh(dir, "rev-parse", "HEAD");
    fs.mkdirSync(path.join(dir, "site"), { recursive: true });
    fs.writeFileSync(path.join(dir, "site", "a.html"), "a\n");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "pr-head-with-ui");
    const headSha = sh(dir, "rev-parse", "HEAD");
    const ctx = { ...CTX, headSha, nowMs: NOW };
    const evidence = "evidence-bytes-for-pr-7";
    const evidenceDigest = crypto.createHash("sha256").update(evidence, "utf8").digest("hex");
    const record = { ...makeRecord(ctx), evidence_digest: evidenceDigest };
    const canonical = canonicalizeRecord(record);
    const msgFile = path.join(keysDir, "form-b.json");
    fs.writeFileSync(msgFile, canonical);
    const armor = sshSign(privatePath, msgFile);
    sh(dir, "checkout", "-q", base1);
    const proofDir = path.join(dir, ".a11y-proof", String(CTX.pr), headSha);
    fs.mkdirSync(proofDir, { recursive: true });
    fs.writeFileSync(path.join(proofDir, "record.json"), canonical);
    fs.writeFileSync(path.join(proofDir, "record.sig"), armor);
    fs.writeFileSync(path.join(proofDir, "evidence.bin"), evidence);
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "proof-on-base");
    const baseSha = sh(dir, "rev-parse", "HEAD");
    sh(dir, "update-ref", "refs/remotes/origin/main", baseSha);
    sh(dir, "update-ref", "refs/remotes/pr/head", headSha);
    const res = evaluate(evalArgs(dir, headSha), NOW);
    assert.equal(res.ok, true, res.reason);
    assert.equal(res.conclusion, "success");

    fs.writeFileSync(path.join(proofDir, "evidence.bin"), "tampered");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "tamper-evidence");
    const base2 = sh(dir, "rev-parse", "HEAD");
    sh(dir, "update-ref", "refs/remotes/origin/main", base2);
    const tampered = evaluate(evalArgs(dir, headSha), NOW);
    assert.equal(tampered.ok, false);
    assert.match(tampered.reason, /digest mismatch/);
  });

  it("(9) reevaluation is stateless: same inputs, same verdict", (t) => {
    const dir = tempDir(t);
    const { headSha } = makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_FALSE,
      headFiles: { "docs/notes.md": "notes\n" },
    });
    const first = evaluate(evalArgs(dir, headSha), NOW);
    const second = evaluate(evalArgs(dir, headSha), NOW);
    assert.deepEqual({ ...second, checkRun: undefined }, { ...first, checkRun: undefined });
    assert.equal(second.ok, true);
  });

  it("(11) base-only UI landings never turn a docs-only PR UI-changing", (t) => {
    const dir = tempDir(t);
    sh(dir, "init", "-q");
    fs.writeFileSync(path.join(dir, ".a11y.yml"), A11Y_UI_FALSE);
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "base-code");
    const base1 = sh(dir, "rev-parse", "HEAD");
    fs.mkdirSync(path.join(dir, "site"), { recursive: true });
    fs.writeFileSync(path.join(dir, "site", "other.js"), "other();\n");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "base-lands-ui");
    const base2 = sh(dir, "rev-parse", "HEAD");
    sh(dir, "checkout", "-q", base1);
    fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "docs", "notes.md"), "notes\n");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "pr-docs-only");
    const headSha = sh(dir, "rev-parse", "HEAD");
    sh(dir, "update-ref", "refs/remotes/origin/main", base2);
    sh(dir, "update-ref", "refs/remotes/pr/head", headSha);
    const res = evaluate(evalArgs(dir, headSha), NOW);
    assert.equal(res.ok, true, res.reason);
    assert.match(res.checkRun.output.title, /N\/A/);
  });

  it("(12) revoked nonces and non-owner keys block even with valid signatures", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { privatePath, publicOpenSsh } = makeThrowawayKey(keysDir, "t12");
    const { headSha } = makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_TRUE,
      headFiles: { "site/a.html": "a\n" },
      baseFiles: signerBaseFiles(publicOpenSsh, "test-nonce-001\n"),
    });
    const ctx = { ...CTX, headSha, nowMs: NOW };
    const record = makeRecord(ctx);
    const { armor } = signRecord(keysDir, privatePath, record);
    const reviews = [approvalReview(headSha, reviewBodyWithProof(record, armor))];
    const nonceRevoked = evaluate(evalArgs(dir, headSha, { reviews }), NOW);
    assert.equal(nonceRevoked.ok, false);
    assert.equal(nonceRevoked.reason, "decision nonce revoked");

    const dir2 = tempDir(t);
    const { publicOpenSsh: pub2 } = makeThrowawayKey(keysDir, "t12b");
    const [, b64] = pub2.split(/\s+/);
    const { headSha: head2 } = makeEvidenceRepo(dir2, {
      baseA11y: A11Y_UI_TRUE,
      headFiles: { "site/a.html": "a\n" },
      baseFiles: {
        ".a11y-allowed-signers": `someone-else namespaces="${HUMAN_REVIEW_NAMESPACE}" ssh-ed25519 ${b64} other\n`,
        ".a11y-revocations": "",
      },
    });
    const foreign = evaluate(evalArgs(dir2, head2), NOW);
    assert.equal(foreign.ok, false);
    assert.equal(foreign.reason, "UNVERIFIABLE_APPROVER");
  });

  it("(13) form (b) verifies binary evidence by stored bytes", (t) => {
    const dir = tempDir(t);
    const keysDir = tempDir(t);
    const { privatePath, publicOpenSsh } = makeThrowawayKey(keysDir, "t13");
    sh(dir, "init", "-q");
    fs.writeFileSync(path.join(dir, ".a11y.yml"), A11Y_UI_TRUE);
    fs.writeFileSync(path.join(dir, ".a11y-allowed-signers"), `${signersLine(publicOpenSsh)}\n`);
    fs.writeFileSync(path.join(dir, ".a11y-revocations"), "");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "base-code");
    const base1 = sh(dir, "rev-parse", "HEAD");
    fs.mkdirSync(path.join(dir, "site"), { recursive: true });
    fs.writeFileSync(path.join(dir, "site", "a.html"), "a\n");
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "pr-head-with-ui");
    const headSha = sh(dir, "rev-parse", "HEAD");
    const ctx = { ...CTX, headSha, nowMs: NOW };
    const evidence = Buffer.concat([Buffer.from("bin\0ary-", "utf8"), Buffer.from([0xff, 0xfe]), Buffer.from("-end", "utf8")]);
    const evidenceDigest = crypto.createHash("sha256").update(evidence).digest("hex");
    const record = { ...makeRecord(ctx, { nonce: "test-nonce-b13" }), evidence_digest: evidenceDigest };
    const canonical = canonicalizeRecord(record);
    const msgFile = path.join(keysDir, "form-b-bin.json");
    fs.writeFileSync(msgFile, canonical);
    const armor = sshSign(privatePath, msgFile);
    sh(dir, "checkout", "-q", base1);
    const proofDir = path.join(dir, ".a11y-proof", String(CTX.pr), headSha);
    fs.mkdirSync(proofDir, { recursive: true });
    fs.writeFileSync(path.join(proofDir, "record.json"), canonical);
    fs.writeFileSync(path.join(proofDir, "record.sig"), armor);
    fs.writeFileSync(path.join(proofDir, "evidence.bin"), evidence);
    sh(dir, "add", "-A");
    sh(dir, "commit", "-qm", "proof-on-base");
    const baseSha = sh(dir, "rev-parse", "HEAD");
    sh(dir, "update-ref", "refs/remotes/origin/main", baseSha);
    sh(dir, "update-ref", "refs/remotes/pr/head", headSha);
    const res = evaluate(evalArgs(dir, headSha), NOW);
    assert.equal(res.ok, true, res.reason);
  });

  it("CLI writes outputs and exits 2 on unusable inputs", (t) => {
    const dir = tempDir(t);
    makeEvidenceRepo(dir, {
      baseA11y: A11Y_UI_FALSE,
      headFiles: { "docs/notes.md": "notes\n" },
    });
    const headSha = sh(dir, "rev-parse", "refs/remotes/pr/head");
    const args = evalArgs(dir, headSha);
    const argv = Object.entries(args).flatMap(([k, v]) => [`--${k}`, String(v)]);
    assert.equal(runCli(argv, NOW), 0);
    const out = fs.readFileSync(path.join(dir, "github-output.txt"), "utf8");
    assert.match(out, /ok=true\nconclusion=success\n/);
    assert.equal(runCli(["--repo-dir", dir], NOW), 2);
  });
});
