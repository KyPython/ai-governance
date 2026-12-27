// Contract tests for `.github/workflows/a11y-human-review.yml` (specs/accessibility-enforcement, Task 32).
// Criteria: A11Y-1.9, A11Y-3.3, A11Y-4.1, A11Y-7.2, A11Y-7.3, A11Y-7.4, A11Y-7.5.
//
// Shell steps that talk to GitHub are executed under bash with a stub `gh` on PATH (jq is
// required, as on GitHub-hosted runners), so the posted Check Run payloads are observed directly.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const WORKFLOW_PATH = path.join(ROOT, ".github/workflows/a11y-human-review.yml");
const ACCESSIBILITY_WORKFLOW_PATH = path.join(ROOT, ".github/workflows/accessibility.yml");
const CHECK_NAME = "a11y-human-review";
const ALLOWED_PERMISSIONS = {
  contents: "read",
  checks: "write",
  "pull-requests": "read",
  actions: "read",
};

/**
 * Parse the block-style YAML subset used by GitHub workflows in this repo (maps, lists,
 * quoted/plain scalars, flow sequences, `|` block scalars). Throws on anything else.
 * @param {string} text
 */
function parseWorkflowYaml(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  const isBlank = (line) => /^\s*(#.*)?$/.test(line);
  const indentOf = (line) => line.length - line.trimStart().length;
  const isListItem = (t) => t === "-" || t.startsWith("- ");

  function skipBlank() {
    while (i < lines.length && isBlank(lines[i])) i += 1;
  }

  function stripComment(s) {
    let quote = null;
    for (let k = 0; k < s.length; k += 1) {
      const c = s[k];
      if (quote) {
        if (c === quote) quote = null;
        continue;
      }
      if (c === '"' || c === "'") quote = c;
      else if (c === "#" && (k === 0 || /\s/.test(s[k - 1]))) return s.slice(0, k);
    }
    return s;
  }

  function scalar(raw) {
    const v = stripComment(raw).trim();
    if (v === "") return null;
    if (/^".*"$/.test(v)) return JSON.parse(v);
    if (/^'.*'$/.test(v)) return v.slice(1, -1).replace(/''/g, "'");
    if (/^\[.*\]$/.test(v)) {
      return v
        .slice(1, -1)
        .split(",")
        .map((s) => scalar(s))
        .filter((s) => s !== null);
    }
    if (v === "{}") return {};
    if (v === "true") return true;
    if (v === "false") return false;
    if (/^-?\d+$/.test(v)) return Number(v);
    if (/^[&*!{>|]/.test(v)) throw new Error(`Unsupported YAML scalar '${v}'`);
    return v;
  }

  function blockScalar(parentIndent, folded) {
    const out = [];
    let blockIndent = null;
    while (i < lines.length) {
      const line = lines[i];
      if (line.trim() === "") {
        out.push("");
        i += 1;
        continue;
      }
      const ind = indentOf(line);
      if (ind <= parentIndent) break;
      if (blockIndent === null) blockIndent = ind;
      out.push(line.slice(blockIndent));
      i += 1;
    }
    while (out.length > 0 && out[out.length - 1] === "") out.pop();
    return folded ? `${out.join(" ")}` : `${out.join("\n")}\n`;
  }

  function nodeValue(rest, indent) {
    const r = stripComment(rest).trim();
    if (r === "|" || r === "|-") return blockScalar(indent, false);
    if (r === ">-" || r === ">") return blockScalar(indent, true);
    if (r !== "") return scalar(r);
    skipBlank();
    if (i >= lines.length) return null;
    const ind = indentOf(lines[i]);
    const t = lines[i].trimStart();
    if (isListItem(t) && ind >= indent) return list(ind);
    if (ind > indent) return map(ind);
    return null;
  }

  function map(indent) {
    const obj = {};
    for (;;) {
      skipBlank();
      if (i >= lines.length) break;
      const line = lines[i];
      const ind = indentOf(line);
      const t = line.trimStart();
      if (ind < indent || isListItem(t)) break;
      if (ind > indent) throw new Error(`Unexpected indentation at line ${i + 1}: ${line}`);
      const m = t.match(/^("[^"]*"|'[^']*'|[^\s:#"'][^:]*?):(?:\s+(.*))?$/);
      if (!m) throw new Error(`Unsupported YAML at line ${i + 1}: ${line}`);
      const key = m[1].replace(/^["']|["']$/g, "");
      i += 1;
      obj[key] = nodeValue(m[2] ?? "", indent);
    }
    return obj;
  }

  function list(indent) {
    const arr = [];
    for (;;) {
      skipBlank();
      if (i >= lines.length) break;
      const line = lines[i];
      const t = line.trimStart();
      if (indentOf(line) !== indent || !isListItem(t)) break;
      const rest = t === "-" ? "" : t.slice(2);
      if (/^[^\s"'][^:]*:(\s|$)/.test(rest)) {
        lines[i] = `${" ".repeat(indent + 2)}${rest}`;
        arr.push(map(indent + 2));
      } else {
        i += 1;
        arr.push(nodeValue(rest, indent));
      }
    }
    return arr;
  }

  skipBlank();
  return map(0);
}

const workflowText = fs.readFileSync(WORKFLOW_PATH, "utf8");
const workflow = parseWorkflowYaml(workflowText);
const jobs = Object.entries(workflow.jobs ?? {});
const allSteps = jobs.flatMap(([, job]) => job.steps ?? []);

function stepById(id) {
  const step = allSteps.find((s) => s.id === id);
  assert.ok(step, `workflow step with id '${id}' not found`);
  return step;
}

/**
 * Execute a workflow shell step with the runner's default bash flags and a stub `gh`.
 * @param {Record<string, unknown>} step
 * @param {{ env: Record<string, string>, routes?: [string, unknown][], job?: string }} opts
 */
function runStep(step, { env, routes = [], job = "reporter" }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-human-review-"));
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  const ghLog = path.join(dir, "gh.log");
  fs.writeFileSync(ghLog, "");
  fs.writeFileSync(
    path.join(bin, "gh"),
    [
      "#!/usr/bin/env node",
      'const fs = require("fs");',
      "const args = process.argv.slice(2);",
      'const stdin = args.includes("--input") ? fs.readFileSync(0, "utf8") : null;',
      "fs.appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify({ args, stdin }) + \"\\n\");",
      'const joined = args.join(" ");',
      'for (const [pattern, body] of JSON.parse(process.env.FAKE_GH_ROUTES || "[]")) {',
      "  if (new RegExp(pattern).test(joined)) {",
      '    process.stdout.write(typeof body === "string" ? body : JSON.stringify(body));',
      "    process.exit(0);",
      "  }",
      "}",
      'process.stderr.write("stub gh: no route for " + joined + "\\n");',
      "process.exit(1);",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const scriptPath = path.join(dir, "step.sh");
  fs.writeFileSync(scriptPath, step.run);
  const githubOutput = path.join(dir, "github_output");
  fs.writeFileSync(githubOutput, "");

  for (const key of Object.keys(env)) {
    const declared = { ...(workflow.jobs[job].env ?? {}), ...(step.env ?? {}) };
    assert.ok(Object.hasOwn(declared, key), `test supplies env '${key}' that the step does not declare`);
  }

  const proc = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", scriptPath], {
    encoding: "utf8",
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      HOME: dir,
      RUNNER_TEMP: dir,
      GITHUB_OUTPUT: githubOutput,
      FAKE_GH_LOG: ghLog,
      FAKE_GH_ROUTES: JSON.stringify(routes),
      ...env,
    },
  });
  const outputs = Object.fromEntries(
    fs
      .readFileSync(githubOutput, "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
  const ghCalls = fs
    .readFileSync(ghLog, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  fs.rmSync(dir, { recursive: true, force: true });
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, outputs, ghCalls };
}

const HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const prJson = (overrides = {}) => ({
  number: 42,
  state: "open",
  head: { sha: NEW_HEAD, repo: { full_name: "fork-owner/ai-governance" } },
  base: { ref: "main" },
  user: { login: "cursoragent" },
  ...overrides,
});

test("A11Y-3.3: triggers on workflow_run(Accessibility completed), pull_request_review(submitted, dismissed, edited), and schedule (issue #382)", () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ["pull_request_review", "schedule", "workflow_run"]);
  assert.deepEqual(workflow.on.workflow_run, { workflows: ["Accessibility"], types: ["completed"] });
  assert.deepEqual(workflow.on.pull_request_review, { types: ["submitted", "dismissed", "edited"] });
  assert.equal(workflow.on.schedule.length, 1);
  assert.match(workflow.on.schedule[0].cron, /^[\d*,/ -]+$/);

  const accessibility = parseWorkflowYaml(fs.readFileSync(ACCESSIBILITY_WORKFLOW_PATH, "utf8"));
  assert.equal(accessibility.name, "Accessibility", "workflow_run must name the real Accessibility workflow");
  assert.doesNotMatch(`${workflow.name} ${path.basename(WORKFLOW_PATH)}`, /deploy|release|publish/i);
});

test("A11Y-1.9 / A11Y-7.5: holds only contents:read, checks:write, pull-requests:read (+ actions:read) permissions", () => {
  const blocks = [["workflow", workflow.permissions], ...jobs.map(([id, job]) => [`job ${id}`, job.permissions])];
  for (const [label, perms] of blocks) {
    assert.ok(perms && typeof perms === "object", `${label} must declare a permissions map`);
    for (const [scope, level] of Object.entries(perms)) {
      assert.equal(level, ALLOWED_PERMISSIONS[scope], `${label}: '${scope}: ${level}' exceeds the A11Y-1.9 grant`);
    }
  }
  assert.deepEqual(workflow.jobs.reporter.permissions, {
    contents: "read",
    checks: "write",
    "pull-requests": "read",
  });
});

test("A11Y-7.5 / A11Y-1.9: executes zero PR code (trusted default-branch checkout only, no PR-head checkout, no untrusted text in run:)", () => {
  for (const step of allSteps) {
    if (typeof step.uses === "string") {
      assert.match(step.uses, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `'${step.uses}' must be a SHA-pinned third-party action`);
      if (step.uses.startsWith("actions/checkout@")) {
        assert.equal(step.with?.ref, "${{ github.event.repository.default_branch }}");
        assert.equal(step.with?.["persist-credentials"], false);
        assert.equal(step.with?.repository, undefined, "trusted checkout must stay on this repository");
      }
      assert.doesNotMatch(step.uses, /actions\/cache@/, "evidence and approvals must not be cached (A11Y-7.3)");
    }
    if (typeof step.run === "string") {
      assert.doesNotMatch(step.run, /\$\{\{/, `run: in '${step.name}' must take event data via env:, not expressions`);
      assert.doesNotMatch(step.run, /\bgit\b[^\n]*\b(checkout|switch|worktree|reset|restore)\b/);
      assert.doesNotMatch(step.run, /\b(npm|npx|pnpm|yarn|make)\b/, "no PR-controlled build tooling may run");
      for (const m of step.run.matchAll(/\bnode\s+("?)([^\s"]+)\1/g)) {
        assert.match(m[2], /^\$\{GITHUB_WORKSPACE\}\/trusted\/scripts\/accessibility\//, `node must only run trusted gate scripts, got '${m[2]}'`);
      }
    }
  }
  const evalStep = stepById("evaluate");
  assert.match(evalStep.run, /--repo-dir "\$\{RUNNER_TEMP\}\/pr-git"/, "PR head is read as git objects outside the workspace");
  assert.ok(!workflowText.includes("pull_request.title") && !workflowText.includes("pull_request.body"));
  assert.ok(!workflowText.includes("review.body"), "review bodies reach manual-check.js only as fetched JSON data");
});

test("A11Y-3.3 / A11Y-7.3: posts Check Run 'a11y-human-review' on the freshly fetched head_sha, blocking (in_progress) while evaluating", () => {
  assert.equal(workflow.jobs.reporter.env.A11Y_CHECK_NAME, CHECK_NAME);
  for (const [id, job] of jobs) {
    assert.notEqual(id, CHECK_NAME, "a job named a11y-human-review would shadow the posted Check Run context");
    assert.notEqual(job.name, CHECK_NAME, "a job named a11y-human-review would shadow the posted Check Run context");
  }

  const start = stepById("start");
  assert.equal(start.env.HEAD_SHA, "${{ steps.pr.outputs.head_sha }}");
  const res = runStep(start, {
    env: { A11Y_CHECK_NAME: CHECK_NAME, REPO: "KyPython/ai-governance", HEAD_SHA: NEW_HEAD },
    routes: [["^api -X POST repos/KyPython/ai-governance/check-runs --input -$", { id: 9001 }]],
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.outputs.check_run_id, "9001");
  const payload = JSON.parse(res.ghCalls[0].stdin);
  assert.equal(payload.name, CHECK_NAME);
  assert.equal(payload.head_sha, NEW_HEAD);
  assert.equal(payload.status, "in_progress");
  assert.equal(payload.conclusion, undefined);
});

test("A11Y-7.3: every run independently re-fetches the PR head SHA instead of trusting the event payload", () => {
  const resolve = stepById("pr");
  const common = {
    A11Y_CHECK_NAME: CHECK_NAME,
    REPO: "KyPython/ai-governance",
    DEFAULT_BRANCH: "main",
    REVIEW_PR_NUMBER: "",
    RUN_PR_NUMBER: "",
    RUN_HEAD_OWNER: "",
    RUN_HEAD_REPO: "",
    RUN_HEAD_BRANCH: "",
  };

  const review = runStep(resolve, {
    env: { ...common, EVENT_NAME: "pull_request_review", REVIEW_PR_NUMBER: "42" },
    routes: [["^api repos/KyPython/ai-governance/pulls/42$", prJson()]],
  });
  assert.equal(review.status, 0, review.stderr);
  assert.equal(review.outputs.skip, "false");
  assert.equal(review.outputs.number, "42");
  assert.equal(review.outputs.head_sha, NEW_HEAD, "head_sha comes from the live PR, not the event");
  assert.equal(review.outputs.base_ref, "main");

  // Fork PR: workflow_run carries no pull_requests[], so the PR is looked up by head owner:branch.
  const fork = runStep(resolve, {
    env: {
      ...common,
      EVENT_NAME: "workflow_run",
      RUN_HEAD_OWNER: "fork-owner",
      RUN_HEAD_REPO: "fork-owner/ai-governance",
      RUN_HEAD_BRANCH: "feat/x",
    },
    routes: [
      ["^api -X GET repos/KyPython/ai-governance/pulls -f state=open -f head=fork-owner:feat/x", [prJson()]],
      ["^api repos/KyPython/ai-governance/pulls/42$", prJson()],
    ],
  });
  assert.equal(fork.status, 0, fork.stderr);
  assert.equal(fork.outputs.number, "42");
  assert.equal(fork.outputs.head_sha, NEW_HEAD);

  const closed = runStep(resolve, {
    env: { ...common, EVENT_NAME: "workflow_run", RUN_PR_NUMBER: "42" },
    routes: [["^api repos/KyPython/ai-governance/pulls/42$", prJson({ state: "closed" })]],
  });
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(closed.outputs.skip, "true");
  assert.equal(closed.outputs.head_sha, undefined);
});

test("Issue #382: scheduled sweep fans out over open PRs and reuses the fail-closed pipeline", () => {
  const reporter = workflow.jobs.reporter;
  assert.deepEqual(reporter.needs, ["discover"], "reporter must wait for the sweep listing");
  assert.equal(reporter.strategy["fail-fast"], false, "one PR must not cancel the rest of the sweep");
  assert.equal(reporter.strategy.matrix.pr, "${{ fromJSON(needs.discover.outputs.prs) }}");
  assert.match(String(reporter.if), /github\.event_name == 'schedule'/);

  const discover = workflow.jobs.discover;
  assert.equal(discover.outputs.prs, "${{ steps.list.outputs.prs }}");
  assert.deepEqual(discover.permissions, { "pull-requests": "read" });
  const list = stepById("list");
  assert.equal(list.env.SCHEDULE_PR_NUMBER, undefined, "discover takes no matrix input");
  assert.equal(list.env.EVENT_NAME, "${{ github.event_name }}");
  assert.equal(list.env.DEFAULT_BRANCH, "${{ github.event.repository.default_branch }}");
  assert.match(list.run, /-f "base=\$\{DEFAULT_BRANCH\}"/, "sweep lists only PRs targeting the default branch");

  const resolve = stepById("pr");
  assert.equal(resolve.env.SCHEDULE_PR_NUMBER, "${{ matrix.pr }}", "schedule candidate arrives via matrix env, never a run: expression");
  assert.match(resolve.run, /pr="\$SCHEDULE_PR_NUMBER"/);
});

test("Issue #382: discover emits a sentinel on event runs and the live PR list on schedule", () => {
  const list = stepById("list");
  const baseEnv = { EVENT_NAME: "pull_request_review", DEFAULT_BRANCH: "main", REPO: "KyPython/ai-governance" };

  const eventRun = runStep(list, { env: baseEnv, job: "discover" });
  assert.equal(eventRun.status, 0, eventRun.stderr);
  assert.equal(eventRun.outputs.prs, "[0]", "event runs resolve the PR from the event, not the sweep");
  assert.equal(eventRun.ghCalls.length, 0, "no API call is needed off-schedule");

  const sweep = runStep(list, {
    env: { ...baseEnv, EVENT_NAME: "schedule" },
    job: "discover",
    routes: [
      [
        "^api --paginate repos/KyPython/ai-governance/pulls",
        [
          { number: 7, state: "open" },
          { number: 9, state: "closed" },
          { number: "x", state: "open" },
        ],
      ],
    ],
  });
  assert.equal(sweep.status, 0, sweep.stderr);
  assert.equal(sweep.outputs.prs, "[7]", "only live open PR numbers enter the matrix");

  const broken = runStep(list, {
    env: { ...baseEnv, EVENT_NAME: "schedule" },
    job: "discover",
    routes: [["^api --paginate repos/KyPython/ai-governance/pulls", "not json"]],
  });
  assert.notEqual(broken.status, 0, "an unreadable PR listing fails closed with no sweep");
  assert.equal(broken.outputs.prs, undefined);
});

test("Issue #382: schedule resolution takes the matrix PR but still re-fetches the live head SHA", () => {
  const resolve = stepById("pr");
  const common = {
    A11Y_CHECK_NAME: CHECK_NAME,
    REPO: "KyPython/ai-governance",
    DEFAULT_BRANCH: "main",
    REVIEW_PR_NUMBER: "",
    RUN_PR_NUMBER: "",
    RUN_HEAD_OWNER: "",
    RUN_HEAD_REPO: "",
    RUN_HEAD_BRANCH: "",
  };

  const sweep = runStep(resolve, {
    env: { ...common, EVENT_NAME: "schedule", SCHEDULE_PR_NUMBER: "7" },
    routes: [["^api repos/KyPython/ai-governance/pulls/7$", prJson({ number: 7 })]],
  });
  assert.equal(sweep.status, 0, sweep.stderr);
  assert.equal(sweep.outputs.skip, "false");
  assert.equal(sweep.outputs.number, "7");
  assert.equal(sweep.outputs.head_sha, NEW_HEAD, "head_sha comes from the live PR, not the schedule payload");

  const sentinel = runStep(resolve, {
    env: { ...common, EVENT_NAME: "schedule", SCHEDULE_PR_NUMBER: "0" },
    routes: [],
  });
  assert.equal(sentinel.status, 0, sentinel.stderr);
  assert.equal(sentinel.outputs.skip, "true", "the event-run sentinel never evaluates as a PR");

  const closed = runStep(resolve, {
    env: { ...common, EVENT_NAME: "schedule", SCHEDULE_PR_NUMBER: "7" },
    routes: [["^api repos/KyPython/ai-governance/pulls/7$", prJson({ number: 7, state: "closed" })]],
  });
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(closed.outputs.skip, "true", "a PR that closed since discovery is not evaluated");
});

/** Run the completion step for a given evaluate-step outcome and return the PATCHed payload. */
function completeWith(evalOutputs) {
  const finalize = allSteps.find((s) => s.name === "Complete check run");
  assert.ok(finalize, "completion step not found");
  assert.match(String(finalize.if), /always\(\)/, "completion must run even when evaluation fails");
  const res = runStep(finalize, {
    env: {
      A11Y_CHECK_NAME: CHECK_NAME,
      REPO: "KyPython/ai-governance",
      CHECK_RUN_ID: "9001",
      HEAD_SHA: HEAD,
      EXIT_CODE: "",
      RESULT_OK: "",
      RESULT_CONCLUSION: "",
      RESULT_HEAD_SHA: "",
      CHECK_RUN_JSON: "",
      ...evalOutputs,
    },
    routes: [["^api -X PATCH repos/KyPython/ai-governance/check-runs/9001 --input -$", "{}"]],
  });
  assert.equal(res.ghCalls.length, 1, `expected one PATCH, stderr: ${res.stderr}`);
  return { ...res, payload: JSON.parse(res.ghCalls[0].stdin) };
}

const scriptCheckRun = (code, conclusion) =>
  JSON.stringify({
    name: CHECK_NAME,
    head_sha: HEAD,
    status: "completed",
    conclusion,
    output: { title: `${CHECK_NAME}: ${code}`, summary: `${code}: reason`, text: "## 1. Verdict" },
  });

test("A11Y-7.5 / A11Y-7.2 / A11Y-4.1: manual-check runs with no pinned owner key, and UNVERIFIABLE_APPROVER stays blocking", () => {
  const evalStep = stepById("evaluate");
  assert.match(evalStep.run, /trusted\/scripts\/accessibility\/manual-check\.js/);
  for (const flag of ["--gate-dir", "--allowed-signers", "--revoked-keys", "--ui-changed", "--mode"]) {
    assert.ok(!evalStep.run.includes(flag), `${flag} must not be supplied (no key enrolled before OSA B1; no caller-asserted classification)`);
  }
  for (const flag of ["--repo-dir", "--base-ref", "--head-ref", "--repository", "--pr", "--head-sha", "--reviews-file", "--github-output"]) {
    assert.ok(evalStep.run.includes(`${flag} `), `manual-check.js must receive ${flag}`);
  }

  const { payload, status } = completeWith({
    EXIT_CODE: "1",
    RESULT_OK: "false",
    RESULT_CONCLUSION: "action_required",
    RESULT_HEAD_SHA: HEAD,
    CHECK_RUN_JSON: scriptCheckRun("UNVERIFIABLE_APPROVER", "action_required"),
  });
  assert.equal(status, 0);
  assert.equal(payload.name, CHECK_NAME);
  assert.equal(payload.head_sha, HEAD);
  assert.equal(payload.status, "completed");
  assert.equal(payload.conclusion, "action_required");
  assert.match(payload.output.title, /UNVERIFIABLE_APPROVER/);
});

test("A11Y-7.2 / A11Y-7.3: a missing or crashed verdict fails closed as UNVERIFIED and blocking", () => {
  const { payload, status, stderr } = completeWith({});
  assert.notEqual(status, 0, "the job must surface a crashed verifier");
  assert.match(stderr, /UNVERIFIED/);
  assert.equal(payload.head_sha, HEAD);
  assert.equal(payload.conclusion, "action_required");
  assert.match(payload.output.title, /UNVERIFIED/);
});

test("A11Y-7.3: success is posted only when the verifier exits 0 with ok/success for the exact head_sha", () => {
  const forged = completeWith({
    EXIT_CODE: "1",
    RESULT_OK: "true",
    RESULT_CONCLUSION: "success",
    RESULT_HEAD_SHA: HEAD,
    CHECK_RUN_JSON: scriptCheckRun("VERIFIED", "success"),
  });
  assert.equal(forged.payload.conclusion, "action_required", "non-zero verifier exit never yields success");

  const stale = completeWith({
    EXIT_CODE: "0",
    RESULT_OK: "true",
    RESULT_CONCLUSION: "success",
    RESULT_HEAD_SHA: "c".repeat(40),
    CHECK_RUN_JSON: scriptCheckRun("VERIFIED", "success"),
  });
  assert.equal(stale.payload.conclusion, "action_required", "a verdict for another head_sha never yields success");
  assert.equal(stale.payload.head_sha, HEAD);
});

test("A11Y-7.4: an N/A verdict (non-UI PR, no waiver change or downgrade) resolves the Check Run to success", () => {
  const { payload, status } = completeWith({
    EXIT_CODE: "0",
    RESULT_OK: "true",
    RESULT_CONCLUSION: "success",
    RESULT_HEAD_SHA: HEAD,
    CHECK_RUN_JSON: scriptCheckRun("NOT_APPLICABLE", "success"),
  });
  assert.equal(status, 0);
  assert.equal(payload.conclusion, "success");
  assert.equal(payload.head_sha, HEAD);
  assert.match(payload.output.title, /NOT_APPLICABLE/);
});
