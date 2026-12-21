import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const DIFF_HYGIENE_PATH = path.join(REPO_ROOT, "scripts/accessibility/diff-hygiene.js");
const RUN_DIFF_HYGIENE_PATH = path.join(REPO_ROOT, "scripts/accessibility/run-diff-hygiene.js");

const {
  parseFilesTouchedSection,
  parseManifest: parseManifestPure,
  isDependabotAllowedPath,
  areDependabotAllowedFiles,
  synthesizeDependabotManifestEntries,
  diffPackageDependencies,
  undeclaredDependencies,
  STRAY_PATTERNS,
  matchStrayFiles,
  filesOutsideManifest,
  evaluateDiffHygiene,
} = await import(pathToFileURL(DIFF_HYGIENE_PATH).href);
const {
  parseManifest,
  parseCliArgs,
  synthesizeDependabotManifest,
  gitMergeBase,
  changedFilesFromGit,
  addedDependencies,
  perFileLines,
  runDiffHygiene,
} = await import(pathToFileURL(RUN_DIFF_HYGIENE_PATH).href);

describe("A11Y-9.1 manifest parsing and .pr-scope removal", () => {
  it("A11Y-9.1: parseFilesTouchedSection halts at ### subheadings and trailing ## sections (CRLF/LF)", () => {
    const body = [
      "## Summary",
      "Updates hygiene gate.",
      "",
      "## Files touched",
      "- `scripts/accessibility/diff-hygiene.js`",
      "  * scripts/accessibility/run-diff-hygiene.js",
      "### Notes",
      "- should-not-be-included.js",
      "## Testing",
      "- also-excluded.js",
    ].join("\r\n");

    assert.deepEqual(parseFilesTouchedSection(body), [
      "scripts/accessibility/diff-hygiene.js",
      "scripts/accessibility/run-diff-hygiene.js",
    ]);
  });

  it("A11Y-9.1: parseFilesTouchedSection returns empty array when ## Files touched is immediately followed by ###", () => {
    const body = "## Files touched\n### Subheading\n- stray.js\n";
    assert.deepEqual(parseFilesTouchedSection(body), []);
  });

  it("A11Y-9.1: parseFilesTouchedSection returns null when ## Files touched heading is absent", () => {
    const body = "## Summary\n- not-a-manifest.js\n### Files touched\n- nested.js\n";
    assert.equal(parseFilesTouchedSection(body), null);
  });

  it("A11Y-9.1: committed .pr-scope root file is never read as fallback or precedence (PRS-1.1)", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dh-noprscope-"));
    try {
      fs.writeFileSync(path.join(tmpDir, ".pr-scope"), "scripts/\nsrc/\n", "utf8");
      const manifest = parseManifest({
        prBody: "## Files touched\n- only-this.js\n",
        prAuthor: "coder",
        changedFiles: ["only-this.js"],
        cwd: tmpDir,
      });
      assert.deepEqual(manifest, ["only-this.js"]);

      const emptyManifest = parseManifest({
        prBody: "No manifest section here",
        prAuthor: "coder",
        changedFiles: ["scripts/foo.js"],
        cwd: tmpDir,
      });
      assert.deepEqual(emptyManifest, []);

      assert.throws(
        () =>
          parseManifestPure({
            prBody: "",
            manifestFilePath: ".pr-scope",
            manifestFileText: "scripts/\n",
            prAuthor: "dependabot[bot]",
            changedFiles: ["package.json"],
          }),
        /\.pr-scope/i
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("A11Y-9.1 dependabot[bot] --manifest-file restriction and helper", () => {
  it("A11Y-9.1: isDependabotAllowedPath and areDependabotAllowedFiles match dependency and workflow files only", () => {
    assert.equal(isDependabotAllowedPath("package.json"), true);
    assert.equal(isDependabotAllowedPath("packages/ui/package-lock.json"), true);
    assert.equal(isDependabotAllowedPath("requirements-dev.txt"), true);
    assert.equal(isDependabotAllowedPath(".github/workflows/ci.yml"), true);
    assert.equal(isDependabotAllowedPath(".github/workflows/deploy.yaml"), true);

    assert.equal(isDependabotAllowedPath("src/index.js"), false);
    assert.equal(isDependabotAllowedPath(".github/workflows/sub/nested.yml"), false);
    assert.equal(isDependabotAllowedPath("node_modules/pkg/package.json"), false);
    assert.equal(isDependabotAllowedPath("../package.json"), false);
    assert.equal(isDependabotAllowedPath("/etc/package.json"), false);

    assert.equal(areDependabotAllowedFiles([]), false);
    assert.equal(areDependabotAllowedFiles(["package.json", "package-lock.json"]), true);
    assert.equal(areDependabotAllowedFiles(["package.json", "src/app.js"]), false);
  });

  it("A11Y-9.1: parseManifest accepts --manifest-file strictly for dependabot[bot] dependency/workflow-only PRs", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dh-depbot-"));
    try {
      const scopeFile = path.join(tmpDir, "dependabot-scope.txt");
      fs.writeFileSync(scopeFile, "package.json\npackage-lock.json\n", "utf8");

      const manifest = parseManifest({
        prBody: "Bumps example-pkg from 1.0.0 to 1.0.1.",
        manifestFile: scopeFile,
        prAuthor: "dependabot[bot]",
        changedFiles: ["package.json", "package-lock.json"],
      });
      assert.deepEqual(manifest, ["package.json", "package-lock.json"]);

      // Canonical ## Files touched still takes precedence when present
      const canonical = parseManifest({
        prBody: "## Files touched\n- .github/workflows/ci.yml\n",
        manifestFile: scopeFile,
        prAuthor: "dependabot[bot]",
        changedFiles: [".github/workflows/ci.yml"],
      });
      assert.deepEqual(canonical, [".github/workflows/ci.yml"]);

      // Non-dependabot actor MUST be rejected even with dependency-only changes
      assert.throws(
        () =>
          parseManifest({
            prBody: "No body manifest",
            manifestFile: scopeFile,
            prAuthor: "alice",
            changedFiles: ["package.json"],
          }),
        /dependabot\[bot\]/i
      );

      // dependabot[bot] touching non-dependency/workflow file MUST be rejected
      assert.throws(
        () =>
          parseManifest({
            prBody: "No body manifest",
            manifestFile: scopeFile,
            prAuthor: "dependabot[bot]",
            changedFiles: ["package.json", "src/backdoor.js"],
          }),
        /dependency|workflow/i
      );

      // dependabot[bot] with empty changedFiles MUST be rejected
      assert.throws(
        () =>
          parseManifest({
            prBody: "No body manifest",
            manifestFile: scopeFile,
            prAuthor: "dependabot[bot]",
            changedFiles: [],
          }),
        /dependency|workflow/i
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("A11Y-9.1: synthesizeDependabotManifestEntries builds entries for allowed files + base deps and fails closed otherwise", () => {
    const entries = synthesizeDependabotManifestEntries(
      ["package.json", "package-lock.json"],
      { "package.json": ["lodash", "zod"] }
    );
    assert.deepEqual(entries, ["package.json", "package-lock.json", "lodash", "zod"]);

    assert.throws(
      () => synthesizeDependabotManifestEntries(["package.json", "src/app.js"], {}),
      /dependency|workflow/i
    );
    assert.equal(typeof synthesizeDependabotManifest, "function");
  });
});

describe("A11Y-9.1 / A11Y-9.2 structural package.json dependency diff and exact matching", () => {
  it("A11Y-9.1: diffPackageDependencies ignores devDependencies, peerDependencies, engines, and exports added after dependencies", () => {
    const basePkg = JSON.stringify(
      {
        name: "app",
        dependencies: { existing: "^1.0.0" },
      },
      null,
      2
    );
    const headPkg = JSON.stringify(
      {
        name: "app",
        dependencies: { existing: "^1.2.0" },
        devDependencies: { vitest: "^2.0.0" },
        peerDependencies: { react: "^19.0.0" },
        engines: { node: ">=22.0.0" },
        exports: { ".": "./index.js" },
      },
      null,
      2
    );

    assert.deepEqual(diffPackageDependencies(basePkg, headPkg), []);
  });

  it("A11Y-9.1: diffPackageDependencies detects added runtime dependencies in existing and newly added package.json", () => {
    const basePkg = JSON.stringify({ dependencies: { existing: "1.0.0" } });
    const headPkg = JSON.stringify({
      dependencies: { existing: "1.0.0", "left-pad": "1.3.0" },
      exports: { "./sub": "./sub.js" },
    });
    assert.deepEqual(diffPackageDependencies(basePkg, headPkg), ["left-pad"]);

    const addedPkg = JSON.stringify({
      name: "new-pkg",
      dependencies: { "@axe-core/cli": "4.10.0" },
      devDependencies: { eslint: "9.0.0" },
    });
    assert.deepEqual(diffPackageDependencies(null, addedPkg), ["@axe-core/cli"]);
    assert.deepEqual(diffPackageDependencies(addedPkg, null), []);

    assert.throws(() => diffPackageDependencies("{}", "{not-json"), SyntaxError);
  });

  it("A11Y-9.1 / A11Y-9.2: undeclaredDependencies requires exact package-name or token match (no substring false positives)", () => {
    assert.deepEqual(undeclaredDependencies(["app"], ["src/app.js", "package.json"]), ["app"]);
    assert.deepEqual(undeclaredDependencies(["react"], ["react-dom", "package.json"]), ["react"]);
    assert.deepEqual(
      undeclaredDependencies(["@axe-core/cli"], ["src/@axe-core/cli/index.js", "@axe-core/cli-extra"]),
      ["@axe-core/cli"]
    );
    assert.deepEqual(undeclaredDependencies(["cli"], ["@axe-core/cli"]), ["cli"]);

    assert.deepEqual(
      undeclaredDependencies(["left-pad"], ["package.json", "add dep: left-pad for padding"]),
      []
    );
    assert.deepEqual(
      undeclaredDependencies(["@axe-core/cli"], ["package.json", "dep: @axe-core/cli (4.10.0)"]),
      []
    );
    assert.deepEqual(undeclaredDependencies(["toString"], ["package.json"]), ["toString"]);
  });
});

describe("A11Y-6.2 / A11Y-9.2 stray files, scope manifest guard, and blocking decisions", () => {
  it("A11Y-9.2: matchStrayFiles blocks *.log, *.tmp, debug*, scratch*, .sw[op], .DS_Store, and node_modules/", () => {
    const stray = [
      "app.log",
      "nested/error.LOG",
      "build.tmp",
      "debug.txt",
      "sub/debug-output.json",
      "scratch.md",
      "notes/scratch_1.py",
      ".file.swp",
      "dir/.file.swo",
      ".DS_Store",
      "sub/.DS_Store",
      "node_modules/pkg/index.js",
      "packages/web/node_modules/x/y.js",
    ];
    assert.deepEqual(matchStrayFiles(stray), stray);
    assert.deepEqual(
      matchStrayFiles(["src/app.js", "scripts/accessibility/diff-hygiene.js", "README.md"]),
      []
    );
    assert.equal(STRAY_PATTERNS.length, 7);
  });

  it("A11Y-6.2 / A11Y-9.2: filesOutsideManifest enforces exact path or directory prefix ending in '/'", () => {
    assert.deepEqual(filesOutsideManifest(["src/a/b.ts"], ["src/"]), []);
    assert.deepEqual(filesOutsideManifest(["src/a/b.ts"], ["src"]), ["src/a/b.ts"]);
    assert.deepEqual(
      filesOutsideManifest(["scripts/a.js", "other/b.js"], ["scripts/a.js"]),
      ["other/b.js"]
    );
    assert.deepEqual(filesOutsideManifest(["scripts/a.js"], []), ["scripts/a.js"]);
  });

  it("A11Y-9.2: evaluateDiffHygiene blocks on stray files, out-of-manifest files, and undeclared runtime deps", () => {
    const clean = evaluateDiffHygiene({
      changedFiles: ["src/app.tsx", "package.json"],
      manifest: ["src/", "package.json", "add dep: left-pad for formatting"],
      addedDeps: ["left-pad"],
      perFileChangedLines: { "src/app.tsx": 12, "package.json": 1 },
    });
    assert.equal(clean.passed, true);
    assert.deepEqual(clean.blocking, []);

    const blockedAllThree = evaluateDiffHygiene({
      changedFiles: ["src/app.tsx", "debug.log", "unrelated/extra.js", "package.json"],
      manifest: ["src/", "package.json"],
      addedDeps: ["app", "react"],
      perFileChangedLines: { "src/app.tsx": 10 },
    });
    assert.equal(blockedAllThree.passed, false);
    assert.equal(blockedAllThree.blocking.length, 3);
    assert.match(blockedAllThree.blocking[0], /stray files/i);
    assert.match(blockedAllThree.blocking[1], /outside declared manifest/i);
    assert.match(blockedAllThree.blocking[2], /undeclared new dependencies.*app, react/i);
  });
});

/**
 * Helper to execute git inside a temporary test repository without invoking a shell.
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function gitIn(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/**
 * Initialize a temporary git repository with deterministic identity and disabled commit signing.
 * @returns {string}
 */
function createTempGitRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dh-git-"));
  gitIn(dir, ["init", "-q"]);
  gitIn(dir, ["config", "user.email", "test@example.com"]);
  gitIn(dir, ["config", "user.name", "Test User"]);
  gitIn(dir, ["config", "commit.gpgsign", "false"]);
  return dir;
}

describe("A11Y-9.1 fail-closed git merge-base diffing and shell-injection safety", () => {
  it("A11Y-9.1: gitMergeBase diffs PR branch from common ancestor and ignores unrelated base commits", () => {
    const repo = createTempGitRepo();
    try {
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ dependencies: { basepkg: "1.0.0" } }));
      fs.writeFileSync(path.join(repo, "app.js"), "console.log('v1');\n");
      gitIn(repo, ["add", "."]);
      gitIn(repo, ["commit", "-q", "-m", "initial"]);
      const ancestor = gitIn(repo, ["rev-parse", "HEAD"]);

      // Advance base branch after PR branched off (adding a runtime dep and unrelated file on base)
      gitIn(repo, ["checkout", "-q", "-b", "main-tip"]);
      fs.writeFileSync(
        path.join(repo, "package.json"),
        JSON.stringify({ dependencies: { basepkg: "1.0.0", "base-only-dep": "1.0.0" } })
      );
      fs.writeFileSync(path.join(repo, "base-only.txt"), "base work\n");
      gitIn(repo, ["add", "."]);
      gitIn(repo, ["commit", "-q", "-m", "advance base"]);
      const baseTip = gitIn(repo, ["rev-parse", "HEAD"]);

      // PR branch from ancestor adds a feature file and devDependency
      gitIn(repo, ["checkout", "-q", "-b", "pr-branch", ancestor]);
      fs.writeFileSync(path.join(repo, "feature.js"), "line1\nline2\nline3\n");
      fs.writeFileSync(
        path.join(repo, "package.json"),
        JSON.stringify({
          dependencies: { basepkg: "1.0.0" },
          devDependencies: { vitest: "2.0.0" },
        })
      );
      gitIn(repo, ["add", "."]);
      gitIn(repo, ["commit", "-q", "-m", "pr work"]);
      const headSha = gitIn(repo, ["rev-parse", "HEAD"]);

      const mb = gitMergeBase(baseTip, headSha, { cwd: repo });
      assert.equal(mb, ancestor);

      const changed = changedFilesFromGit(mb, headSha, { cwd: repo });
      assert.deepEqual(changed.sort(), ["feature.js", "package.json"]);

      // Base-only dep on main-tip and PR devDependency must NOT appear as added runtime deps
      assert.deepEqual(addedDependencies(mb, headSha, { cwd: repo }), []);

      const lines = perFileLines(mb, headSha, changed, { cwd: repo });
      assert.equal(lines["feature.js"], 3);

      // End-to-end synthesizeDependabotManifest on real git repo
      gitIn(repo, ["checkout", "-q", "-b", "depbot-branch", ancestor]);
      fs.writeFileSync(
        path.join(repo, "package.json"),
        JSON.stringify({ dependencies: { basepkg: "2.0.0" } })
      );
      gitIn(repo, ["add", "package.json"]);
      gitIn(repo, ["commit", "-q", "-m", "bump basepkg"]);
      const depHead = gitIn(repo, ["rev-parse", "HEAD"]);
      const depMb = gitMergeBase(baseTip, depHead, { cwd: repo });
      assert.deepEqual(addedDependencies(depMb, depHead, { cwd: repo }), []);
      assert.deepEqual(
        synthesizeDependabotManifest({
          changedFiles: ["package.json"],
          mergeBase: depMb,
          cwd: repo,
        }),
        ["package.json", "basepkg"]
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("A11Y-9.1: gitMergeBase and CLI fail closed on missing/invalid refs without falling back to HEAD~1 HEAD", () => {
    const repo = createTempGitRepo();
    try {
      fs.writeFileSync(path.join(repo, "a.js"), "1\n");
      gitIn(repo, ["add", "a.js"]);
      gitIn(repo, ["commit", "-q", "-m", "c1"]);
      fs.writeFileSync(path.join(repo, "a.js"), "2\n");
      gitIn(repo, ["add", "a.js"]);
      gitIn(repo, ["commit", "-q", "-m", "c2"]);
      const headSha = gitIn(repo, ["rev-parse", "HEAD"]);

      assert.throws(
        () => gitMergeBase("0000000000000000000000000000000000000000", headSha, { cwd: repo }),
        /merge-base|failed/i
      );
      assert.throws(() => gitMergeBase("--upload-pack=evil", headSha, { cwd: repo }), /ref/i);

      const res = runDiffHygiene({
        base: "0000000000000000000000000000000000000000",
        head: headSha,
        prBody: "## Files touched\n- a.js\n",
        cwd: repo,
      });
      assert.equal(res.exitCode, 1);
      assert.equal(res.result.passed, false);
      assert.match(res.result.summary, /Diff-hygiene: FAIL/);
      assert.ok(res.result.stageErrors.length > 0);

      const missingBaseRes = runDiffHygiene({
        base: "",
        head: headSha,
        prBody: "## Files touched\n- a.js\n",
        cwd: repo,
      });
      assert.equal(missingBaseRes.exitCode, 1);
      assert.equal(missingBaseRes.result.passed, false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("A11Y-9.1: run-diff-hygiene CLI does not invoke a shell on special filenames", () => {
    const repo = createTempGitRepo();
    try {
      const badName = "page$(touch injected).html";
      const marker = path.join(repo, "injected");
      fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
      gitIn(repo, ["add", "a.txt"]);
      gitIn(repo, ["commit", "-q", "-m", "base"]);
      const base = gitIn(repo, ["rev-parse", "HEAD"]);

      fs.writeFileSync(path.join(repo, badName), "x\n");
      gitIn(repo, ["add", badName]);
      gitIn(repo, ["commit", "-q", "-m", "head"]);
      const head = gitIn(repo, ["rev-parse", "HEAD"]);

      const stdout = execFileSync(
        "node",
        [RUN_DIFF_HYGIENE_PATH, "--changed", badName, "--base", base, "--head", head],
        {
          cwd: repo,
          encoding: "utf8",
          env: { ...process.env, PR_BODY: `## Files touched\n- ${badName}\n` },
        }
      );
      assert.equal(fs.existsSync(marker), false);
      assert.match(stdout, /Diff-hygiene: PASS/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("A11Y-9.4 diff size advisories (> 400 lines/file and > 30 files)", () => {
  it("A11Y-9.4: evaluateDiffHygiene warns without blocking when a file exceeds 400 changed lines (400 clean, 401 warns)", () => {
    const atLimit = evaluateDiffHygiene({
      changedFiles: ["src/exact.js"],
      manifest: ["src/exact.js"],
      perFileChangedLines: { "src/exact.js": 400 },
    });
    assert.equal(atLimit.passed, true);
    assert.deepEqual(atLimit.blocking, []);
    assert.deepEqual(atLimit.advisory, []);

    const overLimit = evaluateDiffHygiene({
      changedFiles: ["src/large.js", "src/small.js"],
      manifest: ["src/"],
      perFileChangedLines: { "src/large.js": 401, "src/small.js": 10 },
    });
    assert.equal(overLimit.passed, true);
    assert.deepEqual(overLimit.blocking, []);
    assert.equal(overLimit.advisory.length, 1);
    assert.match(overLimit.advisory[0], /src\/large\.js/);
    assert.match(overLimit.advisory[0], /401/);
    assert.match(overLimit.advisory[0], /400/);
    assert.match(overLimit.summary, /Advisories:/);
  });

  it("A11Y-9.4: evaluateDiffHygiene warns without blocking when changed files exceed 30 (30 clean, 31 warns)", () => {
    const thirtyFiles = Array.from({ length: 30 }, (_, i) => `src/f${i}.js`);
    const atLimit = evaluateDiffHygiene({
      changedFiles: thirtyFiles,
      manifest: ["src/"],
      perFileChangedLines: Object.fromEntries(thirtyFiles.map((f) => [f, 5])),
    });
    assert.equal(atLimit.passed, true);
    assert.deepEqual(atLimit.advisory, []);

    const thirtyOneFiles = Array.from({ length: 31 }, (_, i) => `src/f${i}.js`);
    const overLimit = evaluateDiffHygiene({
      changedFiles: thirtyOneFiles,
      manifest: ["src/"],
      perFileChangedLines: Object.fromEntries(thirtyOneFiles.map((f) => [f, 5])),
    });
    assert.equal(overLimit.passed, true);
    assert.deepEqual(overLimit.blocking, []);
    assert.equal(overLimit.advisory.length, 1);
    assert.match(overLimit.advisory[0], /31/);
    assert.match(overLimit.advisory[0], /30/);
  });

  it("A11Y-9.4: run-diff-hygiene CLI emits ::warning:: annotations for > 400 line and > 30 file advisories while exiting 0", () => {
    const repo = createTempGitRepo();
    try {
      fs.writeFileSync(path.join(repo, "init.txt"), "seed\n");
      gitIn(repo, ["add", "init.txt"]);
      gitIn(repo, ["commit", "-q", "-m", "base"]);
      const base = gitIn(repo, ["rev-parse", "HEAD"]);

      const bigContent = Array.from({ length: 401 }, (_, i) => `const line${i} = ${i};`).join("\n") + "\n";
      fs.mkdirSync(path.join(repo, "src"), { recursive: true });
      fs.writeFileSync(path.join(repo, "src", "big%file.js"), bigContent);
      for (let i = 0; i < 30; i += 1) {
        fs.writeFileSync(path.join(repo, "src", `f${i}.js`), `export const x${i} = ${i};\n`);
      }
      gitIn(repo, ["add", "src"]);
      gitIn(repo, ["commit", "-q", "-m", "31 files with 401-line file"]);
      const head = gitIn(repo, ["rev-parse", "HEAD"]);

      const stdout = execFileSync(
        "node",
        [RUN_DIFF_HYGIENE_PATH, "--base", base, "--head", head],
        {
          cwd: repo,
          encoding: "utf8",
          env: { ...process.env, PR_BODY: "## Files touched\n- src/\n" },
        }
      );
      assert.match(stdout, /Diff-hygiene: PASS/);
      assert.match(stdout, /^::warning::.*31.*30/m);
      assert.match(stdout, /^::warning::.*src\/big%25file\.js.*401.*400/m);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("A11Y-9.3 no hardcoded lintPassed and per-repo lint reported only when run", () => {
  it("A11Y-9.3: evaluateDiffHygiene omits lintPassed and reports no lint when per-repo lint did not run", () => {
    const defaultRes = evaluateDiffHygiene({
      changedFiles: ["src/a.js"],
      manifest: ["src/a.js"],
    });
    assert.equal(defaultRes.passed, true);
    assert.equal(Object.hasOwn(defaultRes, "lintPassed"), false);
    assert.equal(defaultRes.repoLint, null);
    assert.deepEqual(defaultRes.checksRun, [
      "stray-files",
      "scope-manifest",
      "added-dependencies",
      "diff-size",
    ]);
    assert.doesNotMatch(defaultRes.summary, /\blint\b|lintPassed/i);

    const notRunRes = evaluateDiffHygiene({
      changedFiles: ["src/a.js"],
      manifest: ["src/a.js"],
      repoLint: { ran: false, passed: true, name: "eslint" },
    });
    assert.equal(notRunRes.repoLint, null);
    assert.equal(notRunRes.checksRun.includes("repo-lint"), false);
    assert.doesNotMatch(notRunRes.summary, /\blint\b|eslint/i);

    const abortedRes = evaluateDiffHygiene({
      changedFiles: ["src/a.js"],
      manifest: [],
      stageErrors: ["git merge-base failed"],
    });
    assert.equal(abortedRes.passed, false);
    assert.deepEqual(abortedRes.checksRun, []);
    assert.deepEqual(abortedRes.blocking, []);
  });

  it("A11Y-9.3: evaluateDiffHygiene and CLI report per-repo lint only when actually run (pass, fail, and invalid)", () => {
    const lintPass = evaluateDiffHygiene({
      changedFiles: ["src/a.js"],
      manifest: ["src/a.js"],
      repoLint: { ran: true, passed: true, name: "eslint" },
    });
    assert.equal(lintPass.passed, true);
    assert.equal(Object.hasOwn(lintPass, "lintPassed"), false);
    assert.deepEqual(lintPass.repoLint, { name: "eslint", passed: true });
    assert.equal(lintPass.checksRun.includes("repo-lint"), true);
    assert.match(lintPass.summary, /Repo lint \(eslint\): PASS/);

    const lintFail = evaluateDiffHygiene({
      changedFiles: ["src/a.js"],
      manifest: ["src/a.js"],
      repoLint: { ran: true, passed: false, name: "ruff" },
    });
    assert.equal(lintFail.passed, false);
    assert.deepEqual(lintFail.repoLint, { name: "ruff", passed: false });
    assert.equal(lintFail.checksRun.includes("repo-lint"), true);
    assert.match(lintFail.blocking[0], /ruff/i);
    assert.match(lintFail.summary, /Repo lint \(ruff\): FAIL/);

    const lintMalformed = evaluateDiffHygiene({
      changedFiles: ["src/a.js"],
      manifest: ["src/a.js"],
      repoLint: { ran: true, name: "eslint" },
    });
    assert.equal(lintMalformed.passed, false);
    assert.ok(lintMalformed.stageErrors.length > 0);

    const repo = createTempGitRepo();
    try {
      fs.writeFileSync(path.join(repo, "a.js"), "1\n");
      gitIn(repo, ["add", "a.js"]);
      gitIn(repo, ["commit", "-q", "-m", "base"]);
      const base = gitIn(repo, ["rev-parse", "HEAD"]);
      fs.writeFileSync(path.join(repo, "a.js"), "2\n");
      gitIn(repo, ["add", "a.js"]);
      gitIn(repo, ["commit", "-q", "-m", "head"]);
      const head = gitIn(repo, ["rev-parse", "HEAD"]);

      const noLintOut = execFileSync(
        "node",
        [RUN_DIFF_HYGIENE_PATH, "--base", base, "--head", head],
        { cwd: repo, encoding: "utf8", env: { ...process.env, PR_BODY: "## Files touched\n- a.js\n" } }
      );
      assert.match(noLintOut, /Diff-hygiene: PASS/);
      assert.doesNotMatch(noLintOut, /\blint\b/i);

      const passOut = execFileSync(
        "node",
        [RUN_DIFF_HYGIENE_PATH, "--base", base, "--head", head, "--lint-status", "pass", "--lint-name", "eslint"],
        { cwd: repo, encoding: "utf8", env: { ...process.env, PR_BODY: "## Files touched\n- a.js\n" } }
      );
      assert.match(passOut, /Repo lint \(eslint\): PASS/);

      assert.throws(
        () =>
          execFileSync(
            "node",
            [RUN_DIFF_HYGIENE_PATH, "--base", base, "--head", head, "--lint-status", "fail", "--lint-name", "ruff"],
            { cwd: repo, encoding: "utf8", env: { ...process.env, PR_BODY: "## Files touched\n- a.js\n" } }
          ),
        (err) => err.status === 1 && /Repo lint \(ruff\): FAIL/.test(String(err.stdout))
      );

      assert.throws(
        () =>
          execFileSync(
            "node",
            [RUN_DIFF_HYGIENE_PATH, "--base", base, "--head", head, "--lint-status", "bogus"],
            { cwd: repo, encoding: "utf8", env: { ...process.env, PR_BODY: "## Files touched\n- a.js\n" } }
          ),
        (err) => err.status === 1 && /Diff-hygiene: FAIL/.test(String(err.stdout))
      );
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("A11Y-9.1 / A11Y-9.2 hardening edge cases", () => {
  it("A11Y-9.1 / A11Y-9.2: fail closed on non-object dependencies, empty CLI flag keys, dot-segment paths, and combined dep:version tokens", () => {
    assert.throws(
      () => diffPackageDependencies("{}", JSON.stringify({ dependencies: ["lodash"] })),
      /dependencies must be a JSON object/i
    );
    assert.deepEqual(undeclaredDependencies(["@axe-core/cli"], ["dep:@axe-core/cli@4.10.0"]), []);
    assert.deepEqual(
      parseFilesTouchedSection("## Files touched\n- a.js\n#### Deep heading\n- b.js\n"),
      ["a.js"]
    );
    assert.throws(
      () =>
        parseManifestPure({
          prBody: "",
          manifestFilePath: " .pr-scope ",
          manifestFileText: "package.json\n",
          prAuthor: "dependabot[bot]",
          changedFiles: ["package.json"],
        }),
      /\.pr-scope/i
    );
    assert.equal(isDependabotAllowedPath("./package.json"), false);
    assert.throws(() => parseCliArgs(["--=val"]), /empty|invalid/i);
  });

  it("A11Y-9.1: run-diff-hygiene CLI supports dependabot[bot] --manifest-file end-to-end and writes --github-summary", () => {
    const repo = createTempGitRepo();
    try {
      fs.writeFileSync(
        path.join(repo, "package.json"),
        JSON.stringify({ dependencies: { zod: "3.0.0" } })
      );
      gitIn(repo, ["add", "package.json"]);
      gitIn(repo, ["commit", "-q", "-m", "base"]);
      const base = gitIn(repo, ["rev-parse", "HEAD"]);

      fs.writeFileSync(
        path.join(repo, "package.json"),
        JSON.stringify({ dependencies: { zod: "3.1.0" } })
      );
      gitIn(repo, ["add", "package.json"]);
      gitIn(repo, ["commit", "-q", "-m", "bump zod"]);
      const head = gitIn(repo, ["rev-parse", "HEAD"]);

      const scopeFile = path.join(repo, "dep-manifest.txt");
      fs.writeFileSync(scopeFile, "package.json\n", "utf8");
      const summaryFile = path.join(repo, "summary.md");

      const stdout = execFileSync(
        "node",
        [
          RUN_DIFF_HYGIENE_PATH,
          "--base",
          base,
          "--head",
          head,
          "--manifest-file",
          scopeFile,
          "--pr-author",
          "dependabot[bot]",
          "--github-summary",
          summaryFile,
        ],
        {
          cwd: repo,
          encoding: "utf8",
          env: { ...process.env, PR_BODY: "Bump zod from 3.0.0 to 3.1.0" },
        }
      );
      assert.match(stdout, /Diff-hygiene: PASS/);
      assert.match(fs.readFileSync(summaryFile, "utf8"), /Diff-hygiene: PASS/);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
