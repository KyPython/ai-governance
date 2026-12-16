import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  compileGlobToRegExp,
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

test("A11Y-7.4: excludes docs, specs, workflows, .a11y.yml, Python/shell/CLI tooling, and non-UI tests", () => {
  const nonUiFiles = [
    "docs/guide.md",
    "docs/index.html",
    "docs/diagram.svg",
    "README.md",
    "README",
    "README.txt",
    "src/routes/README.md",
    "src/pages/NOTES.md",
    "CHANGELOG.md",
    "specs/accessibility-enforcement/design.md",
    "specs/foo/App.tsx",
    ".kiro/specs/foo/page.tsx",
    ".github/workflows/accessibility.yml",
    ".github/banner.png",
    ".a11y.yml",
    ".a11y-exempt.yml",
    "scripts/sweep.py",
    "scripts/optin.sh",
    "scripts/accessibility/manual-check.js",
    "src/cli.js",
    "src/main.py",
    "src/routes/health.py",
    "bin/deploy.sh",
    "pyproject.toml",
    "test/accessibility/manual-check.test.mjs",
    "tests/ui.tsx",
    "src/components/__tests__/Button.test.tsx",
    "fixtures/screenshot.png",
  ];

  const res = evaluateUiChangeFilter({ changedFiles: nonUiFiles });
  assert.equal(res.ok, true);
  assert.equal(res.uiChanged, false);
  assert.deepEqual(res.matchedFiles, []);
  assert.deepEqual(res.matchesByReason, {
    webServing: [],
    urlRoutePaths: [],
    configuredGlobs: [],
  });
  assert.deepEqual(res.reasons, []);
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

  // Root URL '/' alone must not match non-standard route dirs, and docs/scripts under /checkout stay non-UI
  const nonMatchingRouteFiles = [
    "docs/checkout.md",
    "docs/checkout/index.html",
    "specs/checkout/page.tsx",
    ".kiro/specs/checkout/view.html",
    ".github/checkout/deploy.js",
    "checkout/README.md",
    "checkout/helper.py",
    "checkout/deploy.sh",
    "checkout-v2/cart.ts",
    "routes/checkout-legacy/loader.js",
  ];
  const excludedRes = evaluateUiChangeFilter({
    changedFiles: nonMatchingRouteFiles,
    urls: ["http://127.0.0.1:4173/checkout"],
  });
  assert.equal(excludedRes.ok, true);
  assert.equal(excludedRes.uiChanged, false);
  assert.deepEqual(excludedRes.matchedFiles, []);

  const rootOnlyRes = evaluateUiChangeFilter({
    changedFiles: ["checkout/cart.ts", "routes/checkout/loader.js"],
    urls: ["http://127.0.0.1:4173/"],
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
  ]);
  assert.deepEqual(customRes.matchesByReason.configuredGlobs, [
    "packages/web/widgets/chart.ts",
    "custom/+page.ts",
    "custom-ui/badge.js",
  ]);
  assert.ok(customRes.reasons.includes("configured-globs"));

  // Valid middle /**/ zero-or-more segment matching & single * segment
  const middleGlobRe = compileGlobToRegExp("apps/*/ui/**/*.ts");
  assert.equal(middleGlobRe.test("apps/store/ui/button.ts"), true);
  assert.equal(middleGlobRe.test("apps/store/ui/forms/input.ts"), true);
  assert.equal(middleGlobRe.test("apps//ui/button.ts"), false);

  // Adversarial ReDoS path timing check (< 50ms)
  const longPath = `${"a/".repeat(200)}missing.js`;
  const t0 = performance.now();
  assert.equal(middleGlobRe.test(longPath), false);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 50, `Glob evaluation took too long (${elapsedMs}ms)`);

  // Dangerous / malformed globs must throw in compileGlobToRegExp AND fail closed in evaluateUiChangeFilter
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
    assert.throws(() => compileGlobToRegExp(glob), `Expected compileGlobToRegExp to reject ${JSON.stringify(glob)}`);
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
  ];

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

test("A11Y-7.4: evaluateManualCheck automatically resolves NOT_APPLICABLE on ui:true git repo with non-UI diff without --ui-changed", () => {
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
    assert.equal(res.ok, true);
    assert.equal(res.passed, true);
    assert.equal(res.requiresReview, false);
    assert.equal(res.status, "NOT_APPLICABLE");
    assert.equal(res.code, "NOT_APPLICABLE");
    assert.equal(res.conclusion, "success");

    // Also via changedFiles directly without repoDir
    const changedFilesRes = evaluateManualCheck({
      mode: "ui:true",
      baseMode: "ui:true",
      changedFiles: ["docs/guide.md", "scripts/helper.py", ".github/workflows/test.yml"],
      repository: "KyPython/visit-taniti",
      pr: 311,
      headSha,
    });
    assert.equal(changedFilesRes.ok, true);
    assert.equal(changedFilesRes.status, "NOT_APPLICABLE");
    assert.equal(changedFilesRes.conclusion, "success");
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

  // CLI subprocess on ui:true git repo with non-UI diff resolves NOT_APPLICABLE (exit 0)
  const { rootDir, repoDir, headSha } = createTempGitRepo({
    baseFiles: { ".a11y.yml": VALID_UI_TRUE_WITH_CHECKOUT_YAML },
    headFiles: { "docs/notes.md": "# Notes\n", "scripts/tool.py": "pass\n" },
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



