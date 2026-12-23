// Workflow-caller integration test for .github/workflows/accessibility.reusable.yml (Task 30).
// Criteria: A11Y-1.1 (workflow_call interface consumed by thin pull_request callers),
// A11Y-1.6 (scripts loaded from job.workflow_repository @ job.workflow_sha, empty governance-ref
// default, digest bootstrap before any gate script), A11Y-3.1 (final if: always() `level-a`
// aggregator preserving `level-a / level-a` on skipped ui:false and failed undeclared runs).
// Supporting Task 29 checks: A11Y-1.7 (browser/driver pins from browser-pins.json, install
// scripts disabled), A11Y-1.9 (contents: read), A11Y-10.2 (always-attempted upload).
//
// The YAML subset parser and job-condition model below avoid new npm dependencies. Behavioral
// tests execute the workflow's own `run:` scripts under bash against stand-in fixtures; the
// level-a aggregator test runs the real evaluator.js when it can be staged and skips otherwise.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = new URL("../../", import.meta.url);
const WORKFLOW_REL = ".github/workflows/accessibility.reusable.yml";
const WORKFLOW_TEXT = fs.readFileSync(new URL(WORKFLOW_REL, ROOT), "utf8");

// ---------------------------------------------------------------------------
// Minimal YAML subset parser: block mappings/sequences, plain/quoted scalars,
// flow sequences of scalars, block scalars (| |- |+ > >-) and comments.
// ---------------------------------------------------------------------------

function parseYaml(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;

  const indentOf = (line) => line.match(/^ */)[0].length;
  const isSkippable = (line) => /^\s*(#.*)?$/.test(line);
  const isSeqItem = (t) => t === "-" || t.startsWith("- ");
  const KEY_RE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s#'"\-[{][^:#]*?|-[^\s:#][^:#]*?)\s*:(?:\s+(.*))?$/;

  function peek() {
    while (i < lines.length && isSkippable(lines[i])) i += 1;
    return i < lines.length ? lines[i] : null;
  }

  function stripComment(value) {
    let quote = null;
    for (let k = 0; k < value.length; k += 1) {
      const ch = value[k];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        if (k === 0 || /\s/.test(value[k - 1])) quote = ch;
      } else if (ch === "#" && (k === 0 || /\s/.test(value[k - 1]))) {
        return value.slice(0, k).trimEnd();
      }
    }
    return value.trimEnd();
  }

  function parseScalar(raw) {
    const v = stripComment(raw).trim();
    if (v.startsWith('"')) return JSON.parse(v);
    if (v.startsWith("'")) return v.slice(1, -1).replace(/''/g, "'");
    if (v.startsWith("[")) {
      const inner = v.slice(1, -1).trim();
      return inner === "" ? [] : inner.split(",").map((part) => parseScalar(part));
    }
    if (v === "" || v === "~" || v === "null") return null;
    if (v === "true") return true;
    if (v === "false") return false;
    if (/^-?\d+$/.test(v)) return Number(v);
    return v;
  }

  function parseKey(raw) {
    if (raw.startsWith('"')) return JSON.parse(raw);
    if (raw.startsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
    return raw;
  }

  function parseBlockScalar(header, parentIndent) {
    const style = header[0];
    const chomp = header.includes("-") ? "strip" : header.includes("+") ? "keep" : "clip";
    const body = [];
    let contentIndent = null;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === "") {
        body.push("");
        i += 1;
        continue;
      }
      const ind = indentOf(line);
      if (ind <= parentIndent) break;
      if (contentIndent === null) contentIndent = ind;
      if (ind < contentIndent) break;
      body.push(line.slice(contentIndent));
      i += 1;
    }
    let trailing = 0;
    while (body.length > 0 && body[body.length - 1] === "") {
      body.pop();
      trailing += 1;
    }
    let textValue;
    if (style === "|") {
      textValue = body.join("\n");
    } else {
      textValue = body.reduce((acc, line, idx) => {
        if (idx === 0) return line;
        if (line === "") return `${acc}\n`;
        return acc.endsWith("\n") ? acc + line : `${acc} ${line}`;
      }, "");
    }
    if (body.length === 0) return "";
    if (chomp === "strip") return textValue;
    if (chomp === "keep") return `${textValue}\n${"\n".repeat(trailing)}`;
    return `${textValue}\n`;
  }

  function parseValue(rest, ownerIndent) {
    const value = stripComment(rest ?? "").trim();
    if (value === "") {
      const next = peek();
      if (next === null) return null;
      const ind = indentOf(next);
      if (ind > ownerIndent || (ind === ownerIndent && isSeqItem(next.slice(ind)))) {
        return parseNode(ind);
      }
      return null;
    }
    if (/^[|>][-+]?$/.test(value)) return parseBlockScalar(value, ownerIndent);
    return parseScalar(value);
  }

  function parseMap(indent) {
    const obj = {};
    for (;;) {
      const line = peek();
      if (line === null) break;
      const ind = indentOf(line);
      if (ind < indent) break;
      if (ind > indent) throw new Error(`YAML: unexpected indentation at line ${i + 1}`);
      const t = line.slice(ind);
      if (isSeqItem(t)) break;
      const m = t.match(KEY_RE);
      if (!m) throw new Error(`YAML: expected mapping entry at line ${i + 1}: ${t}`);
      const key = parseKey(m[1].trim());
      if (Object.hasOwn(obj, key)) throw new Error(`YAML: duplicate key '${key}' at line ${i + 1}`);
      i += 1;
      obj[key] = parseValue(m[2], indent);
    }
    return obj;
  }

  function parseSeq(indent) {
    const arr = [];
    for (;;) {
      const line = peek();
      if (line === null) break;
      const ind = indentOf(line);
      if (ind !== indent) break;
      const t = line.slice(ind);
      if (!isSeqItem(t)) break;
      const rest = t === "-" ? "" : t.slice(2);
      const restTrimmed = rest.replace(/^ +/, "");
      const childIndent = ind + 2 + (rest.length - restTrimmed.length);
      if (restTrimmed === "") {
        i += 1;
        arr.push(parseNode(ind + 1));
      } else if (KEY_RE.test(restTrimmed)) {
        lines[i] = " ".repeat(childIndent) + restTrimmed;
        arr.push(parseMap(childIndent));
      } else {
        i += 1;
        arr.push(parseValue(restTrimmed, ind));
      }
    }
    return arr;
  }

  function parseNode(minIndent) {
    const line = peek();
    if (line === null) return null;
    const ind = indentOf(line);
    if (ind < minIndent) return null;
    return isSeqItem(line.slice(ind)) ? parseSeq(ind) : parseMap(ind);
  }

  const doc = parseNode(0);
  if (peek() !== null) throw new Error(`YAML: unparsed content at line ${i + 1}`);
  return doc;
}

// ---------------------------------------------------------------------------
// Model of GitHub Actions job-level `if:` evaluation (subset used by the workflow).
// ---------------------------------------------------------------------------

const STATUS_FUNCTIONS = /\b(always|success|failure|cancelled)\s*\(/;

function tokenizeExpression(src) {
  const tokens = [];
  const re = /\s*(?:(&&|\|\||==|!=|!|\(|\))|'((?:[^']|'')*)'|([A-Za-z_][A-Za-z0-9_.-]*))/y;
  let pos = 0;
  while (pos < src.length) {
    if (/^\s*$/.test(src.slice(pos))) break;
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) throw new Error(`Unsupported expression syntax near '${src.slice(pos)}'`);
    if (m[1]) tokens.push({ type: "op", value: m[1] });
    else if (m[2] !== undefined) tokens.push({ type: "str", value: m[2].replace(/''/g, "'") });
    else tokens.push({ type: "ident", value: m[3] });
    pos = re.lastIndex;
  }
  return tokens;
}

function evaluateExpression(src, ctx) {
  const tokens = tokenizeExpression(src);
  let p = 0;
  const peekTok = () => tokens[p];
  const take = (value) => {
    const tok = tokens[p];
    if (!tok || (value !== undefined && tok.value !== value)) {
      throw new Error(`Expected '${value}' in expression '${src}'`);
    }
    p += 1;
    return tok;
  };
  const truthy = (v) => v !== "" && v !== null && v !== undefined && v !== false && v !== 0;
  const loose = (v) => (typeof v === "string" ? v.toLowerCase() : v ?? "");

  function primary() {
    const tok = take();
    if (tok.type === "str") return tok.value;
    if (tok.type === "op" && tok.value === "(") {
      const v = orExpr();
      take(")");
      return v;
    }
    if (tok.type === "op" && tok.value === "!") return !truthy(primary());
    if (tok.type === "ident") {
      if (peekTok()?.value === "(") {
        take("(");
        take(")");
        const fn = ctx.functions[tok.value];
        if (!fn) throw new Error(`Unsupported function ${tok.value}()`);
        return fn();
      }
      if (tok.value === "true") return true;
      if (tok.value === "false") return false;
      let cur = ctx.data;
      for (const part of tok.value.split(".")) {
        cur = cur !== null && cur !== undefined && Object.hasOwn(cur, part) ? cur[part] : undefined;
      }
      return cur ?? "";
    }
    throw new Error(`Unexpected token in expression '${src}'`);
  }
  function equality() {
    let left = primary();
    while (peekTok()?.value === "==" || peekTok()?.value === "!=") {
      const op = take().value;
      const right = primary();
      const eq = loose(left) === loose(right);
      left = op === "==" ? eq : !eq;
    }
    return left;
  }
  function andExpr() {
    let left = equality();
    while (peekTok()?.value === "&&") {
      take();
      const right = equality();
      left = truthy(left) ? right : left;
    }
    return left;
  }
  function orExpr() {
    let left = andExpr();
    while (peekTok()?.value === "||") {
      take();
      const right = andExpr();
      left = truthy(left) ? left : right;
    }
    return left;
  }
  const value = orExpr();
  if (p !== tokens.length) throw new Error(`Trailing tokens in expression '${src}'`);
  return truthy(value);
}

function unwrapExpression(value) {
  const s = String(value ?? "").trim();
  const m = s.match(/^\$\{\{([\s\S]*)\}\}$/);
  return m ? m[1].trim() : s;
}

/**
 * Simulate which jobs run for one caller invocation. `scenario[jobId]` supplies the result
 * and outputs a job produces if it runs; jobs whose condition is false are `skipped`.
 */
function simulateRun(workflow, scenario) {
  const needs = {};
  const ran = {};
  for (const [jobId, job] of Object.entries(workflow.jobs)) {
    const jobNeeds = [].concat(job.needs ?? []);
    const needsCtx = Object.fromEntries(jobNeeds.map((n) => [n, needs[n]]));
    const functions = {
      always: () => true,
      success: () => jobNeeds.every((n) => needs[n].result === "success"),
      failure: () => jobNeeds.some((n) => needs[n].result === "failure"),
      cancelled: () => false,
    };
    const rawIf = job.if === undefined ? "" : unwrapExpression(job.if);
    const condition = rawIf === "" ? "success()" : STATUS_FUNCTIONS.test(rawIf) ? rawIf : `success() && (${rawIf})`;
    const runs = evaluateExpression(condition, { data: { needs: needsCtx }, functions });
    ran[jobId] = runs;
    const produced = scenario[jobId] ?? { result: "success", outputs: {} };
    needs[jobId] = runs
      ? { result: produced.result, outputs: { ...produced.outputs } }
      : { result: "skipped", outputs: {} };
  }
  return { ran, needs };
}

function resolveTemplate(value, context) {
  return String(value).replace(/\$\{\{([\s\S]*?)\}\}/g, (_, expr) => {
    let cur = context;
    for (const part of expr.trim().split(".")) {
      cur = cur !== null && cur !== undefined && Object.hasOwn(cur, part) ? cur[part] : undefined;
    }
    return cur === undefined || cur === null ? "" : String(cur);
  });
}

// ---------------------------------------------------------------------------
// Shared fixtures and helpers.
// ---------------------------------------------------------------------------

const WORKFLOW = parseYaml(WORKFLOW_TEXT);
const JOB_IDS = Object.keys(WORKFLOW.jobs);
const GATE_SCRIPT_INVOCATION_RE = /\$\{?GATE_DIR\}?\/scripts\/accessibility\/([\w.-]+\.js)(?![\w.-])/g;
const CHECK_CONTEXT = "level-a / level-a";

const THIN_CALLER_YAML = `
name: Accessibility
on:
  pull_request:
    types: [opened, synchronize, reopened, edited]
    branches: [main]
permissions:
  contents: read
jobs:
  level-a:
    permissions:
      contents: read
    uses: KyPython/ai-governance/.github/workflows/accessibility.reusable.yml@${"a".repeat(40)} # pinned central SHA
`;

function stepsOf(jobId) {
  return WORKFLOW.jobs[jobId].steps ?? [];
}

function gateInvocations(step) {
  return typeof step.run === "string" ? [...step.run.matchAll(GATE_SCRIPT_INVOCATION_RE)].map((m) => m[1]) : [];
}

function checkContextsFor(callerJobId) {
  return JOB_IDS.map((id) => `${callerJobId} / ${WORKFLOW.jobs[id].name ?? id}`);
}

function pinnedDigests() {
  const entries = String(WORKFLOW.env?.GATE_SCRIPT_SHA256 ?? "")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const m = line.match(/^([0-9a-f]{64}) {2}(\S+)$/);
      assert.ok(m, `GATE_SCRIPT_SHA256 line is not '<sha256>  <path>': ${line}`);
      return [m[2], m[1]];
    });
  return new Map(entries);
}

function scenarioLevelAInputs(scenario) {
  const { ran, needs } = simulateRun(WORKFLOW, scenario);
  const aggregate = stepsOf("level-a").find((s) => typeof s.run === "string" && s.run.includes("--stage-gate"));
  assert.ok(aggregate, "level-a has no evaluator.js --stage-gate step");
  const env = Object.fromEntries(
    Object.entries(aggregate.env ?? {}).map(([k, v]) => [k, resolveTemplate(v, { needs })]),
  );
  return { ran, env };
}

// ---------------------------------------------------------------------------
// Executing workflow `run:` blocks locally. Steps get event data only through `env:`, so a
// step's script runs unchanged under bash with its resolved env plus runner-provided variables.
// ---------------------------------------------------------------------------

const MISSING_TOOLS = ["bash", "git", "jq", "sha256sum", "openssl"].filter(
  (tool) => spawnSync("sh", ["-c", `command -v ${tool}`], { stdio: "ignore" }).status !== 0,
);
const SHELL_SKIP = MISSING_TOOLS.length > 0 ? `requires ${MISSING_TOOLS.join(", ")} on PATH` : false;
/** Stubs that make `sha256sum` GNU coreutils (as on GitHub-hosted Ubuntu), or null if unavailable. */
function gnuSha256sumStubs() {
  if (/GNU coreutils/.test(spawnSync("sha256sum", ["--version"], { encoding: "utf8" }).stdout ?? "")) return {};
  const gnu = spawnSync("sh", ["-c", "command -v gsha256sum"], { encoding: "utf8" });
  return gnu.status === 0 ? { sha256sum: `exec "${gnu.stdout.trim()}" "$@"` } : null;
}

const WORKFLOW_REPOSITORY = "KyPython/ai-governance";
const WORKFLOW_SHA = "a".repeat(40);
const HEAD_SHA = "b".repeat(40);

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `a11y-${prefix}-`)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function findStep(jobId, predicate, description) {
  const step = stepsOf(jobId).find((s) => typeof s.run === "string" && predicate(s));
  assert.ok(step, `${jobId}: no ${description} step`);
  return step;
}

const isDigestBootstrap = (s) => s.run.includes("GATE_SCRIPT_SHA256") && s.run.includes("sha256sum");
const isPinIntegrity = (s) => gateInvocations(s).includes("pin-integrity.js");
const isStageGate = (s) => s.run.includes("--stage-gate");

/** Resolve a step's `env:` templates against a GitHub expression context. */
function stepEnv(step, context) {
  return Object.fromEntries(Object.entries(step.env ?? {}).map(([k, v]) => [k, resolveTemplate(v, context)]));
}

/**
 * Run a step's `run:` script the way the runner does (bash -e) with workflow env, the step's
 * resolved env and `extraEnv`. `stubs` maps command names to bash bodies placed first on PATH.
 */
function runStep(t, step, extraEnv, { stubs = {} } = {}) {
  assert.doesNotMatch(step.run, /\$\{\{/, "run: scripts must take expressions through env:");
  const stubDir = tempDir(t, "stubs");
  for (const [name, body] of Object.entries(stubs)) {
    fs.writeFileSync(path.join(stubDir, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  }
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(GITHUB_|RUNNER_|npm_config_|NPM_CONFIG_|NODE_TEST)/.test(k)),
  );
  const env = {
    ...inherited,
    ...Object.fromEntries(Object.entries(WORKFLOW.env ?? {}).map(([k, v]) => [k, String(v)])),
    ...extraEnv,
    PATH: `${stubDir}${path.delimiter}${process.env.PATH}`,
  };
  return spawnSync("bash", ["--noprofile", "--norc", "-e", "-c", step.run], { env, encoding: "utf8" });
}

function stubArgv(file) {
  const raw = fs.readFileSync(file, "utf8");
  return raw === "" ? [] : raw.slice(0, -1).split("\0");
}

function flagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  assert.ok(idx >= 0 && idx + 1 < argv.length, `missing ${flag} in ${JSON.stringify(argv)}`);
  return argv[idx + 1];
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=a11y-test", "-c", "user.email=a11y-test@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();
}

/**
 * Lay out a fake gate checkout at $GITHUB_WORKSPACE/.a11y-gate holding every pinned path with
 * stand-in bytes, committed so `git rev-parse HEAD` works. Returns the env the bootstrap expects
 * plus a GATE_SCRIPT_SHA256 manifest matching the stand-in bytes.
 */
function fakeGateCheckout(t) {
  const root = tempDir(t, "bootstrap");
  const workspace = path.join(root, "workspace");
  const runnerTemp = path.join(root, "runner");
  const gate = path.join(workspace, ".a11y-gate");
  fs.mkdirSync(runnerTemp, { recursive: true });
  const manifest = [];
  for (const rel of pinnedDigests().keys()) {
    const bytes = `stand-in for ${rel}\n`;
    fs.mkdirSync(path.dirname(path.join(gate, rel)), { recursive: true });
    fs.writeFileSync(path.join(gate, rel), bytes);
    manifest.push(`${sha256(bytes)}  ${rel}`);
  }
  git(gate, "init", "-q");
  git(gate, "add", "-A");
  git(gate, "commit", "-q", "-m", "gate");
  const githubEnv = path.join(runnerTemp, "github-env");
  fs.writeFileSync(githubEnv, "");
  return {
    gate,
    runnerTemp,
    githubEnv,
    env: {
      GITHUB_WORKSPACE: workspace,
      RUNNER_TEMP: runnerTemp,
      GITHUB_ENV: githubEnv,
      GATE_SCRIPT_SHA256: `${manifest.join("\n")}\n`,
      WORKFLOW_SHA: git(gate, "rev-parse", "HEAD"),
    },
  };
}

const EVALUATOR_FILES = ["evaluator.js", "classify.js", "evidence.js", "summary.js", "url-validate.js", "waivers.js"];
const EVALUATOR_REFS = ["feat/a11y-stack-12-evaluator", "origin/feat/a11y-stack-12-evaluator"];

/**
 * Stage evaluator.js and its imports into a temp gate dir, from this checkout once they are
 * merged, else from the evaluator branch if this clone has it. Returns null with a reason when
 * neither is available.
 */
function stageEvaluator(t) {
  const gateDir = tempDir(t, "gate");
  const dest = path.join(gateDir, "scripts/accessibility");
  fs.mkdirSync(dest, { recursive: true });
  const local = EVALUATOR_FILES.every((f) => fs.existsSync(new URL(`scripts/accessibility/${f}`, ROOT)));
  if (local) {
    for (const f of EVALUATOR_FILES) fs.copyFileSync(new URL(`scripts/accessibility/${f}`, ROOT), path.join(dest, f));
    return { gateDir, source: "this checkout" };
  }
  for (const ref of EVALUATOR_REFS) {
    try {
      for (const f of EVALUATOR_FILES) {
        const bytes = execFileSync("git", ["show", `${ref}:scripts/accessibility/${f}`], {
          cwd: fileURLToPath(ROOT),
          stdio: ["ignore", "pipe", "ignore"],
        });
        fs.writeFileSync(path.join(dest, f), bytes);
      }
      return { gateDir, source: ref };
    } catch {
      // Try the next ref.
    }
  }
  return null;
}

const EVALUATOR_SKIP_REASON =
  "evaluator.js is not merged into this checkout and no feat/a11y-stack-12-evaluator ref is available";

// ---------------------------------------------------------------------------
// A11Y-1.1 — workflow_call interface consumed by thin pull_request callers.
// ---------------------------------------------------------------------------

test("YAML subset parser handles the constructs the workflow relies on", () => {
  const doc = parseYaml(
    [
      "a: 1 # comment",
      "b: 'it''s'",
      'c: ""',
      "d: [x, 'y z']",
      "e:",
      "  - k: v",
      "    n: true",
      "  - plain # trailing",
      "f: |",
      "  line1",
      "    # kept",
      "",
      "  line3",
      "g: >-",
      "  folded",
      "  text",
    ].join("\n"),
  );
  assert.deepEqual(doc, {
    a: 1,
    b: "it's",
    c: "",
    d: ["x", "y z"],
    e: [{ k: "v", n: true }, "plain"],
    f: "line1\n  # kept\n\nline3\n",
    g: "folded text",
  });
});

test("A11Y-1.1 exposes only a workflow_call trigger with a single optional governance-ref input", () => {
  assert.deepEqual(Object.keys(WORKFLOW.on), ["workflow_call"]);
  const call = WORKFLOW.on.workflow_call;
  assert.deepEqual(Object.keys(call.inputs), ["governance-ref"]);
  assert.equal(call.secrets, undefined, "callers must not be required to pass secrets");
  const input = call.inputs["governance-ref"];
  assert.equal(input.type, "string");
  assert.equal(input.required, false);
});

test('A11Y-1.6 a caller that omits governance-ref reaches pin-integrity with --governance-ref ""', { skip: SHELL_SKIP }, (t) => {
  const declared = WORKFLOW.on.workflow_call.inputs;
  assert.ok(Object.hasOwn(declared["governance-ref"], "default"), "governance-ref must declare an explicit default");

  const passed = parseYaml(THIN_CALLER_YAML).jobs["level-a"].with ?? {};
  const inputs = Object.fromEntries(
    Object.entries(declared).map(([key, spec]) => [key, Object.hasOwn(passed, key) ? passed[key] : spec.default]),
  );
  const context = {
    inputs,
    job: { workflow_repository: WORKFLOW_REPOSITORY, workflow_sha: WORKFLOW_SHA },
    github: { event: { pull_request: { head: { sha: HEAD_SHA } } } },
  };
  for (const id of JOB_IDS) {
    const step = findStep(id, isPinIntegrity, "pin-integrity");
    const argvFile = path.join(tempDir(t, "argv"), "node.argv");
    const res = runStep(
      t,
      step,
      { ...stepEnv(step, context), GATE_DIR: "/gate", RUNNER_TEMP: "/runner", STUB_ARGV: argvFile },
      { stubs: { node: `printf '%s\\0' "$@" > "$STUB_ARGV"` } },
    );
    assert.equal(res.status, 0, `${id}: ${res.stderr}`);
    const argv = stubArgv(argvFile);
    assert.equal(argv[0], "/gate/scripts/accessibility/pin-integrity.js");
    assert.equal(flagValue(argv, "--governance-ref"), "", `${id}: omitted governance-ref must reach pin-integrity as ""`);
    assert.equal(flagValue(argv, "--workflow-repository"), WORKFLOW_REPOSITORY);
    assert.equal(flagValue(argv, "--workflow-sha"), WORKFLOW_SHA);
    assert.equal(flagValue(argv, "--caller-sha"), HEAD_SHA);
    assert.equal(flagValue(argv, "--gate-dir"), "/gate");
    assert.equal(flagValue(argv, "--manifest-file"), "/runner/gate-manifest.json");
  }
});

test("A11Y-1.1 a thin pull_request caller that omits governance-ref satisfies the interface", () => {
  const caller = parseYaml(THIN_CALLER_YAML);
  assert.deepEqual(caller.on.pull_request.types, ["opened", "synchronize", "reopened", "edited"]);
  assert.deepEqual(caller.on.pull_request.branches, ["main"]);

  const job = caller.jobs["level-a"];
  const m = job.uses.match(/^KyPython\/ai-governance\/(\.github\/workflows\/[\w.-]+\.yml)@([0-9a-f]{40})$/);
  assert.ok(m, `caller must pin the reusable workflow to a full SHA: ${job.uses}`);
  assert.equal(m[1], WORKFLOW_REL);

  const declared = WORKFLOW.on.workflow_call.inputs;
  const passed = job.with ?? {};
  for (const key of Object.keys(passed)) {
    assert.ok(Object.hasOwn(declared, key), `caller passes undeclared input '${key}'`);
  }
  for (const [key, spec] of Object.entries(declared)) {
    if (spec.required) assert.ok(Object.hasOwn(passed, key), `caller omits required input '${key}'`);
  }

  // A called workflow's jobs cannot exceed the caller job's grant.
  for (const id of JOB_IDS) {
    for (const [scope, level] of Object.entries(WORKFLOW.jobs[id].permissions ?? {})) {
      assert.equal(job.permissions[scope], level, `caller grant does not cover ${id} ${scope}: ${level}`);
    }
  }

  assert.ok(checkContextsFor("level-a").includes(CHECK_CONTEXT));
});

// ---------------------------------------------------------------------------
// A11Y-1.6 — trusted revision is job.workflow_repository @ job.workflow_sha.
// ---------------------------------------------------------------------------

test("A11Y-1.6 every job checks out gate scripts from job.workflow_repository at job.workflow_sha", () => {
  for (const id of JOB_IDS) {
    const gateCheckouts = stepsOf(id).filter(
      (s) => String(s.uses ?? "").startsWith("actions/checkout@") && s.with?.repository !== undefined,
    );
    assert.equal(gateCheckouts.length, 1, `${id}: expected exactly one gate checkout`);
    const { with: w } = gateCheckouts[0];
    assert.equal(w.repository, "${{ job.workflow_repository }}", `${id}: gate repository`);
    assert.equal(w.ref, "${{ job.workflow_sha }}", `${id}: gate ref`);
    assert.equal(w["persist-credentials"], false, `${id}: gate checkout must not persist credentials`);
  }
});

test("A11Y-1.6 the caller's github.sha is never used to select the gate revision", () => {
  assert.doesNotMatch(WORKFLOW_TEXT, /github\.sha\b/);
  assert.doesNotMatch(WORKFLOW_TEXT, /github\.workflow_sha\b/);
  assert.doesNotMatch(WORKFLOW_TEXT, /\bGITHUB_SHA\b/);
  assert.doesNotMatch(WORKFLOW_TEXT, /\bGITHUB_WORKFLOW_SHA\b/);
  for (const id of JOB_IDS) {
    for (const step of stepsOf(id)) {
      assert.notEqual(step.with?.ref, "${{ inputs.governance-ref }}", `${id}: governance-ref must not select a checkout`);
    }
  }
});

test("A11Y-1.6 every job verifies gate script digests and then pin-integrity before any other gate script", () => {
  for (const id of JOB_IDS) {
    const steps = stepsOf(id);
    const verifyIdx = steps.findIndex(
      (s) => typeof s.run === "string" && s.run.includes("GATE_SCRIPT_SHA256") && s.run.includes("sha256sum"),
    );
    const firstScriptIdx = steps.findIndex((s) => gateInvocations(s).length > 0);
    assert.ok(verifyIdx >= 0, `${id}: no digest bootstrap step`);
    assert.ok(firstScriptIdx > verifyIdx, `${id}: a gate script runs before the digest bootstrap`);
    assert.equal(gateInvocations(steps[verifyIdx]).length, 0, `${id}: bootstrap must not invoke gate scripts`);

    const pinStep = steps[firstScriptIdx];
    assert.deepEqual(gateInvocations(pinStep), ["pin-integrity.js"], `${id}: first gate script must be pin-integrity.js`);
    assert.match(pinStep.run, /--workflow-repository "\$WORKFLOW_REPOSITORY"/);
    assert.match(pinStep.run, /--workflow-sha "\$WORKFLOW_SHA"/);
    assert.match(pinStep.run, /--governance-ref "\$REQUESTED_GOVERNANCE_REF"/);
    assert.match(pinStep.run, /--gate-dir "\$GATE_DIR"/);
    assert.match(pinStep.run, /--manifest-file /);
    assert.equal(pinStep.env.WORKFLOW_REPOSITORY, "${{ job.workflow_repository }}");
    assert.equal(pinStep.env.WORKFLOW_SHA, "${{ job.workflow_sha }}");
    assert.equal(pinStep.env.REQUESTED_GOVERNANCE_REF, "${{ inputs.governance-ref }}");
    assert.equal(steps[verifyIdx].env.WORKFLOW_SHA, "${{ job.workflow_sha }}");
  }
});

test("A11Y-1.6 pinned digests cover every invoked gate script and match bytes present in this checkout", async (t) => {
  const digests = pinnedDigests();
  for (const required of [
    "pin-integrity.js",
    "classify.js",
    "capture.js",
    "evidence.js",
    "url-validate.js",
    "evaluator.js",
    "summary.js",
    "waivers.js",
    "package.json",
    "package-lock.json",
    ".npmrc",
    "browser-pins.json",
  ]) {
    assert.ok(digests.has(`scripts/accessibility/${required}`), `missing digest pin for ${required}`);
  }
  for (const id of JOB_IDS) {
    for (const step of stepsOf(id)) {
      for (const script of gateInvocations(step)) {
        assert.ok(digests.has(`scripts/accessibility/${script}`), `${id} invokes unpinned ${script}`);
      }
    }
  }
  // Scripts land through sibling Task PRs; once a pinned file is on this branch its bytes must match.
  for (const [rel, expected] of digests) {
    await t.test(`pinned bytes: ${rel}`, (st) => {
      const url = new URL(rel, ROOT);
      if (!fs.existsSync(url)) {
        st.skip(`${rel} is not in this checkout yet (lands via a sibling Task PR); digest not compared`);
        return;
      }
      assert.equal(sha256(fs.readFileSync(url)), expected, `pinned digest for ${rel} does not match the committed file`);
    });
  }
});

test("A11Y-1.6 digest bootstrap accepts a matching gate checkout and exports GATE_DIR and the manifest", { skip: SHELL_SKIP }, (t) => {
  for (const id of JOB_IDS) {
    const fixture = fakeGateCheckout(t);
    const res = runStep(t, findStep(id, isDigestBootstrap, "digest bootstrap"), fixture.env);
    assert.equal(res.status, 0, `${id}: ${res.stdout}${res.stderr}`);
    const gateDir = path.join(fixture.runnerTemp, "gate");
    assert.ok(fs.existsSync(path.join(gateDir, "scripts/accessibility/evaluator.js")), `${id}: gate not moved into RUNNER_TEMP`);
    assert.ok(!fs.existsSync(fixture.gate), `${id}: gate checkout left in the workspace`);
    assert.match(fs.readFileSync(fixture.githubEnv, "utf8"), new RegExp(`^GATE_DIR=${gateDir}$`, "m"));
    const manifest = JSON.parse(fs.readFileSync(path.join(fixture.runnerTemp, "gate-manifest.json"), "utf8"));
    const expected = Object.fromEntries(
      fixture.env.GATE_SCRIPT_SHA256.trim().split("\n").map((line) => line.split("  ").reverse()),
    );
    assert.deepEqual(manifest, expected, `${id}: manifest handed to pin-integrity`);
  }
});

test("A11Y-1.6 digest bootstrap fails closed on tampered, symlinked, missing or off-revision gate files", { skip: SHELL_SKIP }, (t) => {
  const target = "scripts/accessibility/evaluator.js";
  const cases = {
    "tampered file": (f) => fs.appendFileSync(path.join(f.gate, target), "// injected\n"),
    "symlink with matching bytes": (f) => {
      const outside = path.join(f.runnerTemp, "outside.js");
      fs.copyFileSync(path.join(f.gate, target), outside);
      fs.rmSync(path.join(f.gate, target));
      fs.symlinkSync(outside, path.join(f.gate, target));
    },
    "missing file": (f) => fs.rmSync(path.join(f.gate, target)),
    "directory in place of file": (f) => {
      fs.rmSync(path.join(f.gate, target));
      fs.mkdirSync(path.join(f.gate, target));
    },
    "checkout not at job.workflow_sha": (f) => {
      f.env.WORKFLOW_SHA = "c".repeat(40);
    },
  };
  for (const id of JOB_IDS) {
    const step = findStep(id, isDigestBootstrap, "digest bootstrap");
    for (const [label, mutate] of Object.entries(cases)) {
      const fixture = fakeGateCheckout(t);
      mutate(fixture);
      const res = runStep(t, step, fixture.env);
      assert.notEqual(res.status, 0, `${id}: ${label} must fail the bootstrap`);
      assert.match(res.stdout, /^::error::/m, `${id}: ${label} must report an error annotation`);
      assert.doesNotMatch(fs.readFileSync(fixture.githubEnv, "utf8"), /GATE_DIR=/, `${id}: ${label} must not export GATE_DIR`);
    }
  }
});

test("A11Y-1.7 Chrome for Testing pins come only from the digest-verified browser-pins.json", { skip: SHELL_SKIP }, (t) => {
  const digests = pinnedDigests();
  const pinnedValues = new Set(digests.values());
  for (const hex of WORKFLOW_TEXT.match(/\b[0-9a-f]{64}\b/g) ?? []) {
    assert.ok(pinnedValues.has(hex), `64-hex value ${hex} duplicates a pin outside GATE_SCRIPT_SHA256`);
  }
  assert.deepEqual(Object.keys(WORKFLOW.env ?? {}), ["GATE_SCRIPT_SHA256"]);

  // Execute the install step with a stand-in pins file, zips and node_modules.
  const sha256sumStubs = gnuSha256sumStubs();
  if (!sha256sumStubs) {
    t.skip("executing the install step requires GNU sha256sum (--check --strict), as on GitHub-hosted runners");
    return;
  }
  const step = findStep("capture", (s) => s.run.includes("browser-pins.json"), "browser install");
  const setup = (mutatePins = (p) => p) => {
    const root = tempDir(t, "browsers");
    const gateDir = path.join(root, "gate");
    const mod = path.join(gateDir, "scripts/accessibility");
    const zips = path.join(root, "zips");
    fs.mkdirSync(zips, { recursive: true });
    const versions = { "@axe-core/cli": "4.11.1", "axe-core": "4.11.0", "@lhci/cli": "0.15.1" };
    for (const [pkg, version] of Object.entries(versions)) {
      fs.mkdirSync(path.join(mod, "node_modules", pkg), { recursive: true });
      fs.writeFileSync(path.join(mod, "node_modules", pkg, "package.json"), JSON.stringify({ version }));
    }
    const version = "1.2.3.4";
    const pins = { schema: 1, platform: "linux64", version };
    for (const name of ["chrome", "chromedriver"]) {
      const zip = path.join(zips, `${name}-linux64.zip`);
      fs.writeFileSync(zip, `zip bytes for ${name}`);
      pins[name] = {
        url: `https://storage.googleapis.com/chrome-for-testing-public/${version}/linux64/${name}-linux64.zip`,
        zip_sha256: sha256(fs.readFileSync(zip)),
        binary_path: `${name}-linux64/${name}`,
        binary_sha256: (name === "chrome" ? "1" : "2").repeat(64),
      };
    }
    fs.writeFileSync(path.join(mod, "browser-pins.json"), JSON.stringify(mutatePins(pins)));
    const runnerTemp = path.join(root, "runner");
    fs.mkdirSync(runnerTemp);
    const env = { GATE_DIR: gateDir, RUNNER_TEMP: runnerTemp, STUB_ZIPS: zips };
    const stubs = {
      ...sha256sumStubs,
      // curl ... -o <dest> <url>: serve the stand-in zip named by the URL's basename.
      curl: 'while [ $# -gt 0 ]; do case "$1" in -o) dest="$2"; shift 2;; -*) shift;; *) url="$1"; shift;; esac; done; cp "$STUB_ZIPS/${url##*/}" "$dest"',
      // unzip -q <zip> -d <dir>: materialise <name>-linux64/<name>.
      unzip: 'name="$(basename "$2" -linux64.zip)"; mkdir -p "$4/$name-linux64"; printf bin > "$4/$name-linux64/$name"',
    };
    return { pins, runnerTemp, browsers: path.join(runnerTemp, "browsers"), env, stubs, zips };
  };

  const ok = setup();
  const res = runStep(t, step, ok.env, { stubs: ok.stubs });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const tools = JSON.parse(fs.readFileSync(path.join(ok.runnerTemp, "tools/tools.json"), "utf8"));
  assert.deepEqual(tools.browser, {
    name: "chrome-for-testing",
    binaryPath: path.join(ok.browsers, ok.pins.chrome.binary_path),
    expectedSha256: ok.pins.chrome.binary_sha256,
    expectedVersion: ok.pins.version,
  });
  assert.deepEqual(tools.driver, {
    binaryPath: path.join(ok.browsers, ok.pins.chromedriver.binary_path),
    expectedSha256: ok.pins.chromedriver.binary_sha256,
    expectedVersion: ok.pins.version,
  });
  assert.deepEqual(
    [tools.axeCliVersion, tools.axeCoreVersion, tools.lhciCliVersion],
    ["4.11.1", "4.11.0", "0.15.1"],
  );

  const tamperedZip = setup();
  fs.appendFileSync(path.join(tamperedZip.zips, "chromedriver-linux64.zip"), "x");
  assert.notEqual(runStep(t, step, tamperedZip.env, { stubs: tamperedZip.stubs }).status, 0, "zip digest mismatch must fail");

  const offHost = setup((p) => ({ ...p, chrome: { ...p.chrome, url: "https://example.invalid/chrome-linux64.zip" } }));
  assert.notEqual(runStep(t, step, offHost.env, { stubs: offHost.stubs }).status, 0, "off-host URL must fail");

  const traversal = setup((p) => ({ ...p, chromedriver: { ...p.chromedriver, binary_path: "../../bin/sh" } }));
  assert.notEqual(runStep(t, step, traversal.env, { stubs: traversal.stubs }).status, 0, "binary_path traversal must fail");
});

test("A11Y-1.7 npm ci always runs with install scripts disabled, even if the environment re-enables them", { skip: SHELL_SKIP }, (t) => {
  const step = findStep("capture", (s) => /\bnpm ci\b/.test(s.run), "npm ci");
  const out = path.join(tempDir(t, "npm"), "npm.out");
  const res = runStep(
    t,
    step,
    { GATE_DIR: "/gate", NPM_CONFIG_IGNORE_SCRIPTS: "false", npm_config_ignore_scripts: "false", STUB_OUT: out },
    { stubs: { npm: `{ printf 'argv=%s\\n' "$*"; env | grep -i '^npm_config_ignore_scripts=' | sort; } > "$STUB_OUT"` } },
  );
  assert.equal(res.status, 0, res.stderr);
  const lines = fs.readFileSync(out, "utf8").trim().split("\n");
  assert.match(lines[0], /^argv=ci --prefix \/gate\/scripts\/accessibility .*--ignore-scripts/);
  assert.deepEqual(lines.slice(1), ["npm_config_ignore_scripts=true"]);
});

test("A11Y-1.6 every third-party action is pinned to a full commit SHA with a version comment", () => {
  const usesLines = WORKFLOW_TEXT.split("\n").filter((line) => /^\s*(-\s+)?uses:/.test(line));
  assert.ok(usesLines.length > 0);
  for (const line of usesLines) {
    assert.match(line, /uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, line.trim());
  }
});

// ---------------------------------------------------------------------------
// A11Y-3.1 — final if: always() level-a aggregator and `level-a / level-a`.
// ---------------------------------------------------------------------------

test("A11Y-3.1 ends with an if: always() job named level-a that needs classify, capture and evaluate", () => {
  assert.deepEqual(JOB_IDS, ["classify", "capture", "evaluate", "level-a"]);
  const levelA = WORKFLOW.jobs["level-a"];
  assert.equal(levelA.name, "level-a");
  assert.equal(unwrapExpression(levelA.if), "always()");
  assert.deepEqual([].concat(levelA.needs).sort(), ["capture", "classify", "evaluate"]);
  for (const id of JOB_IDS) {
    assert.ok(![].concat(WORKFLOW.jobs[id].needs ?? []).includes("level-a"), `${id} must not depend on level-a`);
  }
  const contexts = checkContextsFor("level-a");
  assert.equal(contexts.filter((c) => c === CHECK_CONTEXT).length, 1);
  assert.ok(!contexts.includes("accessibility/level-a"));
  assert.doesNotMatch(WORKFLOW_TEXT, /accessibility\/level-a/);
});

test("A11Y-3.1 ui:false run skips capture and evaluate but still reports level-a / level-a", () => {
  const { ran, env } = scenarioLevelAInputs({
    classify: { result: "success", outputs: { mode: "ui:false", rationale: "CLI only", "drift-files": "[]" } },
  });
  assert.deepEqual(ran, { classify: true, capture: false, evaluate: false, "level-a": true });
  assert.equal(env.MODE, "ui:false");
  assert.equal(env.CLASSIFY_RESULT, "success");
  assert.equal(env.CAPTURE_RESULT, "skipped");
  assert.equal(env.EVALUATE_RESULT, "skipped");
  assert.equal(env.RATIONALE, "CLI only");
  assert.ok(checkContextsFor("level-a").includes(CHECK_CONTEXT));
});

test("A11Y-3.1 undeclared run skips capture and evaluate and level-a still reports, failing closed", () => {
  const { ran, env } = scenarioLevelAInputs({
    classify: { result: "success", outputs: { mode: "undeclared", error: ".a11y.yml missing" } },
  });
  assert.deepEqual(ran, { classify: true, capture: false, evaluate: false, "level-a": true });
  assert.equal(env.MODE, "undeclared");
  assert.equal(env.CLASSIFY_ERROR, ".a11y.yml missing");
  const aggregate = stepsOf("level-a").find((s) => typeof s.run === "string" && s.run.includes("--stage-gate"));
  assert.match(aggregate.run, /--mode "\$\{MODE:-undeclared\}"/);
  assert.match(aggregate.run, /evaluator\.js" "\$\{args\[@\]\}"/);
});

test("A11Y-3.1 a failed classify job with no outputs still reaches level-a as undeclared", () => {
  const { ran, env } = scenarioLevelAInputs({ classify: { result: "failure", outputs: {} } });
  assert.deepEqual(ran, { classify: true, capture: false, evaluate: false, "level-a": true });
  assert.equal(env.MODE, "");
  assert.equal(env.CLASSIFY_RESULT, "failure");
});

test("A11Y-3.1 ui:true runs capture and evaluate, and level-a sees a failed capture", () => {
  const happy = scenarioLevelAInputs({
    classify: { result: "success", outputs: { mode: "ui:true" } },
    capture: { result: "success", outputs: { "artifact-id": "42", "upload-outcome": "success" } },
    evaluate: { result: "success", outputs: { passed: "true" } },
  });
  assert.deepEqual(happy.ran, { classify: true, capture: true, evaluate: true, "level-a": true });
  assert.equal(happy.env.EVALUATE_PASSED, "true");
  assert.equal(happy.env.UPLOAD_OUTCOME, "success");

  const failedWithEvidence = scenarioLevelAInputs({
    classify: { result: "success", outputs: { mode: "ui:true" } },
    capture: { result: "failure", outputs: { "artifact-id": "42", "upload-outcome": "success" } },
    evaluate: { result: "failure", outputs: { passed: "false" } },
  });
  assert.deepEqual(failedWithEvidence.ran, { classify: true, capture: true, evaluate: true, "level-a": true });
  assert.equal(failedWithEvidence.env.CAPTURE_RESULT, "failure");

  const failedUpload = scenarioLevelAInputs({
    classify: { result: "success", outputs: { mode: "ui:true" } },
    capture: { result: "failure", outputs: { "upload-outcome": "failure" } },
  });
  assert.deepEqual(failedUpload.ran, { classify: true, capture: true, evaluate: false, "level-a": true });
  assert.equal(failedUpload.env.CAPTURE_RESULT, "failure");
  assert.equal(failedUpload.env.EVALUATE_RESULT, "skipped");
});

test("A11Y-3.1 classify passes undeclared through to level-a and only fails the job without a classification", { skip: SHELL_SKIP }, (t) => {
  const step = findStep("classify", (s) => s.id === "classify", "classify");
  // Stand-in classify.js: prints PR-controlled text, writes `mode=$STUB_MODE`, exits $STUB_RC.
  const node = [
    'while [ $# -gt 0 ]; do case "$1" in --github-output) out="$2"; shift 2;; *) shift;; esac; done',
    'printf \'{"content":"::error::injected from .a11y.yml"}\\n\'',
    '[ -z "$STUB_MODE" ] || echo "mode=$STUB_MODE" > "$out"',
    'exit "$STUB_RC"',
  ].join("\n");
  const run = (mode, rc) => {
    const runnerTemp = tempDir(t, "classify");
    const githubOutput = path.join(runnerTemp, "github-output");
    fs.writeFileSync(githubOutput, "");
    const res = runStep(
      t,
      step,
      {
        GATE_DIR: "/gate",
        BASE_REF: "main",
        HEAD_SHA,
        RUNNER_TEMP: runnerTemp,
        GITHUB_WORKSPACE: runnerTemp,
        GITHUB_OUTPUT: githubOutput,
        STUB_MODE: mode,
        STUB_RC: String(rc),
      },
      { stubs: { node } },
    );
    return { res, outputs: fs.readFileSync(githubOutput, "utf8") };
  };

  const declared = run("ui:false", 0);
  assert.equal(declared.res.status, 0, declared.res.stderr);
  assert.match(declared.outputs, /^mode=ui:false$/m);
  // The raw classify JSON is fenced so PR-controlled text cannot issue workflow commands.
  const lines = declared.res.stdout.split("\n");
  const injected = lines.indexOf('{"content":"::error::injected from .a11y.yml"}');
  const stop = lines.findIndex((l) => /^::stop-commands::[0-9a-f]{32}$/.test(l));
  assert.ok(stop >= 0 && stop < injected, "classify.json must be printed after ::stop-commands::");
  const token = lines[stop].slice("::stop-commands::".length);
  assert.ok(lines.indexOf(`::${token}::`) > injected, "commands must be resumed after classify.json");

  const undeclared = run("undeclared", 1);
  assert.equal(undeclared.res.status, 0, "an undeclared config is reported by level-a, not by failing classify");
  assert.match(undeclared.outputs, /^mode=undeclared$/m);

  const crashed = run("", 2);
  assert.notEqual(crashed.res.status, 0, "classify.js failing without a classification must fail the job");
});

test("A11Y-3.1 level-a aggregator passes ui:false and fails undeclared and failed-capture runs", { skip: SHELL_SKIP }, (t) => {
  const staged = stageEvaluator(t);
  if (!staged) {
    t.skip(EVALUATOR_SKIP_REASON);
    return;
  }
  const digests = pinnedDigests();
  for (const f of EVALUATOR_FILES) {
    const rel = `scripts/accessibility/${f}`;
    assert.equal(sha256(fs.readFileSync(path.join(staged.gateDir, rel))), digests.get(rel), `${rel} from ${staged.source} does not match its pin`);
  }
  const step = findStep("level-a", isStageGate, "evaluator.js --stage-gate");
  const aggregate = (scenario) => {
    const { ran, env } = scenarioLevelAInputs(scenario);
    assert.equal(ran["level-a"], true);
    const runnerTemp = tempDir(t, "level-a");
    const summaryFile = path.join(runnerTemp, "step-summary.md");
    fs.writeFileSync(summaryFile, "");
    const res = runStep(t, step, { ...env, GATE_DIR: staged.gateDir, RUNNER_TEMP: runnerTemp, GITHUB_STEP_SUMMARY: summaryFile });
    return { res, summary: fs.readFileSync(summaryFile, "utf8") };
  };

  const uiFalse = aggregate({
    classify: {
      result: "success",
      outputs: { mode: "ui:false", rationale: "CLI-only tool", "drift-files": '["web/index.html"]' },
    },
  });
  assert.equal(uiFalse.res.status, 0, uiFalse.res.stdout + uiFalse.res.stderr);
  assert.match(uiFalse.summary, /Verdict: \*\*PASS\*\*/);
  assert.match(uiFalse.summary, /Rationale: CLI-only tool/);
  assert.match(uiFalse.res.stdout, /^::warning::.*web\/index\.html/m, "drift warning must surface as an annotation");

  const undeclared = aggregate({
    classify: { result: "success", outputs: { mode: "undeclared", error: ".a11y.yml missing at head" } },
  });
  assert.notEqual(undeclared.res.status, 0, "undeclared must fail level-a");
  assert.match(undeclared.summary, /Verdict: \*\*FAIL\*\*/);
  assert.match(undeclared.summary, /\.a11y\.yml missing at head/);

  const classifyCrashed = aggregate({ classify: { result: "failure", outputs: {} } });
  assert.notEqual(classifyCrashed.res.status, 0, "a classify job with no outputs must fail level-a");
  assert.match(classifyCrashed.summary, /Verdict: \*\*FAIL\*\*/);

  const captureFailed = aggregate({
    classify: { result: "success", outputs: { mode: "ui:true" } },
    capture: { result: "failure", outputs: { "upload-outcome": "failure", "capture-status": "failed" } },
  });
  assert.notEqual(captureFailed.res.status, 0, "a failed capture without evidence must fail level-a");
  assert.match(captureFailed.summary, /Verdict: \*\*FAIL\*\*/);

  const evaluateFailed = aggregate({
    classify: { result: "success", outputs: { mode: "ui:true" } },
    capture: { result: "success", outputs: { "artifact-id": "42", "upload-outcome": "success", "capture-status": "complete" } },
    evaluate: { result: "failure", outputs: {} },
  });
  assert.notEqual(evaluateFailed.res.status, 0, "a failed evaluate job must fail level-a");
});

// ---------------------------------------------------------------------------
// Supporting Task 29 contract checks (A11Y-1.9, A11Y-10.2).
// ---------------------------------------------------------------------------

test("A11Y-1.9 the workflow and every job hold contents: read only", () => {
  assert.deepEqual(WORKFLOW.permissions, { contents: "read" });
  for (const id of JOB_IDS) {
    assert.deepEqual(WORKFLOW.jobs[id].permissions, { contents: "read" }, `${id} permissions`);
  }
});

test("A11Y-10.2 capture always attempts the evidence upload and evaluate downloads it by artifact-id", () => {
  const capture = WORKFLOW.jobs.capture;
  const upload = capture.steps.find((s) => String(s.uses ?? "").startsWith("actions/upload-artifact@"));
  assert.ok(upload, "capture has no upload-artifact step");
  assert.equal(unwrapExpression(upload.if), "always()");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(typeof upload.with["retention-days"], "number");
  for (const out of ["artifact-id", "artifact-name", "manifest-sha256", "run-id", "run-attempt"]) {
    assert.ok(Object.hasOwn(capture.outputs, out), `capture must output ${out}`);
  }
  assert.equal(capture.outputs["artifact-id"], `\${{ steps.${upload.id}.outputs.artifact-id }}`);

  const download = WORKFLOW.jobs.evaluate.steps.find((s) =>
    String(s.uses ?? "").startsWith("actions/download-artifact@"),
  );
  assert.ok(download, "evaluate has no download-artifact step");
  assert.equal(download.with["artifact-ids"], "${{ needs.capture.outputs.artifact-id }}");
  assert.ok(gateInvocations(WORKFLOW.jobs.evaluate.steps.find((s) => s.id === "evaluate")).includes("evaluator.js"));
});
