import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  LIGHTHOUSE_MIN_SCORE,
  REQUIRED_WAIVER_FIELDS,
  WaiverValidationError,
  applyWaivers,
  assessExemptFileChange,
  canonicalizeRuntimeUrl,
  evaluateAccessibilityWithWaivers,
  evaluateLighthouseIndependent,
  loadBaseWaivers,
  validateWaivers,
} from "../../scripts/accessibility/waivers.js";

const NOW_ISO = "2026-12-15T12:00:00Z";
const NOW = new Date(NOW_ISO);

describe("A11Y-4.3: validateWaivers strict schema and blanket rejection", () => {
  it("A11Y-4.3: exposes the exact 7-field §4 schema (without legacy 'scope') and treats missing base file as empty waivers", () => {
    assert.deepEqual(REQUIRED_WAIVER_FIELDS, [
      "repository",
      "url",
      "rule",
      "reason",
      "approver",
      "created",
      "expires",
    ]);

    const missingRes = validateWaivers(null, { now: NOW });
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.valid, true);
    assert.equal(missingRes.exists, false);
    assert.deepEqual(missingRes.active, []);
    assert.deepEqual(missingRes.waivers, []);
    assert.deepEqual(missingRes.errors, []);

    const emptyListRes = validateWaivers("exemptions: []\n", { now: NOW });
    assert.equal(emptyListRes.ok, true);
    assert.equal(emptyListRes.valid, true);
    assert.equal(emptyListRes.exists, true);
    assert.deepEqual(emptyListRes.active, []);
    assert.deepEqual(emptyListRes.errors, []);
  });

  it("A11Y-4.3: parses valid §4 waiver entries, preserves query and hash routes, and supports ISO dates and zoned timestamps", () => {
    const yaml = `
exemptions:
  - repository: "KyPython/visit-taniti"
    url: "HTTP://LOCALHOST:80/checkout?step=2&mode=guest#/payment/review"
    rule: "color-contrast"
    reason: "Third-party embed contrast fix scheduled in #412"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2027-01-15"
  - repository: "KyLamportLogic/.github"
    url: "http://127.0.0.1:4173/#/settings?tab=security"
    rule: "label-content-name-mismatch"
    reason: "Legacy widget migration"
    approver: "@KyPython"
    created: "2024-02-29T08:30:00+02:00"
    expires: "2026-12-15T12:00:01Z"
`;
    const res = validateWaivers(yaml, { now: NOW });
    assert.equal(res.ok, true, `unexpected errors: ${res.errors.join("; ")}`);
    assert.equal(res.valid, true);
    assert.equal(res.active.length, 2);
    assert.equal(res.rejected.length, 0);

    assert.equal(res.active[0].repository, "KyPython/visit-taniti");
    assert.equal(res.active[0].normalizedUrl, "http://localhost/checkout?step=2&mode=guest#/payment/review");
    assert.equal(res.active[0].rule, "color-contrast");
    assert.equal(res.active[1].normalizedUrl, "http://127.0.0.1:4173/#/settings?tab=security");
    assert.equal(res.active[1].rule, "label-content-name-mismatch");
  });

  it("A11Y-4.3: rejects entries missing any required field or containing legacy 'scope' or unknown keys", () => {
    const baseEntry = {
      repository: "KyPython/visit-taniti",
      url: "http://localhost:4173/legacy",
      rule: "color-contrast",
      reason: "Legacy widget",
      approver: "KyPython",
      created: "2026-12-01",
      expires: "2027-01-01",
    };

    for (const missingField of REQUIRED_WAIVER_FIELDS) {
      const clone = { ...baseEntry };
      delete clone[missingField];
      const res = validateWaivers({ exemptions: [clone] }, { now: NOW });
      assert.equal(res.ok, false, `expected failure when '${missingField}' is omitted`);
      assert.equal(res.active.length, 0);
      assert.equal(res.rejected.length, 1);
    }

    const withLegacyScope = validateWaivers(
      `exemptions:\n  - scope: "http://localhost:4173/legacy"\n    repository: "KyPython/visit-taniti"\n    url: "http://localhost:4173/legacy"\n    rule: "color-contrast"\n    reason: "Legacy"\n    approver: "KyPython"\n    created: "2026-12-01"\n    expires: "2027-01-01"\n`,
      { now: NOW },
    );
    assert.equal(withLegacyScope.ok, false);
    assert.equal(withLegacyScope.active.length, 0);

    const withUnknownKey = validateWaivers(
      `exemptions:\n  - repository: "KyPython/visit-taniti"\n    url: "http://localhost:4173/legacy"\n    rule_id: "color-contrast"\n    reason: "Legacy"\n    approver: "KyPython"\n    created: "2026-12-01"\n    expires: "2027-01-01"\n`,
      { now: NOW },
    );
    assert.equal(withUnknownKey.ok, false);
    assert.equal(withUnknownKey.active.length, 0);
  });

  it("A11Y-4.3: rejects blanket rules, globs, regexes, placeholders, and non-exact local URLs", () => {
    const valid = {
      repository: "KyPython/visit-taniti",
      url: "http://localhost:4173/page",
      rule: "color-contrast",
      reason: "Scoped waiver",
      approver: "KyPython",
      created: "2026-12-01",
      expires: "2027-01-01",
    };

    for (const badRule of [
      "*",
      "color-*",
      "color-contrast?",
      "/color-contrast/",
      "color|contrast",
      "color contrast",
      "all",
      "any",
      "global",
      "",
      "   ",
      "-bad",
      "bad--rule",
      123,
    ]) {
      const res = validateWaivers({ exemptions: [{ ...valid, rule: badRule }] }, { now: NOW });
      assert.equal(res.ok, false, `expected rule ${JSON.stringify(badRule)} to be rejected`);
      assert.equal(res.active.length, 0);
    }

    for (const badUrl of [
      "*",
      "/*",
      "/page",
      "http://localhost:4173/*",
      "http://localhost:4173/items/*/edit",
      "http://localhost:4173/items?q=*",
      "http://localhost:4173/#/tab/*",
      "http://localhost:4173/page?",
      "https://localhost:4173/page",
      "http://example.com/page",
      "http://user:pass@localhost:4173/page",
      "http://[::1]:4173/page",
      "",
    ]) {
      const res = validateWaivers({ exemptions: [{ ...valid, url: badUrl }] }, { now: NOW });
      assert.equal(res.ok, false, `expected url ${JSON.stringify(badUrl)} to be rejected`);
      assert.equal(res.active.length, 0);
    }

    for (const badRepo of [
      "*/*",
      "KyPython/*",
      "KyPython",
      "KyPython/a/b",
      "../evil",
      "KyPython/.",
      "KyPython/..",
      "KyPython/my repo",
      "",
    ]) {
      const res = validateWaivers({ exemptions: [{ ...valid, repository: badRepo }] }, { now: NOW });
      assert.equal(res.ok, false, `expected repository ${JSON.stringify(badRepo)} to be rejected`);
      assert.equal(res.active.length, 0);
    }

    for (const badApprover of [
      "",
      "   ",
      "*",
      "TBD",
      "todo",
      "none",
      "N/A",
      "unknown",
      "placeholder",
      "kiro-agent[bot]",
      "bot",
      "---",
      "@",
    ]) {
      const res = validateWaivers({ exemptions: [{ ...valid, approver: badApprover }] }, { now: NOW });
      assert.equal(res.ok, false, `expected approver ${JSON.stringify(badApprover)} to be rejected`);
      assert.equal(res.active.length, 0);
    }
  });

  it("A11Y-4.3: validates real ISO calendar dates, requires timezone on timestamps, enforces expires >= created, and rejects expired entries deterministically", () => {
    const valid = {
      repository: "KyPython/visit-taniti",
      url: "http://localhost:4173/page",
      rule: "color-contrast",
      reason: "Scoped waiver",
      approver: "KyPython",
      created: "2026-12-01",
      expires: "2027-01-01",
    };

    for (const badDate of [
      "2026-02-30",
      "2026-02-29", // 2026 is not a leap year
      "2026-04-31",
      "2026-13-01",
      "2026-00-10",
      "2026/12/01",
      "2026-12-1",
      "2026-12-31T23:59:59", // missing timezone offset/Z
      "2026-02-30T00:00:00Z",
      "2026-12-31T24:00:00Z",
      "Oct 14, 2026",
      "",
    ]) {
      const badCreated = validateWaivers({ exemptions: [{ ...valid, created: badDate }] }, { now: NOW });
      assert.equal(badCreated.ok, false, `expected invalid created '${badDate}' to fail`);
      const badExpires = validateWaivers({ exemptions: [{ ...valid, expires: badDate }] }, { now: NOW });
      assert.equal(badExpires.ok, false, `expected invalid expires '${badDate}' to fail`);
    }

    // expires < created must fail closed even if expires is in the future relative to `now`
    const inverted = validateWaivers(
      {
        exemptions: [{ ...valid, created: "2027-02-01", expires: "2027-01-15" }],
      },
      { now: NOW },
    );
    assert.equal(inverted.ok, false);
    assert.equal(inverted.active.length, 0);
    assert.match(inverted.errors[0], /expires/i);

    // Deterministic expiry check against injected `now` (exact boundary <= now expires)
    const boundaryYaml = `
exemptions:
  - repository: "KyPython/visit-taniti"
    url: "http://localhost:4173/page"
    rule: "color-contrast"
    reason: "Timeboxed"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2026-12-15T12:00:00Z"
`;
    const activeBefore = validateWaivers(boundaryYaml, { now: new Date("2026-12-15T11:59:59Z") });
    assert.equal(activeBefore.ok, true);
    assert.equal(activeBefore.active.length, 1);

    const expiredAtExact = validateWaivers(boundaryYaml, { now: new Date("2026-12-15T12:00:00Z") });
    assert.equal(expiredAtExact.ok, false);
    assert.equal(expiredAtExact.active.length, 0);
    assert.equal(expiredAtExact.expired.length, 1);
    assert.match(expiredAtExact.errors[0], /expired/i);

    assert.throws(() => validateWaivers(boundaryYaml, { now: new Date("not-a-date") }), WaiverValidationError);
  });

  it("A11Y-4.3: fails closed on unparseable YAML, empty present file, non-plain-object entries, and __proto__ keys", () => {
    for (const badYaml of [
      "",
      "   \n# comment only\n",
      "exemptions:\n\t- repository: 'KyPython/demo'\n",
      "exemptions: null\n",
      "waivers: []\n",
      "- just-a-list\n",
      "exemptions:\n  - 'just-a-string'\n",
      "exemptions:\n  - __proto__:\n      admin: true\n",
      "exemptions:\n  - repository: 'KyPython/demo'\n    repository: 'KyPython/demo'\n",
    ]) {
      const res = validateWaivers(badYaml, { now: NOW });
      assert.equal(res.ok, false, `expected fail-closed on YAML: ${JSON.stringify(badYaml)}`);
      assert.equal(res.active.length, 0);
    }

    const polluted = JSON.parse('{"exemptions":[{"__proto__":{"polluted":true},"repository":"KyPython/demo","url":"http://localhost:4173/","rule":"color-contrast","reason":"r","approver":"KyPython","created":"2026-12-01","expires":"2027-01-01"}]}');
    const pollutedRes = validateWaivers(polluted, { now: NOW });
    assert.equal(pollutedRes.ok, false);
    assert.equal(pollutedRes.active.length, 0);

    class NonPlainEntry {
      constructor() {
        this.repository = "KyPython/demo";
        this.url = "http://localhost:4173/";
        this.rule = "color-contrast";
        this.reason = "r";
        this.approver = "KyPython";
        this.created = "2026-12-01";
        this.expires = "2027-01-01";
      }
    }
    const classRes = validateWaivers({ exemptions: [new NonPlainEntry()] }, { now: NOW });
    assert.equal(classRes.ok, false);
    assert.equal(classRes.active.length, 0);
  });
});

function gitRun(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempRepoWithOrigin(t, initialFiles) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-waivers-test-"));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const originDir = path.join(tmpRoot, "origin.git");
  const seedDir = path.join(tmpRoot, "seed");
  const cloneDir = path.join(tmpRoot, "work");

  gitRun(tmpRoot, ["init", "--bare", "--initial-branch=main", originDir]);
  gitRun(tmpRoot, ["clone", originDir, seedDir]);
  gitRun(seedDir, ["config", "user.name", "test-bot"]);
  gitRun(seedDir, ["config", "user.email", "test@example.com"]);
  gitRun(seedDir, ["config", "commit.gpgsign", "false"]);

  for (const [relPath, content] of Object.entries(initialFiles)) {
    const abs = path.join(seedDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  gitRun(seedDir, ["add", "."]);
  gitRun(seedDir, ["commit", "-m", "chore: initial base"]);
  gitRun(seedDir, ["push", "-u", "origin", "main"]);

  gitRun(tmpRoot, ["clone", originDir, cloneDir]);
  gitRun(cloneDir, ["config", "user.name", "test-bot"]);
  gitRun(cloneDir, ["config", "user.email", "test@example.com"]);
  gitRun(cloneDir, ["config", "commit.gpgsign", "false"]);
  gitRun(cloneDir, ["checkout", "-b", "feat/pr-waiver"]);

  return { tmpRoot, originDir, seedDir, cloneDir };
}

describe("A11Y-4.2 / A11Y-4.1: loadBaseWaivers reads strictly from origin/<base_ref> tip and surfaces OSA approval flag", () => {
  it("A11Y-4.2: returns empty waivers when .a11y-exempt.yml is absent on origin/main even if PR head or workspace introduces one", (t) => {
    const { cloneDir } = createTempRepoWithOrigin(t, {
      "README.md": "# demo\n",
    });

    // PR head adds a self-serving waiver commit AND un-committed workspace waiver
    const prWaiverYaml = `
exemptions:
  - repository: "KyPython/demo"
    url: "http://localhost:4173/legacy"
    rule: "color-contrast"
    reason: "Self-granted in PR"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2099-01-01"
`;
    fs.writeFileSync(path.join(cloneDir, ".a11y-exempt.yml"), prWaiverYaml, "utf8");
    gitRun(cloneDir, ["add", ".a11y-exempt.yml"]);
    gitRun(cloneDir, ["commit", "-m", "test: attempt self-waiver on PR head"]);

    const res = loadBaseWaivers({
      repoDir: cloneDir,
      baseRef: "main",
      headRef: "HEAD",
      now: NOW,
    });
    assert.equal(res.ok, true);
    assert.equal(res.valid, true);
    assert.equal(res.exists, false);
    assert.equal(res.source, "origin/main");
    assert.deepEqual(res.active, []);
    assert.equal(res.exemptFileChanged, true);
    assert.equal(res.requiresOwnerApproval, true);
    assert.equal(res.approvalRequirement.criterion, "A11Y-4.1");
    assert.equal(res.approvalRequirement.specId, "OSA");
    assert.equal(res.approvalRequirement.codeownersSufficient, false);
    assert.equal(res.approvalRequirement.status, "UNVERIFIABLE_APPROVER");
  });

  it("A11Y-4.2: ignores stale pull_request.base.sha and immediately reflects base-tip waiver revocations on edited events", (t) => {
    const baseWaiverYaml = `
exemptions:
  - repository: "KyPython/demo"
    url: "http://localhost:4173/legacy"
    rule: "color-contrast"
    reason: "Approved base waiver"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2099-01-01"
`;
    const { seedDir, cloneDir } = createTempRepoWithOrigin(t, {
      ".a11y-exempt.yml": baseWaiverYaml,
    });
    const staleBaseSha = gitRun(seedDir, ["rev-parse", "HEAD"]);

    // PR branches off staleBaseSha and also attempts to broaden .a11y-exempt.yml on PR head
    const broadenedPrYaml =
      baseWaiverYaml +
      `  - repository: "KyPython/demo"
    url: "http://localhost:4173/admin"
    rule: "button-name"
    reason: "Broadened in PR"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2099-01-01"
`;
    fs.writeFileSync(path.join(cloneDir, ".a11y-exempt.yml"), broadenedPrYaml, "utf8");
    gitRun(cloneDir, ["add", ".a11y-exempt.yml"]);
    gitRun(cloneDir, ["commit", "-m", "test: broaden waiver on PR head"]);

    // Before base revocation: only the 1 base waiver is active, NOT the PR-head broadened waiver
    const beforeRevoke = loadBaseWaivers({
      repoDir: cloneDir,
      baseRef: "main",
      headRef: "HEAD",
      now: NOW,
    });
    assert.equal(beforeRevoke.ok, true);
    assert.equal(beforeRevoke.commitSha, staleBaseSha);
    assert.equal(beforeRevoke.active.length, 1);
    assert.equal(beforeRevoke.active[0].normalizedUrl, "http://localhost:4173/legacy");
    assert.equal(beforeRevoke.exemptFileChanged, true);

    // Base branch revokes the waiver after PR creation; edited event re-fetches origin/main
    fs.writeFileSync(path.join(seedDir, ".a11y-exempt.yml"), "exemptions: []\n", "utf8");
    gitRun(seedDir, ["add", ".a11y-exempt.yml"]);
    gitRun(seedDir, ["commit", "-m", "chore: revoke waiver on main"]);
    gitRun(seedDir, ["push", "origin", "main"]);
    const newMainSha = gitRun(seedDir, ["rev-parse", "HEAD"]);
    gitRun(cloneDir, ["fetch", "origin", "main"]);

    // Note: local branch still branches from staleBaseSha, yet loadBaseWaivers reads newMainSha
    const afterRevoke = loadBaseWaivers({
      repoDir: cloneDir,
      baseRef: "main",
      headRef: "HEAD",
      now: NOW,
    });
    assert.equal(afterRevoke.ok, true);
    assert.equal(afterRevoke.commitSha, newMainSha);
    assert.notEqual(afterRevoke.commitSha, staleBaseSha);
    assert.deepEqual(afterRevoke.active, []);
    assert.equal(afterRevoke.exemptFileChanged, true);
    assert.equal(afterRevoke.requiresOwnerApproval, true);
  });

  it("A11Y-4.2 / A11Y-4.1: fails closed on invalid base .a11y-exempt.yml, symlinked base file, or injected baseRef; clean PR has NOT_APPLICABLE approval status", (t) => {
    const { seedDir, cloneDir } = createTempRepoWithOrigin(t, {
      ".a11y-exempt.yml": "exemptions:\n  - scope: '*'\n",
      "README.md": "# base\n",
    });

    // PR touches only README.md -> exemptFileChanged must be false, yet invalid base file fails closed
    fs.writeFileSync(path.join(cloneDir, "README.md"), "# updated\n", "utf8");
    gitRun(cloneDir, ["add", "README.md"]);
    gitRun(cloneDir, ["commit", "-m", "docs: edit readme"]);

    const badBase = loadBaseWaivers({
      repoDir: cloneDir,
      baseRef: "main",
      headRef: "HEAD",
      now: NOW,
    });
    assert.equal(badBase.ok, false);
    assert.equal(badBase.valid, false);
    assert.equal(badBase.exists, true);
    assert.deepEqual(badBase.active, []);
    assert.equal(badBase.exemptFileChanged, false);
    assert.equal(badBase.requiresOwnerApproval, false);
    assert.equal(badBase.approvalRequirement.status, "NOT_APPLICABLE");

    // Ref injection rejected
    assert.throws(
      () => loadBaseWaivers({ repoDir: cloneDir, baseRef: "--exec=sh", now: NOW }),
      (err) => err instanceof Error,
    );

    // Symlinked .a11y-exempt.yml on origin/main rejected fail-closed
    fs.rmSync(path.join(seedDir, ".a11y-exempt.yml"));
    fs.symlinkSync("/etc/passwd", path.join(seedDir, ".a11y-exempt.yml"));
    gitRun(seedDir, ["add", ".a11y-exempt.yml"]);
    gitRun(seedDir, ["commit", "-m", "test: symlink base exemptions"]);
    gitRun(seedDir, ["push", "origin", "main"]);
    gitRun(cloneDir, ["fetch", "origin", "main"]);

    assert.throws(
      () => loadBaseWaivers({ repoDir: cloneDir, baseRef: "main", now: NOW }),
      /non-regular file/i,
    );

    // Direct helper check for A11Y-4.1 changedFiles normalization
    const directFlag = assessExemptFileChange({ changedFiles: ["README.md", "./.a11y-exempt.yml"] });
    assert.equal(directFlag.exemptFileChanged, true);
    assert.equal(directFlag.requiresOwnerApproval, true);
    assert.equal(directFlag.approvalRequirement.criterion, "A11Y-4.1");
    assert.equal(directFlag.approvalRequirement.codeownersSufficient, false);

    const directClean = assessExemptFileChange({ changedFiles: ["README.md", "src/app.js"] });
    assert.equal(directClean.exemptFileChanged, false);
    assert.equal(directClean.requiresOwnerApproval, false);
    assert.equal(directClean.approvalRequirement.status, "NOT_APPLICABLE");
  });
});

describe("A11Y-4.3 / A11Y-4.4: ephemeral port canonicalization, exact waiver matching, and accounting", () => {
  it("A11Y-4.3: canonicalizeRuntimeUrl rewrites ephemeral loopback container ports back to canonicalOrigin while preserving path, query, and hash route", () => {
    assert.equal(
      canonicalizeRuntimeUrl(
        "http://127.0.0.1:54321/checkout?step=2&coupon=SAVE10#/payment/confirm",
        { canonicalOrigin: "http://localhost:4173", ephemeralPort: 54321 },
      ),
      "http://localhost:4173/checkout?step=2&coupon=SAVE10#/payment/confirm",
    );

    assert.equal(
      canonicalizeRuntimeUrl(
        "http://localhost:59112/#/users/7?tab=security",
        { canonicalOrigin: "http://127.0.0.1:3000" },
      ),
      "http://127.0.0.1:3000/#/users/7?tab=security",
    );

    // Unrelated port must NOT be rewritten when ephemeralPort is specified
    assert.equal(
      canonicalizeRuntimeUrl(
        "http://127.0.0.1:9999/checkout?step=2#/payment/confirm",
        { canonicalOrigin: "http://localhost:4173", ephemeralPort: 54321 },
      ),
      "http://127.0.0.1:9999/checkout?step=2#/payment/confirm",
    );

    assert.throws(
      () => canonicalizeRuntimeUrl("http://127.0.0.1:54321/", { canonicalOrigin: "http://localhost:4173", ephemeralPort: 70000 }),
      WaiverValidationError,
    );
  });

  it("A11Y-4.4: matches waivers strictly on repository (case-insensitive), normalized URL, and exact axe rule ID; records rawFindings, appliedWaivers, remainingBlocking, and moderateMinor", () => {
    const waiverYaml = `
exemptions:
  - repository: "KyPython/Visit-Taniti"
    url: "http://localhost:4173/checkout?step=2#/payment"
    rule: "color-contrast"
    reason: "Vendor iframe contrast fix tracked in #88"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2027-02-01"
  - repository: "KyPython/other-repo"
    url: "http://localhost:4173/checkout?step=2#/payment"
    rule: "button-name"
    reason: "Scoped to another repo"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2027-02-01"
`;
    const validation = validateWaivers(waiverYaml, { now: NOW });
    assert.equal(validation.ok, true);

    const findings = [
      // 1. Matches exact repo (case-insensitive), ephemeral port -> canonicalOrigin, query & hash, and rule -> WAIVED
      {
        url: "http://127.0.0.1:54321/checkout?step=2#/payment",
        id: "color-contrast",
        impact: "serious",
        nodes: [{ target: ["#pay-btn"] }],
      },
      // 2. Different rule on exact same URL -> NOT waived -> remainingBlocking
      {
        url: "http://127.0.0.1:54321/checkout?step=2#/payment",
        id: "button-name",
        impact: "critical",
        nodes: [{ target: ["#submit"] }],
      },
      // 3. Same rule, different hash route -> NOT waived -> remainingBlocking
      {
        url: "http://127.0.0.1:54321/checkout?step=2#/shipping",
        rule: "color-contrast",
        impact: "serious",
        nodes: [{ target: ["#ship"] }],
      },
      // 4. Same rule, different query -> NOT waived -> remainingBlocking
      {
        url: "http://127.0.0.1:54321/checkout?step=1#/payment",
        id: "color-contrast",
        impact: "serious",
        nodes: [{ target: ["#prev"] }],
      },
      // 5. Moderate finding -> reported in moderateMinor, does not block
      {
        url: "http://127.0.0.1:54321/checkout?step=2#/payment",
        id: "heading-order",
        impact: "moderate",
        nodes: [{ target: ["h3"] }],
      },
    ];

    const res = applyWaivers({
      waivers: validation,
      findings,
      repository: "kypython/visit-taniti",
      canonicalOrigin: "http://localhost:4173",
      ephemeralPort: 54321,
      now: NOW,
    });

    assert.equal(res.ok, false);
    assert.equal(res.passed, false);
    assert.equal(res.waiverValidationOk, true);
    assert.equal(res.rawCount, 5);
    assert.equal(res.rawFindings.length, 5);

    assert.equal(res.appliedWaivers.length, 1);
    assert.equal(res.appliedWaivers[0].waiver.rule, "color-contrast");
    assert.equal(res.appliedWaivers[0].waiver.url, "http://localhost:4173/checkout?step=2#/payment");
    assert.equal(res.appliedWaivers[0].waiver.approver, "KyPython");
    assert.equal(res.appliedWaivers[0].finding.rawUrl, "http://127.0.0.1:54321/checkout?step=2#/payment");
    assert.equal(res.appliedWaivers[0].finding.normalizedUrl, "http://localhost:4173/checkout?step=2#/payment");
    assert.equal(res.appliedWaivers[0].finding.nodeCount, 1);

    assert.equal(res.remainingBlocking.length, 3);
    assert.equal(res.blockingCount, 3);
    assert.deepEqual(
      res.remainingBlocking.map((f) => `${f.rule}@${f.normalizedUrl}`),
      [
        "button-name@http://localhost:4173/checkout?step=2#/payment",
        "color-contrast@http://localhost:4173/checkout?step=2#/shipping",
        "color-contrast@http://localhost:4173/checkout?step=1#/payment",
      ],
    );

    assert.equal(res.moderateMinor.length, 1);
    assert.equal(res.moderateMinor[0].rule, "heading-order");
    assert.equal(res.moderateMinor[0].url, "http://localhost:4173/checkout?step=2#/payment");

    assert.equal(res.unusedWaivers.length, 1);
    assert.equal(res.unusedWaivers[0].repository, "KyPython/other-repo");
  });

  it("A11Y-4.4: supports perUrlResults input and passes when all critical/serious findings are covered by valid active waivers", () => {
    const waiverYaml = `
exemptions:
  - repository: "KyPython/visit-taniti"
    url: "http://localhost:4173/legacy"
    rule: "color-contrast"
    reason: "Legacy embed"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2027-01-01"
`;
    const perUrlResults = [
      {
        actualUrl: "http://127.0.0.1:55123/legacy",
        declaredUrl: "http://localhost:4173/legacy",
        axe: {
          violations: [
            { id: "color-contrast", impact: "serious", nodes: ["#legacy-card", "#badge"] },
            { id: "region", impact: "minor", nodes: ["main"] },
          ],
        },
      },
      {
        actualUrl: "http://127.0.0.1:55123/",
        declaredUrl: "http://localhost:4173/",
        axe: {
          violations: [],
        },
      },
    ];

    const res = applyWaivers({
      baseExemptionsYaml: waiverYaml,
      perUrlResults,
      repository: "KyPython/visit-taniti",
      canonicalOrigin: "http://localhost:4173",
      ephemeralPort: 55123,
      now: NOW,
    });

    assert.equal(res.ok, true);
    assert.equal(res.passed, true);
    assert.equal(res.rawCount, 2);
    assert.equal(res.appliedWaivers.length, 1);
    assert.equal(res.appliedWaivers[0].finding.nodeCount, 2);
    assert.equal(res.remainingBlocking.length, 0);
    assert.equal(res.moderateMinor.length, 1);
    assert.equal(res.moderateMinor[0].rule, "region");
  });

  it("A11Y-4.4: missing and unknown impacts block even when the URL and rule match an active waiver", () => {
    const url = "http://localhost:4173/legacy";
    const repository = "KyPython/visit-taniti";
    const rule = "color-contrast";
    const res = applyWaivers({
      repository,
      now: NOW,
      waivers: [{
        repository, url, rule, reason: "Legacy embed", approver: "KyPython",
        created: "2026-12-01", expires: "2027-01-01",
      }],
      findings: [
        { url, id: rule, impact: "serious" },
        { url, id: rule, impact: "unknown" },
        { url, id: rule, impact: null },
        { url, id: rule },
      ],
    });
    assert.equal(res.waiverValidationOk, true);
    assert.equal(res.passed, false);
    assert.deepEqual(res.waivedFindings.map((item) => item.impact), ["serious"]);
    assert.deepEqual(res.remainingBlocking.map((item) => item.impact), ["unknown", null, null]);
  });

  it("A11Y-4.3 / A11Y-4.4: rejects expired or unvalidated raw waivers passed directly to applyWaivers and fails closed", () => {
    const expiredWaiver = {
      repository: "KyPython/visit-taniti",
      url: "http://localhost:4173/legacy",
      rule: "color-contrast",
      reason: "Expired",
      approver: "KyPython",
      created: "2026-01-01",
      expires: "2026-12-01",
    };

    const res = applyWaivers({
      waivers: [expiredWaiver],
      findings: [
        {
          url: "http://127.0.0.1:54321/legacy",
          id: "color-contrast",
          impact: "serious",
          nodes: [],
        },
      ],
      repository: "KyPython/visit-taniti",
      canonicalOrigin: "http://localhost:4173",
      ephemeralPort: 54321,
      now: NOW,
    });

    assert.equal(res.ok, false);
    assert.equal(res.passed, false);
    assert.equal(res.waiverValidationOk, false);
    assert.equal(res.appliedWaivers.length, 0);
    assert.equal(res.remainingBlocking.length, 1);
    assert.match(res.waiverErrors[0], /expired/i);

    assert.throws(
      () =>
        applyWaivers({
          waivers: [],
          findings: [],
          repository: "invalid-repo",
          now: NOW,
        }),
      WaiverValidationError,
    );
  });
});

describe("A11Y-4.4: Lighthouse 0.95 independence and end-to-end waiver evaluation", () => {
  it("A11Y-4.4: blocks when Lighthouse is 0.93 (< 0.95) even if every axe finding on that URL is waived", () => {
    assert.equal(LIGHTHOUSE_MIN_SCORE, 0.95);

    const baseExemptYaml = `
exemptions:
  - repository: "KyPython/visit-taniti"
    url: "http://localhost:4173/legacy?tab=1#/view"
    rule: "color-contrast"
    reason: "Vendor contrast widget"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2027-03-01"
`;
    const perUrlResults = [
      {
        actualUrl: "http://127.0.0.1:56123/legacy?tab=1#/view",
        declaredUrl: "http://localhost:4173/legacy?tab=1#/view",
        axe: {
          violations: [
            { id: "color-contrast", impact: "serious", nodes: [{ target: ["#legacy-btn"] }] },
          ],
        },
        lighthouse: {
          categories: {
            accessibility: { score: 0.93 },
          },
        },
      },
      {
        actualUrl: "http://127.0.0.1:56123/",
        declaredUrl: "http://localhost:4173/",
        axe: { violations: [] },
        lighthouse: {
          categories: {
            accessibility: { score: 0.99 },
          },
        },
      },
    ];

    const evalRes = evaluateAccessibilityWithWaivers({
      baseExemptionsYaml: baseExemptYaml,
      perUrlResults,
      repository: "KyPython/visit-taniti",
      canonicalOrigin: "http://localhost:4173",
      ephemeralPort: 56123,
      now: NOW,
    });

    assert.equal(evalRes.axePassed, true);
    assert.equal(evalRes.appliedWaivers.length, 1);
    assert.equal(evalRes.remainingBlocking.length, 0);

    // Raw Lighthouse evaluation on /legacy MUST independently block at 0.93 < 0.95
    assert.equal(evalRes.lighthouse.passed, false);
    assert.equal(evalRes.lighthouse.threshold, 0.95);
    assert.equal(evalRes.lighthouse.results.length, 2);
    assert.equal(evalRes.lighthouse.results[0].url, "http://localhost:4173/legacy?tab=1#/view");
    assert.equal(evalRes.lighthouse.results[0].score, 0.93);
    assert.equal(evalRes.lighthouse.results[0].passed, false);
    assert.equal(evalRes.lighthouse.results[1].passed, true);
    assert.equal(evalRes.lighthouse.failingUrls.length, 1);

    assert.equal(evalRes.passed, false);
    assert.equal(evalRes.ok, false);
  });

  it("A11Y-4.4: evaluateLighthouseIndependent evaluates every URL against 0.95 and fails closed on null, NaN, out-of-range, or runtimeError", () => {
    const passing = evaluateLighthouseIndependent(
      [
        { actualUrl: "http://127.0.0.1:56123/", score: 0.95 },
        { actualUrl: "http://127.0.0.1:56123/about", lighthouseScore: 1 },
      ],
      { canonicalOrigin: "http://localhost:4173", ephemeralPort: 56123 },
    );
    assert.equal(passing.passed, true);
    assert.equal(passing.results[0].url, "http://localhost:4173/");
    assert.equal(passing.results[1].url, "http://localhost:4173/about");

    for (const badEntry of [
      [{ url: "http://localhost:4173/", score: 0.9499 }],
      [{ url: "http://localhost:4173/", score: null }],
      [{ url: "http://localhost:4173/", score: undefined }],
      [{ url: "http://localhost:4173/", score: Number.NaN }],
      [{ url: "http://localhost:4173/", score: "0.98" }],
      [{ url: "http://localhost:4173/", score: 1.05 }],
      [{ url: "http://localhost:4173/", score: -0.1 }],
      [{ url: "http://localhost:4173/", score: 0.99, runtimeError: { code: "NO_FCP", message: "timeout" } }],
      [],
    ]) {
      const res = evaluateLighthouseIndependent(badEntry);
      assert.equal(res.passed, false, `expected fail-closed for ${JSON.stringify(badEntry)}`);
    }
  });

  it("A11Y-4.1 / A11Y-4.2 / A11Y-4.4: end-to-end repo evaluation denies PR-introduced waivers, flags OSA approval, and passes when base waiver covers axe + Lighthouse >= 0.95", (t) => {
    const baseYaml = `
exemptions:
  - repository: "KyPython/visit-taniti"
    url: "http://localhost:4173/legacy"
    rule: "color-contrast"
    reason: "Base approved waiver"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2027-03-01"
`;
    const { cloneDir } = createTempRepoWithOrigin(t, {
      ".a11y-exempt.yml": baseYaml,
    });

    // PR attempts to add a new waiver for /new-bug
    const prYaml =
      baseYaml +
      `  - repository: "KyPython/visit-taniti"
    url: "http://localhost:4173/new-bug"
    rule: "button-name"
    reason: "PR trying to waive its own bug"
    approver: "KyPython"
    created: "2026-12-15"
    expires: "2027-03-01"
`;
    fs.writeFileSync(path.join(cloneDir, ".a11y-exempt.yml"), prYaml, "utf8");
    gitRun(cloneDir, ["add", ".a11y-exempt.yml"]);
    gitRun(cloneDir, ["commit", "-m", "feat: add self-waiver"]);

    // Scan shows /legacy color-contrast (covered by base) and /new-bug button-name (NOT covered because PR waiver is inactive)
    const blockedEval = evaluateAccessibilityWithWaivers({
      repoDir: cloneDir,
      baseRef: "main",
      headRef: "HEAD",
      repository: "KyPython/visit-taniti",
      canonicalOrigin: "http://localhost:4173",
      ephemeralPort: 51234,
      now: NOW,
      perUrlResults: [
        {
          actualUrl: "http://127.0.0.1:51234/legacy",
          axe: { violations: [{ id: "color-contrast", impact: "serious", nodes: ["#old"] }] },
          lighthouseScore: 0.97,
        },
        {
          actualUrl: "http://127.0.0.1:51234/new-bug",
          axe: { violations: [{ id: "button-name", impact: "critical", nodes: ["#new"] }] },
          lighthouseScore: 0.98,
        },
      ],
    });

    assert.equal(blockedEval.passed, false);
    assert.equal(blockedEval.axePassed, false);
    assert.equal(blockedEval.lighthouse.passed, true);
    assert.equal(blockedEval.appliedWaivers.length, 1);
    assert.equal(blockedEval.remainingBlocking.length, 1);
    assert.equal(blockedEval.remainingBlocking[0].rule, "button-name");
    assert.equal(blockedEval.exemptFileChanged, true);
    assert.equal(blockedEval.requiresOwnerApproval, true);
    assert.equal(blockedEval.approvalRequirement.criterion, "A11Y-4.1");

    // When /new-bug has no violations, /legacy is waived by origin/main, and Lighthouse >= 0.95 -> automated thresholds pass
    const cleanEval = evaluateAccessibilityWithWaivers({
      repoDir: cloneDir,
      baseRef: "main",
      headRef: "HEAD",
      repository: "KyPython/visit-taniti",
      canonicalOrigin: "http://localhost:4173",
      ephemeralPort: 51234,
      now: NOW,
      perUrlResults: [
        {
          actualUrl: "http://127.0.0.1:51234/legacy",
          axe: { violations: [{ id: "color-contrast", impact: "serious", nodes: ["#old"] }] },
          lighthouseScore: 0.96,
        },
        {
          actualUrl: "http://127.0.0.1:51234/new-bug",
          axe: { violations: [] },
          lighthouseScore: 0.95,
        },
      ],
    });

    assert.equal(cleanEval.passed, true);
    assert.equal(cleanEval.axePassed, true);
    assert.equal(cleanEval.lighthouse.passed, true);
    assert.equal(cleanEval.appliedWaivers.length, 1);
    assert.equal(cleanEval.remainingBlocking.length, 0);
    // A11Y-4.1 still surfaces that .a11y-exempt.yml diff requires OSA approval
    assert.equal(cleanEval.exemptFileChanged, true);
    assert.equal(cleanEval.requiresOwnerApproval, true);
  });
});

describe("A11Y-4.3 / A11Y-4.4: edge-case hardening (expectedRepository, missing lighthouse score, null-prototype options)", () => {
  it("A11Y-4.3: validateWaivers rejects repository mismatch when expectedRepository is specified", () => {
    const yaml = `
exemptions:
  - repository: "KyPython/other-repo"
    url: "http://localhost:4173/legacy"
    rule: "color-contrast"
    reason: "Wrong repo"
    approver: "KyPython"
    created: "2026-12-01"
    expires: "2027-01-01"
`;
    const withoutFilter = validateWaivers(yaml, { now: NOW });
    assert.equal(withoutFilter.ok, true);
    assert.equal(withoutFilter.active.length, 1);

    const withExpected = validateWaivers(yaml, {
      now: NOW,
      expectedRepository: "KyPython/visit-taniti",
    });
    assert.equal(withExpected.ok, false);
    assert.equal(withExpected.active.length, 0);
    assert.match(withExpected.errors[0], /does not match expected repository/i);
  });

  it("A11Y-4.4: evaluateAccessibilityWithWaivers fails closed when a scanned URL lacks a Lighthouse score and guards null-prototype ephemeralPort", () => {
    assert.throws(
      () =>
        canonicalizeRuntimeUrl("http://127.0.0.1:54321/", {
          canonicalOrigin: "http://localhost:4173",
          ephemeralPort: Object.create(null),
        }),
      (err) => err instanceof WaiverValidationError && err.code === "ERR_INVALID_PORT",
    );

    const missingLh = evaluateAccessibilityWithWaivers({
      baseExemptionsYaml: null,
      repository: "KyPython/visit-taniti",
      canonicalOrigin: "http://localhost:4173",
      ephemeralPort: 54321,
      now: NOW,
      perUrlResults: [
        {
          actualUrl: "http://127.0.0.1:54321/",
          axe: { violations: [] },
        },
      ],
    });
    assert.equal(missingLh.axePassed, true);
    assert.equal(missingLh.lighthousePassed, false);
    assert.equal(missingLh.passed, false);

    // Malformed finding (external URL or missing rule) remains in remainingBlocking and cannot be waived
    const malformedFinding = applyWaivers({
      waivers: [],
      repository: "KyPython/visit-taniti",
      now: NOW,
      findings: [
        {
          url: "https://evil.example.com/phish",
          id: "color-contrast",
          impact: "minor",
          nodes: [],
        },
      ],
    });
    assert.equal(malformedFinding.passed, false);
    assert.equal(malformedFinding.remainingBlocking.length, 1);
  });
});
