import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compileGlobMatcher,
  evaluateUiChangeFilter,
} from "../../scripts/accessibility/ui-change-filter.js";
import {
  A11Y_REVIEW_NAMESPACE,
  REQUIRED_PROTECTED_SKILL_IDS,
  canonicalJson,
  evaluateManualCheck,
} from "../../scripts/accessibility/manual-check.js";

const MANUAL_CHECK_CLI_PATH = fileURLToPath(
  new URL("../../scripts/accessibility/manual-check.js", import.meta.url),
);

function createTempGitRepo({
  baseFiles = {},
  headFiles = {},
  branchName = "feat/u2-filter-test",
} = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-u2-repo-"));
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

  writeFiles({ "README.md": "# Repo\n", ...baseFiles });
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["-c", "commit.gpgsign=false", "commit", "-m", "chore: base"]);
  git(repoDir, ["push", "-u", "origin", "main"]);

  git(repoDir, ["checkout", "-b", branchName]);
  writeFiles(headFiles);
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "feat: pr"]);
  const headSha = git(repoDir, ["rev-parse", "HEAD"]);

  return { rootDir, repoDir, headSha };
}

function createThrowawayGateSetup(principal = "ky-owner") {
  const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-u2-gate-"));
  const keyPath = path.join(gateDir, "throwaway_ed25519");
  const keygen = spawnSync(
    "/usr/bin/ssh-keygen",
    ["-t", "ed25519", "-N", "", "-q", "-C", "u2-test", "-f", keyPath],
    { encoding: "utf8" },
  );
  if (keygen.status !== 0) {
    throw new Error(`ssh-keygen failed: ${keygen.stderr}`);
  }
  const pubRaw = fs.readFileSync(`${keyPath}.pub`, "utf8").trim();
  const [keyType, pubBase64] = pubRaw.split(/\s+/);
  const allowedSignersPath = path.join(gateDir, "allowed_signers");
  fs.writeFileSync(
    allowedSignersPath,
    `${principal} namespaces="${A11Y_REVIEW_NAMESPACE}" ${keyType} ${pubBase64}\n`,
    "utf8",
  );
  return { gateDir, keyPath, allowedSignersPath };
}

function signCanonicalRecord(keyPath, record) {
  const canonical = canonicalJson(record);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-u2-sign-"));
  try {
    const payloadPath = path.join(tmpDir, "record.json");
    fs.writeFileSync(payloadPath, canonical, "utf8");
    const res = spawnSync(
      "/usr/bin/ssh-keygen",
      ["-Y", "sign", "-f", keyPath, "-n", A11Y_REVIEW_NAMESPACE, payloadPath],
      { encoding: "utf8" },
    );
    if (res.status !== 0) {
      throw new Error(`ssh-keygen -Y sign failed: ${res.stderr}`);
    }
    return fs.readFileSync(`${payloadPath}.sig`, "utf8").trim();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const VALID_UI_TRUE_WITH_CHECKOUT_YAML = `
ui: true
build: "npm run build"
preview: "npx serve dist -l 4173"
urls:
  - "http://127.0.0.1:4173/"
  - "http://127.0.0.1:4173/checkout"
`;

const VALID_UI_FALSE_YAML = `
ui: false
rationale: "CLI-only repository."
`;

test("A11Y-7.3: matches detectWebServingDrift hits, front-end entries/styles/routes, and UI dir assets", () => {
  const uiCases = [
    "src/components/Button.tsx",
    "src/views/Home.vue",
    "public/index.html",
    "vite.config.ts",
    "src/pages/About.astro",
    "src/styles/button.module.css",
    "src/styles/card.module.scss",
    "src/theme/layout.styl",
    "src/routes/+page.ts",
    "src/routes/dashboard/+layout.server.js",
    "src/styles/tokens.ts",
    "src/assets/banner.js",
    "styles/global.ts",
    "theme/palette.js",
    "src/App.ts",
    "src/main.ts",
    "index.tsx",
    "src/index.jsx",
    "public/logo.svg",
    "static/fonts/inter.woff2",
    "static/fonts/inter.woff",
    "static/fonts/inter.ttf",
    "static/fonts/inter.eot",
    "web/hero.png",
    "web/photo.jpg",
    "web/thumb.jpeg",
    "src/assets/hero.webp",
    "src/assets/hero.avif",
    "src/wasm/engine.wasm",
  ];

  for (const file of uiCases) {
    const res = evaluateUiChangeFilter({ changedFiles: [file] });
    assert.equal(res.ok, true, `Expected ok=true for ${file}`);
    assert.equal(res.uiChanged, true, `Expected uiChanged=true for ${file}`);
    assert.deepEqual(res.matchedFiles, [file], `Expected matchedFiles=[${file}]`);
    assert.ok(
      res.matchesByReason.webServing.includes(file),
      `Expected ${file} in matchesByReason.webServing`,
    );
    assert.ok(res.reasons.includes("web-serving"));
  }
});

const ROOT_ALLOWLISTED_NON_UI_FILES = [
  "docs/guide.md",
  "docs/diagram.svg",
  "doc/notes.rst",
  "README.md",
  "README",
  "README.txt",
  "LICENSE",
  "LICENSE.md",
  "CHANGELOG.md",
  "CONTRIBUTING.md",
  "notes.txt",
  "specs/accessibility-enforcement/design.md",
  ".github/workflows/accessibility.yml",
  ".github/banner.png",
  ".a11y.yml",
  ".a11y-exempt.yml",
  "test/accessibility/manual-check.test.mjs",
  "tests/helpers.py",
  "__tests__/cli.test.js",
];

const UNMATCHED_NON_ALLOWLISTED_FILES = [
  "src/lib/ui/Button.js",
  "src/hooks/useFocusTrap.ts",
  "src/index.ts",
  "src/i18n/en.json",
  "src/content/blog/post.md",
  "package.json",
  "package-lock.json",
  "server.js",
  "postcss.config.js",
  "scripts/sweep.py",
  "scripts/optin.sh",
  "scripts/accessibility/manual-check.js",
  "src/cli.js",
  "src/main.py",
  "src/routes/health.py",
  "src/routes/README.md",
  "bin/deploy.sh",
  "pyproject.toml",
  "fixtures/screenshot.png",
  "pkg/README.md",
];

test("A11Y-7.4: ui:true PR touching only root-anchored non-UI allowlist paths (docs, CI, tests, root prose, .a11y*.yml) is not UI-changing", () => {
  for (const mode of ["ui:true", undefined]) {
    const res = evaluateUiChangeFilter({ changedFiles: ROOT_ALLOWLISTED_NON_UI_FILES, mode });
    assert.equal(res.ok, true);
    assert.equal(res.uiChanged, false, `mode=${mode}`);
    assert.deepEqual(res.matchedFiles, []);
    assert.deepEqual(res.unclassifiedFiles, []);
    assert.deepEqual(res.nonUiFiles, ROOT_ALLOWLISTED_NON_UI_FILES);
    assert.deepEqual(res.matchesByReason, {
      webServing: [],
      urlRoutePaths: [],
      configuredGlobs: [],
    });
    assert.deepEqual(res.reasons, []);
  }
});

test("A11Y-7.3 / A11Y-7.4: ui:true (and omitted/undeclared mode) fails closed when any changed file is neither a UI match nor root-allowlisted", () => {
  for (const file of UNMATCHED_NON_ALLOWLISTED_FILES) {
    for (const mode of ["ui:true", "undeclared", undefined]) {
      const res = evaluateUiChangeFilter({ changedFiles: [file], mode });
      assert.equal(res.ok, true, `Expected ok=true for ${file} (mode=${mode})`);
      assert.equal(res.uiChanged, true, `Expected fail-closed uiChanged=true for ${file} (mode=${mode})`);
      assert.deepEqual(res.matchedFiles, []);
      assert.deepEqual(res.unclassifiedFiles, [file]);
      assert.deepEqual(res.reasons, ["unclassified-fail-closed"]);
    }
  }

  // One unmatched file among otherwise allowlisted files still blocks N/A
  const mixed = evaluateUiChangeFilter({
    changedFiles: ["docs/guide.md", "README.md", ".github/workflows/ci.yml", "server.js"],
    mode: "ui:true",
  });
  assert.equal(mixed.uiChanged, true);
  assert.deepEqual(mixed.unclassifiedFiles, ["server.js"]);
  assert.deepEqual(mixed.nonUiFiles, ["docs/guide.md", "README.md", ".github/workflows/ci.yml"]);

  // public/** is a positive U-2 match regardless of extension
  const robots = evaluateUiChangeFilter({ changedFiles: ["public/robots.txt"], mode: "ui:true" });
  assert.equal(robots.uiChanged, true);
  assert.deepEqual(robots.matchesByReason.webServing, ["public/robots.txt"]);
});

test("A11Y-7.4: ui:false keeps N/A for backend/CLI files matching zero UI-change filter paths but flags positive UI matches", () => {
  const res = evaluateUiChangeFilter({
    changedFiles: [...UNMATCHED_NON_ALLOWLISTED_FILES, ...ROOT_ALLOWLISTED_NON_UI_FILES],
    mode: "ui:false",
  });
  assert.equal(res.ok, true);
  assert.equal(res.uiChanged, false);
  assert.deepEqual(res.matchedFiles, []);
  assert.deepEqual(res.unclassifiedFiles, UNMATCHED_NON_ALLOWLISTED_FILES);
  assert.deepEqual(res.reasons, []);

  const robots = evaluateUiChangeFilter({ changedFiles: ["public/robots.txt"], mode: "ui:false" });
  assert.equal(robots.uiChanged, true);
  assert.deepEqual(robots.matchedFiles, ["public/robots.txt"]);

  const badMode = evaluateUiChangeFilter({ changedFiles: ["docs/guide.md"], mode: "ui:maybe" });
  assert.equal(badMode.ok, false);
  assert.equal(badMode.unknown, true);
  assert.equal(badMode.uiChanged, true);
});

test("A11Y-7.3: positive UI signals (extensions, UI dirs, declared routes, uiPaths) take precedence over non-UI exclusions", () => {
  const positiveFiles = [
    "app/docs/page.tsx",
    "src/pages/docs/index.astro",
    "docs/index.html",
    "docs/assets/site.css",
    "src/components/Readme.tsx",
    "src/components/README.md",
    "src/components/test/Modal.tsx",
    "src/components/__tests__/Button.test.tsx",
    "src/pages/NOTES.md",
    "tests/ui.tsx",
    "specs/foo/App.tsx",
    ".kiro/specs/foo/page.tsx",
  ];
  for (const file of positiveFiles) {
    for (const mode of ["ui:true", "ui:false"]) {
      const res = evaluateUiChangeFilter({ changedFiles: [file], mode });
      assert.equal(res.uiChanged, true, `Expected uiChanged=true for ${file} (mode=${mode})`);
      assert.deepEqual(res.matchedFiles, [file]);
      assert.ok(res.matchesByReason.webServing.includes(file), `Expected ${file} in webServing`);
    }
  }

  // Declared /docs route makes top-level docs/ a urls[]-serving directory
  const routeRes = evaluateUiChangeFilter({
    changedFiles: ["docs/guide.md", "app/docs/page.tsx"],
    urls: ["http://localhost:3000/docs"],
    mode: "ui:false",
  });
  assert.equal(routeRes.uiChanged, true);
  assert.deepEqual(routeRes.matchesByReason.urlRoutePaths, ["docs/guide.md", "app/docs/page.tsx"]);

  // Explicit uiPaths covering an otherwise-allowlisted directory or README
  const globRes = evaluateUiChangeFilter({
    changedFiles: ["docs/guide.md", "packages/web/README.md", "test/visual/snap.png"],
    uiPaths: ["docs/**", "packages/web/**", "test/visual/*.png"],
    mode: "ui:false",
  });
  assert.equal(globRes.uiChanged, true);
  assert.deepEqual(globRes.matchesByReason.configuredGlobs, [
    "docs/guide.md",
    "packages/web/README.md",
    "test/visual/snap.png",
  ]);
  assert.deepEqual(globRes.nonUiFiles, []);
});

test("A11Y-7.3 / A11Y-7.4: exclusions are root-anchored and all matching (built-in, routes, custom globs) is case-sensitive", () => {
  // Non-root or differently cased look-alikes of allowlisted paths are not exempt
  const notAllowlisted = [
    "Docs/guide.md",
    "TESTS/helpers.py",
    ".GitHub/workflows/ci.yml",
    "Readme",
    "lib/docs/notes.md",
    "src/test/helpers.py",
    "packages/api/README.md",
    "packages/api/CHANGELOG.md",
  ];
  const strict = evaluateUiChangeFilter({ changedFiles: notAllowlisted, mode: "ui:true" });
  assert.equal(strict.uiChanged, true);
  assert.deepEqual(strict.unclassifiedFiles, notAllowlisted);
  assert.deepEqual(strict.nonUiFiles, []);

  // Built-in matchers and custom globs share case-sensitive semantics
  const caseRes = evaluateUiChangeFilter({
    changedFiles: ["Public/robots.txt", "Packages/Web/a.ts", "Checkout/cart.ts", "packages/web/a.ts"],
    uiPaths: ["packages/web/**"],
    urls: ["http://127.0.0.1:4173/checkout"],
    mode: "ui:false",
  });
  assert.equal(caseRes.ok, true);
  assert.deepEqual(caseRes.matchedFiles, ["packages/web/a.ts"]);
  assert.deepEqual(caseRes.matchesByReason.webServing, []);
  assert.deepEqual(caseRes.matchesByReason.urlRoutePaths, []);
  assert.deepEqual(caseRes.matchesByReason.configuredGlobs, ["packages/web/a.ts"]);
  assert.equal(compileGlobMatcher("Packages/Web/**").test("packages/web/a.ts"), false);
  assert.equal(compileGlobMatcher("Packages/Web/**").test("Packages/Web/a.ts"), true);
});

test("A11Y-7.3 / A11Y-7.4: matches declared urls[] route paths while ignoring docs, non-web scripts, and unrelated prefixes", () => {
  const routeDirectories = [
    "checkout/cart.ts",
    "public/checkout/hero.svg",
    "static/checkout/bundle.js",
    "pages/checkout/index.ts",
    "app/checkout/route.ts",
    "src/pages/checkout/step.js",
    "src/app/checkout/layout.ts",
    "src/routes/checkout/+page.ts",
    "routes/checkout/loader.js",
    "views/checkout/cart.ejs",
    "routes/checkout.ts",
    "checkout/README.md",
    "checkout/helper.py",
  ];

  for (const file of routeDirectories) {
    const res = evaluateUiChangeFilter({
      changedFiles: [file],
      urls: ["http://127.0.0.1:4173/checkout"],
    });
    assert.equal(res.ok, true, `Expected ok=true for ${file}`);
    assert.equal(res.uiChanged, true, `Expected uiChanged=true for ${file}`);
    assert.deepEqual(res.matchedFiles, [file]);
    assert.ok(
      res.matchesByReason.urlRoutePaths.includes(file),
      `Expected ${file} in urlRoutePaths`,
    );
    assert.ok(res.reasons.includes("url-route-paths"));
  }

  // Nested route path from config.urls (including query/fragment normalization)
  const nestedRes = evaluateUiChangeFilter({
    changedFiles: [
      "src/routes/dashboard/settings/+page.ts",
      "dashboard/settings/panel.js",
      "docs/dashboard/settings.md",
    ],
    config: {
      ui: true,
      urls: ["http://127.0.0.1:4173/", "/dashboard/settings?tab=billing#top"],
    },
  });
  assert.equal(nestedRes.ok, true);
  assert.equal(nestedRes.uiChanged, true);
  assert.deepEqual(nestedRes.matchedFiles, [
    "src/routes/dashboard/settings/+page.ts",
    "dashboard/settings/panel.js",
  ]);
  assert.deepEqual(nestedRes.matchesByReason.urlRoutePaths, [
    "src/routes/dashboard/settings/+page.ts",
    "dashboard/settings/panel.js",
  ]);

  // Paths outside the /checkout serving dirs (or differently cased) are not route matches;
  // under ui:false they stay N/A, under ui:true the unmatched ones fail closed.
  const nonMatchingRouteFiles = [
    "docs/checkout.md",
    ".github/checkout/deploy.js",
    "checkout-v2/cart.ts",
    "routes/checkout-legacy/loader.js",
    "Checkout/cart.ts",
  ];
  const excludedRes = evaluateUiChangeFilter({
    changedFiles: nonMatchingRouteFiles,
    urls: ["http://127.0.0.1:4173/checkout"],
    mode: "ui:false",
  });
  assert.equal(excludedRes.ok, true);
  assert.equal(excludedRes.uiChanged, false);
  assert.deepEqual(excludedRes.matchedFiles, []);
  assert.deepEqual(excludedRes.matchesByReason.urlRoutePaths, []);

  const excludedUiTrueRes = evaluateUiChangeFilter({
    changedFiles: nonMatchingRouteFiles,
    urls: ["http://127.0.0.1:4173/checkout"],
    mode: "ui:true",
  });
  assert.equal(excludedUiTrueRes.uiChanged, true);
  assert.deepEqual(excludedUiTrueRes.unclassifiedFiles, [
    "checkout-v2/cart.ts",
    "routes/checkout-legacy/loader.js",
    "Checkout/cart.ts",
  ]);

  const rootOnlyRes = evaluateUiChangeFilter({
    changedFiles: ["checkout/cart.ts", "routes/checkout/loader.js"],
    urls: ["http://127.0.0.1:4173/"],
    mode: "ui:false",
  });
  assert.equal(rootOnlyRes.ok, true);
  assert.equal(rootOnlyRes.uiChanged, false);
  assert.deepEqual(rootOnlyRes.matchedFiles, []);
});

test("A11Y-7.3 / A11Y-7.4: matches custom uiPaths/extraGlobs safely and fails closed on dangerous or malformed globs", () => {
  // Valid custom globs (including **, *, ?, {ts,tsx}, and SvelteKit '+' literal)
  const customRes = evaluateUiChangeFilter({
    changedFiles: [
      "packages/web/widgets/chart.ts",
      "packages/api/widgets/chart.ts",
      "custom/+page.ts",
      "custom-ui/badge.js",
      "docs/packages/web/widgets/chart.md",
      "packages/web/widgets/README.md",
    ],
    uiPaths: ["packages/web/**", "custom/+page.{ts,js}"],
    extraGlobs: ["custom-ui/*.?s"],
  });
  assert.equal(customRes.ok, true);
  assert.equal(customRes.uiChanged, true);
  assert.deepEqual(customRes.matchedFiles, [
    "packages/web/widgets/chart.ts",
    "custom/+page.ts",
    "custom-ui/badge.js",
    "packages/web/widgets/README.md",
  ]);
  assert.deepEqual(customRes.matchesByReason.configuredGlobs, [
    "packages/web/widgets/chart.ts",
    "custom/+page.ts",
    "custom-ui/badge.js",
    "packages/web/widgets/README.md",
  ]);
  assert.deepEqual(customRes.unclassifiedFiles, ["packages/api/widgets/chart.ts"]);
  assert.deepEqual(customRes.nonUiFiles, ["docs/packages/web/widgets/chart.md"]);
  assert.ok(customRes.reasons.includes("configured-globs"));

  // Valid middle /**/ zero-or-more segment matching & single * segment
  const middleGlobRe = compileGlobMatcher("apps/*/ui/**/*.ts");
  assert.equal(middleGlobRe.test("apps/store/ui/button.ts"), true);
  assert.equal(middleGlobRe.test("apps/store/ui/forms/input.ts"), true);
  assert.equal(middleGlobRe.test("apps//ui/button.ts"), false);
  // Trailing '**' needs at least one segment; leading '**' allows zero
  assert.equal(compileGlobMatcher("packages/web/**").test("packages/web"), false);
  assert.equal(compileGlobMatcher("**/x.ts").test("x.ts"), true);

  // Adversarial backtracking: allowed globs (2 '**', 2 '*' per segment) against paths at
  // the length/depth caps must stay fast (whole-path regexes took >10s here).
  const adversarialGlobs = ["*a*a/**/*a*a/**/*a*b", "**/*a*a/**/*a*b", "**/*a*/**/*a*c.x"];
  const adversarialPaths = [
    Array(8).fill("a".repeat(127)).join("/"),
    Array(32).fill("a".repeat(31)).join("/"),
    Array(64).fill("a".repeat(15)).join("/"),
    "a".repeat(1024),
    `${"a/".repeat(60)}missing.js`,
  ];
  const t0 = performance.now();
  for (const glob of adversarialGlobs) {
    const matcher = compileGlobMatcher(glob);
    for (const p of adversarialPaths) {
      assert.equal(matcher.test(p), false);
    }
  }
  const evalRes = evaluateUiChangeFilter({
    changedFiles: adversarialPaths,
    uiPaths: adversarialGlobs,
    mode: "ui:false",
  });
  assert.equal(evalRes.ok, true);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 250, `Glob evaluation took too long (${elapsedMs}ms)`);

  // Dangerous / malformed globs must throw in compileGlobMatcher AND fail closed in evaluateUiChangeFilter
  const badGlobs = [
    "(a+)+",
    "([a-z]+)*",
    "**/**/**",
    "**/*/a/**/**/b",
    "a*b*c*d*e",
    "foo***bar",
    "a**b",
    "src/*+",
    "src/a\0b",
    "src\\custom\\**",
    "../secret/**",
    "/etc/passwd",
    "src/[unclosed",
    "src/[a-z]+",
    "src/a{1,100}",
    "src/{nested,{a,b}}",
    "",
    "   ",
  ];

  for (const glob of badGlobs) {
    assert.throws(() => compileGlobMatcher(glob), `Expected compileGlobMatcher to reject ${JSON.stringify(glob)}`);
    const failRes = evaluateUiChangeFilter({
      changedFiles: ["docs/README.md"],
      uiPaths: [glob],
    });
    assert.equal(failRes.ok, false, `Expected fail-closed ok=false for glob ${JSON.stringify(glob)}`);
    assert.equal(failRes.unknown, true);
    assert.equal(failRes.uiChanged, true);
    assert.ok(failRes.error);
  }

  // Non-array uiPaths / extraGlobs also fail closed
  const badTypeGlob = evaluateUiChangeFilter({
    changedFiles: ["docs/README.md"],
    uiPaths: "packages/web/**",
  });
  assert.equal(badTypeGlob.ok, false);
  assert.equal(badTypeGlob.uiChanged, true);
});

test("A11Y-7.3 / A11Y-7.4: fails closed on invalid changedFiles, invalid urls, and prototype pollution keys", () => {
  const invalidChangedInputs = [
    undefined,
    null,
    "src/App.tsx",
    { length: 1 },
    [123],
    [""],
    ["   "],
    ["src/\0bad.js"],
    ["../escape.js"],
    ["/abs/path.js"],
    // Leading/trailing whitespace is rejected rather than trimmed
    [" src/App.tsx"],
    ["src/App.tsx "],
    ["docs/guide.md\u00a0"],
    // Length and depth caps bound glob matching input
    ["a".repeat(1025)],
    [`${"d/".repeat(64)}f.md`],
  ];

  assert.equal(evaluateUiChangeFilter({ changedFiles: ["a".repeat(1024)], mode: "ui:false" }).ok, true);
  assert.equal(
    evaluateUiChangeFilter({ changedFiles: [`${"d/".repeat(63)}f.md`], mode: "ui:false" }).ok,
    true,
  );

  for (const changedFiles of invalidChangedInputs) {
    const res = evaluateUiChangeFilter({ changedFiles });
    assert.equal(res.ok, false, `Expected ok=false for changedFiles=${JSON.stringify(changedFiles)}`);
    assert.equal(res.unknown, true);
    assert.equal(res.uiChanged, true);
    assert.ok(res.error);
  }

  const invalidUrlsInputs = [
    ["javascript:alert(1)"],
    ["//evil.example/checkout"],
    ["http://127.0.0.1:4173/../../etc/passwd"],
    ["not a url"],
    [42],
  ];

  for (const urls of invalidUrlsInputs) {
    const res = evaluateUiChangeFilter({ changedFiles: ["README.md"], urls });
    assert.equal(res.ok, false, `Expected ok=false for urls=${JSON.stringify(urls)}`);
    assert.equal(res.unknown, true);
    assert.equal(res.uiChanged, true);
  }

  const protoOptions = JSON.parse('{"changedFiles":["README.md"],"__proto__":{"polluted":true}}');
  const protoRes = evaluateUiChangeFilter(protoOptions);
  assert.equal(protoRes.ok, false);
  assert.equal(protoRes.uiChanged, true);
});

test("A11Y-7.4: evaluateManualCheck fails closed on ui:true git repo whose diff includes a backend file outside the root non-UI allowlist, and resolves NOT_APPLICABLE for allowlist-only diffs", () => {
  const { rootDir, repoDir, headSha } = createTempGitRepo({
    baseFiles: {
      ".a11y.yml": VALID_UI_TRUE_WITH_CHECKOUT_YAML,
      "src/App.tsx": "export function App() { return <main />; }\n",
    },
    headFiles: {
      "docs/checkout.md": "# Checkout guide\n",
      "README.md": "# Updated readme\n",
      "scripts/sweep.py": "print('ok')\n",
      ".github/workflows/ci.yml": "name: ci\n",
      "test/cli.test.mjs": "import assert from 'node:assert/strict';\n",
    },
  });

  try {
    const res = evaluateManualCheck({
      repoDir,
      baseRef: "main",
      headRef: "HEAD",
      repository: "KyPython/visit-taniti",
      pr: 310,
      headSha,
    });
    assert.equal(res.ok, false);
    assert.equal(res.requiresReview, true);
    assert.notEqual(res.status, "NOT_APPLICABLE");
    assert.equal(res.code, "UNVERIFIABLE_APPROVER");

    // Via changedFiles directly: one unmatched backend file blocks, allowlist-only resolves N/A
    const backendRes = evaluateManualCheck({
      mode: "ui:true",
      baseMode: "ui:true",
      changedFiles: ["docs/guide.md", "scripts/helper.py", ".github/workflows/test.yml"],
      repository: "KyPython/visit-taniti",
      pr: 311,
      headSha,
    });
    assert.equal(backendRes.ok, false);
    assert.equal(backendRes.requiresReview, true);
    assert.equal(backendRes.code, "UNVERIFIABLE_APPROVER");

    for (const changedFiles of [
      ["docs/guide.md", ".github/workflows/test.yml", "README.md", "test/cli.test.mjs"],
      ["LICENSE", "CHANGELOG.md", "tests/helpers.py"],
    ]) {
      const allowlistRes = evaluateManualCheck({
        mode: "ui:true",
        baseMode: "ui:true",
        changedFiles,
        repository: "KyPython/visit-taniti",
        pr: 311,
        headSha,
      });
      assert.equal(allowlistRes.ok, true, JSON.stringify(changedFiles));
      assert.equal(allowlistRes.status, "NOT_APPLICABLE");
      assert.equal(allowlistRes.conclusion, "success");
    }

    // Each finding-2 path in a ui:true repo requires review instead of N/A
    for (const file of [
      "src/lib/ui/Button.js",
      "src/hooks/useFocusTrap.ts",
      "src/index.ts",
      "src/i18n/en.json",
      "package.json",
      "package-lock.json",
      "server.js",
      "postcss.config.js",
      "public/robots.txt",
    ]) {
      const uiTrueRes = evaluateManualCheck({
        mode: "ui:true",
        baseMode: "ui:true",
        changedFiles: [file],
        repository: "KyPython/visit-taniti",
        pr: 311,
        headSha,
      });
      assert.equal(uiTrueRes.requiresReview, true, `Expected review for ${file}`);
      assert.notEqual(uiTrueRes.status, "NOT_APPLICABLE");
    }

    // Finding-1 paths with a declared /docs URL or explicit uiPaths require review
    for (const [changedFiles, extra] of [
      [["app/docs/page.tsx"], {}],
      [["src/pages/docs/index.astro"], {}],
      [["docs/index.html"], {}],
      [["docs/assets/site.css"], {}],
      [["src/components/Readme.tsx"], {}],
      [["src/components/test/Modal.tsx"], {}],
      [["docs/guide.md"], { urls: ["http://localhost:3000/docs"] }],
      [["docs/guide.md"], { uiPaths: ["docs/**"] }],
    ]) {
      const posRes = evaluateManualCheck({
        mode: "ui:true",
        baseMode: "ui:true",
        changedFiles,
        ...extra,
        repository: "KyPython/visit-taniti",
        pr: 311,
        headSha,
      });
      assert.equal(posRes.requiresReview, true, `Expected review for ${changedFiles} ${JSON.stringify(extra)}`);
    }
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test("A11Y-7.3 / A11Y-7.4: evaluateManualCheck triggers §7 review automatically on UI route/asset diffs in ui:true and ui:false repos", () => {
  // 1. ui:true git repo changing declared /checkout route file -> requires §7 review (blocks without key, passes with OSA signature)
  const uiRouteRepo = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_TRUE_WITH_CHECKOUT_YAML },
    headFiles: { "src/routes/checkout/+page.ts": "export const load = () => ({});\n" },
  });
  const gate = createThrowawayGateSetup("ky-owner");

  try {
    const unvRes = evaluateManualCheck({
      repoDir: uiRouteRepo.repoDir,
      baseRef: "main",
      headRef: "HEAD",
      repository: "KyPython/visit-taniti",
      pr: 312,
      headSha: uiRouteRepo.headSha,
    });
    assert.equal(unvRes.ok, false);
    assert.equal(unvRes.requiresReview, true);
    assert.equal(unvRes.code, "UNVERIFIABLE_APPROVER");

    const missingSigRes = evaluateManualCheck({
      repoDir: uiRouteRepo.repoDir,
      baseRef: "main",
      headRef: "HEAD",
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 312,
      headSha: uiRouteRepo.headSha,
    });
    assert.equal(missingSigRes.ok, false);
    assert.equal(missingSigRes.requiresReview, true);
    assert.equal(missingSigRes.code, "OWNER_SIGNATURE_MISSING");

    const record = {
      purpose: "a11y-human-review",
      repository: "KyPython/visit-taniti",
      pr: 312,
      head_sha: uiRouteRepo.headSha,
      decision: "approve",
      checks: {
        "keyboard-only-pass": { status: "pass", steps: "1-9" },
        "nvda-voiceover-spot-check": { status: "pass", steps: "1-8" },
        "visual-media-timing-cognitive-spot-check": { status: "pass", steps: "1-19" },
        protected_skills: [...REQUIRED_PROTECTED_SKILL_IDS],
      },
      issued_at: "2026-12-15T10:00:00Z",
      expires_at: "2026-12-16T09:00:00Z",
      nonce: "u2-route-nonce-1",
    };
    const sig = signCanonicalRecord(gate.keyPath, record);
    const verifiedRes = evaluateManualCheck({
      repoDir: uiRouteRepo.repoDir,
      baseRef: "main",
      headRef: "HEAD",
      gateDir: gate.gateDir,
      repository: "KyPython/visit-taniti",
      pr: 312,
      headSha: uiRouteRepo.headSha,
      now: "2026-12-15T12:00:00Z",
      reviews: [
        {
          id: 501,
          user: { login: "KyPython" },
          state: "APPROVED",
          commit_id: uiRouteRepo.headSha,
          body: `\`\`\`json\n${JSON.stringify(record)}\n\`\`\`\n\n\`\`\`text\n${sig}\n\`\`\``,
        },
      ],
    });
    assert.equal(verifiedRes.ok, true);
    assert.equal(verifiedRes.status, "VERIFIED");
    assert.equal(verifiedRes.conclusion, "success");
  } finally {
    fs.rmSync(uiRouteRepo.rootDir, { recursive: true, force: true });
    fs.rmSync(gate.gateDir, { recursive: true, force: true });
  }

  // 2. ui:false git repo adding UI asset under public/ -> triggers review instead of NOT_APPLICABLE
  const uiFalseAssetRepo = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_FALSE_YAML },
    headFiles: { "public/logo.svg": "<svg></svg>\n" },
  });
  try {
    const assetRes = evaluateManualCheck({
      repoDir: uiFalseAssetRepo.repoDir,
      baseRef: "main",
      headRef: "HEAD",
      repository: "KyPython/ai-governance",
      pr: 313,
      headSha: uiFalseAssetRepo.headSha,
    });
    assert.equal(assetRes.ok, false);
    assert.equal(assetRes.requiresReview, true);
    assert.equal(assetRes.code, "UNVERIFIABLE_APPROVER");
  } finally {
    fs.rmSync(uiFalseAssetRepo.rootDir, { recursive: true, force: true });
  }
});

test("A11Y-7.3 / A11Y-7.4: preserves fail-closed UI_CHANGE_STATUS_UNKNOWN and CLI end-to-end auto-detection", () => {
  // Omitted repoDir + changedFiles + uiChanged on ui:true and ui:false still fail closed
  const omittedTrue = evaluateManualCheck({
    mode: "ui:true",
    baseMode: "ui:true",
    repository: "KyPython/visit-taniti",
    pr: 314,
    headSha: "a".repeat(40),
  });
  assert.equal(omittedTrue.ok, false);
  assert.equal(omittedTrue.code, "UI_CHANGE_STATUS_UNKNOWN");

  const omittedFalse = evaluateManualCheck({
    mode: "ui:false",
    baseMode: "ui:false",
    repository: "KyPython/ai-governance",
    pr: 315,
    headSha: "a".repeat(40),
  });
  assert.equal(omittedFalse.ok, false);
  assert.equal(omittedFalse.code, "UI_CHANGE_STATUS_UNKNOWN");

  // Invalid changedFiles element or dangerous uiPaths glob fail closed via evaluateManualCheck
  const badFiles = evaluateManualCheck({
    mode: "ui:true",
    baseMode: "ui:true",
    changedFiles: [123],
    repository: "KyPython/visit-taniti",
    pr: 316,
    headSha: "a".repeat(40),
  });
  assert.equal(badFiles.ok, false);
  assert.equal(badFiles.code, "UI_CHANGE_STATUS_UNKNOWN");

  const badGlob = evaluateManualCheck({
    mode: "ui:true",
    baseMode: "ui:true",
    changedFiles: ["docs/guide.md"],
    uiPaths: ["(a+)+"],
    repository: "KyPython/visit-taniti",
    pr: 317,
    headSha: "a".repeat(40),
  });
  assert.equal(badGlob.ok, false);
  assert.equal(badGlob.code, "UI_CHANGE_STATUS_UNKNOWN");

  // CLI subprocess on ui:true git repo with root-allowlisted-only diff resolves NOT_APPLICABLE (exit 0)
  const { rootDir, repoDir, headSha } = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_TRUE_WITH_CHECKOUT_YAML },
    headFiles: { "docs/notes.md": "# Notes\n", ".github/workflows/ci.yml": "name: ci\n" },
  });
  try {
    const cliProc = spawnSync(
      process.execPath,
      [
        MANUAL_CHECK_CLI_PATH,
        "--repo-dir",
        repoDir,
        "--base-ref",
        "main",
        "--head-ref",
        "HEAD",
        "--repository",
        "KyPython/visit-taniti",
        "--pr",
        "318",
        "--head-sha",
        headSha,
      ],
      { encoding: "utf8" },
    );
    assert.equal(cliProc.status, 0, `CLI stderr: ${cliProc.stderr}`);
    const parsed = JSON.parse(cliProc.stdout);
    assert.equal(parsed.status, "NOT_APPLICABLE");
    assert.equal(parsed.conclusion, "success");

    // CLI subprocess with --changed-files-json, --ui-paths-json, and --urls-json
    const cliCustomProc = spawnSync(
      process.execPath,
      [
        MANUAL_CHECK_CLI_PATH,
        "--mode",
        "ui:true",
        "--base-mode",
        "ui:true",
        "--changed-files-json",
        JSON.stringify(["custom-widget/card.js"]),
        "--ui-paths-json",
        JSON.stringify(["custom-widget/**"]),
        "--urls-json",
        JSON.stringify(["http://127.0.0.1:4173/checkout"]),
        "--repository",
        "KyPython/visit-taniti",
        "--pr",
        "319",
        "--head-sha",
        headSha,
      ],
      { encoding: "utf8" },
    );
    assert.equal(cliCustomProc.status, 1);
    const customParsed = JSON.parse(cliCustomProc.stdout);
    assert.equal(customParsed.requiresReview, true);
    assert.equal(customParsed.code, "UNVERIFIABLE_APPROVER");
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }

  // mode=undeclared with non-UI changedFiles still fails closed as UNDECLARED_CONFIG
  const undeclaredRes = evaluateManualCheck({
    mode: "undeclared",
    changedFiles: ["docs/README.md"],
    repository: "KyPython/visit-taniti",
    pr: 320,
    headSha: "b".repeat(40),
  });
  assert.equal(undeclaredRes.ok, false);
  assert.equal(undeclaredRes.code, "UNDECLARED_CONFIG");

  // Governed .a11y-exempt.yml edit on docs-only diff (without explicit uiChanged) still requires OSA proof
  const exemptNonUiRes = evaluateManualCheck({
    mode: "ui:true",
    baseMode: "ui:true",
    changedFiles: [".a11y-exempt.yml", "docs/README.md"],
    repository: "KyPython/visit-taniti",
    pr: 321,
    headSha: "c".repeat(40),
  });
  assert.equal(exemptNonUiRes.ok, false);
  assert.equal(exemptNonUiRes.requiresReview, true);
  assert.equal(exemptNonUiRes.code, "UNVERIFIABLE_APPROVER");
  assert.deepEqual(exemptNonUiRes.requiredChecks, ["waiver-approval"]);
});



