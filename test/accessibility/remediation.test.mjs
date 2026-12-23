import { describe, it } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  normalizePageUrl,
  sanitizeUrlSlug,
  slugifyUrl,
  getRemediationPaths,
  writeRemediationRecord,
  readRemediationRecord,
  compareRemediation,
  compareRemediationFromDir,
} from "../../scripts/accessibility/remediation.js";

describe("remediation directory layout and URL slugging (A11Y-10.5)", () => {
  it("A11Y-10.5: separates baseline/<url-slug>/ and retest/<url-slug>/ under the evidence root", () => {
    const root = "/tmp/a11y-evidence-root";
    const url = "http://localhost:3000/checkout?step=2";

    const baseline = getRemediationPaths(root, "baseline", url);
    const retest = getRemediationPaths(root, "retest", url);

    assert.equal(baseline.phase, "baseline");
    assert.equal(retest.phase, "retest");
    assert.equal(baseline.slug, retest.slug);
    assert.notEqual(baseline.targetDir, retest.targetDir);
    assert.equal(baseline.targetDir, path.join(root, "baseline", baseline.slug));
    assert.equal(retest.targetDir, path.join(root, "retest", retest.slug));
  });

  it("A11Y-10.5: normalizes query parameter order, default ports, host casing, and optional canonical origin", () => {
    const a = normalizePageUrl("HTTP://LOCALHOST:80/Dashboard?b=2&a=1");
    const b = normalizePageUrl("http://localhost/Dashboard?a=1&b=2");
    assert.equal(a, b);
    assert.equal(a, "http://localhost/Dashboard?a=1&b=2");

    const ep1 = normalizePageUrl("http://127.0.0.1:41234/settings?tab=profile", {
      canonicalOrigin: "http://localhost:3000",
    });
    const ep2 = normalizePageUrl("http://127.0.0.1:59876/settings?tab=profile", {
      canonicalOrigin: "http://localhost:3000",
    });
    assert.equal(ep1, "http://localhost:3000/settings?tab=profile");
    assert.equal(ep1, ep2);
    assert.equal(
      slugifyUrl("http://127.0.0.1:41234/settings?tab=profile", {
        canonicalOrigin: "http://localhost:3000",
      }),
      slugifyUrl("http://127.0.0.1:59876/settings?tab=profile", {
        canonicalOrigin: "http://localhost:3000",
      })
    );
  });

  it("A11Y-10.5: sanitizes <url-slug> against path traversal and rejects invalid phases or empty/dot slugs", () => {
    const root = "/tmp/a11y-evidence-root";

    for (const payload of [
      "../../etc/passwd",
      "../baseline/checkout",
      "..\\..\\Windows\\System32",
      "%2e%2e%2fbaseline%2fhome",
      "nested/sub/dir",
    ]) {
      const slug = sanitizeUrlSlug(payload);
      assert.ok(slug.length > 0);
      assert.ok(!slug.includes(".."), `slug must not contain '..': ${slug}`);
      assert.ok(!slug.includes("/"), `slug must not contain '/': ${slug}`);
      assert.ok(!slug.includes("\\"), `slug must not contain '\\': ${slug}`);

      const retestPaths = getRemediationPaths(root, "retest", payload);
      assert.equal(path.dirname(retestPaths.targetDir), path.join(root, "retest"));
      assert.ok(!retestPaths.targetDir.startsWith(path.join(root, "baseline")));
    }

    const longUrl = `http://localhost:3000/${"segment-".repeat(12)}end?z=1&a=2`;
    const longSlug = slugifyUrl(longUrl);
    assert.ok(longSlug.length <= 64, `slug must stay bounded <= 64 chars (got ${longSlug.length})`);
    assert.equal(sanitizeUrlSlug(longSlug), longSlug);
    assert.equal(getRemediationPaths(root, "baseline", longSlug).slug, longSlug);

    for (const badSlug of ["", "   ", ".", "..", "../..", "///", "foo\0bar"]) {
      assert.throws(() => sanitizeUrlSlug(badSlug));
    }

    assert.throws(() => getRemediationPaths(root, "invalid-phase", "home"));
    assert.throws(() => getRemediationPaths(root, "__proto__", "home"));
    assert.throws(() => normalizePageUrl("javascript:alert(1)"));
    assert.throws(() => normalizePageUrl("file:///etc/passwd"));
    assert.throws(() => normalizePageUrl("http://user:pass@localhost:3000/"));
  });

  it("A11Y-10.5: retains separate baseline and retest revisions and raw reports without retest overwriting baseline", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-remediation-"));
    try {
      const url = "http://localhost:3000/checkout";
      const baselineAxe = { violations: [{ id: "color-contrast", impact: "serious", nodes: [{}] }] };
      const baselineLh = { categories: { accessibility: { score: 0.7 } } };
      const retestAxe = { violations: [] };
      const retestLh = { categories: { accessibility: { score: 0.98 } } };

      const writtenBase = writeRemediationRecord(root, "baseline", {
        url,
        commitSha: "aaaa1111",
        readinessCondition: "networkidle",
        viewport: { width: 1280, height: 720 },
        starting_state: "guest",
        lighthouseScore: 0.7,
        axeBlocking: 1,
        rawAxeReport: baselineAxe,
        rawLighthouseReport: baselineLh,
      });

      const baseRecordBefore = fs.readFileSync(writtenBase.paths.recordPath, "utf8");
      const baseAxeBefore = fs.readFileSync(writtenBase.paths.axeReportPath, "utf8");
      const baseLhBefore = fs.readFileSync(writtenBase.paths.lighthouseReportPath, "utf8");

      const writtenRetest = writeRemediationRecord(root, "retest", {
        url,
        commitSha: "bbbb2222",
        readinessCondition: "networkidle",
        viewport: { width: 1280, height: 720 },
        starting_state: "guest",
        lighthouseScore: 0.98,
        axeBlocking: 0,
        rawAxeReport: retestAxe,
        rawLighthouseReport: retestLh,
      });

      // Even a traversal-crafted slug passed to retest must never touch baseline.
      writeRemediationRecord(
        root,
        "retest",
        {
          url,
          commitSha: "cccc3333",
          readinessCondition: "networkidle",
          viewport: { width: 1280, height: 720 },
          starting_state: "guest",
          lighthouseScore: 0.99,
          axeBlocking: 0,
        },
        { slug: `../baseline/${writtenBase.paths.slug}` }
      );

      assert.equal(fs.readFileSync(writtenBase.paths.recordPath, "utf8"), baseRecordBefore);
      assert.equal(fs.readFileSync(writtenBase.paths.axeReportPath, "utf8"), baseAxeBefore);
      assert.equal(fs.readFileSync(writtenBase.paths.lighthouseReportPath, "utf8"), baseLhBefore);
      assert.notEqual(writtenBase.paths.targetDir, writtenRetest.paths.targetDir);

      const loadedBase = readRemediationRecord(root, "baseline", url);
      const loadedRetest = readRemediationRecord(root, "retest", url);
      assert.equal(loadedBase.commitSha, "aaaa1111");
      assert.equal(loadedRetest.commitSha, "bbbb2222");
      assert.deepEqual(loadedBase.rawAxeReport, baselineAxe);
      assert.deepEqual(loadedRetest.rawLighthouseReport, retestLh);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("A11Y-10.5: fails closed on tampered raw reports or symlink escapes inside evidence root", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-remediation-sec-"));
    try {
      const url = "http://localhost:3000/profile";
      const writtenBase = writeRemediationRecord(root, "baseline", {
        url,
        commitSha: "1111aaaa",
        readinessCondition: "load",
        viewport: { width: 1280, height: 720 },
        starting_state: "signed-in",
        lighthouseScore: 0.85,
        axeBlocking: 2,
        rawAxeReport: { violations: [{ id: "image-alt", impact: "critical" }] },
      });

      // Tamper with raw report bytes after record creation -> SHA-256 check must fail closed.
      fs.writeFileSync(
        writtenBase.paths.axeReportPath,
        JSON.stringify({ violations: [] }),
        "utf8"
      );
      assert.throws(() => readRemediationRecord(root, "baseline", url), /digest/i);

      // Removing digest entry while raw report exists must also fail closed.
      const baseRecordObj = JSON.parse(fs.readFileSync(writtenBase.paths.recordPath, "utf8"));
      delete baseRecordObj.digests.axeReportSha256;
      fs.writeFileSync(writtenBase.paths.recordPath, JSON.stringify(baseRecordObj, null, 2), "utf8");
      assert.throws(() => readRemediationRecord(root, "baseline", url), /digest/i);

      // Symlink under retest/<slug> pointing to baseline/<slug> must be rejected before writing.
      const retestRoot = path.join(root, "retest");
      fs.mkdirSync(retestRoot, { recursive: true });
      const slug = slugifyUrl(url);
      fs.symlinkSync(writtenBase.paths.targetDir, path.join(retestRoot, slug));

      assert.throws(
        () =>
          writeRemediationRecord(root, "retest", {
            url,
            commitSha: "2222bbbb",
            readinessCondition: "load",
            viewport: { width: 1280, height: 720 },
            starting_state: "signed-in",
            lighthouseScore: 0.99,
            axeBlocking: 0,
          }),
        /symlink/i
      );

      // Dangling symlink under retest/<other-slug> must also be rejected before mkdir/write.
      const danglingUrl = "http://localhost:3000/dangling";
      const danglingSlug = slugifyUrl(danglingUrl);
      fs.symlinkSync(path.join(root, "nonexistent-escape"), path.join(retestRoot, danglingSlug));
      assert.throws(
        () =>
          writeRemediationRecord(root, "retest", {
            url: danglingUrl,
            commitSha: "3333cccc",
            readinessCondition: "load",
            viewport: { width: 1280, height: 720 },
            starting_state: "signed-in",
            lighthouseScore: 0.99,
            axeBlocking: 0,
          }),
        /symlink/i
      );

      // Non-plain-object raw reports ("null", arrays, primitives) must be rejected on write and read.
      for (const badRaw of ["null", "[1,2]", [1, 2], 42, true]) {
        assert.throws(
          () =>
            writeRemediationRecord(root, "baseline", {
              url: "http://localhost:3000/bad-raw",
              commitSha: "4444dddd",
              readinessCondition: "load",
              viewport: { width: 1280, height: 720 },
              starting_state: "signed-in",
              lighthouseScore: 0.99,
              axeBlocking: 0,
              rawAxeReport: badRaw,
            }),
          /plain object/i
        );
      }

      // Even if someone signs "null" into raw report + digest on disk, readRemediationRecord must fail closed.
      const cleanNullCheck = writeRemediationRecord(root, "baseline", {
        url: "http://localhost:3000/null-on-disk",
        commitSha: "5555eeee",
        readinessCondition: "load",
        viewport: { width: 1280, height: 720 },
        starting_state: "signed-in",
        lighthouseScore: 0.99,
        axeBlocking: 0,
        rawAxeReport: { violations: [] },
      });
      const nullBytes = "null";
      fs.writeFileSync(cleanNullCheck.paths.axeReportPath, nullBytes, "utf8");
      const nullRec = JSON.parse(fs.readFileSync(cleanNullCheck.paths.recordPath, "utf8"));
      nullRec.digests.axeReportSha256 = crypto.createHash("sha256").update(nullBytes).digest("hex");
      fs.writeFileSync(cleanNullCheck.paths.recordPath, JSON.stringify(nullRec, null, 2), "utf8");
      assert.throws(() => readRemediationRecord(root, "baseline", "http://localhost:3000/null-on-disk"), /plain object|invalid/i);

      // Missing phase, wrong phase, mismatched slug, or unhashed inline raw reports in record.json must fail closed.
      const strictRecBase = writeRemediationRecord(root, "baseline", {
        url: "http://localhost:3000/strict-record",
        commitSha: "6666ffff",
        readinessCondition: "load",
        viewport: { width: 1280, height: 720 },
        starting_state: "signed-in",
        lighthouseScore: 0.99,
        axeBlocking: 0,
      });
      const origStrict = JSON.parse(fs.readFileSync(strictRecBase.paths.recordPath, "utf8"));
      for (const mutate of [
        (r) => { delete r.phase; },
        (r) => { r.phase = "retest"; },
        (r) => { r.slug = "other-slug"; },
        (r) => { r.rawAxeReport = { violations: [] }; },
        (r) => { r.axeReport = { violations: [] }; },
        (r) => { r.rawLighthouseReport = { categories: { accessibility: { score: 0.99 } } }; },
        (r) => { r.lighthouseReport = { score: 0.99 }; },
        (r) => { r.axe = { violations: [] }; },
        (r) => { r.lighthouse = { categories: { accessibility: { score: 0.99 } } }; },
        (r) => { r.digests = "corrupt"; },
      ]) {
        const tampered = structuredClone(origStrict);
        mutate(tampered);
        fs.writeFileSync(strictRecBase.paths.recordPath, JSON.stringify(tampered, null, 2), "utf8");
        assert.throws(() => readRemediationRecord(root, "baseline", "http://localhost:3000/strict-record"));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("A11Y-10.5: validates URLs and raw reports before creating dirs and cleans stale raw/*.json on rewrite", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-remediation-atomic-"));
    try {
      // Invalid declared URL or actualUrl with explicit slug must throw before creating targetDir/rawDir.
      assert.throws(
        () =>
          writeRemediationRecord(
            root,
            "baseline",
            {
              url: "javascript:alert(1)",
              commitSha: "aaaa1111",
              readinessCondition: "load",
              viewport: { width: 1280, height: 720 },
              starting_state: "anon",
              lighthouseScore: 0.98,
              axeBlocking: 0,
              rawAxeReport: { violations: [] },
            },
            { slug: "bad-url-slug" }
          )
      );
      assert.equal(fs.existsSync(path.join(root, "baseline", "bad-url-slug")), false);

      assert.throws(
        () =>
          writeRemediationRecord(
            root,
            "baseline",
            {
              url: "http://localhost:3000/ok",
              actualUrl: "file:///etc/passwd",
              commitSha: "aaaa1111",
              readinessCondition: "load",
              viewport: { width: 1280, height: 720 },
              starting_state: "anon",
              lighthouseScore: 0.98,
              axeBlocking: 0,
              rawAxeReport: { violations: [] },
            },
            { slug: "bad-actual-slug" }
          )
      );
      assert.equal(fs.existsSync(path.join(root, "baseline", "bad-actual-slug")), false);

      // Invalid second raw report must throw before creating dirs or writing the first raw report.
      const partialUrl = "http://localhost:3000/partial-bad-raw";
      assert.throws(
        () =>
          writeRemediationRecord(root, "baseline", {
            url: partialUrl,
            commitSha: "aaaa1111",
            readinessCondition: "load",
            viewport: { width: 1280, height: 720 },
            starting_state: "anon",
            rawAxeReport: { violations: [] },
            rawLighthouseReport: "null",
          }),
        /plain object/i
      );
      assert.equal(fs.existsSync(path.join(root, "baseline", slugifyUrl(partialUrl))), false);

      // Rewriting without raw reports must clean stale/orphaned raw/*.json so subsequent reads succeed.
      const rewriteUrl = "http://localhost:3000/rewrite-cleanup";
      const firstWrite = writeRemediationRecord(root, "retest", {
        url: rewriteUrl,
        commitSha: "1111aaaa",
        readinessCondition: "load",
        viewport: { width: 1280, height: 720 },
        starting_state: "anon",
        lighthouseScore: 0.8,
        axeBlocking: 1,
        rawAxeReport: { violations: [{ id: "color-contrast", impact: "serious" }] },
        rawLighthouseReport: { categories: { accessibility: { score: 0.8 } } },
      });
      const orphanRawPath = path.join(firstWrite.paths.rawDir, "orphaned.json");
      fs.writeFileSync(orphanRawPath, JSON.stringify({ stale: true }), "utf8");

      const secondWrite = writeRemediationRecord(root, "retest", {
        url: rewriteUrl,
        commitSha: "2222bbbb",
        readinessCondition: "load",
        viewport: { width: 1280, height: 720 },
        starting_state: "anon",
        lighthouseScore: 0.99,
        axeBlocking: 0,
      });
      assert.equal(fs.existsSync(secondWrite.paths.axeReportPath), false);
      assert.equal(fs.existsSync(secondWrite.paths.lighthouseReportPath), false);
      assert.equal(fs.existsSync(orphanRawPath), false);

      const loadedAfterCleanup = readRemediationRecord(root, "retest", rewriteUrl);
      assert.equal(loadedAfterCleanup.commitSha, "2222bbbb");
      assert.equal(loadedAfterCleanup.rawAxeReport, undefined);
      assert.equal(loadedAfterCleanup.rawLighthouseReport, undefined);

      // Partial rewrite (axe only) removes stale lighthouse raw report.
      writeRemediationRecord(root, "retest", {
        url: rewriteUrl,
        commitSha: "3333cccc",
        readinessCondition: "load",
        viewport: { width: 1280, height: 720 },
        starting_state: "anon",
        lighthouseScore: 0.99,
        axeBlocking: 0,
        rawAxeReport: { violations: [] },
        rawLighthouseReport: { categories: { accessibility: { score: 0.99 } } },
      });
      writeRemediationRecord(root, "retest", {
        url: rewriteUrl,
        commitSha: "4444dddd",
        readinessCondition: "load",
        viewport: { width: 1280, height: 720 },
        starting_state: "anon",
        lighthouseScore: 0.99,
        axeBlocking: 0,
        rawAxeReport: { violations: [] },
      });
      assert.equal(fs.existsSync(firstWrite.paths.axeReportPath), true);
      assert.equal(fs.existsSync(firstWrite.paths.lighthouseReportPath), false);
      const loadedPartial = readRemediationRecord(root, "retest", rewriteUrl);
      assert.equal(loadedPartial.commitSha, "4444dddd");
      assert.deepEqual(loadedPartial.rawAxeReport, { violations: [] });

      // Symlinked orphaned raw/*.json must fail closed before deleting existing raw reports.
      const symlinkOrphan = path.join(firstWrite.paths.rawDir, "z-symlink.json");
      fs.symlinkSync(path.join(root, "outside.json"), symlinkOrphan);
      assert.throws(
        () =>
          writeRemediationRecord(root, "retest", {
            url: rewriteUrl,
            commitSha: "5555eeee",
            readinessCondition: "load",
            viewport: { width: 1280, height: 720 },
            starting_state: "anon",
            lighthouseScore: 0.99,
            axeBlocking: 0,
          }),
        /symlink/i
      );
      assert.equal(fs.existsSync(firstWrite.paths.axeReportPath), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("compareRemediation metadata matching and invalid comparisons (A11Y-10.5)", () => {
  function makeValidRecord(overrides = {}) {
    return {
      url: "http://localhost:3000/checkout?step=1",
      readinessCondition: "networkidle",
      viewport: { width: 1280, height: 720 },
      emulation: { colorScheme: "light", reducedMotion: "no-preference" },
      starting_state: "guest-cart-empty",
      lighthouseScore: 0.98,
      axeBlocking: 0,
      ...overrides,
    };
  }

  it("A11Y-10.5: accepts matching normalized URL, readiness condition, viewport/emulation, and starting_state", () => {
    const baseline = makeValidRecord({
      url: "HTTP://127.0.0.1:41234/checkout?b=2&a=1",
      ephemeralPort: 41234,
      readinessCondition: { condition: "selector:#app", timeoutMs: 5000, elapsedMs: 120 },
      viewport: "1280x720",
      emulation: { reducedMotion: "no-preference", colorScheme: "light" },
      starting_state: "guest-cart",
      lighthouseScore: 0.72,
      axeBlocking: 3,
    });
    const retest = makeValidRecord({
      url: "http://127.0.0.1:59876/checkout?a=1&b=2",
      ephemeralPort: 59876,
      readinessCondition: { timeoutMs: 5000, condition: "selector:#app", elapsedMs: 410 },
      viewport: { height: 720, width: 1280 },
      emulation: { colorScheme: "light", reducedMotion: "no-preference" },
      startingState: "guest-cart",
      lighthouseScore: 0.97,
      axeBlocking: 0,
    });
    delete retest.starting_state;

    const result = compareRemediation(baseline, retest, {
      canonicalOrigin: "http://localhost:3000",
    });

    assert.equal(result.valid, true);
    assert.equal(result.invalidComparison, false);
    assert.deepEqual(result.mismatchedFields, []);
    assert.equal(result.passed, true);

    // Top-level and nested wait_on URLs also normalize across ephemeral loopback ports.
    const waitOnBase = makeValidRecord({
      url: "http://127.0.0.1:41234/app",
      ephemeralPort: 41234,
      readinessCondition: undefined,
      wait_on: "http://127.0.0.1:41234/healthz?b=2&a=1",
    });
    const waitOnRetest = makeValidRecord({
      url: "http://127.0.0.1:59876/app",
      ephemeralPort: 59876,
      readinessCondition: undefined,
      wait_on: "http://127.0.0.1:59876/healthz?a=1&b=2",
    });
    const waitOnRes = compareRemediation(waitOnBase, waitOnRetest, {
      canonicalOrigin: "http://localhost:3000",
    });
    assert.equal(waitOnRes.valid, true);
    assert.equal(waitOnRes.passed, true);
  });

  it("A11Y-10.5: marks URL, actualUrl redirect, readiness, viewport, emulation, and starting_state mismatches invalid even when retest scores pass", () => {
    const base = makeValidRecord({ lighthouseScore: 0.65, axeBlocking: 4 });

    const cases = [
      {
        label: "normalized URL mismatch",
        retestOverrides: { url: "http://localhost:3000/checkout?step=2" },
        expectedField: "url",
      },
      {
        label: "post-redirect actualUrl divergence",
        baselineOverrides: { actualUrl: "http://localhost:3000/login" },
        retestOverrides: { actualUrl: "http://localhost:3000/checkout?step=1" },
        expectedField: "url",
      },
      {
        label: "readiness condition mismatch",
        retestOverrides: { readinessCondition: "load" },
        expectedField: "readinessCondition",
      },
      {
        label: "viewport dimensions mismatch",
        retestOverrides: { viewport: { width: 375, height: 812 } },
        expectedField: "viewport",
      },
      {
        label: "emulation settings mismatch",
        retestOverrides: { emulation: { colorScheme: "dark", reducedMotion: "no-preference" } },
        expectedField: "emulation",
      },
      {
        label: "starting_state mismatch",
        retestOverrides: { starting_state: "authenticated-user" },
        expectedField: "starting_state",
      },
    ];

    for (const tc of cases) {
      const b = tc.baselineOverrides ? { ...base, ...tc.baselineOverrides } : base;
      const r = makeValidRecord({ lighthouseScore: 1.0, axeBlocking: 0, ...tc.retestOverrides });
      const res = compareRemediation(b, r);

      assert.equal(res.valid, false, `${tc.label}: valid must be false`);
      assert.equal(res.invalidComparison, true, `${tc.label}: invalidComparison must be true`);
      assert.equal(res.passed, false, `${tc.label}: mismatched comparison must never pass`);
      assert.ok(
        res.mismatchedFields.includes(tc.expectedField),
        `${tc.label}: expected ${tc.expectedField} in ${JSON.stringify(res.mismatchedFields)}`
      );
    }

    // Multiple simultaneous mismatches are all named.
    const multi = compareRemediation(
      base,
      makeValidRecord({
        url: "http://localhost:3000/other",
        viewport: { width: 800, height: 600 },
        starting_state: "admin",
        lighthouseScore: 1.0,
        axeBlocking: 0,
      })
    );
    assert.equal(multi.valid, false);
    assert.equal(multi.invalidComparison, true);
    assert.equal(multi.passed, false);
    assert.ok(multi.mismatchedFields.includes("url"));
    assert.ok(multi.mismatchedFields.includes("viewport"));
    assert.ok(multi.mismatchedFields.includes("starting_state"));
  });

  it("A11Y-10.5: fails closed as invalidComparison when required metadata is missing or malformed on either side", () => {
    const valid = makeValidRecord();

    for (const badField of [
      { url: "" },
      { url: "not-a-url" },
      { readinessCondition: "" },
      { readinessCondition: undefined },
      { readinessCondition: { wait_on: "http://user:pass@localhost:3000/ready" } },
      { readinessCondition: { wait_on: "javascript:alert(1)" } },
      { readinessCondition: { wait_on: "" } },
      { readinessCondition: undefined, wait_on: "http://user:pass@localhost:3000/ready" },
      { viewport: null, emulation: null },
      { viewport: { width: 0, height: 720 } },
      { starting_state: "" },
      { starting_state: undefined },
    ]) {
      const missingInBaseline = compareRemediation(makeValidRecord(badField), valid);
      assert.equal(missingInBaseline.valid, false);
      assert.equal(missingInBaseline.invalidComparison, true);
      assert.equal(missingInBaseline.passed, false);
      assert.ok(missingInBaseline.mismatchedFields.length > 0);

      const missingInRetest = compareRemediation(valid, makeValidRecord(badField));
      assert.equal(missingInRetest.valid, false);
      assert.equal(missingInRetest.invalidComparison, true);
      assert.equal(missingInRetest.passed, false);
      assert.ok(missingInRetest.mismatchedFields.length > 0);
    }

    const nullInput = compareRemediation(null, valid);
    assert.equal(nullInput.valid, false);
    assert.equal(nullInput.invalidComparison, true);
    assert.equal(nullInput.passed, false);
  });

  it("A11Y-10.5: validates wait_on when readinessCondition is null and reports diverging declared vs actual URLs", () => {
    const valid = makeValidRecord();

    // readinessCondition: null falling back to wait_on must still enforce HTTP(S) URL normalization
    // even when both sides share the same invalid non-HTTP wait_on value.
    for (const badNullFallback of [
      { readinessCondition: null, wait_on: "javascript:alert(1)" },
      { readinessCondition: null, readiness_condition: null, waitOn: "file:///etc/passwd" },
      { readinessCondition: null, readiness: null, wait_on: "not-a-url" },
    ]) {
      const resSame = compareRemediation(makeValidRecord(badNullFallback), makeValidRecord(badNullFallback));
      assert.equal(resSame.valid, false);
      assert.equal(resSame.invalidComparison, true);
      assert.equal(resSame.passed, false);
      assert.ok(resSame.mismatchedFields.includes("readinessCondition"));
    }

    // Matching null-fallback wait_on across ephemeral loopback ports still normalizes and passes.
    const waitNullBase = makeValidRecord({
      url: "http://127.0.0.1:41234/app",
      ephemeralPort: 41234,
      readinessCondition: null,
      wait_on: "http://127.0.0.1:41234/healthz?b=2&a=1",
    });
    const waitNullRetest = makeValidRecord({
      url: "http://127.0.0.1:59876/app",
      ephemeralPort: 59876,
      readinessCondition: null,
      wait_on: "http://127.0.0.1:59876/healthz?a=1&b=2",
    });
    const waitNullRes = compareRemediation(waitNullBase, waitNullRetest, {
      canonicalOrigin: "http://localhost:3000",
    });
    assert.equal(waitNullRes.valid, true);
    assert.equal(waitNullRes.passed, true);

    // Diverging declared URLs with identical post-redirect actualUrl must report both diverging URLs.
    const divergedDeclared = compareRemediation(
      makeValidRecord({
        url: "http://localhost:3000/old-checkout",
        actualUrl: "http://localhost:3000/login",
      }),
      makeValidRecord({
        url: "http://localhost:3000/new-checkout",
        actualUrl: "http://localhost:3000/login",
      })
    );
    assert.equal(divergedDeclared.valid, false);
    assert.equal(divergedDeclared.invalidComparison, true);
    assert.ok(divergedDeclared.mismatchedFields.includes("url"));
    assert.match(divergedDeclared.reasons[0], /old-checkout/);
    assert.match(divergedDeclared.reasons[0], /new-checkout/);
  });
});

describe("compareRemediation absolute thresholds, deltas, and disk workflow (A11Y-10.5)", () => {
  function makeBase(overrides = {}) {
    return {
      url: "http://localhost:3000/dashboard",
      readinessCondition: "networkidle",
      viewport: { width: 1280, height: 720 },
      emulation: { colorScheme: "light" },
      starting_state: "authenticated-demo",
      lighthouseScore: 0.7,
      axeBlocking: 5,
      ...overrides,
    };
  }

  it("A11Y-10.5: keeps passed false when Lighthouse improves 0.70 -> 0.91 (below 0.95)", () => {
    const baseline = makeBase({ lighthouseScore: 0.7, axeBlocking: 0 });
    const retest = makeBase({ lighthouseScore: 0.91, axeBlocking: 0 });

    const res = compareRemediation(baseline, retest);

    assert.equal(res.valid, true);
    assert.equal(res.invalidComparison, false);
    assert.equal(res.passed, false);
    assert.equal(res.delta.lighthouseScore, 0.21);
    assert.equal(res.delta.axeBlocking, 0);
    assert.equal(res.delta.improved, true);
    assert.ok(res.thresholdFailures.some((f) => /lighthouse/i.test(f)));
  });

  it("A11Y-10.5: keeps passed false when axe blocking drops 5 -> 1 (above 0)", () => {
    const baseline = makeBase({ lighthouseScore: 0.96, axeBlocking: 5 });
    const retest = makeBase({ lighthouseScore: 0.98, axeBlocking: 1 });

    const res = compareRemediation(baseline, retest);

    assert.equal(res.valid, true);
    assert.equal(res.invalidComparison, false);
    assert.equal(res.passed, false);
    assert.equal(res.delta.lighthouseScore, 0.02);
    assert.equal(res.delta.axeBlocking, -4);
    assert.equal(res.delta.improved, true);
    assert.ok(res.thresholdFailures.some((f) => /axe/i.test(f)));
  });

  it("A11Y-10.5: passes only when valid comparison satisfies lighthouse >= 0.95 and axeBlocking === 0", () => {
    const baseline = makeBase({ lighthouseScore: 0.7, axeBlocking: 5 });
    const retest = makeBase({ lighthouseScore: 0.95, axeBlocking: 0 });

    const res = compareRemediation(baseline, retest);

    assert.equal(res.valid, true);
    assert.equal(res.invalidComparison, false);
    assert.equal(res.passed, true);
    assert.equal(res.delta.lighthouseScore, 0.25);
    assert.equal(res.delta.axeBlocking, -5);
    assert.equal(res.delta.improved, true);
    assert.deepEqual(res.thresholdFailures, []);

    // Regression delta still satisfies or fails strictly via absolute thresholds.
    const slightDrop = compareRemediation(
      makeBase({ lighthouseScore: 0.99, axeBlocking: 0 }),
      makeBase({ lighthouseScore: 0.96, axeBlocking: 0 })
    );
    assert.equal(slightDrop.delta.lighthouseScore, -0.03);
    assert.equal(slightDrop.delta.regressed, true);
    assert.equal(slightDrop.delta.improved, false);
    assert.equal(slightDrop.passed, true);
  });

  it("A11Y-10.5: derives counts from raw axe/Lighthouse reports, allows moderate/minor advisories, and fails closed on errors", () => {
    const baseline = makeBase({
      rawLighthouseReport: { categories: { accessibility: { score: 0.74 } } },
      rawAxeReport: {
        violations: [
          { id: "color-contrast", impact: "serious" },
          { id: "button-name", impact: "critical" },
        ],
      },
    });
    delete baseline.lighthouseScore;
    delete baseline.axeBlocking;

    const passingRetest = makeBase({
      rawLighthouseReport: { categories: { accessibility: { score: 0.96 } } },
      rawAxeReport: {
        violations: [
          { id: "region", impact: "moderate" },
          { id: "landmark-one-main", impact: "minor" },
        ],
      },
    });
    delete passingRetest.lighthouseScore;
    delete passingRetest.axeBlocking;

    const passRes = compareRemediation(baseline, passingRetest);
    assert.equal(passRes.valid, true);
    assert.equal(passRes.passed, true);
    assert.equal(passRes.delta.lighthouseScore, 0.22);
    assert.equal(passRes.delta.axeBlocking, -2);
    assert.deepEqual(passRes.retestSummary.advisories, [
      { id: "region", impact: "moderate" },
      { id: "landmark-one-main", impact: "minor" },
    ]);

    // Fail closed conditions on retest.
    for (const badRetest of [
      makeBase({
        lighthouseScore: 0.99,
        axeBlocking: 0,
        rawLighthouseReport: { runtimeError: { code: "FAILED_DOCUMENT_REQUEST" }, categories: { accessibility: { score: 0.99 } } },
      }),
      makeBase({ lighthouseScore: 0.99, axeBlocking: 0, httpStatus: 500 }),
      makeBase({ lighthouseScore: 0.99, axeBlocking: 0, emptyRenderedApp: true }),
      makeBase({ lighthouseScore: 0.99, axeBlocking: 0, readinessOutcome: "timeout" }),
      makeBase({ lighthouseScore: 0.99, axeBlocking: 0, readinessOutcome: "pending" }),
      makeBase({ lighthouseScore: 0.99, axeBlocking: 0, scannerError: "axe exited 1" }),
      makeBase({ lighthouseScore: null, axeBlocking: 0 }),
      makeBase({ lighthouseScore: 1.2, axeBlocking: 0 }),
      makeBase({ lighthouseScore: 0.99, axeBlocking: undefined }),
      makeBase({
        lighthouseScore: 0.99,
        axeBlocking: 0,
        rawLighthouseReport: { categories: { accessibility: { score: null } } },
      }),
      makeBase({
        lighthouseScore: 0.99,
        axeBlocking: 0,
        rawLighthouseReport: { categories: { accessibility: { score: 0.7 } } },
      }),
      makeBase({
        lighthouseScore: 0.99,
        axeBlocking: 0,
        rawAxeReport: {},
      }),
    ]) {
      const failRes = compareRemediation(baseline, badRetest);
      assert.equal(failRes.passed, false, `must fail closed for ${JSON.stringify(badRetest)}`);
    }

    // Attempted threshold weakening via opts is rejected.
    assert.throws(
      () => compareRemediation(baseline, makeBase({ lighthouseScore: 0.9, axeBlocking: 0 }), { minLighthouseScore: 0.85 }),
      /threshold/i
    );
    assert.throws(
      () => compareRemediation(baseline, makeBase({ lighthouseScore: 0.99, axeBlocking: 1 }), { maxAxeBlocking: 2 }),
      /threshold/i
    );
  });

  it("A11Y-10.5: fails closed on readinessCondition/readiness_condition error, timeout, or non-passing outcome", () => {
    const baseReady = makeBase({
      readinessCondition: { condition: "selector:#app", outcome: "ready" },
      lighthouseScore: 0.7,
      axeBlocking: 2,
    });

    // Matching passing readiness object succeeds when thresholds pass.
    const good = compareRemediation(
      baseReady,
      makeBase({
        readinessCondition: { condition: "selector:#app", status: "ok" },
        lighthouseScore: 0.98,
        axeBlocking: 0,
      })
    );
    assert.equal(good.valid, true);
    assert.equal(good.passed, true);

    for (const badRetest of [
      makeBase({
        readinessCondition: { condition: "selector:#app", outcome: "timeout" },
        lighthouseScore: 0.99,
        axeBlocking: 0,
      }),
      makeBase({
        readinessCondition: { condition: "selector:#app", status: "timed_out" },
        lighthouseScore: 0.99,
        axeBlocking: 0,
      }),
      makeBase({
        readinessCondition: undefined,
        readiness_condition: { condition: "selector:#app", status: "fail" },
        lighthouseScore: 0.99,
        axeBlocking: 0,
      }),
      makeBase({
        readinessCondition: { condition: "selector:#app", error: "poll aborted" },
        lighthouseScore: 0.99,
        axeBlocking: 0,
      }),
      makeBase({
        readinessCondition: { condition: "selector:#app", ok: false },
        lighthouseScore: 0.99,
        axeBlocking: 0,
      }),
      makeBase({
        readinessCondition: { condition: "selector:#app", outcome: "failed" },
        lighthouseScore: 0.99,
        axeBlocking: 0,
      }),
      makeBase({
        readinessCondition: undefined,
        readiness_condition: { condition: "selector:#app", status: "error" },
        lighthouseScore: 0.99,
        axeBlocking: 0,
      }),
      makeBase({
        readinessCondition: { condition: "selector:#app", outcome: "ready", status: "failed" },
        lighthouseScore: 0.99,
        axeBlocking: 0,
      }),
      makeBase({
        readinessCondition: { condition: "selector:#app", outcome: "ready" },
        readiness_status: "timeout",
        lighthouseScore: 0.99,
        axeBlocking: 0,
      }),
    ]) {
      const res = compareRemediation(baseReady, badRetest);
      assert.equal(res.valid, true);
      assert.equal(res.passed, false);
      assert.ok(res.thresholdFailures.some((f) => /readiness_failed/i.test(f)));
    }
  });

  it("A11Y-10.5: fails closed on baseline errors, exposes summary errors, and suppresses delta.improved when either side errors", () => {
    const cleanRetest = makeBase({ lighthouseScore: 0.99, axeBlocking: 0 });

    for (const badBaseline of [
      makeBase({ lighthouseScore: 0.7, axeBlocking: 3, rawAxeReport: {} }),
      makeBase({ lighthouseScore: 0.7, axeBlocking: 0, rawAxeReport: { violations: [{ id: "bad", impact: "unknown" }] } }),
      makeBase({ lighthouseScore: 0.7, axeBlocking: 5, rawAxeReport: { violations: [] } }),
      makeBase({ lighthouseScore: 0.9, axeBlocking: 1, rawLighthouseReport: { categories: { accessibility: { score: 0.6 } } } }),
      makeBase({ lighthouseScore: 0.7, axeBlocking: 2, scannerError: "axe crashed" }),
      makeBase({ lighthouseScore: 0.7, axeBlocking: 2, httpStatus: 502 }),
      makeBase({ lighthouseScore: 0.7, axeBlocking: 2, emptyRenderedApp: true }),
      makeBase({ lighthouseScore: 0.7, axeBlocking: 2, readinessOutcome: "timeout" }),
    ]) {
      const res = compareRemediation(badBaseline, cleanRetest);
      assert.equal(res.valid, false, `baseline error must fail closed: ${JSON.stringify(badBaseline)}`);
      assert.equal(res.invalidComparison, true);
      assert.equal(res.passed, false);
      assert.ok(Array.isArray(res.baselineSummary?.errors) && res.baselineSummary.errors.length > 0);
      assert.deepEqual(res.retestSummary?.errors, []);
      assert.notEqual(res.delta?.improved, true);
    }

    // Valid baseline + errored retest (even with higher nominal scores) must suppress delta.improved.
    const cleanBase = makeBase({ lighthouseScore: 0.7, axeBlocking: 4 });
    const erroredRetest = makeBase({ lighthouseScore: 0.99, axeBlocking: 0, httpStatus: 500 });
    const retestErrRes = compareRemediation(cleanBase, erroredRetest);
    assert.equal(retestErrRes.passed, false);
    assert.deepEqual(retestErrRes.baselineSummary.errors, []);
    assert.ok(retestErrRes.retestSummary.errors.includes("http_error_status:500"));
    assert.equal(retestErrRes.delta.improved, false);

    // When both baseline and retest have errors (or non-plain-object raw reports), fail closed and surface both.
    const bothErrRes = compareRemediation(
      makeBase({ lighthouseScore: 0.7, axeBlocking: 2, rawLighthouseReport: [] }),
      makeBase({ lighthouseScore: 0.99, axeBlocking: 0, httpStatus: 503 })
    );
    assert.equal(bothErrRes.valid, false);
    assert.equal(bothErrRes.invalidComparison, true);
    assert.equal(bothErrRes.passed, false);
    assert.ok(bothErrRes.baselineSummary.errors.length > 0);
    assert.ok(bothErrRes.retestSummary.errors.includes("http_error_status:503"));
    assert.ok(bothErrRes.thresholdFailures.includes("http_error_status:503"));
    assert.equal(bothErrRes.delta.improved, false);
  });

  it("A11Y-10.5: compareRemediationFromDir compares stored baseline and retest layouts and retains raw reports", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-remediation-e2e-"));
    try {
      const url = "http://localhost:3000/orders";
      writeRemediationRecord(root, "baseline", {
        url,
        commitSha: "rev-base",
        readinessCondition: "selector:#orders",
        viewport: { width: 1280, height: 720 },
        starting_state: "seeded-orders",
        rawLighthouseReport: { categories: { accessibility: { score: 0.7 } } },
        rawAxeReport: { violations: [{ id: "label", impact: "critical" }] },
      });

      writeRemediationRecord(root, "retest", {
        url,
        commitSha: "rev-retest",
        readinessCondition: "selector:#orders",
        viewport: { width: 1280, height: 720 },
        starting_state: "seeded-orders",
        rawLighthouseReport: { categories: { accessibility: { score: 0.91 } } },
        rawAxeReport: { violations: [] },
      });

      const res = compareRemediationFromDir(root, url);
      assert.equal(res.valid, true);
      assert.equal(res.invalidComparison, false);
      assert.equal(res.passed, false);
      assert.equal(res.delta.lighthouseScore, 0.21);
      assert.equal(res.delta.axeBlocking, -1);
      assert.ok(fs.existsSync(res.paths.baseline.axeReportPath));
      assert.ok(fs.existsSync(res.paths.retest.lighthouseReportPath));

      // Ephemeral loopback port + canonicalOrigin on record produces matching canonical slug on disk.
      const canonicalUrl = "http://localhost:3000/ephemeral";
      writeRemediationRecord(root, "baseline", {
        url: "http://127.0.0.1:41234/ephemeral",
        ephemeralPort: 41234,
        canonicalOrigin: "http://localhost:3000",
        readinessCondition: "networkidle",
        viewport: { width: 1280, height: 720 },
        starting_state: "anon",
        lighthouseScore: 0.75,
        axeBlocking: 2,
      });
      writeRemediationRecord(root, "retest", {
        url: "http://127.0.0.1:59876/ephemeral",
        ephemeralPort: 59876,
        canonicalOrigin: "http://localhost:3000",
        readinessCondition: "networkidle",
        viewport: { width: 1280, height: 720 },
        starting_state: "anon",
        lighthouseScore: 0.97,
        axeBlocking: 0,
      });
      const epRes = compareRemediationFromDir(root, canonicalUrl);
      assert.equal(epRes.valid, true);
      assert.equal(epRes.passed, true);

      // Mismatched metadata on disk must surface as invalidComparison via compareRemediationFromDir.
      const mismatchUrl = "http://localhost:3000/mismatch";
      writeRemediationRecord(root, "baseline", {
        url: mismatchUrl,
        commitSha: "rev-a",
        readinessCondition: "load",
        viewport: { width: 1280, height: 720 },
        starting_state: "anon",
        lighthouseScore: 0.7,
        axeBlocking: 1,
      });
      writeRemediationRecord(root, "retest", {
        url: mismatchUrl,
        commitSha: "rev-b",
        readinessCondition: "load",
        viewport: { width: 375, height: 812 },
        starting_state: "anon",
        lighthouseScore: 0.99,
        axeBlocking: 0,
      });
      const mismatchRes = compareRemediationFromDir(root, mismatchUrl);
      assert.equal(mismatchRes.valid, false);
      assert.equal(mismatchRes.invalidComparison, true);
      assert.equal(mismatchRes.passed, false);
      assert.ok(mismatchRes.mismatchedFields.includes("viewport"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
