import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import http from "node:http";
import { Duplex } from "node:stream";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_WAIT_ON_TIMEOUT_MS } from "../../scripts/accessibility/classify.js";
import {
  CaptureError,
  buildContainerRunArgs,
  loadDeterministicPins,
  normalizeDeterministicVerdictInput,
  resolveDeterministicScanPlan,
  runCapture,
  sanitizeContainerEnv,
} from "../../scripts/accessibility/capture.js";
import { sha256Bytes } from "../../scripts/accessibility/evidence.js";

function makeTempDir(t, prefix = "a11y-determinism-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makePinnedTools(root, overrides = {}) {
  const browserPath = path.join(root, "bin", "chromium");
  const driverPath = path.join(root, "bin", "chromedriver");
  fs.mkdirSync(path.dirname(browserPath), { recursive: true });
  const browserBytes = Buffer.from("#!/bin/sh\necho Chromium\n", "utf8");
  const driverBytes = Buffer.from("#!/bin/sh\necho ChromeDriver\n", "utf8");
  fs.writeFileSync(browserPath, browserBytes, { mode: 0o755 });
  fs.writeFileSync(driverPath, driverBytes, { mode: 0o755 });
  return {
    axeCliVersion: "4.10.2",
    axeCoreVersion: "4.10.2",
    lhciCliVersion: "0.15.1",
    browser: {
      name: "chromium",
      binaryPath: browserPath,
      expectedSha256: sha256Bytes(browserBytes),
      expectedVersion: "131.0.6778.85",
      actualVersion: "131.0.6778.85",
    },
    driver: {
      binaryPath: driverPath,
      expectedSha256: sha256Bytes(driverBytes),
      expectedVersion: "131.0.6778.85",
      actualVersion: "131.0.6778.85",
    },
    ...overrides,
  };
}

function createInMemoryHttpTransport(handler, expectedHost = "127.0.0.1", expectedPort = 45301) {
  const server = http.createServer(handler);
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => {
    let clientSide;
    let serverSide;
    const initSock = (s) => {
      s.setTimeout = () => s;
      s.setNoDelay = () => s;
      s.setKeepAlive = () => s;
      s.ref = () => s;
      s.unref = () => s;
    };
    const makeHalf = (peer) =>
      new Duplex({
        read() {},
        write(chunk, _enc, cb) {
          if (!peer().destroyed) peer().push(chunk);
          cb();
        },
        final(cb) {
          if (!peer().destroyed) peer().push(null);
          cb();
        },
        destroy(err, cb) {
          if (!peer().destroyed) peer().destroy();
          cb(err);
        },
      });
    clientSide = makeHalf(() => serverSide);
    serverSide = makeHalf(() => clientSide);
    initSock(clientSide);
    initSock(serverSide);
    serverSide.remoteAddress = "127.0.0.1";
    queueMicrotask(() => server.emit("connection", serverSide));
    return clientSide;
  };

  return {
    httpRequest(options, cb) {
      if (options.hostname !== expectedHost || Number(options.port) !== Number(expectedPort)) {
        const req = new EventEmitter();
        req.destroyed = false;
        req.destroy = () => {
          req.destroyed = true;
          return req;
        };
        req.end = () => {
          queueMicrotask(() =>
            req.emit("error", Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" })),
          );
          return req;
        };
        return req;
      }
      return http.request({ ...options, agent }, cb);
    },
    close() {
      server.closeAllConnections();
      agent.destroy();
    },
  };
}

// --- Slice 1: PR-10 cleanup guards supporting deterministic capture (A11Y-2.4) ---

test("A11Y-2.4: ambient runnerEnv drops invalid shell keys/control values while explicit containerEnv fails closed, and root '00' user fails closed", async (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  const evidenceRoot = path.join(root, "evidence");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  // Ambient host env (like Linux BASH_FUNC_* or macOS LESS_TERMCAP with ESC) drops invalid entries cleanly
  const cleanedAmbient = sanitizeContainerEnv(
    {
      PATH: "/usr/bin",
      "BASH_FUNC_which%%": "() {\n echo hi\n}",
      TERMCAP: "\x1b[01;31m",
      MULTILINE_HOST_VAR: "line1\nline2",
      GITHUB_TOKEN: "ghs_secret",
    },
    { ambient: true },
  );
  assert.deepEqual(cleanedAmbient, { PATH: "/usr/bin" });

  // Explicit containerEnv still fails closed on invalid keys or control/newline characters
  assert.throws(
    () =>
      sanitizeContainerEnv({
        "BASH_FUNC_evil%%": "() { :; }",
      }),
    (err) => err instanceof CaptureError && err.code === "ERR_INVALID_ENV",
  );
  assert.throws(
    () =>
      sanitizeContainerEnv({
        BAD_VAL: "ok\x1b[31m",
      }),
    (err) => err instanceof CaptureError && err.code === "ERR_INVALID_ENV",
  );

  // Zero-padded root UID/GID "00" must fail closed
  for (const badRootUser of ["00", "00:1000", "1000:00", "000:000"]) {
    assert.throws(
      () =>
        buildContainerRunArgs({
          image: "node:22.14.0-bookworm-slim",
          containerName: "a11y-preview-test-1",
          hostPort: 45301,
          containerPort: 4173,
          workspaceDir,
          gateDir,
          evidenceRoot,
          user: badRootUser,
          buildCommand: "npm run build",
          previewCommand: "npm run preview",
          runnerEnv: { PATH: "/usr/bin" },
        }),
      (err) => err instanceof CaptureError && err.code === "ERR_ROOT_USER_FORBIDDEN",
      `expected ERR_ROOT_USER_FORBIDDEN for '${badRootUser}'`,
    );
  }

  // runCapture must succeed with ambient host runnerEnv containing BASH_FUNC_* and ESC sequences
  const tools = makePinnedTools(root);
  const transport = createInMemoryHttpTransport((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  }, "127.0.0.1", 45301);
  t.after(() => transport.close());

  let observedScannerEnv = null;
  const ambientOk = await runCapture({
    config: {
      ui: true,
      build: "npm run build",
      preview: "npm run preview",
      urls: ["http://localhost:4173/"],
      waitOn: null,
      waitOnTimeoutMs: 500,
      viewport: { width: 1280, height: 720 },
      startingState: null,
    },
    evidenceRoot,
    workspaceDir,
    gateDir,
    copyWorkspace: false,
    port: 45301,
    runId: "81001",
    attempt: 1,
    commitSha: "a".repeat(40),
    pollIntervalMs: 5,
    sleepFn: async () => {},
    timestamp: () => "2026-12-15T19:00:00.000Z",
    runnerEnv: {
      PATH: "/usr/bin",
      "BASH_FUNC_module%%": "() {\n eval something\n}",
      LESS_TERMCAP_md: "\x1b[1;31m",
      GITHUB_TOKEN: "ghs_secret",
    },
    tools,
    httpRequest: transport.httpRequest,
    containerRunner: {
      start: async () => ({ containerId: "cid-81001" }),
      inspect: async () => ({ running: true, exitCode: null }),
      logs: async () => "",
      remove: async () => {},
    },
    scannerRunner: {
      runAxe: async ({ args, env }) => {
        observedScannerEnv = env;
        fs.writeFileSync(path.join(args.dir, args.save), JSON.stringify([{ url: args.url, violations: [] }]));
        return { exitCode: 0, renderedTextLength: 18, stdout: "", stderr: "" };
      },
      runLighthouse: async ({ args, cwd }) => {
        const lhDir = path.join(cwd, ".lighthouseci");
        fs.mkdirSync(lhDir, { recursive: true });
        fs.writeFileSync(path.join(lhDir, "lhr-1.json"), JSON.stringify({ finalDisplayedUrl: args.url, categories: { accessibility: { score: 0.99 } } }));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  });

  assert.equal(ambientOk.ok, true);
  assert.deepEqual(observedScannerEnv, { PATH: "/usr/bin" });
});

test("A11Y-2.4: axe pass-1 stages inside scratch so pass-2 failure leaves no partial axe-report.json in evidence directory, and CLI rejects symlinked --config", async (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  const evidenceRoot = path.join(root, "evidence");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  const tools = makePinnedTools(root, {
    axeCliVersion: "4.10.2",
    axeCoreVersion: "4.10.2",
  });
  const transport = createInMemoryHttpTransport((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  }, "127.0.0.1", 45302);
  t.after(() => transport.close());

  let pass1SavePath = null;
  const failPass2Res = await runCapture({
    config: {
      ui: true,
      build: "npm run build",
      preview: "npm run preview",
      urls: ["http://localhost:4173/"],
      waitOn: null,
      waitOnTimeoutMs: 500,
      viewport: { width: 1280, height: 720 },
      startingState: null,
    },
    evidenceRoot,
    workspaceDir,
    gateDir,
    copyWorkspace: false,
    port: 45302,
    runId: "81002",
    attempt: 1,
    commitSha: "b".repeat(40),
    pollIntervalMs: 5,
    sleepFn: async () => {},
    timestamp: () => "2026-12-15T19:01:00.000Z",
    runnerEnv: { PATH: "/usr/bin" },
    tools,
    httpRequest: transport.httpRequest,
    containerRunner: {
      start: async () => ({ containerId: "cid-81002" }),
      inspect: async () => ({ running: true, exitCode: null }),
      logs: async () => "",
      remove: async () => {},
    },
    scannerRunner: {
      runAxe: async ({ args }) => {
        const outPath = path.join(args.dir, args.save);
        if (!args.rules?.includes("label-content-name-mismatch")) {
          pass1SavePath = outPath;
          fs.writeFileSync(outPath, JSON.stringify([{ url: args.url, violations: [] }]));
          return { exitCode: 0, renderedTextLength: 18, stdout: "", stderr: "" };
        }
        return { exitCode: 2, stdout: "", stderr: "pass 2 crashed" };
      },
      runLighthouse: async ({ args, cwd }) => {
        const lhDir = path.join(cwd, ".lighthouseci");
        fs.mkdirSync(lhDir, { recursive: true });
        fs.writeFileSync(path.join(lhDir, "lhr-1.json"), JSON.stringify({ finalDisplayedUrl: args.url, categories: { accessibility: { score: 0.99 } } }));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  });

  assert.equal(failPass2Res.ok, false);
  assert.equal(failPass2Res.manifest.records[0].toolError, true);
  assert.equal(failPass2Res.manifest.records[0].rawAxeReportPath, null);
  assert.equal(pass1SavePath.startsWith(fs.realpathSync(evidenceRoot)), false, "pass 1 must stage outside evidenceRoot");
  const perUrlDir = path.join(evidenceRoot, failPass2Res.manifest.records[0].runAttemptDir);
  assert.equal(fs.existsSync(path.join(perUrlDir, "axe-report.json")), false, "partial pass-1 file must not remain in evidence dir");

  // CLI must refuse symlinked --config
  const realCfg = path.join(root, "real-a11y.yml");
  const symCfg = path.join(workspaceDir, ".a11y.yml");
  fs.writeFileSync(realCfg, 'ui: true\nbuild: "npm run build"\npreview: "npm run preview"\nurls:\n  - "http://localhost:4173/"\n', "utf8");
  fs.symlinkSync(realCfg, symCfg);

  const captureScript = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../scripts/accessibility/capture.js",
  );
  const cliRes = spawnSync(
    process.execPath,
    [
      captureScript,
      "--config",
      symCfg,
      "--evidence-root",
      path.join(root, "evidence-cli"),
      "--workspace",
      workspaceDir,
      "--gate-dir",
      gateDir,
    ],
    { encoding: "utf8" },
  );
  assert.equal(cliRes.status, 1);
  assert.match(cliRes.stderr, /symlink/i);
});

// --- Slice 2: loadDeterministicPins from gateDir without PR workspace overrides (A11Y-2.4) ---

test("A11Y-2.4: loadDeterministicPins loads committed per-URL pins from gateDir and rejects missing, symlinked, workspace-located, or retry-mutating pins", (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  // Missing pins.json fails closed
  assert.throws(
    () => loadDeterministicPins({ gateDir, workspaceDir }),
    (err) => err instanceof CaptureError && err.code === "ERR_PINS_MISSING",
  );

  // Valid committed pins.json inside gateDir loads cleanly and normalizes per-URL keys
  const pinsFile = path.join(gateDir, "pins.json");
  const validPins = {
    schemaVersion: "a11y-pins/v1",
    retries: 0,
    numberOfRuns: 1,
    axeCliVersion: "4.10.2",
    axeCoreVersion: "4.10.2",
    lhciCliVersion: "0.15.1",
    tags: ["wcag2a", "wcag21a", "wcag22a"],
    rules: ["label-content-name-mismatch"],
    timings: {
      waitOnTimeoutMs: 25000,
      pollIntervalMs: 150,
      urlProbeTimeoutMs: 8000,
      scanTimeoutMs: 45000,
      settleDelayMs: 0,
    },
    perUrl: {
      "HTTP://LOCALHOST:4173/checkout": {
        rules: ["label-content-name-mismatch", "color-contrast"],
        timings: {
          waitOnTimeoutMs: 40000,
          settleDelayMs: 100,
        },
        retries: 0,
      },
    },
  };
  fs.writeFileSync(pinsFile, JSON.stringify(validPins), "utf8");

  const loaded = loadDeterministicPins({ gateDir, workspaceDir });
  assert.equal(loaded.source, "gate-file");
  assert.equal(loaded.retries, 0);
  assert.equal(loaded.numberOfRuns, 1);
  assert.equal(loaded.axeCoreVersion, "4.10.2");
  assert.equal(loaded.lhciCliVersion, "0.15.1");
  assert.deepEqual(loaded.tags, ["wcag2a", "wcag21a", "wcag22a"]);
  assert.deepEqual(loaded.rules, ["label-content-name-mismatch"]);
  assert.equal(loaded.timings.waitOnTimeoutMs, 25000);
  assert.equal(loaded.timings.pollIntervalMs, 150);
  assert.match(loaded.pinsDigest, /^[0-9a-f]{64}$/);
  assert.ok(Object.hasOwn(loaded.perUrl, "http://localhost:4173/checkout"));
  assert.equal(loaded.perUrl["http://localhost:4173/checkout"].timings.waitOnTimeoutMs, 40000);
  assert.equal(loaded.perUrl["http://localhost:4173/checkout"].timings.settleDelayMs, 100);

  // Reject PR workspace pins override (pinsPath inside workspaceDir, or gateDir overlapping workspaceDir)
  const prPinsPath = path.join(workspaceDir, "pins.json");
  fs.writeFileSync(prPinsPath, JSON.stringify(validPins), "utf8");
  assert.throws(
    () => loadDeterministicPins({ gateDir, pinsPath: prPinsPath, workspaceDir }),
    (err) => err instanceof CaptureError && err.code === "ERR_PIN_OVERRIDE",
  );
  assert.throws(
    () => loadDeterministicPins({ gateDir: workspaceDir, workspaceDir }),
    (err) => err instanceof CaptureError && err.code === "ERR_PIN_OVERRIDE",
  );

  // Reject symlinked pins.json inside gateDir
  const outsidePins = path.join(root, "outside-pins.json");
  fs.writeFileSync(outsidePins, JSON.stringify(validPins), "utf8");
  const symPins = path.join(gateDir, "sym-pins.json");
  fs.symlinkSync(outsidePins, symPins);
  assert.throws(
    () => loadDeterministicPins({ gateDir, pinsPath: symPins, workspaceDir }),
    (err) => err instanceof CaptureError && (err.code === "ERR_SYMLINK_MOUNT" || err.code === "ERR_PIN_OVERRIDE"),
  );

  // Reject retries > 0, retryOnFailure: true, and numberOfRuns > 1 (global or per-URL)
  for (const badRetryPins of [
    { ...validPins, retries: 1 },
    { ...validPins, maxRetries: 2 },
    { ...validPins, retryOnFailure: true },
    { ...validPins, numberOfRuns: 3 },
    {
      ...validPins,
      perUrl: {
        "http://localhost:4173/": { retries: 1 },
      },
    },
    {
      ...validPins,
      perUrl: {
        "http://localhost:4173/": { numberOfRuns: 2 },
      },
    },
  ]) {
    fs.writeFileSync(pinsFile, JSON.stringify(badRetryPins), "utf8");
    assert.throws(
      () => loadDeterministicPins({ gateDir, workspaceDir }),
      (err) => err instanceof CaptureError && err.code === "ERR_RETRY_FORBIDDEN",
    );
  }

  // Reject prototype-pollution keys and non-local per-URL targets
  fs.writeFileSync(
    pinsFile,
    '{"schemaVersion":"a11y-pins/v1","__proto__":{"polluted":true}}',
    "utf8",
  );
  assert.throws(
    () => loadDeterministicPins({ gateDir, workspaceDir }),
    (err) => err instanceof CaptureError && err.code === "ERR_INVALID_PINS",
  );

  fs.writeFileSync(
    pinsFile,
    JSON.stringify({
      ...validPins,
      perUrl: { "https://evil.example.com/": { retries: 0 } },
    }),
    "utf8",
  );
  assert.throws(
    () => loadDeterministicPins({ gateDir, workspaceDir }),
    (err) => err instanceof CaptureError,
  );
});

// --- Slice 3: resolveDeterministicScanPlan and anti-override enforcement (A11Y-2.4) ---

test("A11Y-2.4: resolveDeterministicScanPlan resolves per-URL rule/timing pins and rejects PR config, tool version, retry, and env-var overrides", (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  const pinsFile = path.join(gateDir, "pins.json");
  fs.writeFileSync(
    pinsFile,
    JSON.stringify({
      schemaVersion: "a11y-pins/v1",
      retries: 0,
      numberOfRuns: 1,
      axeCliVersion: "4.10.2",
      axeCoreVersion: "4.10.2",
      lhciCliVersion: "0.15.1",
      tags: ["wcag2a", "wcag21a", "wcag22a"],
      rules: ["label-content-name-mismatch"],
      timings: {
        waitOnTimeoutMs: 20000,
        pollIntervalMs: 250,
        urlProbeTimeoutMs: 6000,
        scanTimeoutMs: 30000,
        settleDelayMs: 0,
      },
      perUrl: {
        "http://localhost:4173/checkout": {
          tags: ["wcag2a", "wcag21a", "wcag22a", "best-practice"],
          rules: ["label-content-name-mismatch", "region"],
          timings: {
            waitOnTimeoutMs: 35000,
            settleDelayMs: 50,
          },
        },
      },
    }),
    "utf8",
  );

  const pins = loadDeterministicPins({ gateDir, workspaceDir });
  const baseConfig = {
    ui: true,
    build: "npm run build",
    preview: "npm run preview",
    urls: ["http://localhost:4173/", "http://localhost:4173/checkout"],
    waitOn: "http://localhost:4173/healthz",
    waitOnTimeoutMs: DEFAULT_WAIT_ON_TIMEOUT_MS, // default from classify.js when omitted in .a11y.yml
    viewport: { width: 1280, height: 720 },
    startingState: null,
  };
  const matchingTools = {
    axeCliVersion: "4.10.2",
    axeCoreVersion: "4.10.2",
    lhciCliVersion: "0.15.1",
  };

  const plan = resolveDeterministicScanPlan({
    config: baseConfig,
    pins,
    tools: matchingTools,
    runnerEnv: { PATH: "/usr/bin" },
  });

  assert.equal(plan.retries, 0);
  assert.equal(plan.numberOfRuns, 1);
  assert.equal(plan.readiness.waitOnTimeoutMs, 20000);
  assert.equal(plan.readiness.pollIntervalMs, 250);
  assert.equal(plan.urls.length, 2);

  assert.deepEqual(plan.urls[0].tags, ["wcag2a", "wcag21a", "wcag22a"]);
  assert.deepEqual(plan.urls[0].rules, ["label-content-name-mismatch"]);
  assert.equal(plan.urls[0].timings.waitOnTimeoutMs, 20000);
  assert.equal(plan.urls[0].timings.settleDelayMs, 0);

  assert.deepEqual(plan.urls[1].tags, ["wcag2a", "wcag21a", "wcag22a", "best-practice"]);
  assert.deepEqual(plan.urls[1].rules, ["label-content-name-mismatch", "region"]);
  assert.equal(plan.urls[1].timings.waitOnTimeoutMs, 35000);
  assert.equal(plan.urls[1].timings.settleDelayMs, 50);
  assert.equal(plan.urls[1].timings.scanTimeoutMs, 30000);

  // Reject retries > 0 at runtime
  assert.throws(
    () =>
      resolveDeterministicScanPlan({
        config: baseConfig,
        pins,
        tools: matchingTools,
        retries: 1,
      }),
    (err) => err instanceof CaptureError && err.code === "ERR_RETRY_FORBIDDEN",
  );

  // Reject PR config overrides (retries, axeVersion, lhciVersion, tags, rules, timing overrides)
  for (const badCfgPatch of [
    { retries: 2 },
    { axeVersion: "4.14.0" },
    { lhciVersion: "0.14.0" },
    { tags: ["wcag2a"] },
    { rules: ["region"] },
    { pollIntervalMs: 10 },
    { waitOnTimeoutMs: 99999 },
  ]) {
    assert.throws(
      () =>
        resolveDeterministicScanPlan({
          config: { ...baseConfig, ...badCfgPatch },
          pins,
          tools: matchingTools,
        }),
      (err) => err instanceof CaptureError,
      `expected rejection for config override ${JSON.stringify(badCfgPatch)}`,
    );
  }

  // Explicit .a11y.yml wait_on_timeout matching default still fails when pinned to 20000
  assert.throws(
    () =>
      resolveDeterministicScanPlan({
        config: baseConfig,
        pins,
        tools: matchingTools,
        configWaitOnTimeoutExplicit: true,
      }),
    (err) => err instanceof CaptureError && err.code === "ERR_PIN_OVERRIDE",
  );

  // Reject runtime tool version mismatch against committed pins
  assert.throws(
    () =>
      resolveDeterministicScanPlan({
        config: baseConfig,
        pins,
        tools: { ...matchingTools, axeCoreVersion: "4.14.0" },
      }),
    (err) => err instanceof CaptureError && err.code === "ERR_PIN_OVERRIDE",
  );
  assert.throws(
    () =>
      resolveDeterministicScanPlan({
        config: baseConfig,
        pins,
        tools: { ...matchingTools, lhciCliVersion: "0.14.0" },
      }),
    (err) => err instanceof CaptureError && err.code === "ERR_PIN_OVERRIDE",
  );

  // Reject ad-hoc env var overrides in runnerEnv or containerEnv
  for (const envKey of [
    "A11Y_RETRIES",
    "AXE_RETRIES",
    "LHCI_RETRIES",
    "A11Y_AXE_VERSION",
    "A11Y_LHCI_VERSION",
    "A11Y_TAGS",
    "A11Y_RULES",
    "A11Y_POLL_INTERVAL_MS",
    "A11Y_WAIT_ON_TIMEOUT",
    "A11Y_PINS_PATH",
    "LHCI_COLLECT__NUMBER_OF_RUNS",
  ]) {
    assert.throws(
      () =>
        resolveDeterministicScanPlan({
          config: baseConfig,
          pins,
          tools: matchingTools,
          runnerEnv: { PATH: "/usr/bin", [envKey]: "override" },
        }),
      (err) => err instanceof CaptureError && err.code === "ERR_PIN_OVERRIDE",
      `expected ERR_PIN_OVERRIDE for env override '${envKey}'`,
    );
  }
});

// --- Slice 4: Zero silent retry-to-green + byte-identical normalized verdict input across runs (A11Y-2.4) ---

test("A11Y-2.4: runCapture rejects pin overrides/retries before container launch and enforces zero silent retry-to-green on flaky preview or scanner failures", async (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  const pinsFile = path.join(gateDir, "pins.json");
  fs.writeFileSync(
    pinsFile,
    JSON.stringify({
      schemaVersion: "a11y-pins/v1",
      retries: 0,
      numberOfRuns: 1,
      axeCliVersion: "4.14.0",
      axeCoreVersion: "4.14.0",
      lhciCliVersion: "0.15.1",
      tags: ["wcag2a", "wcag21a", "wcag22a"],
      timings: {
        waitOnTimeoutMs: 1000,
        pollIntervalMs: 5,
        urlProbeTimeoutMs: 800,
        scanTimeoutMs: 2500,
        settleDelayMs: 0,
      },
      perUrl: {
        "http://localhost:4173/checkout": {
          rules: ["label-content-name-mismatch"],
          timings: { settleDelayMs: 1 },
        },
      },
    }),
    "utf8",
  );

  const tools = makePinnedTools(root, {
    axeCliVersion: "4.14.0",
    axeCoreVersion: "4.14.0",
    lhciCliVersion: "0.15.1",
  });

  // 1. Runtime retry/env override aborts BEFORE launching container or scanners
  let overrideContainerStarted = false;
  const overrideRes = await runCapture({
    config: {
      ui: true,
      build: "npm run build",
      preview: "npm run preview",
      urls: ["http://localhost:4173/"],
      waitOn: null,
      waitOnTimeoutMs: DEFAULT_WAIT_ON_TIMEOUT_MS,
      viewport: { width: 1280, height: 720 },
      startingState: null,
    },
    evidenceRoot: path.join(root, "ev-override"),
    workspaceDir,
    gateDir,
    copyWorkspace: false,
    port: 45310,
    runId: "90001",
    attempt: 1,
    commitSha: "c".repeat(40),
    runnerEnv: { PATH: "/usr/bin", A11Y_RETRIES: "2" },
    tools,
    containerRunner: {
      start: async () => {
        overrideContainerStarted = true;
        return { containerId: "never" };
      },
      inspect: async () => ({ running: true, exitCode: null }),
      logs: async () => "",
      remove: async () => {},
    },
  });
  assert.equal(overrideRes.ok, false);
  assert.equal(overrideContainerStarted, false);
  assert.equal(overrideRes.manifest.toolError, true);
  assert.match(fs.readFileSync(overrideRes.stageErrorsLogPath, "utf8"), /A11Y_RETRIES/);

  // 2. Flaky scanner & flaky URL probe: call 1 fails, call 2 would succeed -> MUST NOT retry!
  let urlProbeHits = 0;
  const transport = createInMemoryHttpTransport((req, res) => {
    if (req.url === "/checkout") {
      urlProbeHits += 1;
      if (urlProbeHits === 1) {
        res.writeHead(503);
        res.end("transient 503");
        return;
      }
    }
    res.writeHead(200);
    res.end("ok");
  }, "127.0.0.1", 45311);
  t.after(() => transport.close());

  let rootAxeHits = 0;
  let rootLhHits = 0;
  const observedScanTimeouts = [];
  const flakyRes = await runCapture({
    config: {
      ui: true,
      build: "npm run build",
      preview: "npm run preview",
      urls: ["http://localhost:4173/", "http://localhost:4173/checkout"],
      waitOn: "http://localhost:4173/healthz",
      waitOnTimeoutMs: DEFAULT_WAIT_ON_TIMEOUT_MS,
      viewport: { width: 1280, height: 720 },
      startingState: null,
    },
    evidenceRoot: path.join(root, "ev-flaky"),
    workspaceDir,
    gateDir,
    copyWorkspace: false,
    port: 45311,
    runId: "90002",
    attempt: 1,
    commitSha: "d".repeat(40),
    sleepFn: async () => {},
    timestamp: () => "2026-12-15T19:40:00.000Z",
    runnerEnv: { PATH: "/usr/bin" },
    tools,
    httpRequest: transport.httpRequest,
    containerRunner: {
      start: async () => ({ containerId: "cid-flaky" }),
      inspect: async () => ({ running: true, exitCode: null }),
      logs: async () => "",
      remove: async () => {},
    },
    scannerRunner: {
      runAxe: async ({ args, timeoutMs }) => {
        observedScanTimeouts.push(timeoutMs);
        rootAxeHits += 1;
        if (rootAxeHits === 1) {
          return { exitCode: 1, stdout: "", stderr: "ETIMEDOUT transient axe error" };
        }
        fs.writeFileSync(path.join(args.dir, args.save), JSON.stringify([{ url: args.url, violations: [] }]));
        return { exitCode: 0, renderedTextLength: 18, stdout: "", stderr: "" };
      },
      runLighthouse: async ({ args, cwd, timeoutMs }) => {
        observedScanTimeouts.push(timeoutMs);
        rootLhHits += 1;
        if (rootLhHits === 1) {
          return { exitCode: 1, stdout: "", stderr: "ETIMEDOUT transient lhci error" };
        }
        const lhDir = path.join(cwd, ".lighthouseci");
        fs.mkdirSync(lhDir, { recursive: true });
        fs.writeFileSync(path.join(lhDir, "lhr-1.json"), JSON.stringify({ finalDisplayedUrl: args.url, categories: { accessibility: { score: 1 } } }));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  });

  assert.equal(flakyRes.ok, false);
  assert.equal(flakyRes.manifest.toolError, true);
  assert.equal(rootAxeHits, 1, "axe must run exactly once on / without silent retry-to-green");
  assert.equal(rootLhHits, 1, "lighthouse must run exactly once on / without silent retry-to-green");
  assert.equal(urlProbeHits, 1, "per-URL HTTP 503 on /checkout must fail closed without retrying");
  assert.deepEqual(observedScanTimeouts, [2500, 2500]);
  assert.equal(flakyRes.manifest.toolVersions.deterministicPins.retries, 0);
  assert.equal(flakyRes.manifest.toolVersions.deterministicPins.numberOfRuns, 1);
  assert.equal(flakyRes.manifest.toolVersions.deterministicPins.pinsDigest, loadDeterministicPins({ gateDir, workspaceDir }).pinsDigest);
});

test("A11Y-2.4: identical commit and rendered output across two independent runs yield byte-identical canonical JSON outcomes via normalizeDeterministicVerdictInput", async (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  fs.writeFileSync(
    path.join(gateDir, "pins.json"),
    JSON.stringify({
      schemaVersion: "a11y-pins/v1",
      retries: 0,
      numberOfRuns: 1,
      axeCliVersion: "4.10.2",
      axeCoreVersion: "4.10.2",
      lhciCliVersion: "0.15.1",
      tags: ["wcag2a", "wcag21a", "wcag22a"],
      rules: ["label-content-name-mismatch"],
      timings: {
        waitOnTimeoutMs: 5000,
        pollIntervalMs: 5,
        urlProbeTimeoutMs: 3000,
        scanTimeoutMs: 10000,
        settleDelayMs: 0,
      },
    }),
    "utf8",
  );

  const tools = makePinnedTools(root, {
    axeCliVersion: "4.10.2",
    axeCoreVersion: "4.10.2",
    lhciCliVersion: "0.15.1",
  });

  const executeRun = async ({ port, runId, attempt, runTimestamp, fetchTime, timingMs, scoreDelta = 0 }) => {
    const evidenceRoot = path.join(root, `evidence-${runId}-${attempt}`);
    const transport = createInMemoryHttpTransport((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/landing?v=1" });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("<main><h1>Stable</h1></main>");
    }, "127.0.0.1", port);
    t.after(() => transport.close());

    const result = await runCapture({
      config: {
        ui: true,
        build: "npm run build",
        preview: "npm run preview",
        urls: ["http://localhost:4173/checkout", "http://localhost:4173/redirect#/app"],
        waitOn: "http://localhost:4173/",
        waitOnTimeoutMs: DEFAULT_WAIT_ON_TIMEOUT_MS,
        viewport: { width: 1280, height: 720 },
        startingState: "signed-out",
      },
      evidenceRoot,
      workspaceDir,
      gateDir,
      copyWorkspace: false,
      port,
      runId,
      attempt,
      commitSha: "e".repeat(40),
      sleepFn: async () => {},
      timestamp: () => runTimestamp,
      runnerEnv: { PATH: "/usr/bin" },
      tools,
      httpRequest: transport.httpRequest,
      containerRunner: {
        start: async () => ({ containerId: `cid-${runId}-${attempt}` }),
        inspect: async () => ({ running: true, exitCode: null }),
        logs: async () => "",
        remove: async () => {},
      },
      scannerRunner: {
        runAxe: async ({ args }) => {
          const outPath = path.join(args.dir, args.save);
          const targetUrl = args.url;
          const isExtra = args.rules?.includes("label-content-name-mismatch");
          const violations =
            !isExtra && targetUrl.includes("/checkout")
              ? [
                  {
                    id: "image-alt",
                    impact: "critical",
                    tags: ["wcag2a", "wcag111"],
                    description: "img alt",
                    help: "Images must have alternate text",
                    helpUrl: "https://dequeuniversity.com/rules/axe/4.10/image-alt",
                    nodes: [
                      {
                        impact: "critical",
                        target: ["img.hero"],
                        html: `<img src="${targetUrl}/hero.png">`,
                        failureSummary: `Fix at ${targetUrl}`,
                      },
                    ],
                  },
                ]
              : [];
          fs.writeFileSync(
            outPath,
            JSON.stringify([
              {
                url: targetUrl,
                timestamp: runTimestamp,
                testEngine: { name: "axe-core", version: "4.10.2" },
                violations,
                passes: [{ id: "document-title" }, { id: "html-has-lang" }],
              },
            ]),
            "utf8",
          );
          return { exitCode: 0, renderedTextLength: 18, stdout: `scanned in ${timingMs}ms`, stderr: "" };
        },
        runLighthouse: async ({ args, cwd }) => {
          const lhDir = path.join(cwd, ".lighthouseci");
          fs.mkdirSync(lhDir, { recursive: true });
          const urlArg = args.url;
          const baseScore = urlArg.includes("/checkout") ? 0.88 : 0.99;
          const score = Math.max(0, Math.min(1, baseScore + scoreDelta));
          fs.writeFileSync(
            path.join(lhDir, "lhr-1.json"),
            JSON.stringify({
              lighthouseVersion: "12.0.0",
              fetchTime,
              requestedUrl: urlArg,
              finalDisplayedUrl: urlArg,
              timing: { total: timingMs },
              categories: {
                accessibility: {
                  score,
                  auditRefs: [{ id: "image-alt", weight: 10, group: "a11y-names-labels" }],
                },
              },
              audits: {
                "image-alt": {
                  id: "image-alt",
                  score: urlArg.includes("/checkout") ? 0 : 1,
                  scoreDisplayMode: "binary",
                  numericValue: timingMs,
                },
              },
            }),
            "utf8",
          );
          return { exitCode: 0, stdout: `lhci elapsed=${timingMs}ms`, stderr: "" };
        },
      },
    });
    return result;
  };

  const run1 = await executeRun({
    port: 45312,
    runId: "11001",
    attempt: 1,
    runTimestamp: "2026-12-15T10:00:00.000Z",
    fetchTime: "2026-12-15T10:00:04.123Z",
    timingMs: 842.5,
  });
  const run2 = await executeRun({
    port: 45313,
    runId: "22002",
    attempt: 3,
    runTimestamp: "2026-12-16T22:15:30.999Z",
    fetchTime: "2026-12-16T22:15:35.789Z",
    timingMs: 1499.1,
  });
  const runDifferentOutput = await executeRun({
    port: 45314,
    runId: "33003",
    attempt: 1,
    runTimestamp: "2026-12-17T08:00:00.000Z",
    fetchTime: "2026-12-17T08:00:02.000Z",
    timingMs: 700,
    scoreDelta: -0.1,
  });

  assert.equal(run1.ok, true);
  assert.equal(run2.ok, true);
  assert.notEqual(run1.manifestSha256, run2.manifestSha256, "raw manifests intentionally carry runId/timestamp");

  const norm1 = normalizeDeterministicVerdictInput(run1);
  const norm2 = normalizeDeterministicVerdictInput(run2);
  const normDiff = normalizeDeterministicVerdictInput(runDifferentOutput);

  assert.equal(JSON.stringify(norm1), JSON.stringify(norm2));
  assert.equal(sha256Bytes(JSON.stringify(norm1)), sha256Bytes(JSON.stringify(norm2)));
  assert.deepEqual(norm1, norm2);

  // Confirm ephemeral port in actualUrl and axe/lighthouse URLs was normalized back to declared origin
  const redirectNorm = norm1.records.find((r) => r.declaredUrl === "http://localhost:4173/redirect#/app");
  assert.equal(redirectNorm.actualUrl, "http://localhost:4173/landing?v=1#/app");
  assert.equal(redirectNorm.lighthouse.requestedUrl, redirectNorm.actualUrl);
  assert.equal(redirectNorm.lighthouse.finalDisplayedUrl, redirectNorm.actualUrl);

  // Confirm different rendered score yields distinct canonical outcome
  assert.notEqual(JSON.stringify(norm1), JSON.stringify(normDiff));
});

test("A11Y-2.4: failed runs with different ephemeral ports/timestamps normalize to byte-identical failure outcomes, and CLI enforces --pins and rejects explicit config timeout overrides", async (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  const pinsPath = path.join(gateDir, "custom-pins.json");
  fs.writeFileSync(
    pinsPath,
    JSON.stringify({
      schemaVersion: "a11y-pins/v1",
      retries: 0,
      numberOfRuns: 1,
      axeCliVersion: "4.14.0",
      axeCoreVersion: "4.14.0",
      lhciCliVersion: "0.15.1",
      timings: {
        waitOnTimeoutMs: 50,
        pollIntervalMs: 5,
        urlProbeTimeoutMs: 50,
        scanTimeoutMs: 2000,
      },
    }),
    "utf8",
  );

  const tools = makePinnedTools(root, {
    axeCliVersion: "4.14.0",
    axeCoreVersion: "4.14.0",
    lhciCliVersion: "0.15.1",
  });

  const runFailedReadiness = async ({ port, runId, attempt, runTimestamp }) => {
    let elapsedMs = 0;
    const transport = createInMemoryHttpTransport((_req, res) => {
      res.writeHead(503);
      res.end("down");
    }, "127.0.0.1", port);
    t.after(() => transport.close());

    return runCapture({
      config: {
        ui: true,
        build: "npm run build",
        preview: "npm run preview",
        urls: ["http://localhost:4173/"],
        waitOn: "http://localhost:4173/healthz",
        waitOnTimeoutMs: DEFAULT_WAIT_ON_TIMEOUT_MS,
        viewport: { width: 1280, height: 720 },
        startingState: null,
      },
      evidenceRoot: path.join(root, `ev-fail-${runId}-${attempt}`),
      workspaceDir,
      gateDir,
      pinsPath,
      copyWorkspace: false,
      port,
      runId,
      attempt,
      commitSha: "f".repeat(40),
      sleepFn: async (ms) => { elapsedMs += ms; },
      nowFn: () => elapsedMs,
      timestamp: () => runTimestamp,
      runnerEnv: { PATH: "/usr/bin" },
      tools,
      httpRequest: transport.httpRequest,
      containerRunner: {
        start: async () => ({ containerId: `cid-${runId}` }),
        inspect: async () => ({ running: true, exitCode: null }),
        logs: async () => "still booting",
        remove: async () => {},
      },
    });
  };

  const fail1 = await runFailedReadiness({
    port: 45320,
    runId: "41001",
    attempt: 1,
    runTimestamp: "2026-12-15T09:00:00.000Z",
  });
  const fail2 = await runFailedReadiness({
    port: 45321,
    runId: "41002",
    attempt: 2,
    runTimestamp: "2026-12-15T18:30:00.000Z",
  });

  assert.equal(fail1.ok, false);
  assert.equal(fail2.ok, false);
  assert.equal(fail1.manifest.toolError, true);
  assert.equal(fail2.manifest.toolError, true);
  assert.notEqual(
    fail1.manifest.stageErrors[0].message,
    fail2.manifest.stageErrors[0].message,
    "raw readiness diagnostic includes distinct ephemeral host ports",
  );

  const normFail1 = normalizeDeterministicVerdictInput(fail1);
  const normFail2 = normalizeDeterministicVerdictInput(fail2);
  assert.equal(JSON.stringify(normFail1), JSON.stringify(normFail2));

  // CLI rejects explicit wait_on_timeout in .a11y.yml conflicting with committed pins, and rejects workspace --pins
  const configPath = path.join(workspaceDir, ".a11y.yml");
  fs.writeFileSync(
    configPath,
    'ui: true\nbuild: "npm run build"\npreview: "npm run preview"\nwait_on_timeout: 60000\nurls:\n  - "http://localhost:4173/"\n',
    "utf8",
  );
  const toolsJsonPath = path.join(root, "tools.json");
  fs.writeFileSync(toolsJsonPath, JSON.stringify(tools), "utf8");
  const captureScript = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../scripts/accessibility/capture.js",
  );

  const cliEvidence = path.join(root, "cli-evidence");
  const cliTimeoutOverride = spawnSync(
    process.execPath,
    [
      captureScript,
      "--config",
      configPath,
      "--evidence-root",
      cliEvidence,
      "--workspace",
      workspaceDir,
      "--gate-dir",
      gateDir,
      "--pins",
      pinsPath,
      "--tools-json",
      toolsJsonPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(cliTimeoutOverride.status, 1);
  assert.match(fs.readFileSync(path.join(cliEvidence, "stage-errors.log"), "utf8"), /cannot override committed pin/i);

  const rogueWorkspacePins = path.join(workspaceDir, "pins.json");
  fs.writeFileSync(rogueWorkspacePins, JSON.stringify({ schemaVersion: "a11y-pins/v1", retries: 0 }), "utf8");
  const cliWorkspacePins = spawnSync(
    process.execPath,
    [
      captureScript,
      "--config",
      configPath,
      "--evidence-root",
      path.join(root, "cli-evidence-ws"),
      "--workspace",
      workspaceDir,
      "--gate-dir",
      gateDir,
      "--pins",
      rogueWorkspacePins,
      "--tools-json",
      toolsJsonPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(cliWorkspacePins.status, 1);
  assert.match(
    fs.readFileSync(path.join(root, "cli-evidence-ws", "stage-errors.log"), "utf8"),
    /outside pinned gate directory|workspace/i,
  );
});
