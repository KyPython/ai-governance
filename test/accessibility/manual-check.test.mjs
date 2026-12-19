import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  A11Y_REVIEW_NAMESPACE,
  MAX_REVIEW_TTL_MS,
  REQUIRED_PROTECTED_SKILL_IDS,
  SECTION_7_PROCEDURES,
  canonicalJson,
  evaluateManualCheck,
} from "../../scripts/accessibility/manual-check.js";

const MANUAL_CHECK_CLI_PATH = fileURLToPath(
  new URL("../../scripts/accessibility/manual-check.js", import.meta.url),
);

/**
 * Create a bare remote + local PR worktree git repository for testing `origin/<base_ref>`
 * classification, waiver changes, UI downgrades, and `.a11y.yml` deletions.
 * Caller must clean up `rootDir` in `finally`.
 *
 * @param {{
 *   baseFiles?: Record<string, string>,
 *   headFiles?: Record<string, string | null>,
 *   branchName?: string
 * }} [options]
 */
function createTempGitRepo({
  baseFiles = {},
  headFiles = {},
  branchName = "feat/pr-test",
} = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-manual-repo-"));
  const remoteDir = path.join(rootDir, "remote.git");
  const repoDir = path.join(rootDir, "work");

  const git = (cwd, args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

  const writeFiles = (files) => {
    for (const [relPath, content] of Object.entries(files)) {
      const target = path.join(repoDir, relPath);
      if (content === null) {
        fs.rmSync(target, { force: true });
      } else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content, "utf8");
      }
    }
  };

  execFileSync("git", ["init", "--bare", "--initial-branch=main", remoteDir], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  execFileSync("git", ["clone", remoteDir, repoDir], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  git(repoDir, ["config", "user.name", "Test Bot"]);
  git(repoDir, ["config", "user.email", "test-bot@example.com"]);
  git(repoDir, ["checkout", "-B", "main"]);

  writeFiles({ "README.md": "# Test Repo\n", ...baseFiles });
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["-c", "commit.gpgsign=false", "commit", "-m", "chore: base commit"]);
  git(repoDir, ["push", "-u", "origin", "main"]);
  const baseSha = git(repoDir, ["rev-parse", "HEAD"]);

  git(repoDir, ["checkout", "-b", branchName]);
  writeFiles(headFiles);
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "feat: pr change"]);
  const headSha = git(repoDir, ["rev-parse", "HEAD"]);

  return { rootDir, remoteDir, repoDir, baseSha, headSha };
}

const VALID_UI_TRUE_YAML = `
ui: true
build: "npm run build"
preview: "npx serve dist -l 4321"
urls:
  - "http://localhost:4321/"
`;

const VALID_UI_FALSE_YAML = `
ui: false
rationale: "CLI-only governance tool with no served web UI."
`;

/**
 * Generate a throwaway Ed25519 keypair and pinned governance directory outside any PR repo
 * using `/usr/bin/ssh-keygen` (`OSA-6.4`). Caller cleans up `gateDir` in `finally`.
 *
 * @param {{ principal?: string, includeNamespaceOption?: boolean, writeAllowedSigners?: boolean }} [opts]
 */
function createThrowawayGateSetup({
  principal = "ky-owner",
  includeNamespaceOption = true,
  writeAllowedSigners = true,
} = {}) {
  const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-osa-gate-"));
  const keyPath = path.join(gateDir, "throwaway_test_ed25519");
  const keygen = spawnSync(
    "/usr/bin/ssh-keygen",
    ["-t", "ed25519", "-N", "", "-q", "-C", "throwaway-test-key", "-f", keyPath],
    { encoding: "utf8" },
  );
  if (keygen.status !== 0) {
    throw new Error(`ssh-keygen failed: ${keygen.stderr}`);
  }
  const pubRaw = fs.readFileSync(`${keyPath}.pub`, "utf8").trim();
  const [keyType, pubBase64] = pubRaw.split(/\s+/);
  const pubLine = `${keyType} ${pubBase64}`;
  const allowedSignersPath = path.join(gateDir, "allowed_signers");
  const revokedKeysPath = path.join(gateDir, "revoked_keys");

  if (writeAllowedSigners) {
    const line = includeNamespaceOption
      ? `${principal} namespaces="${A11Y_REVIEW_NAMESPACE}" ${pubLine}\n`
      : `${principal} ${pubLine}\n`;
    fs.writeFileSync(allowedSignersPath, `# Throwaway test key (OSA-6.4)\n${line}`, "utf8");
  }

  return {
    gateDir,
    keyPath,
    pubLine,
    principal,
    allowedSignersPath,
    revokedKeysPath,
  };
}

/**
 * Sign a canonical JSON decision record using `/usr/bin/ssh-keygen -Y sign` in `os.tmpdir()`.
 *
 * @param {string} keyPath
 * @param {Record<string, unknown>} record
 * @param {string} [namespace]
 * @returns {{ canonical: string, signature: string }}
 */
function signCanonicalRecord(keyPath, record, namespace = A11Y_REVIEW_NAMESPACE) {
  const canonical = canonicalJson(record);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-osa-sign-"));
  try {
    const payloadPath = path.join(tmpDir, "record.json");
    fs.writeFileSync(payloadPath, canonical, "utf8");
    const res = spawnSync(
      "/usr/bin/ssh-keygen",
      ["-Y", "sign", "-f", keyPath, "-n", namespace, payloadPath],
      { encoding: "utf8" },
    );
    if (res.status !== 0) {
      throw new Error(`ssh-keygen -Y sign failed: ${res.stderr}`);
    }
    const signature = fs.readFileSync(`${payloadPath}.sig`, "utf8").trim();
    return { canonical, signature };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Build a standard passing 9-field §7 canonical decision record.
 * @param {Record<string, unknown>} [overrides]
 */
function buildSampleDecisionRecord(overrides = {}) {
  return {
    purpose: "a11y-human-review",
    repository: "KyPython/visit-taniti",
    pr: 55,
    head_sha: "a".repeat(40),
    decision: "approve",
    checks: {
      "keyboard-only-pass": { status: "pass", steps: "1-9" },
      "nvda-voiceover-spot-check": { status: "pass", steps: "1-8" },
      "visual-media-timing-cognitive-spot-check": { status: "pass", steps: "1-19" },
      protected_skills: [...REQUIRED_PROTECTED_SKILL_IDS],
    },
    issued_at: "2026-12-15T10:00:00Z",
    expires_at: "2026-12-16T09:00:00Z",
    nonce: "nonce-128bit-abcdef0123456789",
    ...overrides,
  };
}

/**
 * Format a Form (a) PR review body with fenced JSON and SSHSIG armor.
 */
function formatSignedReviewBody(canonicalOrObj, signature) {
  const jsonText =
    typeof canonicalOrObj === "string" ? canonicalOrObj : JSON.stringify(canonicalOrObj, null, 2);
  return [
    "Completed manual WCAG 2.2 Level A verification.",
    "",
    "```json",
    jsonText,
    "```",
    "",
    "```text",
    signature,
    "```",
  ].join("\n");
}

// --- Slice 1: Trigger, U-2 parameterization, NOT_APPLICABLE, fail-closed checks ---

test("A11Y-7.4: resolves NOT_APPLICABLE when ui:false has non-UI diff and no waiver/downgrade/deletion", () => {
  const { rootDir, repoDir, headSha } = createTempGitRepo({
    baseFiles: {
      ".a11y.yml": VALID_UI_FALSE_YAML,
      "src/cli.js": "export const x = 1;\n",
    },
    headFiles: {
      "src/cli.js": "export const x = 2;\n",
      "docs/guide.md": "# Updated guide\n",
    },
  });

  try {
    const res = evaluateManualCheck({
      repoDir,
      baseRef: "main",
      headRef: "HEAD",
      repository: "KyPython/ai-governance",
      pr: 101,
      headSha,
    });

    assert.equal(res.ok, true);
    assert.equal(res.passed, true);
    assert.equal(res.required, false);
    assert.equal(res.requiresReview, false);
    assert.equal(res.status, "NOT_APPLICABLE");
    assert.equal(res.code, "NOT_APPLICABLE");
    assert.equal(res.verdict, "na");
    assert.equal(res.conclusion, "success");
    assert.equal(res.checkRun.name, "a11y-human-review");
    assert.equal(res.checkRun.status, "completed");
    assert.equal(res.checkRun.conclusion, "success");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("A11Y-7.4: resolves NOT_APPLICABLE for ui:true when U-2 detector reports uiChanged=false and no waiver/downgrade", () => {
  const resBoolean = evaluateManualCheck({
    mode: "ui:true",
    baseMode: "ui:true",
    uiChanged: false,
    changedFiles: ["docs/README.md", ".github/workflows/ci.yml"],
    repository: "KyPython/visit-taniti",
    pr: 42,
    headSha: "a".repeat(40),
  });
  assert.equal(resBoolean.ok, true);
  assert.equal(resBoolean.passed, true);
  assert.equal(resBoolean.required, false);
  assert.equal(resBoolean.status, "NOT_APPLICABLE");
  assert.equal(resBoolean.verdict, "na");
  assert.equal(resBoolean.conclusion, "success");

  let receivedFiles = null;
  const resDetector = evaluateManualCheck({
    mode: "ui:true",
    baseMode: "ui:true",
    changedFiles: ["docs/CHANGELOG.md"],
    uiChangeDetector: ({ changedFiles }) => {
      receivedFiles = changedFiles;
      return { uiChanged: false, matchedFiles: [] };
    },
    repository: "KyPython/visit-taniti",
    pr: 43,
    headSha: "b".repeat(40),
  });
  assert.deepEqual(receivedFiles, ["docs/CHANGELOG.md"]);
  assert.equal(resDetector.ok, true);
  assert.equal(resDetector.status, "NOT_APPLICABLE");
});

test("A11Y-7.4 / A11Y-7.5: fails closed on mode=undeclared and when mode=ui:true omits uiChanged", () => {
  const undeclared = evaluateManualCheck({
    mode: "undeclared",
    uiChanged: false,
    repository: "KyPython/visit-taniti",
    pr: 44,
    headSha: "c".repeat(40),
  });
  assert.equal(undeclared.ok, false);
  assert.equal(undeclared.passed, false);
  assert.equal(undeclared.code, "UNDECLARED_CONFIG");
  assert.notEqual(undeclared.conclusion, "success");

  const missingUiChanged = evaluateManualCheck({
    mode: "ui:true",
    baseMode: "ui:true",
    repository: "KyPython/visit-taniti",
    pr: 45,
    headSha: "d".repeat(40),
  });
  assert.equal(missingUiChanged.ok, false);
  assert.equal(missingUiChanged.passed, false);
  assert.equal(missingUiChanged.requiresReview, true);
  assert.equal(missingUiChanged.code, "UI_CHANGE_STATUS_UNKNOWN");
  assert.notEqual(missingUiChanged.conclusion, "success");

  const missingUiFalseFiles = evaluateManualCheck({
    mode: "ui:false",
    baseMode: "ui:false",
    repository: "KyPython/ai-governance",
    pr: 46,
    headSha: "d".repeat(40),
  });
  assert.equal(missingUiFalseFiles.ok, false);
  assert.equal(missingUiFalseFiles.passed, false);
  assert.equal(missingUiFalseFiles.code, "UI_CHANGE_STATUS_UNKNOWN");
  assert.notEqual(missingUiFalseFiles.conclusion, "success");
});

test("A11Y-3.3 / A11Y-4.1: requires review on .a11y-exempt.yml edits, ui:true->ui:false downgrade, and .a11y.yml deletion even on non-UI diffs", () => {
  // 1. .a11y-exempt.yml modified on ui:false repo
  const exemptCase = createTempGitRepo({
    baseFiles: {
      ".a11y.yml": VALID_UI_FALSE_YAML,
      ".a11y-exempt.yml": "exemptions: []\n",
    },
    headFiles: {
      ".a11y-exempt.yml": "# touched\nexemptions: []\n",
    },
  });
  try {
    const res = evaluateManualCheck({
      repoDir: exemptCase.repoDir,
      baseRef: "main",
      headRef: "HEAD",
      repository: "KyPython/ai-governance",
      pr: 201,
      headSha: exemptCase.headSha,
      uiChanged: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.requiresReview, true);
    assert.equal(res.required, true);
    assert.ok(res.reasons.includes("exempt-file-changed"));
    assert.equal(res.code, "UNVERIFIABLE_APPROVER");
  } finally {
    fs.rmSync(exemptCase.rootDir, { recursive: true, force: true });
  }

  // 2. ui:true -> ui:false downgrade on docs-only/config PR
  const downgradeCase = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_TRUE_YAML },
    headFiles: { ".a11y.yml": VALID_UI_FALSE_YAML },
  });
  try {
    const res = evaluateManualCheck({
      repoDir: downgradeCase.repoDir,
      baseRef: "main",
      headRef: "HEAD",
      repository: "KyPython/visit-taniti",
      pr: 202,
      headSha: downgradeCase.headSha,
      uiChanged: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.requiresReview, true);
    assert.ok(res.reasons.includes("ui-downgrade"));
    assert.equal(res.code, "UNVERIFIABLE_APPROVER");
  } finally {
    fs.rmSync(downgradeCase.rootDir, { recursive: true, force: true });
  }

  // 3. .a11y.yml deletion checked against origin/<base_ref>
  const deletedCase = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_FALSE_YAML },
    headFiles: { ".a11y.yml": null },
  });
  try {
    const res = evaluateManualCheck({
      repoDir: deletedCase.repoDir,
      baseRef: "main",
      headRef: "HEAD",
      repository: "KyPython/ai-governance",
      pr: 203,
      headSha: deletedCase.headSha,
      uiChanged: false,
    });
    assert.equal(res.ok, false);
    assert.equal(res.requiresReview, true);
    assert.ok(res.reasons.includes("a11y-config-deleted"));
    assert.notEqual(res.status, "NOT_APPLICABLE");
  } finally {
    fs.rmSync(deletedCase.rootDir, { recursive: true, force: true });
  }
});

test("A11Y-7.4: ui:false touching web-serving files triggers manual review instead of NOT_APPLICABLE", () => {
  const { rootDir, repoDir, headSha } = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_FALSE_YAML },
    headFiles: { "src/pages/Home.tsx": "export function Home() { return <main />; }\n" },
  });

  try {
    const res = evaluateManualCheck({
      repoDir,
      baseRef: "main",
      headRef: "HEAD",
      repository: "KyPython/ai-governance",
      pr: 204,
      headSha,
    });
    assert.equal(res.ok, false);
    assert.equal(res.requiresReview, true);
    assert.notEqual(res.status, "NOT_APPLICABLE");
    assert.equal(res.code, "UNVERIFIABLE_APPROVER");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("A11Y-7.3 / A11Y-7.4: default U-2 filter wiring passes repository mode (ui:true fails closed on unmatched files; ui:false keeps backend N/A)", () => {
  const base = { repository: "KyPython/ai-governance", pr: 205, headSha: "d".repeat(40) };

  // ui:false: backend/CLI files matching zero UI-change filter paths stay N/A
  const uiFalseBackend = evaluateManualCheck({
    ...base,
    mode: "ui:false",
    baseMode: "ui:false",
    changedFiles: ["server.js", "src/index.ts", "package.json", "scripts/tool.py"],
  });
  assert.equal(uiFalseBackend.status, "NOT_APPLICABLE");
  assert.equal(uiFalseBackend.conclusion, "success");

  // ui:false: positive UI matches (public/**, and case-variant front-end files caught by
  // the web-serving drift union) still require review
  for (const file of ["public/robots.txt", "Public/Index.HTML", "docs/index.html"]) {
    const res = evaluateManualCheck({
      ...base,
      mode: "ui:false",
      baseMode: "ui:false",
      changedFiles: [file],
    });
    assert.equal(res.requiresReview, true, `Expected review for ${file} in ui:false`);
    assert.notEqual(res.status, "NOT_APPLICABLE");
  }

  // ui:true: the same backend files fail closed into review
  const uiTrueBackend = evaluateManualCheck({
    ...base,
    mode: "ui:true",
    baseMode: "ui:true",
    changedFiles: ["server.js", "docs/guide.md"],
  });
  assert.equal(uiTrueBackend.requiresReview, true);
  assert.equal(uiTrueBackend.code, "UNVERIFIABLE_APPROVER");

  // Whitespace-padded or over-long paths fail closed rather than being trimmed
  for (const changedFiles of [["docs/guide.md "], ["a".repeat(1025)]]) {
    const res = evaluateManualCheck({ ...base, mode: "ui:true", baseMode: "ui:true", changedFiles });
    assert.equal(res.ok, false);
    assert.equal(res.code, "UI_CHANGE_STATUS_UNKNOWN");
  }
});

// --- Slice 2: Pinned Signer Custody & UNVERIFIABLE_APPROVER Fail-Closed (A11Y-7.2, A11Y-7.5) ---

test("A11Y-7.5 / A11Y-7.2: missing, comments-only, malformed, or unconfigured allowed_signers fails closed as UNVERIFIABLE_APPROVER", () => {
  const emptyGateDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-empty-gate-"));
  try {
    // Missing allowed_signers file
    const missingRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: emptyGateDir,
      repository: "KyPython/visit-taniti",
      pr: 301,
      headSha: "e".repeat(40),
      reviews: [
        {
          id: 1,
          user: { login: "KyPython" },
          state: "APPROVED",
          commit_id: "e".repeat(40),
          body: "LGTM",
        },
      ],
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.status, "UNVERIFIABLE_APPROVER");
    assert.equal(missingRes.code, "UNVERIFIABLE_APPROVER");
    assert.match(missingRes.remediation, /PR-branch|main/i);
    assert.match(missingRes.remediation, /B1/i);

    // Comments-only allowed_signers (pre-B1 placeholder state)
    const commentsSigners = path.join(emptyGateDir, "allowed_signers");
    fs.writeFileSync(commentsSigners, "# No keys enrolled until OSA B1\n   \n", "utf8");
    const commentsRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      allowedSignersPath: commentsSigners,
      repository: "KyPython/visit-taniti",
      pr: 302,
      headSha: "e".repeat(40),
    });
    assert.equal(commentsRes.ok, false);
    assert.equal(commentsRes.code, "UNVERIFIABLE_APPROVER");

    // Malformed entry (not a valid OpenSSH signer line)
    fs.writeFileSync(commentsSigners, "ky-owner invalid-line-no-key\n", "utf8");
    const malformedRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      allowedSignersPath: commentsSigners,
      repository: "KyPython/visit-taniti",
      pr: 303,
      headSha: "e".repeat(40),
    });
    assert.equal(malformedRes.ok, false);
    assert.equal(malformedRes.code, "UNVERIFIABLE_APPROVER");
  } finally {
    fs.rmSync(emptyGateDir, { recursive: true, force: true });
  }
});

test("A11Y-7.2 / A11Y-7.5: refuses symlinked allowed_signers and any key file inside untrusted PR workspace", () => {
  const { rootDir, repoDir, headSha } = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_TRUE_YAML },
  });
  const gate = createThrowawayGateSetup();

  try {
    // 1. PR-branch key inside repoDir must be rejected as untrusted
    const prBranchSigners = path.join(repoDir, ".a11y", "allowed_signers");
    fs.mkdirSync(path.dirname(prBranchSigners), { recursive: true });
    fs.copyFileSync(gate.allowedSignersPath, prBranchSigners);

    const inWorkspaceRes = evaluateManualCheck({
      repoDir,
      baseRef: "main",
      headRef: "HEAD",
      uiChanged: true,
      allowedSignersPath: prBranchSigners,
      repository: "KyPython/visit-taniti",
      pr: 304,
      headSha,
    });
    assert.equal(inWorkspaceRes.ok, false);
    assert.equal(inWorkspaceRes.code, "UNVERIFIABLE_APPROVER");
    assert.match(inWorkspaceRes.reason, /PR workspace|untrusted/i);

    // 2. Symlinked allowed_signers outside repoDir must be rejected
    const symlinkSigners = path.join(gate.gateDir, "symlink_allowed_signers");
    fs.symlinkSync(gate.allowedSignersPath, symlinkSigners);
    const symlinkRes = evaluateManualCheck({
      repoDir,
      baseRef: "main",
      headRef: "HEAD",
      uiChanged: true,
      allowedSignersPath: symlinkSigners,
      repository: "KyPython/visit-taniti",
      pr: 305,
      headSha,
    });
    assert.equal(symlinkRes.ok, false);
    assert.equal(symlinkRes.code, "UNVERIFIABLE_APPROVER");

    // 3. Valid pinned allowed_signers outside repoDir advances past UNVERIFIABLE_APPROVER to OWNER_SIGNATURE_MISSING
    const pinnedNoSigRes = evaluateManualCheck({
      repoDir,
      baseRef: "main",
      headRef: "HEAD",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 306,
      headSha,
    });
    assert.equal(pinnedNoSigRes.ok, false);
    assert.equal(pinnedNoSigRes.code, "OWNER_SIGNATURE_MISSING");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
  }
});

// --- Slice 3: Canonical §7 / OSA Crypto Verification, Form (a)/(b), Volatility & Stateless Reevaluation ---

test("A11Y-7.2 / A11Y-7.3: Form (a) current @KyPython approving review with real OpenSSH signature passes and tolerates volatile review.id changes", () => {
  const { rootDir, repoDir, headSha } = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_TRUE_YAML },
    headFiles: { "src/App.tsx": "export function App() { return <button>Go</button>; }\n" },
  });
  const gate = createThrowawayGateSetup({ principal: "ky-owner" });

  try {
    const record = buildSampleDecisionRecord({
      repository: "KyPython/visit-taniti",
      pr: 55,
      head_sha: headSha,
      issued_at: "2026-12-15T10:00:00Z",
      expires_at: "2026-12-16T09:00:00Z",
    });
    const { signature } = signCanonicalRecord(gate.keyPath, record);
    const bodyPretty = formatSignedReviewBody(record, signature);

    const res1 = evaluateManualCheck({
      repoDir,
      baseRef: "main",
      headRef: "HEAD",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 55,
      headSha,
      now: "2026-12-15T12:00:00Z",
      reviews: [
        {
          id: 1001,
          user: { login: "KyPython" },
          state: "APPROVED",
          commit_id: headSha,
          submitted_at: "2026-12-15T10:05:00Z",
          body: bodyPretty,
        },
      ],
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.passed, true);
    assert.equal(res1.status, "VERIFIED");
    assert.equal(res1.code, "VERIFIED");
    assert.equal(res1.verdict, "pass");
    assert.equal(res1.conclusion, "success");
    assert.equal(res1.signerPrincipal, "ky-owner");
    assert.match(res1.keyFingerprint ?? "", /^SHA256:/);
    assert.equal(res1.evidenceForm, "github-review");
    assert.equal(res1.checkRun.conclusion, "success");
    assert.match(res1.reason, /signature verified against the key pinned on main/i);
    assert.doesNotMatch(res1.reason, /owner-authenticated|verified human approval/i);

    // Editing/resubmitting review with a different GitHub review.id, submitted_at, or A11Y armor wrapper stays valid on same head_sha
    const wrappedBody = [
      "-----BEGIN A11Y REVIEW SIGNATURE-----",
      JSON.stringify(record),
      signature,
      "-----END A11Y REVIEW SIGNATURE-----",
    ].join("\n");

    const res2 = evaluateManualCheck({
      repoDir,
      baseRef: "main",
      headRef: "HEAD",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 55,
      headSha,
      now: "2026-12-15T14:00:00Z",
      reviews: [
        {
          id: 999999,
          user: { login: "KyPython" },
          state: "APPROVED",
          commit_id: headSha,
          submitted_at: "2026-12-15T13:59:00Z",
          body: wrappedBody,
        },
      ],
    });

    assert.equal(res2.ok, true);
    assert.equal(res2.status, "VERIFIED");
    assert.equal(res2.conclusion, "success");
    assert.equal(res2.signerPrincipal, "ky-owner");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
  }
});

test("A11Y-7.2: Form (b) out-of-band signed artifact passes with matching evidence digest and fails on tampered digest or symlink", () => {
  const gate = createThrowawayGateSetup({ principal: "ky-owner" });
  const artifactDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-oob-artifact-"));

  try {
    const headSha = "f".repeat(40);
    const record = buildSampleDecisionRecord({
      repository: "KyPython/visit-taniti",
      pr: 77,
      head_sha: headSha,
      issued_at: "2026-12-15T10:00:00Z",
      expires_at: "2026-12-16T09:00:00Z",
    });
    const { canonical, signature } = signCanonicalRecord(gate.keyPath, record);
    const digest = `sha256:${crypto.createHash("sha256").update(canonical, "utf8").digest("hex")}`;

    const artifactPath = path.join(artifactDir, "a11y-review-artifact.json");
    fs.writeFileSync(
      artifactPath,
      JSON.stringify({ record, signature, evidence_digest: digest }, null, 2),
      "utf8",
    );

    const passRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 77,
      headSha,
      now: "2026-12-15T11:00:00Z",
      artifactPath,
    });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.status, "VERIFIED");
    assert.equal(passRes.conclusion, "success");
    assert.equal(passRes.evidenceForm, "signed-artifact");
    assert.equal(passRes.evidenceDigest, digest);

    // Tampered digest fails closed
    const badDigestRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 77,
      headSha,
      now: "2026-12-15T11:00:00Z",
      artifact: { record, signature, evidence_digest: `sha256:${"0".repeat(64)}` },
    });
    assert.equal(badDigestRes.ok, false);
    assert.notEqual(badDigestRes.conclusion, "success");

    // Symlinked artifactPath fails closed
    const symlinkArtifact = path.join(artifactDir, "symlink-artifact.json");
    fs.symlinkSync(artifactPath, symlinkArtifact);
    const symlinkRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 77,
      headSha,
      now: "2026-12-15T11:00:00Z",
      artifactPath: symlinkArtifact,
    });
    assert.equal(symlinkRes.ok, false);
    assert.notEqual(symlinkRes.conclusion, "success");
  } finally {
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
    fs.rmSync(artifactDir, { recursive: true, force: true });
  }
});

test("A11Y-3.3 / A11Y-7.3: stateless reevaluation transitions blocking -> success -> blocking on dismissal or new commit", () => {
  const gate = createThrowawayGateSetup({ principal: "ky-owner" });
  try {
    const sha1 = "1".repeat(40);
    const sha2 = "2".repeat(40);
    const record1 = buildSampleDecisionRecord({
      repository: "KyPython/visit-taniti",
      pr: 88,
      head_sha: sha1,
      issued_at: "2026-12-15T10:00:00Z",
      expires_at: "2026-12-16T09:00:00Z",
    });
    const { signature: sig1 } = signCanonicalRecord(gate.keyPath, record1);
    const body1 = formatSignedReviewBody(record1, sig1);

    // 1. Initially blocking (missing signature)
    const step1 = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 88,
      headSha: sha1,
      now: "2026-12-15T11:00:00Z",
      reviews: [],
    });
    assert.equal(step1.ok, false);
    assert.equal(step1.code, "OWNER_SIGNATURE_MISSING");

    // 2. Same head_sha receives valid @KyPython signed review -> success
    const step2 = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 88,
      headSha: sha1,
      now: "2026-12-15T11:05:00Z",
      reviews: [
        { id: 10, user: { login: "KyPython" }, state: "APPROVED", commit_id: sha1, body: body1 },
      ],
    });
    assert.equal(step2.ok, true);
    assert.equal(step2.conclusion, "success");

    // 3. Review dismissed at same head_sha -> reverts to blocking
    const step3 = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 88,
      headSha: sha1,
      now: "2026-12-15T11:10:00Z",
      reviews: [
        { id: 10, user: { login: "KyPython" }, state: "DISMISSED", dismissed: true, commit_id: sha1, body: body1 },
      ],
    });
    assert.equal(step3.ok, false);
    assert.equal(step3.code, "OWNER_SIGNATURE_MISSING");
    assert.notEqual(step3.conclusion, "success");

    // 4. New commit (sha2) invalidates stale sha1 review even if undismissed -> reverts to blocking
    const step4 = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 88,
      headSha: sha2,
      now: "2026-12-15T11:15:00Z",
      reviews: [
        { id: 10, user: { login: "KyPython" }, state: "APPROVED", commit_id: sha1, body: body1 },
      ],
    });
    assert.equal(step4.ok, false);
    assert.equal(step4.code, "OWNER_SIGNATURE_WRONG_SUBJECT");
    assert.notEqual(step4.conclusion, "success");
  } finally {
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
  }
});

// --- Slice 4: Reject, Tamper, Subject, Expiry/TTL, Replay, Revocation, Checks, Roles & Non-Self-Approval ---

test("A11Y-7.2 / A11Y-7.3: validly signed decision='reject' fails closed even when a signed approve also exists", () => {
  const gate = createThrowawayGateSetup({ principal: "ky-owner" });
  try {
    const headSha = "3".repeat(40);
    const approveRec = buildSampleDecisionRecord({
      repository: "KyPython/visit-taniti",
      pr: 91,
      head_sha: headSha,
      decision: "approve",
      nonce: "nonce-approve-1",
    });
    const rejectRec = buildSampleDecisionRecord({
      repository: "KyPython/visit-taniti",
      pr: 91,
      head_sha: headSha,
      decision: "reject",
      nonce: "nonce-reject-1",
    });
    const { signature: approveSig } = signCanonicalRecord(gate.keyPath, approveRec);
    const { signature: rejectSig } = signCanonicalRecord(gate.keyPath, rejectRec);

    const approveReview = {
      id: 1,
      user: { login: "KyPython" },
      state: "APPROVED",
      commit_id: headSha,
      submitted_at: "2026-12-15T10:05:00Z",
      body: formatSignedReviewBody(approveRec, approveSig),
    };
    const rejectReview = {
      id: 2,
      user: { login: "KyPython" },
      state: "CHANGES_REQUESTED",
      commit_id: headSha,
      submitted_at: "2026-12-15T10:10:00Z",
      body: formatSignedReviewBody(rejectRec, rejectSig),
    };

    const singleReject = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 91,
      headSha,
      now: "2026-12-15T11:00:00Z",
      reviews: [rejectReview],
    });
    assert.equal(singleReject.ok, false);
    assert.equal(singleReject.code, "OWNER_DECISION_REJECTED");
    assert.notEqual(singleReject.conclusion, "success");

    const approvePlusReject = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 91,
      headSha,
      now: "2026-12-15T11:00:00Z",
      reviews: [approveReview, rejectReview],
    });
    assert.equal(approvePlusReject.ok, false);
    assert.equal(approvePlusReject.code, "OWNER_DECISION_REJECTED");

    // Dismissed reject review does not block valid approve review
    const dismissedReject = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 91,
      headSha,
      now: "2026-12-15T11:00:00Z",
      reviews: [approveReview, { ...rejectReview, state: "DISMISSED", dismissed: true }],
    });
    assert.equal(dismissedReject.ok, true);
    assert.equal(dismissedReject.conclusion, "success");
  } finally {
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
  }
});

test("A11Y-7.2 / A11Y-7.3 / A11Y-7.5: unsigned GitHub approvals, PR-body YAML, checkboxes, and plain comments never satisfy check", () => {
  const gate = createThrowawayGateSetup({ principal: "ky-owner" });
  try {
    const headSha = "4".repeat(40);
    const unsignedRecord = buildSampleDecisionRecord({
      repository: "KyPython/visit-taniti",
      pr: 92,
      head_sha: headSha,
    });

    const cases = [
      {
        label: "unsigned @KyPython GitHub APPROVED",
        reviews: [{ id: 1, user: { login: "KyPython" }, state: "APPROVED", commit_id: headSha, body: "LGTM!" }],
      },
      {
        label: "PR-body YAML + checkboxes",
        prBody: "---\na11y_approved: true\napprover: KyPython\n---\n- [x] Keyboard-only pass\n- [x] NVDA/VoiceOver",
        reviews: [],
      },
      {
        label: "YAML + checkboxes in review body",
        reviews: [
          {
            id: 2,
            user: { login: "KyPython" },
            state: "APPROVED",
            commit_id: headSha,
            body: "```yaml\na11y_approved: true\n```\n- [x] All §7 checks passed",
          },
        ],
      },
      {
        label: "JSON record without SSHSIG armor",
        reviews: [
          {
            id: 3,
            user: { login: "KyPython" },
            state: "APPROVED",
            commit_id: headSha,
            body: `\`\`\`json\n${JSON.stringify(unsignedRecord, null, 2)}\n\`\`\``,
          },
        ],
      },
      {
        label: "plain non-SSHSIG fenced snippet in review comment",
        reviews: [
          {
            id: 4,
            user: { login: "KyPython" },
            state: "APPROVED",
            commit_id: headSha,
            body: "```json\n{not valid json}\n```\nLooks good",
          },
        ],
      },
    ];

    for (const c of cases) {
      const res = evaluateManualCheck({
        mode: "ui:true",
        uiChanged: true,
        gateDir: gate.gateDir,
        repository: "KyPython/visit-taniti",
        pr: 92,
        headSha,
        now: "2026-12-15T11:00:00Z",
        prBody: c.prBody,
        reviews: c.reviews,
      });
      assert.equal(res.ok, false, `${c.label} must fail closed`);
      assert.equal(res.code, "OWNER_SIGNATURE_MISSING", `${c.label} must report OWNER_SIGNATURE_MISSING`);
      assert.notEqual(res.conclusion, "success");
    }
  } finally {
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
  }
});

test("A11Y-7.2 / A11Y-7.3: tampered payload, wrong subject, wrong namespace, rogue key, PR-branch key swap, and missing ssh-keygen fail closed", () => {
  const { rootDir, repoDir, headSha } = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_TRUE_YAML },
  });
  const gate = createThrowawayGateSetup({ principal: "ky-owner" });
  const rogueGate = createThrowawayGateSetup({ principal: "ky-owner" });

  try {
    const baseRec = buildSampleDecisionRecord({
      repository: "KyPython/visit-taniti",
      pr: 93,
      head_sha: headSha,
    });
    const { signature: validSig } = signCanonicalRecord(gate.keyPath, baseRec);

    const runWithBody = (body, extraOpts = {}) =>
      evaluateManualCheck({
        repoDir,
        baseRef: "main",
        headRef: "HEAD",
        uiChanged: true,
        gateDir: gate.gateDir,
        repository: "KyPython/visit-taniti",
        pr: 93,
        headSha,
        now: "2026-12-15T11:00:00Z",
        reviews: [{ id: 1, user: { login: "KyPython" }, state: "APPROVED", commit_id: headSha, body }],
        ...extraOpts,
      });

    // 1. Mutated head_sha after signing -> invalid signature
    const mutatedRec = { ...baseRec, head_sha: "b".repeat(40) };
    assert.equal(runWithBody(formatSignedReviewBody(mutatedRec, validSig)).code, "OWNER_SIGNATURE_INVALID");

    // 2. Signed with wrong head_sha -> wrong subject
    const wrongShaRec = { ...baseRec, head_sha: "b".repeat(40) };
    const { signature: wrongShaSig } = signCanonicalRecord(gate.keyPath, wrongShaRec);
    assert.equal(runWithBody(formatSignedReviewBody(wrongShaRec, wrongShaSig)).code, "OWNER_SIGNATURE_WRONG_SUBJECT");

    // 3. Wrong PR number -> wrong subject
    const wrongPrRec = { ...baseRec, pr: 999 };
    const { signature: wrongPrSig } = signCanonicalRecord(gate.keyPath, wrongPrRec);
    assert.equal(runWithBody(formatSignedReviewBody(wrongPrRec, wrongPrSig)).code, "OWNER_SIGNATURE_WRONG_SUBJECT");

    // 4. Wrong repository -> wrong subject
    const wrongRepoRec = { ...baseRec, repository: "KyPython/other-repo" };
    const { signature: wrongRepoSig } = signCanonicalRecord(gate.keyPath, wrongRepoRec);
    assert.equal(runWithBody(formatSignedReviewBody(wrongRepoRec, wrongRepoSig)).code, "OWNER_SIGNATURE_WRONG_SUBJECT");

    // 5. Wrong purpose -> invalid record
    const wrongPurposeRec = { ...baseRec, purpose: "stage-approval" };
    const { signature: wrongPurposeSig } = signCanonicalRecord(gate.keyPath, wrongPurposeRec);
    assert.equal(runWithBody(formatSignedReviewBody(wrongPurposeRec, wrongPurposeSig)).code, "OWNER_SIGNATURE_INVALID");

    // 6. Wrong SSHSIG namespace -> invalid signature
    const { signature: wrongNsSig } = signCanonicalRecord(gate.keyPath, baseRec, "ai-governance-stage-approval@v1");
    assert.equal(runWithBody(formatSignedReviewBody(baseRec, wrongNsSig)).code, "OWNER_SIGNATURE_INVALID");

    // 7. Signed by rogue key NOT in pinned allowed_signers (even if PR branch adds rogue key inside repoDir)
    const prAllowedSigners = path.join(repoDir, ".a11y", "allowed_signers");
    fs.mkdirSync(path.dirname(prAllowedSigners), { recursive: true });
    fs.copyFileSync(rogueGate.allowedSignersPath, prAllowedSigners);
    const { signature: rogueSig } = signCanonicalRecord(rogueGate.keyPath, baseRec);

    const rogueWithPinnedRes = runWithBody(formatSignedReviewBody(baseRec, rogueSig));
    assert.equal(rogueWithPinnedRes.ok, false);
    assert.equal(rogueWithPinnedRes.code, "OWNER_SIGNATURE_INVALID");

    const rogueUsingPrBranchRes = runWithBody(formatSignedReviewBody(baseRec, rogueSig), {
      gateDir: undefined,
      allowedSignersPath: prAllowedSigners,
    });
    assert.equal(rogueUsingPrBranchRes.ok, false);
    assert.equal(rogueUsingPrBranchRes.code, "UNVERIFIABLE_APPROVER");

    // 8. Missing ssh-keygen binary -> HOLD / VERIFIER_UNAVAILABLE
    const outageRes = runWithBody(formatSignedReviewBody(baseRec, validSig), {
      sshKeygenPath: "/nonexistent/ssh-keygen-unavailable",
    });
    assert.equal(outageRes.ok, false);
    assert.equal(outageRes.status, "HOLD");
    assert.equal(outageRes.code, "VERIFIER_UNAVAILABLE");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
    fs.rmSync(rogueGate.gateDir, { recursive: true, force: true });
  }
});

test("A11Y-7.2 / A11Y-7.3 / A11Y-4.1: expiry, 24h TTL, nonce/replay, key revocation, checks/skills, and waiver/downgrade acks", () => {
  const { rootDir, repoDir, headSha } = createTempGitRepo({
    baseFiles: {
      ".a11y.yml": VALID_UI_TRUE_YAML,
      ".a11y-exempt.yml": "exemptions: []\n",
    },
    headFiles: {
      ".a11y.yml": VALID_UI_FALSE_YAML,
      ".a11y-exempt.yml": "# modified\nexemptions: []\n",
    },
  });
  const gate = createThrowawayGateSetup({ principal: "ky-owner" });

  try {
    const signAndEval = (recOverrides, evalOverrides = {}) => {
      const rec = buildSampleDecisionRecord({
        repository: "KyPython/visit-taniti",
        pr: 94,
        head_sha: headSha,
        ...recOverrides,
      });
      const { signature } = signCanonicalRecord(gate.keyPath, rec);
      return evaluateManualCheck({
        mode: "ui:true",
        uiChanged: true,
        gateDir: gate.gateDir,
        repository: "KyPython/visit-taniti",
        pr: 94,
        headSha,
        now: "2026-12-15T12:00:00Z",
        reviews: [
          {
            id: 1,
            user: { login: "KyPython" },
            state: "APPROVED",
            commit_id: headSha,
            body: formatSignedReviewBody(rec, signature),
          },
        ],
        ...evalOverrides,
      });
    };

    // 1. Expired timestamp
    assert.equal(
      signAndEval({ issued_at: "2026-12-15T10:00:00Z", expires_at: "2026-12-15T12:00:00Z" }).code,
      "OWNER_SIGNATURE_EXPIRED",
    );
    // 2. Future issued_at
    assert.equal(
      signAndEval({ issued_at: "2026-12-15T13:00:00Z", expires_at: "2026-12-15T14:00:00Z" }).code,
      "OWNER_SIGNATURE_EXPIRED",
    );
    // 3. Exact 24h MAX_REVIEW_TTL_MS passes; exceeding MAX_REVIEW_TTL_MS by 1s fails closed
    const issuedMs = Date.parse("2026-12-15T10:00:00Z");
    const exactTtlIso = new Date(issuedMs + MAX_REVIEW_TTL_MS).toISOString();
    const overTtlIso = new Date(issuedMs + MAX_REVIEW_TTL_MS + 1000).toISOString();
    assert.equal(
      signAndEval({ issued_at: "2026-12-15T10:00:00Z", expires_at: exactTtlIso }).ok,
      true,
    );
    assert.equal(
      signAndEval({ issued_at: "2026-12-15T10:00:00Z", expires_at: overTtlIso }).code,
      "OWNER_SIGNATURE_EXPIRED",
    );
    // 4. Empty or missing nonce
    assert.equal(signAndEval({ nonce: "   " }).code, "OWNER_SIGNATURE_INVALID");
    const noNonceRec = buildSampleDecisionRecord({ repository: "KyPython/visit-taniti", pr: 94, head_sha: headSha });
    delete noNonceRec.nonce;
    const { signature: noNonceSig } = signCanonicalRecord(gate.keyPath, noNonceRec);
    const noNonceRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 94,
      headSha,
      now: "2026-12-15T12:00:00Z",
      reviews: [
        { id: 1, user: { login: "KyPython" }, state: "APPROVED", commit_id: headSha, body: formatSignedReviewBody(noNonceRec, noNonceSig) },
      ],
    });
    assert.equal(noNonceRes.code, "OWNER_SIGNATURE_INVALID");

    // 5. Replayed nonce
    assert.equal(
      signAndEval({ nonce: "consumed-nonce-1" }, { usedNonces: ["consumed-nonce-1"] }).code,
      "OWNER_SIGNATURE_REPLAYED",
    );

    // 6. Revoked nonce
    assert.equal(
      signAndEval({ nonce: "revoked-nonce-1" }, { revokedNonces: ["revoked-nonce-1"] }).code,
      "OWNER_SIGNATURE_REVOKED",
    );

    // 7. Missing required §7 check
    assert.equal(
      signAndEval({
        checks: {
          "keyboard-only-pass": { status: "pass", steps: "1-9" },
          "nvda-voiceover-spot-check": { status: "pass", steps: "1-8" },
        },
      }).code,
      "OWNER_SIGNATURE_WRONG_SUBJECT",
    );

    // 8. Partial steps, empty/missing steps, bad step-map values, unjustified N/A, or failed check
    assert.equal(
      signAndEval({
        checks: {
          "keyboard-only-pass": { status: "pass", steps: "1-5" },
          "nvda-voiceover-spot-check": { status: "pass", steps: "1-8" },
          "visual-media-timing-cognitive-spot-check": { status: "pass", steps: "1-19" },
          protected_skills: [...REQUIRED_PROTECTED_SKILL_IDS],
        },
      }).code,
      "OWNER_CHECK_FAILED",
    );
    assert.equal(
      signAndEval({
        checks: {
          "keyboard-only-pass": { status: "pass" },
          "nvda-voiceover-spot-check": { status: "pass", steps: "1-8" },
          "visual-media-timing-cognitive-spot-check": { status: "pass", steps: "1-19" },
          protected_skills: [...REQUIRED_PROTECTED_SKILL_IDS],
        },
      }).code,
      "OWNER_CHECK_FAILED",
    );
    assert.equal(
      signAndEval({
        checks: {
          "keyboard-only-pass": {
            status: "pass",
            steps: { 1: true, 2: false, 3: "fail", 4: "pass", 5: "pass", 6: "pass", 7: "pass", 8: "pass", 9: "pass" },
          },
          "nvda-voiceover-spot-check": { status: "pass", steps: "1-8" },
          "visual-media-timing-cognitive-spot-check": { status: "pass", steps: "1-19" },
          protected_skills: [...REQUIRED_PROTECTED_SKILL_IDS],
        },
      }).code,
      "OWNER_CHECK_FAILED",
    );
    assert.equal(
      signAndEval({
        checks: {
          "keyboard-only-pass": {
            status: "pass",
            steps: { 1: "pass", 2: "na", 3: "pass", 4: "pass", 5: "pass", 6: "pass", 7: "pass", 8: "pass", 9: "pass" },
          },
          "nvda-voiceover-spot-check": { status: "pass", steps: "1-8" },
          "visual-media-timing-cognitive-spot-check": { status: "pass", steps: "1-19" },
          protected_skills: [...REQUIRED_PROTECTED_SKILL_IDS],
        },
      }).code,
      "OWNER_CHECK_FAILED",
    );
    assert.equal(
      signAndEval({
        checks: {
          "keyboard-only-pass": { status: "na" },
          "nvda-voiceover-spot-check": { status: "pass", steps: "1-8" },
          "visual-media-timing-cognitive-spot-check": { status: "pass", steps: "1-19" },
          protected_skills: [...REQUIRED_PROTECTED_SKILL_IDS],
        },
      }).code,
      "OWNER_CHECK_FAILED",
    );
    assert.equal(
      signAndEval({
        checks: {
          "keyboard-only-pass": { status: "fail", steps: "1-9" },
          "nvda-voiceover-spot-check": { status: "pass", steps: "1-8" },
          "visual-media-timing-cognitive-spot-check": { status: "pass", steps: "1-19" },
          protected_skills: [...REQUIRED_PROTECTED_SKILL_IDS],
        },
      }).code,
      "OWNER_CHECK_FAILED",
    );

    // Justified N/A, 1-8 active checks + justified step-map N/A pass cleanly
    assert.equal(
      signAndEval({
        checks: {
          "keyboard-only-pass": { status: "na", justification: "No interactive controls added" },
          "nvda-voiceover-spot-check": { status: "pass", steps: "1-7" },
          "visual-media-timing-cognitive-spot-check": {
            status: "pass",
            steps: {
              ...Object.fromEntries(Array.from({ length: 18 }, (_, i) => [String(i + 1), "verified"])),
              19: { status: "na", justification: "No form inputs added" },
            },
          },
          protected_skills: [...REQUIRED_PROTECTED_SKILL_IDS],
        },
      }).ok,
      true,
    );

    // Protected skills required by default (requireProtectedSkills defaults to true);
    // disabling via requireProtectedSkills: false allows omission while omitting skills claim in reason
    const checksWithoutSkills = {
      "keyboard-only-pass": { status: "pass", steps: "1-9" },
      "nvda-voiceover-spot-check": { status: "pass", steps: "1-8" },
      "visual-media-timing-cognitive-spot-check": { status: "pass", steps: "1-19" },
    };
    assert.equal(signAndEval({ checks: checksWithoutSkills }).code, "OWNER_CHECK_FAILED");
    const optOutSkillsRes = signAndEval(
      { checks: checksWithoutSkills },
      { requireProtectedSkills: false },
    );
    assert.equal(optOutSkillsRes.ok, true);
    assert.doesNotMatch(optOutSkillsRes.reason, /protected skills:/i);

    // 9. Waiver + UI downgrade repo requires waiver-approval & ui-downgrade-approval
    const govMissingAck = signAndEval(
      {},
      { repoDir, baseRef: "main", headRef: "HEAD", uiChanged: false },
    );
    assert.equal(govMissingAck.ok, false);
    assert.equal(govMissingAck.code, "OWNER_SIGNATURE_WRONG_SUBJECT");

    const govValidAck = signAndEval(
      {
        checks: {
          "waiver-approval": { status: "pass" },
          "ui-downgrade-approval": { status: "pass" },
          protected_skills: [...REQUIRED_PROTECTED_SKILL_IDS],
        },
      },
      { repoDir, baseRef: "main", headRef: "HEAD", uiChanged: false },
    );
    assert.equal(govValidAck.ok, true);
    assert.equal(govValidAck.conclusion, "success");

    // 10. Revoked key in pinned revoked_keys (-r) -> OWNER_SIGNATURE_REVOKED
    fs.writeFileSync(gate.revokedKeysPath, `${gate.pubLine}\n`, "utf8");
    const revokedKeyRes = signAndEval({});
    assert.equal(revokedKeyRes.ok, false);
    assert.equal(revokedKeyRes.code, "OWNER_SIGNATURE_REVOKED");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
  }
});

test("A11Y-7.2 / A11Y-7.5: pinned roles.yml, delegations.yml, and non_self_approval enforce approver authorization", () => {
  const gate = createThrowawayGateSetup({ principal: "ky-owner" });
  const coderGate = createThrowawayGateSetup({ principal: "antigravity" });
  try {
    const headSha = "5".repeat(40);
    fs.writeFileSync(
      path.join(gate.gateDir, "roles.yml"),
      [
        "version: 1",
        "owner: KyPython",
        "spec_paths:",
        "  - specs/",
        "roles:",
        "  spec-author:",
        "    identities:",
        "      - kiro-agent[bot]",
        "      - KyPython",
        "  coder:",
        "    identities:",
        "      - antigravity",
        "  approver:",
        "    identities:",
        "      - KyPython",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(gate.gateDir, "delegations.yml"),
      [
        "version: 1",
        "delegations:",
        "  del-1:",
        "    identity: antigravity",
        "    repository: KyPython/visit-taniti",
        "    issue: \"55\"",
        "    spec_folders:",
        "      - specs/accessibility-enforcement",
        "    issued: \"2026-12-10T00:00:00Z\"",
        "    expires: \"2026-12-20T00:00:00Z\"",
        "    revoked: false",
      ].join("\n"),
      "utf8",
    );

    const record = buildSampleDecisionRecord({
      repository: "KyPython/visit-taniti",
      pr: 95,
      head_sha: headSha,
    });
    const { signature } = signCanonicalRecord(gate.keyPath, record);

    // 1. Coder / spec-author login cannot submit Form (a) approval even with spec-author delegation
    const nonApproverLogin = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 95,
      headSha,
      now: "2026-12-15T12:00:00Z",
      reviews: [
        {
          id: 1,
          user: { login: "antigravity" },
          state: "APPROVED",
          commit_id: headSha,
          body: formatSignedReviewBody(record, signature),
        },
      ],
    });
    assert.equal(nonApproverLogin.ok, false);
    assert.equal(nonApproverLogin.code, "OWNER_APPROVER_UNAUTHORIZED");

    // 2. Coder principal enrolled in allowed_signers is rejected by roles.yml policy
    const coderPubLine = fs.readFileSync(coderGate.allowedSignersPath, "utf8");
    const combinedSigners = path.join(gate.gateDir, "combined_allowed_signers");
    fs.writeFileSync(
      combinedSigners,
      `${fs.readFileSync(gate.allowedSignersPath, "utf8")}\n${coderPubLine}`,
      "utf8",
    );
    const { signature: coderSig } = signCanonicalRecord(coderGate.keyPath, record);
    const coderPrincipalRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      allowedSignersPath: combinedSigners,
      repository: "KyPython/visit-taniti",
      pr: 95,
      headSha,
      now: "2026-12-15T12:00:00Z",
      reviews: [
        {
          id: 2,
          user: { login: "KyPython" },
          state: "APPROVED",
          commit_id: headSha,
          body: formatSignedReviewBody(record, coderSig),
        },
      ],
    });
    assert.equal(coderPrincipalRes.ok, false);
    assert.equal(coderPrincipalRes.code, "OWNER_APPROVER_UNAUTHORIZED");

    // 3. Self-approval fails closed when nonSelfApproval is enabled
    const selfDisallowed = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 95,
      headSha,
      prAuthor: "KyPython",
      nonSelfApproval: true,
      now: "2026-12-15T12:00:00Z",
      reviews: [
        {
          id: 3,
          user: { login: "KyPython" },
          state: "APPROVED",
          commit_id: headSha,
          body: formatSignedReviewBody(record, signature),
        },
      ],
    });
    assert.equal(selfDisallowed.ok, false);
    assert.equal(selfDisallowed.code, "SELF_APPROVAL_DISALLOWED");

    // 4. Valid @KyPython review when prAuthor is coder ("antigravity") passes with nonSelfApproval: true
    const validNonSelf = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 95,
      headSha,
      prAuthor: "antigravity",
      nonSelfApproval: true,
      now: "2026-12-15T12:00:00Z",
      reviews: [
        {
          id: 4,
          user: { login: "KyPython" },
          state: "APPROVED",
          commit_id: headSha,
          body: formatSignedReviewBody(record, signature),
        },
      ],
    });
    assert.equal(validNonSelf.ok, true);
    assert.equal(validNonSelf.conclusion, "success");

    // 5. Symlinked or in-repo roles.yml / delegations.yml fails closed as UNVERIFIABLE_APPROVER
    const symlinkRoles = path.join(gate.gateDir, "symlink_roles.yml");
    fs.symlinkSync(path.join(gate.gateDir, "roles.yml"), symlinkRoles);
    const symlinkRolesRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      rolesPath: symlinkRoles,
      repository: "KyPython/visit-taniti",
      pr: 95,
      headSha,
    });
    assert.equal(symlinkRolesRes.ok, false);
    assert.equal(symlinkRolesRes.code, "UNVERIFIABLE_APPROVER");

    // 6. Prototype pollution keys in signed JSON / artifact fail closed
    const protoArtifact = '{"record":{"__proto__":{"polluted":true},"purpose":"a11y-human-review"},"signature":"-----BEGIN SSH SIGNATURE-----\\nAAAA\\n-----END SSH SIGNATURE-----"}';
    const protoRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 95,
      headSha,
      artifact: protoArtifact,
    });
    assert.equal(protoRes.ok, false);
    assert.equal(protoRes.code, "OWNER_SIGNATURE_INVALID");
    assert.equal(Object.prototype.polluted, undefined);

    // 7. Pinned roles.yml with non_self_approval: true disallows self-approval on Form (b) artifact too
    const strictRolesPath = path.join(gate.gateDir, "strict_roles.yml");
    fs.writeFileSync(
      strictRolesPath,
      [
        "version: 1",
        "owner: KyPython",
        "non_self_approval: true",
        "roles:",
        "  approver:",
        "    identities:",
        "      - KyPython",
      ].join("\n"),
      "utf8",
    );
    const selfArtifactRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      rolesPath: strictRolesPath,
      repository: "KyPython/visit-taniti",
      pr: 95,
      headSha,
      prAuthor: "ky-owner",
      now: "2026-12-15T12:00:00Z",
      artifact: { record, signature },
    });
    assert.equal(selfArtifactRes.ok, false);
    assert.equal(selfArtifactRes.code, "SELF_APPROVAL_DISALLOWED");

    const ownerAliasSelfRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      rolesPath: strictRolesPath,
      repository: "KyPython/visit-taniti",
      pr: 95,
      headSha,
      prAuthor: "KyPython",
      now: "2026-12-15T12:00:00Z",
      artifact: { record, signature },
    });
    assert.equal(ownerAliasSelfRes.ok, false);
    assert.equal(ownerAliasSelfRes.code, "SELF_APPROVAL_DISALLOWED");

    // 8. Non-string declaredPrincipal (e.g. null-prototype object) returns clean OWNER_SIGNATURE_INVALID without throwing
    const nonStringPrincipalRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 95,
      headSha,
      now: "2026-12-15T12:00:00Z",
      artifact: { record, signature, principal: Object.create(null) },
    });
    assert.equal(nonStringPrincipalRes.ok, false);
    assert.equal(nonStringPrincipalRes.code, "OWNER_SIGNATURE_INVALID");

    // 9. Unquoted namespaces= in allowed_signers restricted to another namespace fails closed as UNVERIFIABLE_APPROVER
    const otherNsSigners = path.join(gate.gateDir, "other_ns_allowed_signers");
    fs.writeFileSync(otherNsSigners, `ky-owner namespaces=ai-governance-stage-approval@v1 ${gate.pubLine}\n`, "utf8");
    const otherNsRes = evaluateManualCheck({
      mode: "ui:true",
      uiChanged: true,
      allowedSignersPath: otherNsSigners,
      repository: "KyPython/visit-taniti",
      pr: 95,
      headSha,
    });
    assert.equal(otherNsRes.ok, false);
    assert.equal(otherNsRes.code, "UNVERIFIABLE_APPROVER");
  } finally {
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
    fs.rmSync(coderGate.gateDir, { recursive: true, force: true });
  }
});

// --- Slice 5: CLI Execution, Safe Multiline GITHUB_OUTPUT Heredoc, Step Summary & Symlink Refusal ---

test("A11Y-1.10 / A11Y-7.4 / A11Y-7.5 / A11Y-7.2: CLI subprocess runs from external cwd, emits ordered summary and safe heredoc GITHUB_OUTPUT, and refuses symlinks", () => {
  const { rootDir, repoDir, headSha } = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_FALSE_YAML },
    headFiles: { "docs/notes.md": "# Notes\n" },
  });
  const gate = createThrowawayGateSetup({ principal: "ky-owner" });
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-cli-out-"));
  const cliCwd = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-cli-cwd-"));

  const runCliSubprocess = (args) =>
    spawnSync(process.execPath, [MANUAL_CHECK_CLI_PATH, ...args], {
      cwd: cliCwd,
      encoding: "utf8",
    });

  try {
    // 1. NOT_APPLICABLE via CLI on ui:false git repo -> exit 0 + GITHUB_OUTPUT + ordered step summary
    const naOutput = path.join(outDir, "na.output");
    const naSummary = path.join(outDir, "na.summary.md");
    const naProc = runCliSubprocess([
      "--repo-dir",
      repoDir,
      "--base-ref",
      "main",
      "--head-ref",
      "HEAD",
      "--repository",
      "KyPython/ai-governance",
      "--pr",
      "12",
      "--head-sha",
      headSha,
      "--github-output",
      naOutput,
      "--step-summary",
      naSummary,
    ]);
    assert.equal(naProc.status, 0, `CLI N/A stderr: ${naProc.stderr}`);
    const naJson = JSON.parse(naProc.stdout);
    assert.equal(naJson.status, "NOT_APPLICABLE");
    assert.equal(naJson.conclusion, "success");

    const naOutText = fs.readFileSync(naOutput, "utf8");
    assert.match(naOutText, /^ok=true$/m);
    assert.match(naOutText, /^code=NOT_APPLICABLE$/m);
    assert.match(naOutText, /^conclusion=success$/m);
    assert.match(naOutText, /summary_markdown<<ghadelimiter_[0-9a-f]{32}\n/);

    const naSumText = fs.readFileSync(naSummary, "utf8");
    const headings = [
      "## 1. Verdict and completeness",
      "## 2. Per-URL axe and Lighthouse results",
      "## 3. Stage errors",
      "## 4. Active exemptions",
      "## 5. Artifact reference",
    ];
    let lastPos = -1;
    for (const h of headings) {
      const idx = naSumText.indexOf(h);
      assert.ok(idx > lastPos, `Missing or out-of-order heading: ${h}`);
      lastPos = idx;
    }

    // 2. UNVERIFIABLE_APPROVER when no gateDir/allowed_signers -> exit 1
    const unvOutput = path.join(outDir, "unv.output");
    const unvSummary = path.join(outDir, "unv.summary.md");
    const unvProc = runCliSubprocess([
      "--mode",
      "ui:true",
      "--ui-changed",
      "true",
      "--repository",
      "KyPython/visit-taniti",
      "--pr",
      "13",
      "--head-sha",
      "a".repeat(40),
      "--github-output",
      unvOutput,
      "--step-summary",
      unvSummary,
    ]);
    assert.equal(unvProc.status, 1);
    const unvJson = JSON.parse(unvProc.stdout);
    assert.equal(unvJson.code, "UNVERIFIABLE_APPROVER");
    assert.match(fs.readFileSync(unvOutput, "utf8"), /^code=UNVERIFIABLE_APPROVER$/m);
    assert.match(fs.readFileSync(unvSummary, "utf8"), /UNVERIFIABLE_APPROVER/);

    // 3. Valid signed Form (a) via --reviews-json & Form (b) via --artifact-path -> exit 0 + safe heredoc
    const uiSha = "9".repeat(40);
    const record = buildSampleDecisionRecord({
      repository: "KyPython/visit-taniti",
      pr: 14,
      head_sha: uiSha,
      nonce: "cli-nonce-1",
    });
    const { canonical, signature } = signCanonicalRecord(gate.keyPath, record);
    const reviewsArg = JSON.stringify([
      {
        id: 707,
        user: { login: "KyPython" },
        state: "APPROVED",
        commit_id: uiSha,
        body: formatSignedReviewBody(record, signature),
      },
    ]);

    const passOutput = path.join(outDir, "pass.output");
    const passSummary = path.join(outDir, "pass.summary.md");
    const passProc = runCliSubprocess([
      "--mode",
      "ui:true",
      "--ui-changed",
      "true",
      "--changed-files-json",
      JSON.stringify(["src/App.tsx"]),
      "--gate-dir",
      gate.gateDir,
      "--repository",
      "KyPython/visit-taniti",
      "--pr",
      "14",
      "--head-sha",
      uiSha,
      "--pr-author",
      "antigravity",
      "--now",
      "2026-12-15T12:00:00Z",
      "--required-checks-json",
      JSON.stringify(SECTION_7_PROCEDURES),
      "--reviews-json",
      reviewsArg,
      "--github-output",
      passOutput,
      "--step-summary",
      passSummary,
    ]);
    assert.equal(passProc.status, 0, `CLI pass stderr: ${passProc.stderr}`);
    const passJson = JSON.parse(passProc.stdout);
    assert.equal(passJson.ok, true);
    assert.equal(passJson.status, "VERIFIED");
    assert.equal(passJson.conclusion, "success");
    assert.equal(passJson.signerPrincipal, "ky-owner");

    const passOutText = fs.readFileSync(passOutput, "utf8");
    assert.match(passOutText, /^ok=true$/m);
    assert.match(passOutText, /^status=VERIFIED$/m);
    assert.match(passOutText, /^signer_principal=ky-owner$/m);
    assert.match(passOutText, /summary_markdown<<ghadelimiter_[0-9a-f]{32}\n/);

    // Form (b) --artifact-path (fails closed if explicit --revoked-keys does not exist; passes once present)
    const artifactPath = path.join(outDir, "signed-artifact.json");
    const digest = `sha256:${crypto.createHash("sha256").update(canonical, "utf8").digest("hex")}`;
    fs.writeFileSync(artifactPath, JSON.stringify({ record, signature, evidence_digest: digest }), "utf8");
    const missingRevProc = runCliSubprocess([
      "--mode",
      "ui:true",
      "--ui-changed",
      "true",
      "--allowed-signers",
      gate.allowedSignersPath,
      "--revoked-keys",
      gate.revokedKeysPath,
      "--repository",
      "KyPython/visit-taniti",
      "--pr",
      "14",
      "--head-sha",
      uiSha,
      "--now",
      "2026-12-15T12:00:00Z",
      "--artifact-path",
      artifactPath,
    ]);
    assert.equal(missingRevProc.status, 1);
    assert.equal(JSON.parse(missingRevProc.stdout).code, "UNVERIFIABLE_APPROVER");

    fs.writeFileSync(gate.revokedKeysPath, "# Empty revocation list\n", "utf8");
    const artProc = runCliSubprocess([
      "--mode",
      "ui:true",
      "--ui-changed",
      "true",
      "--allowed-signers",
      gate.allowedSignersPath,
      "--revoked-keys",
      gate.revokedKeysPath,
      "--repository",
      "KyPython/visit-taniti",
      "--pr",
      "14",
      "--head-sha",
      uiSha,
      "--now",
      "2026-12-15T12:00:00Z",
      "--artifact-path",
      artifactPath,
    ]);
    assert.equal(artProc.status, 0, `CLI artifact stderr: ${artProc.stderr}`);
    assert.equal(JSON.parse(artProc.stdout).evidenceForm, "signed-artifact");

    // 4. Refuse symlinked --github-output and --step-summary without modifying targets
    const realTarget = path.join(outDir, "victim.txt");
    fs.writeFileSync(realTarget, "DO_NOT_TOUCH\n", "utf8");
    const symOut = path.join(outDir, "sym.output");
    fs.symlinkSync(realTarget, symOut);
    const symOutProc = runCliSubprocess([
      "--mode",
      "ui:false",
      "--ui-changed",
      "false",
      "--github-output",
      symOut,
    ]);
    assert.equal(symOutProc.status, 1);
    assert.equal(fs.readFileSync(realTarget, "utf8"), "DO_NOT_TOUCH\n");

    const symSum = path.join(outDir, "sym.summary");
    fs.symlinkSync(realTarget, symSum);
    const symSumProc = runCliSubprocess([
      "--mode",
      "ui:false",
      "--ui-changed",
      "false",
      "--step-summary",
      symSum,
    ]);
    assert.equal(symSumProc.status, 1);
    assert.equal(fs.readFileSync(realTarget, "utf8"), "DO_NOT_TOUCH\n");

    // 5. Reject unknown CLI option and invalid --ui-changed, while --help returns 0
    const badOptProc = runCliSubprocess(["--unknown-flag"]);
    assert.equal(badOptProc.status, 1);
    const badBoolProc = runCliSubprocess(["--mode", "ui:true", "--ui-changed", "maybe"]);
    assert.equal(badBoolProc.status, 1);
    const helpProc = runCliSubprocess(["--help"]);
    assert.equal(helpProc.status, 0);
    assert.match(helpProc.stdout, /Usage: manual-check\.js/);
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.rmSync(cliCwd, { recursive: true, force: true });
  }
});
