import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_FRONTEND_GLOBS,
  filterChangedFiles,
  globToRegExp,
} from "../../scripts/accessibility/ui-change-filter.js";
import { evaluate } from "../../scripts/accessibility/manual-check.js";
import { validateTargetUrls } from "../../scripts/accessibility/url-validate.js";

const script = (name) => fileURLToPath(new URL(`../../scripts/accessibility/${name}.js`, import.meta.url));
const UI = "ui: true\nbuild: make site\npreview: npm start\nurls:\n  - http://localhost:4173/checkout\n";
const BACKEND = 'ui: false\nrationale: "backend only"\n';

// Exercise the confirmed U-2 filter from the base branch, including root-level
// and nested source files. A directory name alone does not exempt front-end code.
test("A11Y-7.3: the eleven confirmed source extensions match at any depth and in any case", () => {
  const extensions = ["html", "htm", "css", "js", "mjs", "cjs", "jsx", "ts", "tsx", "vue", "svelte"];
  assert.deepEqual(DEFAULT_FRONTEND_GLOBS, extensions.map((ext) => `**/*.${ext}`));
  const files = extensions.flatMap((ext) => [`entry.${ext}`, `src/views/Menu.${ext.toUpperCase()}`]);
  assert.deepEqual(filterChangedFiles(files), { uiChanging: true, matched: files });
});

test("A11Y-7.4: prose, CI configuration and backend-only changes have zero front-end matches", () => {
  const files = [
    "docs/guide.md", "docs/diagram.svg", "doc/notes.rst", "README.md", "README", "LICENSE",
    "specs/accessibility-enforcement/design.md", ".github/workflows/accessibility.yml",
    "test/fixture.json", "tests/helpers.py", "src/routes/health.py", "scripts/optin.sh",
    "src/content/blog/post.md", "package.json", "package-lock.json", "pyproject.toml",
  ];
  assert.deepEqual(filterChangedFiles(files), { uiChanging: false, matched: [] });
});

test("A11Y-7.3: source extensions in docs, scripts, tests or CI still trigger review", () => {
  const sources = [
    "docs/demo.js", "scripts/accessibility/manual-check.js", "test/accessibility/manual-check.test.mjs",
    "__tests__/cli.test.js", ".github/preview.html", "src/hooks/useFocusTrap.ts", "postcss.config.js",
    "src/components/Button.tsx", "src/styles/button.module.css", "src/routes/dashboard/+layout.server.js",
  ];
  assert.deepEqual(filterChangedFiles(["README.md", ...sources, "server.py"]).matched, sources);
});

test("A11Y-7.3: deduplication preserves first-match order and unusual Git names remain visible", () => {
  const result = filterChangedFiles([
    "docs/guide.md", "docs\\widget.JS", "src/a\nb/Page.vue", "./docs/widget.JS",
    "src/日本語,layout.css", "docs/helper.py", "src/日本語,layout.css",
  ]);
  assert.deepEqual(result.matched, ["docs/widget.JS", "src/a\nb/Page.vue", "src/日本語,layout.css"]);
});

test("A11Y-7.3: serving paths include assets and exact files without matching adjacent prefixes", () => {
  const assets = [
    "public/logo.svg", "static/fonts/inter.woff2", "static/fonts/inter.woff", "static/fonts/inter.ttf",
    "static/fonts/inter.eot", "web/hero.png", "web/photo.jpg", "web/thumb.jpeg", "src/assets/hero.webp",
    "src/assets/hero.avif", "src/wasm/engine.wasm", "src/pages/About.astro", "src/styles/card.module.scss",
    "src/theme/layout.styl", "views/landing.tmpl",
  ];
  const result = filterChangedFiles([...assets, "webhook/x.png", "publicity/news.md", "views/landing.tmpl.bak"], {
    servingPaths: ["Public/", "static", "web", "src/assets", "src/wasm", "src/pages", "src/styles", "src/theme", "views/landing.tmpl"],
  });
  assert.deepEqual(result.matched, assets);
});

test("A11Y-7.3: URLs do not supply repo paths or exempt other front-end files", () => {
  const { urls } = validateTargetUrls({ urls: ["http://localhost:4173/checkout?tab=1#/summary"] });
  const paths = ["checkout/a.py", "checkout-old/a.py", "unrelated/main.ts"];
  assert.deepEqual(filterChangedFiles(paths, { servingPaths: urls }).matched, ["unrelated/main.ts"]);
  assert.deepEqual(filterChangedFiles(paths, { servingPaths: ["checkout"] }).matched, ["checkout/a.py", "unrelated/main.ts"]);
});

test("A11Y-7.3: custom globs distinguish single segments from recursive paths and treat regex syntax literally", () => {
  const paths = ["site/x.astro", "site/nested/x.astro", "site/view1.tpl", "site/view12.tpl", "site/view/.tpl"];
  assert.deepEqual(filterChangedFiles(paths, { globs: ["site/*.astro", "site/view?.tpl"] }).matched, [paths[0], paths[2]]);
  assert.deepEqual(filterChangedFiles(paths, { globs: ["site/**/*.astro"] }).matched, paths.slice(0, 2));
  const literal = globToRegExp("site/(x+y)[1].tpl");
  assert.equal(literal.test("site/(x+y)[1].tpl"), true);
  assert.equal(literal.test("site/xxy1.tpl"), false);
  assert.equal(literal.test("prefix/site/(x+y)[1].tpl"), false);
});

test("A11Y-7.3: invalid entries cannot shadow real source matches or mutate object prototypes", () => {
  const options = JSON.parse('{"__proto__":{"polluted":true}}');
  const result = filterChangedFiles([null, "", 42, "  ", "__proto__.js", "constructor.ts"], options);
  assert.deepEqual(result.matched, ["__proto__.js", "constructor.ts"]);
  assert.equal(Object.hasOwn(Object.prototype, "polluted"), false);
});

test("A11Y-7.3: malformed target URLs are rejected without disclosing credentials", () => {
  for (const url of ["javascript:alert(1)", "//outside.invalid/", "not a url", 42,
    "http://bad:private-value@localhost:4173/", "http://bad:private-value@localhost:bad/"]) {
    assert.throws(() => validateTargetUrls({ urls: [url] }), (err) =>
      err.name === "UrlValidationError" && !err.message.includes("private-value"));
  }
});

function createEvidence(t, baseConfig, files) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "a11y-u2-repo-")));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", [
    "-c", "user.name=Test Bot", "-c", "user.email=test-bot@example.invalid", "-c", "commit.gpgsign=false", ...args,
  ], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (label, contents) => {
    for (const [file, value] of Object.entries(contents)) {
      const target = path.join(repo, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (value === null) fs.unlinkSync(target);
      else fs.writeFileSync(target, value);
    }
    git("add", "-A");
    git("commit", "-qm", label);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "--initial-branch=main");
  const base = commit("base", { ".a11y.yml": baseConfig, "src/old.js": "old" });
  git("update-ref", "refs/remotes/origin/main", base);
  const head = commit("head", files);
  git("update-ref", "refs/remotes/pr/head", head);
  const reviews = path.join(repo, "reviews.json");
  fs.writeFileSync(reviews, "[]");
  return {
    "repo-dir": repo, "base-ref": "main", "head-ref": "refs/remotes/pr/head",
    repository: "example/site", pr: "7", "head-sha": head, "pr-author": "contributor", actor: "contributor",
    "reviews-file": reviews, "github-output": path.join(repo, "out"), "step-summary": path.join(repo, "summary"),
  };
}

for (const [mode, config] of [["ui:true", UI], ["ui:false", BACKEND]]) {
  test(`A11Y-7.4: ${mode} returns explicit N/A on a backend-only Git diff`, (t) => {
    const result = evaluate(createEvidence(t, config, { "server/api.py": "pass", "README.md": "# Example" }));
    assert.equal(result.conclusion, "success");
    assert.match(result.checkRun.output.title, /N\/A/);
  });

  test(`A11Y-7.3: ${mode} sees odd names in NUL-delimited diffs and blocks without enrolled proof`, (t) => {
    const file = "docs/odd,\nname\\demo.JS";
    const result = evaluate(createEvidence(t, config, { [file]: "export default 1" }));
    assert.equal(result.conclusion, "action_required");
    assert.equal(result.reason, "UNVERIFIABLE_APPROVER");
  });
}

test("A11Y-7.3: deleting an existing source file also triggers review", (t) => {
  const result = evaluate(createEvidence(t, UI, { "src/old.js": null }));
  assert.equal(result.reason, "UNVERIFIABLE_APPROVER");
});

test("A11Y-7.4: even zero source matches cannot exempt a waiver change or ui:true downgrade", (t) => {
  for (const files of [{ ".a11y-exempt.yml": "exemptions: []" }, { ".a11y.yml": BACKEND }]) {
    assert.deepEqual(filterChangedFiles(Object.keys(files)).matched, []);
    const result = evaluate(createEvidence(t, UI, files));
    assert.equal(result.conclusion, "action_required");
    assert.equal(result.reason, "UNVERIFIABLE_APPROVER");
  }
});

test("A11Y-7.3: missing or moved Git evidence is blocking, including via the real CI CLI", (t) => {
  const args = createEvidence(t, UI, { "src/app.ts": "export default 1" });
  assert.equal(evaluate({ ...args, "base-ref": "missing" }).reason, "EVIDENCE_FETCH_FAILED");
  const stale = { ...args, "head-sha": "0".repeat(40) };
  assert.equal(evaluate(stale).reason, "HEAD_MOVED");
  const child = spawnSync(process.execPath, [
    script("manual-check"), ...Object.entries(stale).flatMap(([key, value]) => [`--${key}`, value]),
  ], {
    cwd: args["repo-dir"],
    env: { PATH: process.env.PATH, HOME: args["repo-dir"], GITHUB_ACTIONS: "true" },
    encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr);
  assert.match(fs.readFileSync(args["github-output"], "utf8"), /^conclusion=action_required$/m);
  assert.match(fs.readFileSync(args["step-summary"], "utf8"), /HEAD_MOVED/);
});

test("A11Y-7.3: filter CLI emits one JSON document and rejects missing values", () => {
  const cli = (...args) => spawnSync(process.execPath, [script("ui-change-filter"), ...args], {
    env: { PATH: process.env.PATH, GITHUB_ACTIONS: "true" }, encoding: "utf8",
  });
  const child = cli("--files", "README.md,src/view.ts,Public/icon.svg", "--serving=public");
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { uiChanging: true, matched: ["src/view.ts", "Public/icon.svg"] });
  assert.equal(cli("--files").status, 2);
});
