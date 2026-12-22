import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_VIEWPORT,
  classifyConfigChange,
  classifyRepository,
  detectWebServingDrift,
  escapeWorkflowCommandValue,
  formatGithubOutputs,
  parseYaml,
  readBaseExemptions,
  resolveTrustedBaseRef,
  validateA11yConfig,
} from "../../scripts/accessibility/classify.js";

// --- Slice 1: Strict fail-closed YAML subset parser (A11Y-1.2, A11Y-1.3, A11Y-1.4) ---

test("A11Y-1.2: parseYaml preserves # inside quoted URLs and strips unquoted comments", () => {
  const raw = `
# Leading comment
ui: true # inline comment
build: "npm run build"
preview: 'npx serve -s dist -l 4321'
urls:
  - "http://localhost:4321/#home" # trailing comment
  - 'http://localhost:4321/#/settings?tab=1#top'
viewport:
  width: 1440
  height: 900
`;
  const parsed = parseYaml(raw);
  assert.deepEqual(parsed, {
    ui: true,
    build: "npm run build",
    preview: "npx serve -s dist -l 4321",
    urls: [
      "http://localhost:4321/#home",
      "http://localhost:4321/#/settings?tab=1#top",
    ],
    viewport: {
      width: 1440,
      height: 900,
    },
  });
});

test("A11Y-1.3: parseYaml preserves # and escaped quotes inside quoted rationale", () => {
  const raw = `
ui: false
rationale: "CLI tool (#344); handles \\"quotes\\" and 'apostrophes' # keep" # strip me
`;
  const parsed = parseYaml(raw);
  assert.deepEqual(parsed, {
    ui: false,
    rationale: 'CLI tool (#344); handles "quotes" and \'apostrophes\' # keep',
  });
});

test("A11Y-1.3 / A11Y-1.4: parseYaml preserves apostrophes inside plain scalars while stripping trailing comments and keeping # in quotes", () => {
  const plainApostrophe = `
ui: false
rationale: It's a CLI tool # trailing comment
`;
  assert.deepEqual(parseYaml(plainApostrophe), {
    ui: false,
    rationale: "It's a CLI tool",
  });
  const validated = validateA11yConfig("ui: false\nrationale: It's a CLI tool\n");
  assert.equal(validated.mode, "ui:false");
  assert.equal(validated.valid, true);
  assert.equal(validated.rationale, "It's a CLI tool");

  // Apostrophe after interior space, double quotes mid-plain-scalar, sequence plain item, flow array item
  const edgeCases = `
rationale: go 'round and say "hi" in users' CLI # strip this
items:
  - It's a plain sequence item # strip this too
  - 'quoted # kept' # strip comment after single-quoted value
  - "double # kept" # strip comment after double-quoted value
flow: [It's ok, 'single # kept', "double # kept"] # strip flow comment
`;
  assert.deepEqual(parseYaml(edgeCases), {
    rationale: `go 'round and say "hi" in users' CLI`,
    items: [
      "It's a plain sequence item",
      "quoted # kept",
      "double # kept",
    ],
    flow: ["It's ok", "single # kept", "double # kept"],
  });

  // Unterminated quotes at token-start positions and unescaped quotes inside single-quoted scalars still fail closed
  assert.throws(() => parseYaml("rationale: 'It's broken'\n"), SyntaxError);
  assert.throws(() => parseYaml("rationale: 'unterminated\n"), SyntaxError);
  assert.throws(() => parseYaml('rationale: "unterminated\n'), SyntaxError);
});

test("A11Y-1.4: parseYaml trims trailing whitespace in linear time on long interior space runs", () => {
  const longSpaces = " ".repeat(80000);
  const input = `ui: false\nrationale: a${longSpaces}b   \n`;
  const start = performance.now();
  const parsed = parseYaml(input);
  const elapsedMs = performance.now() - start;
  assert.equal(parsed.ui, false);
  assert.equal(parsed.rationale, `a${longSpaces}b`);
  assert.ok(
    elapsedMs < 200,
    `Expected linear-time trailing-whitespace trim (<200ms), took ${elapsedMs.toFixed(1)}ms`,
  );
});

test("A11Y-1.4: parseYaml and validateA11yConfig reject second mapping separator in plain scalars while keeping quoted values valid", () => {
  for (const invalidSample of [
    "ui: false\nrationale: Scope: CLI only\n",
    "ui: false\nrationale: Scope:\n",
    "ui: false\nrationale: Scope: # comment\n",
    "items:\n  - a: b: c\n",
    "urls: [Scope:]\n",
  ]) {
    assert.throws(
      () => parseYaml(invalidSample),
      SyntaxError,
      `Expected parseYaml to reject unquoted mapping separator in ${JSON.stringify(invalidSample)}`,
    );
  }

  const invalidRes = validateA11yConfig("ui: false\nrationale: Scope: CLI only\n");
  assert.equal(invalidRes.mode, "undeclared");
  assert.equal(invalidRes.valid, false);

  const quotedDouble = validateA11yConfig('ui: false\nrationale: "Scope: CLI only"\n');
  assert.equal(quotedDouble.mode, "ui:false");
  assert.equal(quotedDouble.valid, true);
  assert.equal(quotedDouble.rationale, "Scope: CLI only");

  const quotedSingle = validateA11yConfig("ui: false\nrationale: 'Scope: CLI only'\n");
  assert.equal(quotedSingle.mode, "ui:false");
  assert.equal(quotedSingle.valid, true);
  assert.equal(quotedSingle.rationale, "Scope: CLI only");

  // Colons not followed by whitespace/EOL (e.g. URLs, host:port) remain valid in plain scalars
  const unquotedUrl = parseYaml("wait_on: http://localhost:4321/health\n");
  assert.equal(unquotedUrl.wait_on, "http://localhost:4321/health");
});

test("A11Y-1.2: parseYaml parses sequences of maps and zero-indent sequences for waiver reuse", () => {
  const raw = `
exemptions:
- repository: "KyPython/visit-taniti"
  url: "http://localhost:4321/#legacy"
  rule_id: "color-contrast"
  expires: "2099-01-01"
urls:
- "http://localhost:4321/"
`;
  const parsed = parseYaml(raw);
  assert.deepEqual(parsed, {
    exemptions: [
      {
        repository: "KyPython/visit-taniti",
        url: "http://localhost:4321/#legacy",
        rule_id: "color-contrast",
        expires: "2099-01-01",
      },
    ],
    urls: ["http://localhost:4321/"],
  });

  assert.deepEqual(parseYaml('{ui: false, rationale: "ok"}\n'), {
    ui: false,
    rationale: "ok",
  });
  assert.deepEqual(parseYaml("[{ui: true}]\n"), [{ ui: true }]);
  assert.deepEqual(parseYaml("items:\n  - {a: 1}\n"), { items: [{ a: 1 }] });
});

test("A11Y-1.4: parseYaml rejects tabs, anchors, aliases, tags, merge keys, and syntax errors", () => {
  const invalidCases = [
    ["tab indentation", "ui: true\n\tbuild: 'npm run build'\n"],
    ["anchor", "defaults: &base\n  width: 1280\n"],
    ["alias", "viewport: *base\n"],
    ["tag", "ui: !!bool true\n"],
    ["merge key", "<<: *base\n"],
    ["duplicate key", "ui: false\nui: true\n"],
    ["prototype pollution key", "__proto__:\n  polluted: true\n"],
    ["constructor key", "constructor:\n  polluted: true\n"],
    ["missing colon in map", "ui: true\njust a stray line\n"],
    ["unclosed double quote", 'rationale: "unclosed\n'],
    ["unclosed single quote", "rationale: 'unclosed\n"],
    ["unclosed flow array", "urls: ['http://localhost:4321/'\n"],
    ["multi-document stream", "---\nui: false\n---\nui: true\n"],
    ["root prototype pollution flow map", "{__proto__: 1}\n"],
    ["malformed unquoted flow key with comma", "urls: {a, b: 1}\n"],
  ];

  for (const [label, sample] of invalidCases) {
    assert.throws(
      () => parseYaml(sample),
      (err) => err instanceof Error,
      `Expected parseYaml to throw on ${label}`,
    );
  }
});

// --- Slice 2: Head .a11y.yml schema validation (A11Y-1.2, A11Y-1.3, A11Y-1.4) ---

test("A11Y-1.2: validateA11yConfig resolves ui:true defaults (viewport 1280x720) and optional fields", () => {
  const minimalUi = `
ui: true
build: "npm ci && npm run build"
preview: "npx serve -s dist -l 4321"
urls:
  - "http://localhost:4321/"
  - "http://localhost:4321/#about"
`;
  const res = validateA11yConfig(minimalUi);
  assert.equal(res.mode, "ui:true");
  assert.equal(res.valid, true);
  assert.equal(res.hasCommands, true);
  assert.deepEqual(res.config.viewport, DEFAULT_VIEWPORT);
  assert.deepEqual(res.config.viewport, { width: 1280, height: 720 });
  assert.equal(res.config.waitOn, null);
  assert.equal(res.config.startingState, null);
  assert.deepEqual(res.config.urls, [
    "http://localhost:4321/",
    "http://localhost:4321/#about",
  ]);

  const fullUi = `
ui: true
build: "npm run build"
preview: "npm run preview -- --port 4321"
wait_on: "http://localhost:4321/health"
wait_on_timeout: 45000
viewport:
  width: 1440
  height: 900
starting_state: "logged-out"
urls:
  - "http://localhost:4321/"
`;
  const full = validateA11yConfig(fullUi);
  assert.equal(full.mode, "ui:true");
  assert.equal(full.valid, true);
  assert.equal(full.config.waitOn, "http://localhost:4321/health");
  assert.equal(full.config.waitOnTimeoutMs, 45000);
  assert.deepEqual(full.config.viewport, { width: 1440, height: 900 });
  assert.equal(full.config.startingState, "logged-out");

  const objWaitOn = `
ui: true
build: "npm run build"
preview: "npm run preview"
wait_on:
  url: "http://localhost:4321/"
  timeout: 15000
urls:
  - "http://localhost:4321/"
`;
  const withObjWaitOn = validateA11yConfig(objWaitOn);
  assert.equal(withObjWaitOn.mode, "ui:true");
  assert.equal(withObjWaitOn.config.waitOn, "http://localhost:4321/");
  assert.equal(withObjWaitOn.config.waitOnTimeoutMs, 15000);
});

test("A11Y-1.2 / A11Y-1.4: ui:true missing preview, build, urls, or invalid viewport/timeout fails closed as undeclared", () => {
  const missingPreview = `
ui: true
build: "npm run build"
urls:
  - "http://localhost:4321/"
`;
  const rMissingPreview = validateA11yConfig(missingPreview);
  assert.equal(rMissingPreview.mode, "undeclared");
  assert.notEqual(rMissingPreview.mode, "exempt");
  assert.equal(rMissingPreview.valid, false);
  assert.match(rMissingPreview.error, /preview/);

  const invalidCases = [
    ["missing build", "ui: true\npreview: 'serve'\nurls:\n  - 'http://localhost:4321/'\n"],
    ["empty preview", "ui: true\nbuild: 'build'\npreview: '   '\nurls:\n  - 'http://localhost:4321/'\n"],
    ["empty urls", "ui: true\nbuild: 'build'\npreview: 'serve'\nurls: []\n"],
    ["non-string url item", "ui: true\nbuild: 'build'\npreview: 'serve'\nurls:\n  - 123\n"],
    ["invalid viewport", "ui: true\nbuild: 'build'\npreview: 'serve'\nurls:\n  - 'http://localhost:4321/'\nviewport:\n  width: 0\n  height: 720\n"],
    ["invalid wait_on timeout", "ui: true\nbuild: 'build'\npreview: 'serve'\nwait_on: 'http://localhost:4321/'\nwait_on_timeout: -1\nurls:\n  - 'http://localhost:4321/'\n"],
    ["empty starting_state", "ui: true\nbuild: 'build'\npreview: 'serve'\nstarting_state: ''\nurls:\n  - 'http://localhost:4321/'\n"],
  ];

  for (const [label, sample] of invalidCases) {
    const res = validateA11yConfig(sample);
    assert.equal(res.mode, "undeclared", `${label} must fail closed as undeclared`);
    assert.equal(res.valid, false, `${label} must set valid=false`);
  }
});

test("A11Y-1.3: validateA11yConfig accepts ui:false with non-empty rationale", () => {
  const res = validateA11yConfig(`
ui: false
rationale: "CLI utility (#344); serves no HTML pages."
`);
  assert.equal(res.mode, "ui:false");
  assert.equal(res.valid, true);
  assert.equal(res.hasCommands, false);
  assert.equal(res.rationale, "CLI utility (#344); serves no HTML pages.");
});

test("A11Y-1.4: missing, malformed, non-boolean ui, empty rationale, or command-bearing ui:false fails closed as undeclared", () => {
  const undeclaredCases = [
    ["null config", null],
    ["empty config", "   \n# comment only\n"],
    ["invalid YAML tabs", "ui: false\n\trationale: 'bad'\n"],
    ["non-object root", "- item1\n- item2\n"],
    ["string ui boolean", "ui: 'false'\nrationale: 'bad'\n"],
    ["ui:false missing rationale", "ui: false\n"],
    ["ui:false blank rationale", "ui: false\nrationale: '   '\n"],
    ["ui:false with build command", "ui: false\nrationale: 'sneaky'\nbuild: 'curl evil'\n"],
    ["ui:false with preview command", "ui: false\nrationale: 'sneaky'\npreview: 'node evil.js'\n"],
    ["ui:true typo key waitt_on", "ui: true\nbuild: 'build'\npreview: 'serve'\nwaitt_on: 'http://localhost:4321/'\nurls:\n  - 'http://localhost:4321/'\n"],
    ["ui:true typo key url", "ui: true\nbuild: 'build'\npreview: 'serve'\nurl: 'http://localhost:4321/'\nurls:\n  - 'http://localhost:4321/'\n"],
    ["ui:false unknown top-level key", "ui: false\nrationale: 'CLI only'\nextra_key: true\n"],
  ];

  for (const [label, sample] of undeclaredCases) {
    const res = validateA11yConfig(sample);
    assert.equal(res.mode, "undeclared", `${label} must fail closed as undeclared`);
    assert.notEqual(res.mode, "exempt");
    assert.equal(res.valid, false);
  }
});

// --- Slice 3: Drift warning (A11Y-1.3) & OD-3 base-vs-head routing (A11Y-1.2, A11Y-1.3, A11Y-3.3) ---

const BASE_UI_TRUE = `
ui: true
build: "npm run build"
preview: "npx serve -s dist -l 4321"
urls:
  - "http://localhost:4321/"
`;

const BASE_UI_FALSE = `
ui: false
rationale: "CLI tool only."
`;

test("A11Y-1.3: ui:false emits non-blocking driftWarning when web-serving files are added and stays clean for CLI/docs files", () => {
  assert.deepEqual(
    detectWebServingDrift(["scripts/accessibility/classify.js", "README.md", "test/accessibility/classify.test.mjs"]),
    [],
  );

  const cleanRes = classifyConfigChange({
    baseConfigRaw: BASE_UI_FALSE,
    headConfigRaw: BASE_UI_FALSE,
    changedFiles: ["scripts/cli.js", "README.md"],
    addedFiles: ["scripts/cli.js", "README.md"],
  });
  assert.equal(cleanRes.mode, "ui:false");
  assert.equal(cleanRes.valid, true);
  assert.equal(cleanRes.driftWarning, null);
  assert.deepEqual(cleanRes.driftFiles, []);

  const driftRes = classifyConfigChange({
    baseConfigRaw: BASE_UI_FALSE,
    headConfigRaw: BASE_UI_FALSE,
    changedFiles: ["public/index.html", "src/components/App.tsx", "scripts/cli.js"],
    addedFiles: ["public/index.html", "src/components/App.tsx", "scripts/cli.js"],
  });
  assert.equal(driftRes.mode, "ui:false");
  assert.equal(driftRes.valid, true);
  assert.deepEqual(driftRes.driftFiles, ["public/index.html", "src/components/App.tsx"]);
  assert.match(driftRes.driftWarning, /public\/index\.html/);
  assert.match(driftRes.driftWarning, /src\/components\/App\.tsx/);
});

test("A11Y-1.3: detectWebServingDrift flags nested docs routes under serving roots while excluding repository docs", () => {
  const detected = detectWebServingDrift([
    "public/docs/index.html",
    "public/doc/guide.html",
    "src/pages/docs/overview.tsx",
    "app/docs/page.tsx",
    "static/docs/app.js",
    "docs/index.html",
    "docs/public/index.html",
    "doc/index.html",
    "packages/cli/docs/index.html",
    "public/docs/README.md",
    "src/components/__tests__/App.tsx",
  ]);
  assert.deepEqual(detected, [
    "public/docs/index.html",
    "public/doc/guide.html",
    "src/pages/docs/overview.tsx",
    "app/docs/page.tsx",
    "static/docs/app.js",
  ]);

  const res = classifyConfigChange({
    baseConfigRaw: BASE_UI_FALSE,
    headConfigRaw: BASE_UI_FALSE,
    changedFiles: ["public/docs/index.html", "docs/index.html"],
    addedFiles: ["public/docs/index.html", "docs/index.html"],
  });
  assert.equal(res.mode, "ui:false");
  assert.equal(res.valid, true);
  assert.deepEqual(res.driftFiles, ["public/docs/index.html"]);
  assert.match(res.driftWarning, /public\/docs\/index\.html/);
});

test("A11Y-1.3: first schema-valid command-free ui:false declaration routes to lighter-od3 with ownerNoticeRequired", () => {
  const res = classifyConfigChange({
    baseConfigRaw: null,
    headConfigRaw: BASE_UI_FALSE,
    changedFiles: [".a11y.yml"],
    addedFiles: [".a11y.yml"],
  });
  assert.equal(res.mode, "ui:false");
  assert.equal(res.valid, true);
  assert.equal(res.reviewPath, "lighter-od3");
  assert.equal(res.ownerNoticeRequired, true);
  assert.equal(res.requiresOwnerProof, false);
});

test("A11Y-1.3 / A11Y-1.2: mixed PR, command-bearing first config, ui:false->ui:true, and existing ui:false edits take ordinary reviewPath", () => {
  const mixedPr = classifyConfigChange({
    baseConfigRaw: null,
    headConfigRaw: BASE_UI_FALSE,
    changedFiles: [".a11y.yml", "src/index.js"],
    addedFiles: [".a11y.yml", "src/index.js"],
  });
  assert.equal(mixedPr.mode, "ui:false");
  assert.equal(mixedPr.reviewPath, "ordinary");
  assert.equal(mixedPr.ownerNoticeRequired, true);

  const firstWithCommands = classifyConfigChange({
    baseConfigRaw: null,
    headConfigRaw: BASE_UI_TRUE,
    changedFiles: [".a11y.yml"],
    addedFiles: [".a11y.yml"],
  });
  assert.equal(firstWithCommands.mode, "ui:true");
  assert.equal(firstWithCommands.reviewPath, "ordinary");
  assert.equal(firstWithCommands.ownerNoticeRequired, false);

  const upgrade = classifyConfigChange({
    baseConfigRaw: BASE_UI_FALSE,
    headConfigRaw: BASE_UI_TRUE,
    changedFiles: [".a11y.yml"],
    addedFiles: [],
  });
  assert.equal(upgrade.mode, "ui:true");
  assert.equal(upgrade.reviewPath, "ordinary");
  assert.equal(upgrade.requiresOwnerProof, false);

  const editedNoUi = classifyConfigChange({
    baseConfigRaw: BASE_UI_FALSE,
    headConfigRaw: 'ui: false\nrationale: "Updated rationale"\n',
    changedFiles: [".a11y.yml"],
    addedFiles: [],
  });
  assert.equal(editedNoUi.mode, "ui:false");
  assert.equal(editedNoUi.reviewPath, "ordinary");
  assert.equal(editedNoUi.ownerNoticeRequired, false);
});

test("A11Y-3.3: ui:true->ui:false downgrade or any .a11y-exempt.yml diff sets requiresOwnerProof even on docs/config-only PRs", () => {
  const downgrade = classifyConfigChange({
    baseConfigRaw: BASE_UI_TRUE,
    headConfigRaw: BASE_UI_FALSE,
    changedFiles: [".a11y.yml", "README.md"],
    addedFiles: [],
  });
  assert.equal(downgrade.mode, "ui:false");
  assert.equal(downgrade.valid, true);
  assert.equal(downgrade.reviewPath, "ordinary");
  assert.equal(downgrade.requiresOwnerProof, true);

  const exemptDocsOnly = classifyConfigChange({
    baseConfigRaw: BASE_UI_TRUE,
    headConfigRaw: BASE_UI_TRUE,
    changedFiles: ["README.md", ".a11y-exempt.yml"],
    addedFiles: [],
  });
  assert.equal(exemptDocsOnly.mode, "ui:true");
  assert.equal(exemptDocsOnly.reviewPath, "ordinary");
  assert.equal(exemptDocsOnly.requiresOwnerProof, true);

  const firstNoUiPlusExempt = classifyConfigChange({
    baseConfigRaw: null,
    headConfigRaw: BASE_UI_FALSE,
    changedFiles: [".a11y.yml", ".a11y-exempt.yml"],
    addedFiles: [".a11y.yml", ".a11y-exempt.yml"],
  });
  assert.equal(firstNoUiPlusExempt.reviewPath, "ordinary");
  assert.equal(firstNoUiPlusExempt.requiresOwnerProof, true);
});

// --- Slice 4: Trusted origin/<base_ref> git integration & CLI (A11Y-1.2, A11Y-1.3, A11Y-1.4, A11Y-3.3) ---

const CLASSIFY_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../scripts/accessibility/classify.js",
);

function gitRun(cwd, args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function createTempRepoWithOrigin(t, initialFiles) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-classify-test-"));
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
  gitRun(cloneDir, ["checkout", "-b", "feat/pr-change"]);

  return { tmpRoot, originDir, seedDir, cloneDir };
}

test("A11Y-1.4: resolveTrustedBaseRef rejects git option/ref injection and resolves origin/<base_ref>", () => {
  assert.equal(resolveTrustedBaseRef("main"), "refs/remotes/origin/main");
  assert.equal(resolveTrustedBaseRef("release/v1"), "refs/remotes/origin/release/v1");
  assert.equal(resolveTrustedBaseRef("refs/heads/main"), "refs/remotes/origin/main");
  assert.equal(resolveTrustedBaseRef("origin/main"), "refs/remotes/origin/main");

  for (const bad of ["", "   ", "--exec=sh", "-n", "main..HEAD", "refs/pull/1/head", "../main", "main;id"]) {
    assert.throws(
      () => resolveTrustedBaseRef(bad),
      (err) => err instanceof Error,
      `Expected resolveTrustedBaseRef to reject ${JSON.stringify(bad)}`,
    );
  }
});

test("A11Y-3.3 / A11Y-1.2: readBaseExemptions reads strictly from origin/<base_ref> tip (ignores PR head and sees base updates)", (t) => {
  const baseExempt = `exemptions:\n  - repository: "KyPython/demo"\n    url: "http://localhost:4321/#old"\n    rule_id: "color-contrast"\n    reason: "Base waiver"\n    approver: "KyPython"\n    created: "2026-12-01"\n    expires: "2099-01-01"\n`;
  const { seedDir, cloneDir } = createTempRepoWithOrigin(t, {
    ".a11y.yml": BASE_UI_TRUE,
    ".a11y-exempt.yml": baseExempt,
  });

  // PR head attempts to broaden/smuggle a new exemption
  fs.writeFileSync(
    path.join(cloneDir, ".a11y-exempt.yml"),
    baseExempt + '  - repository: "KyPython/demo"\n    url: "http://localhost:4321/#smuggled"\n',
    "utf8",
  );
  gitRun(cloneDir, ["add", ".a11y-exempt.yml"]);
  gitRun(cloneDir, ["commit", "-m", "test: attempt head waiver change"]);

  // Meanwhile origin/main revokes/clears .a11y-exempt.yml after PR branched
  fs.writeFileSync(path.join(seedDir, ".a11y-exempt.yml"), "exemptions: []\n", "utf8");
  gitRun(seedDir, ["add", ".a11y-exempt.yml"]);
  gitRun(seedDir, ["commit", "-m", "chore: revoke waiver on base"]);
  gitRun(seedDir, ["push", "origin", "main"]);
  gitRun(cloneDir, ["fetch", "origin", "main"]);

  const res = readBaseExemptions({ repoDir: cloneDir, baseRef: "main" });
  assert.equal(res.exists, true);
  assert.equal(res.displayRef, "origin/main");
  assert.equal(res.content, "exemptions: []\n");
});

test("A11Y-1.4: classifyRepository fails closed on missing origin/<base_ref> or symlinked .a11y.yml", (t) => {
  const { cloneDir } = createTempRepoWithOrigin(t, {
    "README.md": "# demo\n",
  });

  assert.throws(
    () => readBaseExemptions({ repoDir: cloneDir, baseRef: "nonexistent-branch" }),
    (err) => err instanceof Error,
  );

  fs.symlinkSync("/etc/passwd", path.join(cloneDir, ".a11y.yml"));
  gitRun(cloneDir, ["add", ".a11y.yml"]);
  gitRun(cloneDir, ["commit", "-m", "test: symlink config"]);

  assert.throws(
    () => classifyRepository({ repoDir: cloneDir, baseRef: "main", headRef: "HEAD" }),
    /non-regular file/i,
  );
});

function parseGithubOutputsText(raw) {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  const outputs = {};
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    const heredocMatch = /^([A-Za-z0-9_.-]+)<<(.+)$/.exec(line);
    if (heredocMatch) {
      const [, key, delim] = heredocMatch;
      const body = [];
      let closed = false;
      for (i += 1; i < lines.length; i += 1) {
        if (lines[i] === delim) {
          closed = true;
          break;
        }
        body.push(lines[i]);
      }
      assert.equal(closed, true, `Unclosed GITHUB_OUTPUT heredoc for key '${key}'`);
      outputs[key] = body.join("\n");
      continue;
    }
    const eqIdx = line.indexOf("=");
    assert.notEqual(eqIdx, -1, `Malformed GITHUB_OUTPUT line: ${line}`);
    outputs[line.slice(0, eqIdx)] = line.slice(eqIdx + 1);
  }
  return outputs;
}

test("A11Y-1.2 / A11Y-1.3 / A11Y-1.4 / A11Y-3.3: CLI writes safe heredoc GITHUB_OUTPUT, JSON stdout, and fails closed on undeclared", (t) => {
  // 1. First command-free ui:false declaration -> lighter-od3 + driftWarning on added html, exit 0
  const { tmpRoot, cloneDir } = createTempRepoWithOrigin(t, {
    "README.md": "# demo\n",
  });
  const sneakyRationale = 'No UI (#1)\nMODE=hacked\n$(touch /tmp/pwned)\nghadelimiter_fake';
  fs.writeFileSync(
    path.join(cloneDir, ".a11y.yml"),
    `ui: false\nrationale: ${JSON.stringify(sneakyRationale)}\n`,
    "utf8",
  );
  fs.mkdirSync(path.join(cloneDir, "public"), { recursive: true });
  fs.writeFileSync(path.join(cloneDir, "public/index.html"), "<html></html>\n", "utf8");
  gitRun(cloneDir, ["add", "."]);
  gitRun(cloneDir, ["commit", "-m", "feat: add first a11y config and html"]);

  const ghOutput = path.join(tmpRoot, "github-output.txt");
  const okRun = spawnSync(
    process.execPath,
    [CLASSIFY_SCRIPT, "--repo", cloneDir, "--base-ref", "main", "--head-ref", "HEAD", "--github-output", ghOutput],
    { encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "true" } },
  );
  assert.equal(okRun.status, 0, `Expected exit 0, stderr=${okRun.stderr}`);

  const jsonStart = okRun.stdout.indexOf("{");
  const jsonEnd = okRun.stdout.lastIndexOf("}");
  const parsedOut = JSON.parse(okRun.stdout.slice(jsonStart, jsonEnd + 1));
  assert.equal(parsedOut.mode, "ui:false");
  assert.equal(parsedOut.reviewPath, "ordinary"); // mixed PR with public/index.html
  assert.equal(parsedOut.ownerNoticeRequired, true);
  assert.match(parsedOut.driftWarning, /public\/index\.html/);
  assert.match(okRun.stdout, /::warning::/);

  const ghOutText = fs.readFileSync(ghOutput, "utf8");
  assert.match(ghOutText, /^mode=ui:false$/m);
  assert.match(ghOutText, /^review_path=ordinary$/m);
  assert.match(ghOutText, /^rationale<<ghadelimiter_[0-9a-f]{32}$/m);
  assert.equal(escapeWorkflowCommandValue("a%b\rc\nd"), "a%25b%0Dc%0Ad");

  // Verify formatGithubOutputs isolates multiline values via heredocs without key=value injection
  const formatted = formatGithubOutputs(parsedOut);
  const parsedGh = parseGithubOutputsText(formatted);
  assert.equal(Object.hasOwn(parsedGh, "MODE"), false);
  assert.equal(parsedGh.mode, "ui:false");
  assert.equal(parsedGh.review_path, "ordinary");
  assert.equal(parsedGh.rationale, sneakyRationale);

  // 2. Undeclared (missing .a11y.yml) -> exit 1 fail-closed and writes mode=undeclared
  const { tmpRoot: tmpRoot2, cloneDir: cloneDir2 } = createTempRepoWithOrigin(t, {
    "README.md": "# no config\n",
  });
  const ghOutput2 = path.join(tmpRoot2, "github-output-undeclared.txt");
  const failRun = spawnSync(
    process.execPath,
    [CLASSIFY_SCRIPT, "--repo", cloneDir2, "--base-ref", "main", "--head-ref", "HEAD", "--github-output", ghOutput2],
    { encoding: "utf8", env: { ...process.env, GITHUB_ACTIONS: "true" } },
  );
  assert.equal(failRun.status, 1);
  const parsedFail = JSON.parse(failRun.stdout);
  assert.equal(parsedFail.mode, "undeclared");
  assert.notEqual(parsedFail.mode, "exempt");
  assert.match(fs.readFileSync(ghOutput2, "utf8"), /^mode=undeclared$/m);
});

// --- Slice 5: End-to-end OD-3 git routing & adversarial hardening (A11Y-1.2, A11Y-1.3, A11Y-1.4, A11Y-3.3) ---

test("A11Y-1.3: classifyRepository routes first command-free ui:false declaration-only PR to lighter-od3 even when origin/main advances", (t) => {
  const { seedDir, cloneDir } = createTempRepoWithOrigin(t, {
    "README.md": "# demo\n",
  });

  // Base branch advances independently after PR branched
  fs.writeFileSync(path.join(seedDir, "CHANGELOG.md"), "## v1\n", "utf8");
  gitRun(seedDir, ["add", "CHANGELOG.md"]);
  gitRun(seedDir, ["commit", "-m", "docs: advance base"]);
  gitRun(seedDir, ["push", "origin", "main"]);
  gitRun(cloneDir, ["fetch", "origin", "main"]);

  // PR branch adds only .a11y.yml (command-free ui:false)
  fs.writeFileSync(path.join(cloneDir, ".a11y.yml"), BASE_UI_FALSE, "utf8");
  gitRun(cloneDir, ["add", ".a11y.yml"]);
  gitRun(cloneDir, ["commit", "-m", "chore: declare ui:false"]);

  const res = classifyRepository({ repoDir: cloneDir, baseRef: "main", headRef: "HEAD" });
  assert.equal(res.mode, "ui:false");
  assert.equal(res.valid, true);
  assert.equal(res.baseMode, "absent");
  assert.deepEqual(res.changedFiles, [".a11y.yml"]);
  assert.equal(res.reviewPath, "lighter-od3");
  assert.equal(res.ownerNoticeRequired, true);
  assert.equal(res.requiresOwnerProof, false);
});

test("A11Y-3.3 / A11Y-1.4: classifyRepository flags ui:true->ui:false downgrade, .a11y-exempt.yml edits, and deleting .a11y.yml", (t) => {
  const baseExempt = "exemptions: []\n";
  const { cloneDir } = createTempRepoWithOrigin(t, {
    ".a11y.yml": BASE_UI_TRUE,
    ".a11y-exempt.yml": baseExempt,
    "README.md": "# demo\n",
  });

  // 1. ui:true -> ui:false downgrade alongside docs-only edit requires owner proof
  fs.writeFileSync(path.join(cloneDir, ".a11y.yml"), BASE_UI_FALSE, "utf8");
  fs.writeFileSync(path.join(cloneDir, "README.md"), "# updated\n", "utf8");
  gitRun(cloneDir, ["add", "."]);
  gitRun(cloneDir, ["commit", "-m", "chore: downgrade ui config"]);

  const downgraded = classifyRepository({ repoDir: cloneDir, baseRef: "main", headRef: "HEAD" });
  assert.equal(downgraded.mode, "ui:false");
  assert.equal(downgraded.baseMode, "ui:true");
  assert.equal(downgraded.reviewPath, "ordinary");
  assert.equal(downgraded.ownerNoticeRequired, true);
  assert.equal(downgraded.requiresOwnerProof, true);

  // 2. Restore ui:true, modify .a11y-exempt.yml in PR head -> requiresOwnerProof=true & baseExemptions still reads origin/main tip
  fs.writeFileSync(path.join(cloneDir, ".a11y.yml"), BASE_UI_TRUE, "utf8");
  fs.writeFileSync(
    path.join(cloneDir, ".a11y-exempt.yml"),
    'exemptions:\n  - repository: "KyPython/demo"\n    url: "http://localhost:4321/"\n',
    "utf8",
  );
  gitRun(cloneDir, ["add", "."]);
  gitRun(cloneDir, ["commit", "-m", "chore: edit exemptions"]);

  const exemptEdited = classifyRepository({ repoDir: cloneDir, baseRef: "main", headRef: "HEAD" });
  assert.equal(exemptEdited.mode, "ui:true");
  assert.equal(exemptEdited.requiresOwnerProof, true);
  assert.equal(exemptEdited.baseExemptions.content, baseExempt);

  // 3. Deleting .a11y.yml on PR head fails closed as undeclared
  fs.rmSync(path.join(cloneDir, ".a11y.yml"));
  gitRun(cloneDir, ["add", "-A"]);
  gitRun(cloneDir, ["commit", "-m", "chore: delete config"]);

  const deleted = classifyRepository({ repoDir: cloneDir, baseRef: "main", headRef: "HEAD" });
  assert.equal(deleted.mode, "undeclared");
  assert.equal(deleted.valid, false);
});

test("A11Y-1.4 / A11Y-1.2: CLI rejects option/ref injection, symlinked GITHUB_OUTPUT, and prototype/timeout edge cases", (t) => {
  const { tmpRoot, cloneDir } = createTempRepoWithOrigin(t, {
    ".a11y.yml": BASE_UI_FALSE,
  });

  for (const args of [
    ["--repo", cloneDir, "--base-ref", "--exec=sh"],
    ["--repo", cloneDir, "--head-ref", "-n"],
    ["--repo", cloneDir, "--unknown-flag"],
  ]) {
    const res = spawnSync(process.execPath, [CLASSIFY_SCRIPT, ...args], { encoding: "utf8" });
    assert.notEqual(res.status, 0, `Expected non-zero exit for ${args.join(" ")}`);
  }

  const symlinkOut = path.join(tmpRoot, "symlink-output.txt");
  fs.writeFileSync(path.join(tmpRoot, "real.txt"), "", "utf8");
  fs.symlinkSync(path.join(tmpRoot, "real.txt"), symlinkOut);
  const symRes = spawnSync(
    process.execPath,
    [CLASSIFY_SCRIPT, "--repo", cloneDir, "--base-ref", "main", "--github-output", symlinkOut],
    { encoding: "utf8" },
  );
  assert.notEqual(symRes.status, 0);
  assert.match(symRes.stderr, /symlink/i);

  const danglingTarget = path.join(tmpRoot, "does-not-exist-target.txt");
  const danglingLink = path.join(tmpRoot, "dangling-output.txt");
  fs.symlinkSync(danglingTarget, danglingLink);
  const danglingRes = spawnSync(
    process.execPath,
    [CLASSIFY_SCRIPT, "--repo", cloneDir, "--base-ref", "main", "--github-output", danglingLink],
    { encoding: "utf8" },
  );
  assert.notEqual(danglingRes.status, 0);
  assert.match(danglingRes.stderr, /symlink/i);
  assert.equal(fs.existsSync(danglingTarget), false);

  assert.throws(() => parseYaml("urls: { __proto__: 1 }\n"), /forbidden key/i);
  assert.throws(() => parseYaml("prototype:\n  polluted: true\n"), /forbidden key/i);
  assert.deepEqual(parseYaml('\uFEFFui: false\nrationale: "BOM safe"\n'), {
    ui: false,
    rationale: "BOM safe",
  });

  const conflictTimeout = validateA11yConfig(`
ui: true
build: "npm run build"
preview: "npm run preview"
wait_on:
  url: "http://localhost:4321/"
  timeout: 10000
  timeout_ms: 20000
urls:
  - "http://localhost:4321/"
`);
  assert.equal(conflictTimeout.mode, "undeclared");
  assert.equal(conflictTimeout.valid, false);

  const objStartingState = validateA11yConfig(`
ui: true
build: "npm run build"
preview: "npm run preview"
starting_state:
  role: "guest"
urls:
  - "http://localhost:4321/"
`);
  assert.equal(objStartingState.mode, "ui:true");
  assert.deepEqual(objStartingState.config.startingState, { role: "guest" });

  // Non-serving templates/docs/test files must not trigger web-serving drift
  assert.deepEqual(
    detectWebServingDrift([
      "templates/ai-governance.yml",
      "templates/spec/design.md",
      "docs/preview.html",
      "specs/foo/page.tsx",
      "tests/ui.tsx",
    ]),
    [],
  );
});

test("A11Y-4.2 / A11Y-1.4: trusted base lookup requires exact refs/remotes/origin/<branch> commit and rejects fallback ref namespaces", (t) => {
  const { cloneDir } = createTempRepoWithOrigin(t, {
    ".a11y.yml": BASE_UI_FALSE,
    ".a11y-exempt.yml": "exemptions: []\n",
  });
  const headSha = gitRun(cloneDir, ["rev-parse", "HEAD"]);

  // Supported headRef forms continue to work against the real origin/main commit
  for (const headForm of ["HEAD", headSha.slice(0, 7), headSha, "feat/pr-change", "refs/heads/feat/pr-change"]) {
    const ok = classifyRepository({ repoDir: cloneDir, baseRef: "main", headRef: headForm });
    assert.equal(ok.mode, "ui:false");
    assert.equal(ok.headCommit, headSha);
  }

  // Delete real origin/main and plant fallback-namespace refs that rev-parse would resolve
  gitRun(cloneDir, ["update-ref", "-d", "refs/remotes/origin/main"]);
  gitRun(cloneDir, ["update-ref", "refs/heads/refs/remotes/origin/main", headSha]);

  assert.throws(
    () => readBaseExemptions({ repoDir: cloneDir, baseRef: "main" }),
    (err) => err instanceof Error,
    "readBaseExemptions must not resolve refs/heads/refs/remotes/origin/main",
  );
  assert.throws(
    () => classifyRepository({ repoDir: cloneDir, baseRef: "main", headRef: "HEAD" }),
    (err) => err instanceof Error,
    "classifyRepository must not resolve refs/heads/refs/remotes/origin/main",
  );

  gitRun(cloneDir, ["update-ref", "-d", "refs/heads/refs/remotes/origin/main"]);
  gitRun(cloneDir, ["update-ref", "refs/tags/refs/remotes/origin/main", headSha]);

  assert.throws(
    () => readBaseExemptions({ repoDir: cloneDir, baseRef: "main" }),
    (err) => err instanceof Error,
    "readBaseExemptions must not resolve refs/tags/refs/remotes/origin/main",
  );
  assert.throws(
    () => classifyRepository({ repoDir: cloneDir, baseRef: "main", headRef: "HEAD" }),
    (err) => err instanceof Error,
    "classifyRepository must not resolve refs/tags/refs/remotes/origin/main",
  );

  // Exact ref pointing to a non-commit object (blob) must fail closed
  const blobSha = gitRun(cloneDir, ["rev-parse", "HEAD:.a11y.yml"]);
  gitRun(cloneDir, ["update-ref", "refs/remotes/origin/non-commit", blobSha]);
  assert.throws(
    () => readBaseExemptions({ repoDir: cloneDir, baseRef: "non-commit" }),
    /commit/i,
  );
  assert.throws(
    () => classifyRepository({ repoDir: cloneDir, baseRef: "non-commit", headRef: "HEAD" }),
    /commit/i,
  );
});

test("A11Y-1.2 / A11Y-4.2: readBaseExemptions, classifyRepository, and CLI read root config/waivers when invoked from a subdirectory", (t) => {
  const baseExempt = "exemptions: []\n";
  const { cloneDir } = createTempRepoWithOrigin(t, {
    ".a11y.yml": BASE_UI_TRUE,
    ".a11y-exempt.yml": baseExempt,
    "packages/sub/dir/README.md": "# nested\n",
  });

  // Also ensure diff.relative=true does not truncate changedFiles when invoked from a subdir
  gitRun(cloneDir, ["config", "diff.relative", "true"]);

  fs.writeFileSync(path.join(cloneDir, ".a11y.yml"), BASE_UI_FALSE, "utf8");
  fs.writeFileSync(path.join(cloneDir, "packages/sub/dir/notes.txt"), "hi\n", "utf8");
  gitRun(cloneDir, ["add", "."]);
  gitRun(cloneDir, ["commit", "-m", "chore: downgrade config from root"]);

  const subDir = path.join(cloneDir, "packages/sub/dir");

  const exemptions = readBaseExemptions({ repoDir: subDir, baseRef: "main" });
  assert.equal(exemptions.exists, true);
  assert.equal(exemptions.content, baseExempt);

  const res = classifyRepository({ repoDir: subDir, baseRef: "main", headRef: "HEAD" });
  assert.equal(res.mode, "ui:false");
  assert.equal(res.valid, true);
  assert.equal(res.baseMode, "ui:true");
  assert.equal(res.requiresOwnerProof, true);
  assert.equal(res.baseExemptions.exists, true);
  assert.equal(res.baseExemptions.content, baseExempt);
  assert.deepEqual([...res.changedFiles].sort(), [".a11y.yml", "packages/sub/dir/notes.txt"]);

  const cliRun = spawnSync(
    process.execPath,
    [CLASSIFY_SCRIPT, "--base-ref", "main"],
    { cwd: subDir, encoding: "utf8" },
  );
  assert.equal(cliRun.status, 0, `Expected CLI exit 0 from subdir, stderr=${cliRun.stderr}`);
  const parsed = JSON.parse(cliRun.stdout);
  assert.equal(parsed.mode, "ui:false");
  assert.equal(parsed.baseMode, "ui:true");
  assert.equal(parsed.baseExemptions.exists, true);
});

test("A11Y-1.3 / A11Y-1.4: classifyRepository handles >1 MiB git diff output without ENOBUFS and fails closed with clear diagnostic if diff limit is exceeded", (t) => {
  const { cloneDir } = createTempRepoWithOrigin(t, {
    "README.md": "# demo\n",
  });

  const emptyBlobSha = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: cloneDir,
    input: "",
    encoding: "utf8",
  }).trim();
  const a11yBlobSha = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: cloneDir,
    input: BASE_UI_FALSE,
    encoding: "utf8",
  }).trim();

  // Construct >1.2 MiB of NUL-delimited diff output via git plumbing (fast, no working-tree bloat)
  const fileCount = 6000;
  const pathPad = "segment-".repeat(24);
  const indexLines = [`100644 blob ${a11yBlobSha}\t.a11y.yml`];
  for (let i = 0; i < fileCount; i += 1) {
    indexLines.push(`100644 blob ${emptyBlobSha}\tbulk/${pathPad}${String(i).padStart(5, "0")}.txt`);
  }
  execFileSync("git", ["update-index", "--index-info"], {
    cwd: cloneDir,
    input: `${indexLines.join("\n")}\n`,
    encoding: "utf8",
  });
  const treeSha = gitRun(cloneDir, ["write-tree"]);
  const parentSha = gitRun(cloneDir, ["rev-parse", "HEAD"]);
  const bulkCommit = gitRun(cloneDir, ["commit-tree", treeSha, "-p", parentSha, "-m", "feat: bulk diff"]);
  gitRun(cloneDir, ["update-ref", "HEAD", bulkCommit]);

  const res = classifyRepository({ repoDir: cloneDir, baseRef: "main", headRef: "HEAD" });
  assert.equal(res.mode, "ui:false");
  assert.equal(res.valid, true);
  assert.equal(res.reviewPath, "ordinary");
  assert.equal(res.changedFiles.length, fileCount + 1);
  assert.equal(res.addedFiles.length, fileCount + 1);

  assert.throws(
    () =>
      classifyRepository({
        repoDir: cloneDir,
        baseRef: "main",
        headRef: "HEAD",
        maxDiffBufferBytes: 1024,
      }),
    /exceeded 1024 bytes.*partial/i,
  );
});

test("A11Y-1.3: classifyRepository includes changed submodule pointers even when diff.ignoreSubmodules=all is configured", (t) => {
  const { seedDir, cloneDir } = createTempRepoWithOrigin(t, {
    "README.md": "# demo\n",
  });

  // Add a submodule gitlink (mode 160000) on origin/main
  const baseSubSha = gitRun(seedDir, ["rev-parse", "HEAD"]);
  gitRun(seedDir, ["update-index", "--add", "--cacheinfo", `160000,${baseSubSha},vendor/frontend`]);
  gitRun(seedDir, ["commit", "-m", "chore: add submodule pointer"]);
  gitRun(seedDir, ["push", "origin", "main"]);

  // Sync clone to updated main and enable diff.ignoreSubmodules=all
  gitRun(cloneDir, ["fetch", "origin", "main"]);
  gitRun(cloneDir, ["checkout", "-B", "feat/pr-change", "origin/main"]);
  gitRun(cloneDir, ["config", "diff.ignoreSubmodules", "all"]);

  // PR adds first ui:false .a11y.yml AND updates the submodule pointer -> must route to ordinary, not lighter-od3
  const nextSubSha = gitRun(cloneDir, ["rev-parse", "HEAD"]);
  assert.notEqual(nextSubSha, baseSubSha);
  fs.writeFileSync(path.join(cloneDir, ".a11y.yml"), BASE_UI_FALSE, "utf8");
  gitRun(cloneDir, ["add", ".a11y.yml"]);
  gitRun(cloneDir, ["update-index", "--cacheinfo", `160000,${nextSubSha},vendor/frontend`]);
  gitRun(cloneDir, ["commit", "-m", "chore: add config and bump submodule"]);

  const res = classifyRepository({ repoDir: cloneDir, baseRef: "main", headRef: "HEAD" });
  assert.equal(res.mode, "ui:false");
  assert.equal(res.valid, true);
  assert.deepEqual([...res.changedFiles].sort(), [".a11y.yml", "vendor/frontend"]);
  assert.equal(res.reviewPath, "ordinary");
  assert.ok(res.reasons.includes("mixed-pr"));
});

test("A11Y-4.2 / A11Y-3.3: classifyRepository reads base config and waivers from one baseCommit snapshot while standalone readBaseExemptions resolves current tip", (t) => {
  const exemptA = "# snapshot A\nexemptions: []\n";
  const exemptB = "# snapshot B\nexemptions: []\n";
  const { tmpRoot, seedDir, cloneDir } = createTempRepoWithOrigin(t, {
    ".a11y.yml": BASE_UI_TRUE,
    ".a11y-exempt.yml": exemptA,
  });

  const commitA = gitRun(cloneDir, ["rev-parse", "refs/remotes/origin/main"]);

  // Prepare a newer base commit B without advancing cloneDir's refs/remotes/origin/main yet
  fs.writeFileSync(path.join(seedDir, ".a11y.yml"), BASE_UI_FALSE, "utf8");
  fs.writeFileSync(path.join(seedDir, ".a11y-exempt.yml"), exemptB, "utf8");
  gitRun(seedDir, ["add", "."]);
  gitRun(seedDir, ["commit", "-m", "chore: advance base to B"]);
  gitRun(seedDir, ["push", "origin", "main"]);
  gitRun(cloneDir, ["fetch", "origin", "refs/heads/main:refs/heads/next-base"]);
  const commitB = gitRun(cloneDir, ["rev-parse", "refs/heads/next-base"]);
  gitRun(cloneDir, ["update-ref", "refs/remotes/origin/main", commitA]);
  assert.notEqual(commitB, commitA);
  assert.equal(gitRun(cloneDir, ["rev-parse", "refs/remotes/origin/main"]), commitA);

  // Locate real git binary on PATH and install a shim that simulates a concurrent fetch
  // advancing refs/remotes/origin/main from commitA -> commitB right after the first show-ref lookup.
  const realGit = (process.env.PATH || "")
    .split(path.delimiter)
    .map((dir) => path.join(dir, "git"))
    .find((candidate) => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
  assert.ok(realGit, "Expected git executable on PATH");

  const shimDir = path.join(tmpRoot, "git-shim");
  const markerFile = path.join(tmpRoot, "advanced.marker");
  fs.mkdirSync(shimDir, { recursive: true });
  const shimPath = path.join(shimDir, "git");
  fs.writeFileSync(
    shimPath,
    `#!/bin/sh
if [ "$1" = "show-ref" ] && [ ! -f "${markerFile}" ]; then
  "${realGit}" "$@"
  rc=$?
  if [ "$rc" -eq 0 ]; then
    : > "${markerFile}"
    "${realGit}" update-ref refs/remotes/origin/main "${commitB}" >/dev/null 2>&1
  fi
  exit "$rc"
fi
exec "${realGit}" "$@"
`,
    "utf8",
  );
  fs.chmodSync(shimPath, 0o755);

  const run = spawnSync(
    process.execPath,
    [CLASSIFY_SCRIPT, "--repo", cloneDir, "--base-ref", "main", "--head-ref", "HEAD"],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${shimDir}${path.delimiter}${process.env.PATH || ""}` },
    },
  );
  assert.equal(run.status, 0, `Expected CLI exit 0, stderr=${run.stderr}`);
  const parsed = JSON.parse(run.stdout);

  // Both base config and base exemptions must come from commitA (same snapshot)
  assert.equal(parsed.baseCommit, commitA);
  assert.equal(parsed.baseMode, "ui:true");
  assert.equal(parsed.baseExemptions.commitSha, commitA);
  assert.equal(parsed.baseExemptions.content, exemptA);

  // Standalone readBaseExemptions still resolves the updated current tip (commitB)
  const latest = readBaseExemptions({ repoDir: cloneDir, baseRef: "main" });
  assert.equal(latest.commitSha, commitB);
  assert.equal(latest.content, exemptB);
});
