// Contract tests for .github/workflows/diff-hygiene.reusable.yml (Task 34).
// A11Y-9.1: canonical manifest source, no .pr-scope, fail-closed merge-base (no HEAD~1 HEAD).
// A11Y-9.5: trusted revision, read-only permissions, fixed summary order, warning annotations,
//           satisfied through A11Y-1.6, A11Y-1.9 and A11Y-1.10 applied to this workflow.
// A11Y-3.1: the reusable job id keeps the caller check context `diff-hygiene / hygiene`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOW_PATH = path.join(ROOT, ".github", "workflows", "diff-hygiene.reusable.yml");
const WORKFLOW_TEXT = fs.readFileSync(WORKFLOW_PATH, "utf8");

const SUMMARY_SECTIONS = [
  "Verdict and completeness",
  "Per-URL axe and Lighthouse results",
  "Stage errors",
  "Active exemptions",
  "Artifact reference",
];

/**
 * Minimal YAML reader for the block-style subset GitHub workflows use here:
 * nested maps, sequences of maps, plain/quoted scalars, `|` / `>-` block scalars and comments.
 * @param {string} text
 * @returns {any}
 */
function parseYaml(text) {
  const lines = text.split(/\r?\n/);
  let i = 0;
  const isBlank = (l) => /^\s*(#.*)?$/.test(l);
  const indentOf = (l) => l.match(/^ */)[0].length;
  const skipBlank = () => {
    while (i < lines.length && isBlank(lines[i])) i += 1;
  };
  const stripComment = (s) => {
    let single = false;
    let double = false;
    for (let k = 0; k < s.length; k += 1) {
      const c = s[k];
      if (c === "'" && !double) single = !single;
      else if (c === '"' && !single) double = !double;
      else if (c === "#" && !single && !double && (k === 0 || /\s/.test(s[k - 1]))) {
        return s.slice(0, k).trimEnd();
      }
    }
    return s.trimEnd();
  };
  const scalar = (raw) => {
    const s = stripComment(raw).trim();
    if (s === "") return null;
    if (s.startsWith('"') && s.endsWith('"')) return JSON.parse(s);
    if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
    if (s === "true") return true;
    if (s === "false") return false;
    if (/^-?\d+$/.test(s)) return Number(s);
    return s;
  };
  const blockScalar = (style, parentIndent) => {
    const out = [];
    let blockIndent = null;
    while (i < lines.length) {
      const l = lines[i];
      if (l.trim() === "") {
        out.push("");
        i += 1;
        continue;
      }
      const ind = indentOf(l);
      if (ind <= parentIndent) break;
      if (blockIndent === null) blockIndent = ind;
      out.push(l.slice(blockIndent));
      i += 1;
    }
    while (out.length && out[out.length - 1] === "") out.pop();
    const body = style.startsWith(">") ? out.join(" ").replace(/\s+/g, " ").trim() : out.join("\n");
    return style.includes("-") ? body : `${body}\n`;
  };
  const KEY_RE = /^([^\s:#-][^:]*?):(?:\s+(.*))?$/;
  function parseNode(minIndent) {
    skipBlank();
    if (i >= lines.length) return null;
    const ind = indentOf(lines[i]);
    if (ind < minIndent) return null;
    return lines[i].slice(ind).startsWith("- ") ? parseSeq(ind) : parseMap(ind);
  }
  function valueAfterKey(raw, ind) {
    const v = stripComment(raw).trim();
    if (/^[|>][-+]?$/.test(v)) return blockScalar(v, ind);
    if (v !== "") return scalar(raw);
    skipBlank();
    if (i < lines.length) {
      const ni = indentOf(lines[i]);
      if (ni > ind || (ni === ind && lines[i].slice(ni).startsWith("- "))) return parseNode(ni);
    }
    return null;
  }
  function parseMap(ind) {
    const obj = {};
    for (;;) {
      skipBlank();
      if (i >= lines.length) break;
      const cur = indentOf(lines[i]);
      if (cur < ind) break;
      const rest = lines[i].slice(ind);
      if (cur > ind) throw new Error(`unexpected indent at line ${i + 1}`);
      if (rest.startsWith("- ")) break;
      const m = rest.match(KEY_RE);
      if (!m) throw new Error(`cannot parse line ${i + 1}: ${lines[i]}`);
      i += 1;
      obj[m[1].trim()] = valueAfterKey(m[2] ?? "", ind);
    }
    return obj;
  }
  function parseSeq(ind) {
    const arr = [];
    for (;;) {
      skipBlank();
      if (i >= lines.length) break;
      const l = lines[i];
      if (indentOf(l) !== ind || !l.slice(ind).startsWith("- ")) break;
      const rest = l.slice(ind + 2);
      if (KEY_RE.test(rest)) {
        lines[i] = " ".repeat(ind + 2) + rest;
        arr.push(parseMap(ind + 2));
      } else {
        i += 1;
        arr.push(scalar(rest));
      }
    }
    return arr;
  }
  return parseNode(0);
}

const WF = parseYaml(WORKFLOW_TEXT);
const JOB = WF.jobs.hygiene;
const STEPS = JOB.steps;
const stepById = (id) => {
  const step = STEPS.find((s) => s.id === id);
  assert.ok(step, `step with id ${id} not found`);
  return step;
};
const stepIndex = (id) => STEPS.findIndex((s) => s.id === id);
const summaryStep = STEPS.find((s) => s.name === "Write step summary");

function tmpdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dh-wf-${prefix}-`));
}

const ISOLATED_GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
};

/**
 * Execute a step's `run:` block the way the hosted runner does (`bash -eo pipefail`).
 * @param {string} script
 * @param {{ cwd?: string, env?: Record<string, string>, pathPrefix?: string }} opts
 */
function runScript(script, { cwd = ROOT, env = {}, pathPrefix = "" } = {}) {
  const dir = tmpdir("step");
  const file = path.join(dir, "step.sh");
  fs.writeFileSync(file, script);
  const nodeBin = path.dirname(process.execPath);
  const basePath = `${nodeBin}${path.delimiter}${process.env.PATH ?? ""}`;
  return spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", file], {
    cwd,
    encoding: "utf8",
    env: {
      PATH: pathPrefix ? `${pathPrefix}${path.delimiter}${basePath}` : basePath,
      HOME: process.env.HOME ?? dir,
      ...ISOLATED_GIT_ENV,
      ...env,
    },
  });
}

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...ISOLATED_GIT_ENV } });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function commitFile(repo, file, content, message) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), content);
  git(repo, "add", "--", file);
  git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

/** Repo with base commit on refs/remotes/origin/main and a PR head commit on top. */
function makePrRepo(headFiles = { "src/app.js": "export const x = 1;\n" }) {
  const repo = tmpdir("repo");
  git(repo, "init", "-q", "-b", "work");
  const base = commitFile(repo, "README.md", "base\n", "base");
  git(repo, "update-ref", "refs/remotes/origin/main", base);
  let head = base;
  for (const [file, content] of Object.entries(headFiles)) {
    head = commitFile(repo, file, content, `change ${file}`);
  }
  return { repo, base, head };
}

function readOutputs(file) {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(
    fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
  );
}

function pinnedDigests() {
  return JOB.env.GATE_SCRIPT_DIGESTS.split("\n")
    .filter(Boolean)
    .map((line) => {
      const m = line.match(/^([0-9a-f]{64}) {2}(\S+)$/);
      assert.ok(m, `malformed digest line: ${line}`);
      return { digest: m[1], file: m[2] };
    });
}

// ---------------------------------------------------------------------------
// Interface and identity (A11Y-1.6, A11Y-3.1)
// ---------------------------------------------------------------------------

test("A11Y-1.6 / A11Y-9.5: workflow_call exposes only governance-ref, an optional string defaulting to empty", () => {
  const call = WF.on.workflow_call;
  assert.ok(call, "workflow must be triggered by workflow_call");
  assert.deepEqual(Object.keys(WF.on), ["workflow_call"]);
  assert.deepEqual(Object.keys(call.inputs), ["governance-ref"]);
  const input = call.inputs["governance-ref"];
  assert.equal(input.type, "string");
  assert.equal(input.required, false);
  assert.equal(input.default, "");
});

test("A11Y-3.1: the single reusable job id is `hygiene`, keeping caller context `diff-hygiene / hygiene`", () => {
  assert.deepEqual(Object.keys(WF.jobs), ["hygiene"]);
  assert.ok(JOB.name === undefined || JOB.name === "hygiene", "job display name must not change the context");
});

test("A11Y-1.6 / A11Y-9.5: gate scripts are checked out from job.workflow_repository at job.workflow_sha only", () => {
  const checkout = stepById("gate-checkout");
  assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
  assert.equal(checkout.with.repository, "${{ job.workflow_repository }}");
  assert.equal(checkout.with.ref, "${{ job.workflow_sha }}");
  assert.equal(checkout.with["persist-credentials"], false);
  assert.doesNotMatch(WORKFLOW_TEXT, /github\.workflow_sha|KyLamportLogic\/buildlogic-governance/);
  for (const step of STEPS) {
    if (step.with && typeof step.with.ref === "string") {
      assert.doesNotMatch(step.with.ref, /governance-ref/, `${step.name} must not check out governance-ref`);
    }
  }
});

test("A11Y-1.6: governance-ref only reaches the pin-integrity bootstrap, through env", () => {
  const uses = WORKFLOW_TEXT.match(/inputs\.governance-ref/g) ?? [];
  assert.equal(uses.length, 1);
  assert.equal(stepById("bootstrap").env.GOVERNANCE_REF, "${{ inputs.governance-ref }}");
});

test("A11Y-1.6: every gate script executed is digest-pinned and verified before any caller code or gate script runs", () => {
  const bootstrap = stepIndex("bootstrap");
  assert.ok(bootstrap > stepIndex("gate-checkout"));
  assert.ok(bootstrap < stepIndex("caller-checkout"), "bootstrap must run before the caller checkout");
  for (const id of ["dependabot", "gate"]) assert.ok(stepIndex(id) > bootstrap);
  const pinned = new Set(pinnedDigests().map((d) => d.file));
  const sparse = stepById("gate-checkout").with["sparse-checkout"].split("\n").filter(Boolean);
  assert.deepEqual(new Set(sparse), pinned, "sparse checkout and digest pins must list the same scripts");
  const referenced = new Set(
    [...WORKFLOW_TEXT.matchAll(/scripts\/accessibility\/([\w-]+\.js)|gate\("([\w-]+\.js)"\)/g)].map(
      (m) => `scripts/accessibility/${m[1] ?? m[2]}`
    )
  );
  assert.ok(referenced.size >= pinned.size);
  for (const file of referenced) assert.ok(pinned.has(file), `${file} is used but not digest-pinned`);
});

test("A11Y-1.6: pinned digests match the committed gate script bytes when present", (t) => {
  const present = pinnedDigests().filter(({ file }) => fs.existsSync(path.join(ROOT, file)));
  if (present.length === 0) {
    t.skip("gate scripts are not on this branch yet");
    return;
  }
  for (const { file, digest } of present) {
    const actual = createHash("sha256").update(fs.readFileSync(path.join(ROOT, file))).digest("hex");
    assert.equal(actual, digest, `${file} digest pin is stale`);
  }
});

test("A11Y-1.6: bootstrap fails closed on a tampered gate script without executing any script", () => {
  const gateDir = tmpdir("gate");
  for (const { file } of pinnedDigests()) {
    fs.mkdirSync(path.dirname(path.join(gateDir, file)), { recursive: true });
    fs.writeFileSync(path.join(gateDir, file), "tampered\n");
  }
  const fakeBin = tmpdir("bin");
  const marker = path.join(fakeBin, "node-invoked");
  fs.writeFileSync(path.join(fakeBin, "node"), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
  const r = runScript(stepById("bootstrap").run, {
    pathPrefix: fakeBin,
    env: {
      GATE_DIR: gateDir,
      OUT_DIR: tmpdir("out"),
      GATE_SCRIPT_DIGESTS: JOB.env.GATE_SCRIPT_DIGESTS,
      WORKFLOW_REPOSITORY: "KyPython/ai-governance",
      WORKFLOW_SHA: "a".repeat(40),
      GOVERNANCE_REF: "",
      CALLER_SHA: "b".repeat(40),
    },
  });
  assert.notEqual(r.status, 0, "digest mismatch must fail the bootstrap");
  assert.equal(fs.existsSync(marker), false, "no gate script may run before digests verify");
});

test("A11Y-1.6: bootstrap hands pin-integrity the job identity, empty governance-ref and the pinned manifest", () => {
  const gateDir = tmpdir("gate");
  const lines = [];
  const expected = {};
  for (const { file } of pinnedDigests()) {
    const bytes = `// ${file}\n`;
    fs.mkdirSync(path.dirname(path.join(gateDir, file)), { recursive: true });
    fs.writeFileSync(path.join(gateDir, file), bytes);
    const digest = createHash("sha256").update(bytes).digest("hex");
    expected[file] = digest;
    lines.push(`${digest}  ${file}`);
  }
  const fakeBin = tmpdir("bin");
  const argvLog = path.join(fakeBin, "argv.json");
  fs.writeFileSync(
    path.join(fakeBin, "node"),
    `#!${process.execPath}\nrequire("fs").writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o755 }
  );
  const outDir = tmpdir("out");
  const workflowSha = "c".repeat(40);
  const r = runScript(stepById("bootstrap").run, {
    pathPrefix: fakeBin,
    env: {
      GATE_DIR: gateDir,
      OUT_DIR: outDir,
      GATE_SCRIPT_DIGESTS: `${lines.join("\n")}\n`,
      WORKFLOW_REPOSITORY: "KyPython/ai-governance",
      WORKFLOW_SHA: workflowSha,
      GOVERNANCE_REF: "",
      CALLER_SHA: "d".repeat(40),
    },
  });
  assert.equal(r.status, 0, r.stderr);
  const argv = JSON.parse(fs.readFileSync(argvLog, "utf8"));
  assert.equal(argv[0], path.join(gateDir, "scripts/accessibility/pin-integrity.js"));
  const flag = (name) => argv[argv.indexOf(name) + 1];
  assert.equal(flag("--workflow-repository"), "KyPython/ai-governance");
  assert.equal(flag("--workflow-sha"), workflowSha);
  assert.equal(flag("--governance-ref"), "");
  assert.equal(flag("--gate-dir"), gateDir);
  assert.deepEqual(JSON.parse(fs.readFileSync(flag("--manifest-file"), "utf8")), expected);
});

// ---------------------------------------------------------------------------
// Least privilege and untrusted data (A11Y-1.9)
// ---------------------------------------------------------------------------

test("A11Y-1.9 / A11Y-9.5: workflow and job hold only contents: read", () => {
  assert.deepEqual(WF.permissions, { contents: "read" });
  assert.deepEqual(JOB.permissions, { contents: "read" });
});

test("A11Y-1.9: third-party actions are pinned to full commit SHAs and checkouts drop credentials", () => {
  const uses = STEPS.filter((s) => s.uses);
  assert.ok(uses.length > 0);
  for (const step of uses) {
    assert.match(step.uses, /^[\w.-]+\/[\w.-]+(\/[\w./-]+)?@[0-9a-f]{40}$/, step.uses);
    if (step.uses.startsWith("actions/checkout@")) assert.equal(step.with["persist-credentials"], false);
  }
});

test("A11Y-1.9: no run block splices expressions; PR body and author reach the gate through env", () => {
  for (const step of STEPS) {
    if (typeof step.run === "string") assert.doesNotMatch(step.run, /\$\{\{/, `${step.name} splices an expression`);
  }
  const gate = stepById("gate");
  assert.equal(gate.env.PR_BODY, "${{ github.event.pull_request.body }}");
  assert.equal(gate.env.PR_AUTHOR, "${{ github.event.pull_request.user.login }}");
});

// ---------------------------------------------------------------------------
// Manifest source and diff base (A11Y-9.1)
// ---------------------------------------------------------------------------

test("A11Y-9.1: no .pr-scope precedence and no HEAD~1 HEAD fallback anywhere in the workflow", () => {
  assert.doesNotMatch(WORKFLOW_TEXT, /\.pr-scope/);
  assert.doesNotMatch(WORKFLOW_TEXT, /HEAD~1/);
  assert.doesNotMatch(WORKFLOW_TEXT, /\|\|\s*true/);
});

test("A11Y-9.1: gate runs run-diff-hygiene.js against the fetched base and head; --manifest-file only via the Dependabot step", () => {
  const gate = stepById("gate");
  assert.match(gate.run, /run-diff-hygiene\.js/);
  assert.match(gate.run, /--base "\$BASE" --head "\$HEAD_SHA"/);
  assert.doesNotMatch(gate.run, /--changed/);
  assert.equal(gate.env.BASE, "${{ steps.refs.outputs.base }}");
  assert.equal(gate.env.MANIFEST_FILE, "${{ steps.dependabot.outputs.manifest-file }}");
  assert.equal(stepById("dependabot").if, "github.event.pull_request.user.login == 'dependabot[bot]'");
  const caller = stepById("caller-checkout");
  assert.equal(caller.with.ref, "${{ github.event.pull_request.head.sha }}");
  assert.equal(caller.with["fetch-depth"], 0);
});

test("A11Y-9.1: merge-base step resolves origin/<base_ref> and the head SHA", () => {
  const { repo, head } = makePrRepo();
  const out = path.join(tmpdir("out"), "gh-output");
  const r = runScript(stepById("refs").run, {
    cwd: repo,
    env: { BASE_REF: "main", HEAD_SHA: head, GITHUB_OUTPUT: out },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readOutputs(out).base, "refs/remotes/origin/main");
});

for (const [label, mutate] of [
  ["base branch was not fetched", (ctx) => ({ ...ctx, BASE_REF: "trunk" })],
  ["head commit is absent", (ctx) => ({ ...ctx, HEAD_SHA: "e".repeat(40) })],
  ["head SHA is empty", (ctx) => ({ ...ctx, HEAD_SHA: "" })],
  ["base ref is empty", (ctx) => ({ ...ctx, BASE_REF: "" })],
  ["base ref is option-like", (ctx) => ({ ...ctx, BASE_REF: "--upload-pack=x" })],
  ["head SHA is abbreviated", (ctx) => ({ ...ctx, HEAD_SHA: ctx.HEAD_SHA.slice(0, 12) })],
]) {
  test(`A11Y-9.1: merge-base step fails closed when ${label}`, () => {
    const { repo, head } = makePrRepo();
    const out = path.join(tmpdir("out"), "gh-output");
    const r = runScript(stepById("refs").run, {
      cwd: repo,
      env: { ...mutate({ BASE_REF: "main", HEAD_SHA: head }), GITHUB_OUTPUT: out },
    });
    assert.notEqual(r.status, 0);
    assert.equal(readOutputs(out).base, undefined);
  });
}

test("A11Y-9.1: merge-base step fails closed for unrelated histories instead of falling back", () => {
  const { repo } = makePrRepo();
  git(repo, "checkout", "-q", "--orphan", "unrelated");
  git(repo, "rm", "-rfq", ".");
  const orphan = commitFile(repo, "other.txt", "x\n", "orphan");
  const out = path.join(tmpdir("out"), "gh-output");
  const r = runScript(stepById("refs").run, {
    cwd: repo,
    env: { BASE_REF: "main", HEAD_SHA: orphan, GITHUB_OUTPUT: out },
  });
  assert.notEqual(r.status, 0);
  assert.equal(readOutputs(out).base, undefined);
});

// ---------------------------------------------------------------------------
// Ordered summary and annotations (A11Y-1.10)
// ---------------------------------------------------------------------------

function assertOrderedSummary(md) {
  let last = -1;
  SUMMARY_SECTIONS.forEach((title, idx) => {
    const at = md.indexOf(`## ${idx + 1}. ${title}`);
    assert.ok(at > last, `section "${title}" missing or out of order`);
    last = at;
  });
  for (const title of ["Per-URL axe and Lighthouse results", "Active exemptions", "Artifact reference"]) {
    const section = md.split(`. ${title}`)[1].split("\n## ")[0];
    assert.match(section, /Not applicable \(diff-hygiene/, `${title} must be marked inapplicable`);
  }
}

test("A11Y-1.10 / A11Y-9.5: summary step always runs and keeps the fixed order when bootstrap fails", () => {
  assert.equal(summaryStep.if, "always()");
  const summary = path.join(tmpdir("out"), "summary.md");
  const r = runScript(summaryStep.run, {
    env: { BOOTSTRAP_OUTCOME: "failure", GITHUB_STEP_SUMMARY: summary },
  });
  assert.notEqual(r.status, 0, "a failed bootstrap must fail the job");
  assert.match(r.stdout, /^::error::/m);
  const md = fs.readFileSync(summary, "utf8");
  assert.match(md, /Verdict: \*\*FAIL\*\*/);
  assertOrderedSummary(md);
});

// End-to-end runs of the gate and summary steps; these need the gate scripts on the branch.
const GATE_SCRIPTS_PRESENT = pinnedDigests().every(({ file }) => fs.existsSync(path.join(ROOT, file)));
const e2e = GATE_SCRIPTS_PRESENT ? test : test.skip;

function runRealBootstrap({ governanceRef = "", callerSha }) {
  const workflowSha = "f".repeat(40);
  return runScript(stepById("bootstrap").run, {
    env: {
      GATE_DIR: ROOT,
      OUT_DIR: tmpdir("out"),
      GATE_SCRIPT_DIGESTS: JOB.env.GATE_SCRIPT_DIGESTS,
      WORKFLOW_REPOSITORY: "KyPython/ai-governance",
      WORKFLOW_SHA: workflowSha,
      GOVERNANCE_REF: governanceRef === "WORKFLOW_SHA" ? workflowSha : governanceRef,
      CALLER_SHA: callerSha ?? "1".repeat(40),
    },
  });
}

e2e("A11Y-1.6: caller SHA differing from the workflow pin succeeds with empty governance-ref", () => {
  const r = runRealBootstrap({ callerSha: "2".repeat(40) });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(JSON.parse(r.stdout.trim().split("\n").pop()).ref, "f".repeat(40));
});

e2e("A11Y-1.6: a non-empty governance-ref conflicting with job.workflow_sha fails closed", () => {
  const r = runRealBootstrap({ governanceRef: "c9edd8f567bc8c800f4a3bb92b032ffedfc52329" });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /E_GOVERNANCE_REF_CONFLICT/);
  assert.equal(runRealBootstrap({ governanceRef: "WORKFLOW_SHA" }).status, 0);
});

function runGateAndSummary({ repo, head, body, author = "octocat", manifestFile = "" }) {
  const outDir = tmpdir("out");
  const ghOut = path.join(outDir, "gh-output");
  const gate = runScript(stepById("gate").run, {
    cwd: repo,
    env: {
      GATE_DIR: ROOT,
      OUT_DIR: outDir,
      BASE: "refs/remotes/origin/main",
      HEAD_SHA: head,
      MANIFEST_FILE: manifestFile,
      PR_BODY: body,
      PR_AUTHOR: author,
      GITHUB_OUTPUT: ghOut,
    },
  });
  const summaryFile = path.join(outDir, "summary.md");
  const summary = runScript(summaryStep.run, {
    cwd: repo,
    env: {
      GATE_DIR: ROOT,
      OUT_DIR: outDir,
      BOOTSTRAP_OUTCOME: "success",
      CALLER_CHECKOUT_OUTCOME: "success",
      REFS_OUTCOME: "success",
      DEPENDABOT_OUTCOME: manifestFile ? "success" : "skipped",
      GATE_OUTCOME: gate.status === 0 ? "success" : "failure",
      GATE_EXIT_CODE: readOutputs(ghOut)["exit-code"] ?? "",
      PR_REPOSITORY: "KyPython/example",
      PR_NUMBER: "7",
      GITHUB_STEP_SUMMARY: summaryFile,
    },
  });
  return { gate, summary, md: fs.existsSync(summaryFile) ? fs.readFileSync(summaryFile, "utf8") : "" };
}

e2e("A11Y-9.1 / A11Y-1.10: PR body `## Files touched` is the manifest; passing run renders the ordered summary", () => {
  const { repo, head } = makePrRepo({ "src/app.js": "export const x = 1;\n" });
  const body = "Summary\n\n## Files touched\n- `src/app.js`\n### Notes\n- not-a-file\n";
  const { gate, summary, md } = runGateAndSummary({ repo, head, body });
  assert.equal(gate.status, 0, gate.stdout + gate.stderr);
  assert.equal(summary.status, 0, summary.stdout + summary.stderr);
  assert.match(md, /Verdict: \*\*PASS\*\*/);
  assertOrderedSummary(md);
});

e2e("A11Y-9.1 / A11Y-1.10: out-of-manifest file blocks and the failure is summarized in order", () => {
  const { repo, head } = makePrRepo({ "src/app.js": "a\n", "src/extra.js": "b\n" });
  const { gate, summary, md } = runGateAndSummary({ repo, head, body: "## Files touched\n- src/app.js\n" });
  assert.notEqual(gate.status, 0);
  assert.notEqual(summary.status, 0);
  assert.match(md, /Verdict: \*\*FAIL\*\*/);
  assert.match(md, /src\/extra\.js/);
  assertOrderedSummary(md);
});

e2e("A11Y-1.10: diff-size advisories are re-emitted as escaped ::warning:: annotations", () => {
  const big = Array.from({ length: 450 }, (_, n) => `line ${n}`).join("\n");
  const { repo, head } = makePrRepo({ "src/big.js": `${big}\n` });
  const { gate, summary } = runGateAndSummary({ repo, head, body: "## Files touched\n- src/big.js\n" });
  assert.equal(gate.status, 0, gate.stdout + gate.stderr);
  assert.equal(summary.status, 0, summary.stdout + summary.stderr);
  assert.match(summary.stdout, /^::warning::\[diff-hygiene\]\[advisory\].*src\/big\.js/m);
});

e2e("A11Y-9.1: Dependabot dependency-only PR without a body manifest uses the synthesized --manifest-file", () => {
  const repo = tmpdir("repo");
  git(repo, "init", "-q", "-b", "work");
  const base = commitFile(repo, "package.json", `${JSON.stringify({ dependencies: { left: "1.0.0" } })}\n`, "base");
  git(repo, "update-ref", "refs/remotes/origin/main", base);
  const head = commitFile(repo, "package.json", `${JSON.stringify({ dependencies: { left: "1.0.1" } })}\n`, "bump");
  const outDir = tmpdir("out");
  const ghOut = path.join(outDir, "gh-output");
  const synth = runScript(stepById("dependabot").run, {
    cwd: repo,
    env: {
      GATE_DIR: ROOT,
      OUT_DIR: outDir,
      BASE: "refs/remotes/origin/main",
      HEAD_SHA: head,
      PR_BODY: "Bumps left from 1.0.0 to 1.0.1.",
      GITHUB_OUTPUT: ghOut,
    },
  });
  assert.equal(synth.status, 0, synth.stdout + synth.stderr);
  const manifestFile = readOutputs(ghOut)["manifest-file"];
  assert.ok(manifestFile, "manifest-file output must be set");
  const { gate } = runGateAndSummary({
    repo,
    head,
    body: "Bumps left from 1.0.0 to 1.0.1.",
    author: "dependabot[bot]",
    manifestFile,
  });
  assert.equal(gate.status, 0, gate.stdout + gate.stderr);
});
