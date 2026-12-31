import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import http from "node:http";
import { Duplex } from "node:stream";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  CaptureError,
  allocateLoopbackPort,
  buildContainerRunArgs,
  createDefaultContainerRunner,
  runCapture,
  sanitizeContainerEnv,
  validateContainerMount,
  verifyBinaryDigest,
  waitForReadiness,
  withPreviewNetwork,
} from "../../scripts/accessibility/capture.js";
import { formatEvidenceGithubOutputs, sha256Bytes, sha256File } from "../../scripts/accessibility/evidence.js";
import { evaluateEvidence } from "../../scripts/accessibility/evaluator.js";

function makeTempDir(t, prefix = "a11y-isolation-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// --- Slice 4: Pre-allocated loopback port & hardened container invocation (A11Y-1.8) ---

test("A11Y-1.8: interrupted Docker startup removes only the container owned by this invocation", async () => {
  const name = "a11y-preview-60005-1";
  const id = "c".repeat(64);
  const labels = new Set();
  for (const sameOwner of [true, false]) {
    let owner;
    const removals = [];
    const runner = createDefaultContainerRunner((command, args, options) => {
      assert.equal(command, "docker");
      assert.equal(options.shell, false);
      if (args[0] === "run") {
        const index = args.indexOf("--label");
        assert.ok(index > 0 && index < args.indexOf("node:22"));
        const label = args[index + 1];
        assert.match(label, /^a11y\.capture=[0-9a-f-]{36}$/);
        labels.add(label);
        owner = label.split("=")[1];
        throw new Error("launch interrupted");
      }
      if (args[0] === "inspect") {
        assert.equal(args.at(-1), name);
        assert.match(args[args.indexOf("--format") + 1], /\.Id.*\.Config\.Labels.*a11y\.capture/);
        return `${id} ${sameOwner ? owner : "different-owner"}\n`;
      }
      removals.push(args);
    });
    await assert.rejects(runner.start(["run", "-d", "--name", name, "node:22"]), /launch interrupted/);
    if (sameOwner) await runner.remove(name);
    else await assert.rejects(runner.remove(name), /ownership/);
    assert.deepEqual(removals, sameOwner ? [["rm", "-f", id]] : []);
  }
  assert.equal(labels.size, 2);
});

test("A11Y-1.5: readiness cannot accept a late response or give each redirect a fresh deadline", async () => {
  let now = 0;
  const timeouts = [];
  const result = await waitForReadiness({
    waitOnUrl: "http://localhost:4173/start",
    hostPort: 45678,
    timeoutMs: 30,
    nowFn: () => now,
    httpRequest: (options, respond) => {
      timeouts.push(options.timeout);
      const request = new EventEmitter();
      request.end = () => {
        now += 20;
        respond(options.path === "/start"
          ? { statusCode: 302, headers: { location: "/ready" } }
          : { statusCode: 200, headers: {} });
      };
      return request;
    },
  });
  assert.equal(result.ready, false);
  assert.equal(result.pollOutcome, "timeout");
  assert.deepEqual(timeouts, [30, 10]);
});

test("A11Y-1.5: both browsers can connect directly only to the approved HTTP preview port", async () => {
  const url = "http://127.0.0.1:45123/about?x=1#content";
  const args = { url, chromeOptions: ["window-size=1280,720"], settings: { onlyCategories: ["accessibility"] } };
  let proxy;
  const probe = () => new Promise((resolve, reject) => {
    const req = http.get(proxy, { agent: false, path: "http://127.0.0.1:45124/blocked" }, resolve);
    req.on("error", reject);
    req.setTimeout(2000, () => req.destroy(new Error("timeout")));
  });
  await assert.rejects(withPreviewNetwork(args, async (locked) => {
    const [windowSize, server, bypass] = locked.chromeOptions;
    assert.equal(windowSize, "window-size=1280,720");
    assert.match(server, /^proxy-server=http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(bypass, "proxy-bypass-list=<-loopback>;http://127.0.0.1:45123");
    assert.equal(locked.settings.chromeFlags, `--${server} --${bypass}`);
    assert.deepEqual(locked.settings.onlyCategories, ["accessibility"]);
    proxy = new URL(server.slice("proxy-server=".length));
    await assert.rejects(probe(), { code: "ECONNRESET" });
    throw new Error("scanner failed");
  }), /scanner failed/);
  await assert.rejects(probe(), { code: "ECONNREFUSED" });
  await assert.rejects(withPreviewNetwork({ url: "https://example.org/" }, assert.fail), /http/i);
});

test("A11Y-1.8: allocateLoopbackPort allocates an ephemeral loopback TCP port on 127.0.0.1", async () => {
  const port = await allocateLoopbackPort();
  assert.equal(Number.isInteger(port), true);
  assert.equal(port >= 1 && port <= 65535, true);
});

test("A11Y-1.8: buildContainerRunArgs enforces unprivileged non-root container flags, loopback-only port bind, build+preview in container, and stripped env", (t) => {
  const root = makeTempDir(t);
  const runnerTemp = path.join(root, "runner-temp");
  const gateDir = path.join(runnerTemp, "gate");
  const evidenceRoot = path.join(runnerTemp, "evidence");
  const workspaceCopy = path.join(root, "isolated-workspace");
  fs.mkdirSync(gateDir, { recursive: true });
  fs.mkdirSync(evidenceRoot, { recursive: true });
  fs.mkdirSync(workspaceCopy, { recursive: true });

  const args = buildContainerRunArgs({
    image: "node:22.14.0-bookworm-slim",
    containerName: "a11y-preview-100-1",
    hostPort: 45123,
    containerPort: 4173,
    workspaceDir: workspaceCopy,
    gateDir,
    evidenceRoot,
    user: "1001:127",
    buildCommand: "npm ci && npm run build",
    previewCommand: "npm run preview -- --port 4173",
    env: {
      NODE_ENV: "production",
      GITHUB_TOKEN: "ghs_secret_token",
      GITHUB_OUTPUT: "/tmp/runner/github_output",
      GITHUB_ENV: "/tmp/runner/github_env",
      ACTIONS_RUNTIME_TOKEN: "act_secret",
      RUNNER_TEMP: runnerTemp,
      GH_TOKEN: "ghp_secret",
      NPM_TOKEN: "npm_secret",
      AWS_SECRET_ACCESS_KEY: "aws_secret",
      NODE_OPTIONS: "--require=/evil.js",
    },
    runnerEnv: {
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: path.join(root, "GITHUB_OUTPUT"),
    },
  });

  assert.equal(args[0], "run");
  assert.equal(args.includes("-d"), true);
  assert.equal(args.includes("--cap-drop=ALL"), true);
  assert.equal(args.includes("--security-opt=no-new-privileges"), true);
  assert.equal(args.includes("--read-only"), true);
  assert.equal(args.includes("--init"), true);

  const userIdx = args.indexOf("--user");
  assert.notEqual(userIdx, -1);
  assert.equal(args[userIdx + 1], "1001:127");

  const portIdx = args.indexOf("-p");
  assert.notEqual(portIdx, -1);
  assert.equal(args[portIdx + 1], "127.0.0.1:45123:4173");

  // Confirm no privileged / host network flags
  assert.equal(args.includes("--privileged"), false);
  assert.equal(args.some((a) => a.startsWith("--network=host") || a === "host"), false);
  assert.equal(args.some((a) => a.startsWith("--cap-add")), false);

  // Confirm runner control vars / GITHUB_* / tokens stripped from --env
  const envValues = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--env") {
      envValues.push(args[i + 1]);
    }
  }
  assert.equal(envValues.includes("NODE_ENV=production"), true);
  assert.equal(envValues.includes("PORT=4173"), true);
  assert.equal(envValues.includes("HOST=0.0.0.0"), true);
  for (const forbiddenPrefix of [
    "GITHUB_",
    "ACTIONS_",
    "RUNNER_",
    "GH_TOKEN=",
    "NPM_TOKEN=",
    "AWS_SECRET_ACCESS_KEY=",
    "NODE_OPTIONS=",
  ]) {
    assert.equal(
      envValues.some((entry) => entry.startsWith(forbiddenPrefix)),
      false,
      `forbidden env '${forbiddenPrefix}' leaked into container --env`,
    );
  }

  // Confirm both build & preview commands are passed cleanly as discrete container args after image
  const imgIdx = args.indexOf("node:22.14.0-bookworm-slim");
  assert.notEqual(imgIdx, -1);
  const cmdSlice = args.slice(imgIdx + 1);
  assert.equal(cmdSlice[0], "sh");
  assert.equal(cmdSlice[1], "-ec");
  assert.equal(cmdSlice.includes("npm ci && npm run build"), true);
  assert.equal(cmdSlice.includes("npm run preview -- --port 4173"), true);

  // Also test sanitizeContainerEnv directly
  const cleaned = sanitizeContainerEnv({
    SAFE_FLAG: "1",
    GITHUB_STEP_SUMMARY: "/tmp/summary",
    MY_API_TOKEN: "secret",
    PRIVATE_KEY_PEM: "pem",
  });
  assert.deepEqual(cleaned, { SAFE_FLAG: "1" });
});

test("A11Y-1.8: buildContainerRunArgs and validateContainerMount fail closed on root user, forbidden mounts, symlinks, and dangerous flags", (t) => {
  const root = makeTempDir(t);
  const runnerTemp = path.join(root, "runner-temp");
  const gateDir = path.join(runnerTemp, "gate");
  const evidenceRoot = path.join(runnerTemp, "evidence");
  const workspaceCopy = path.join(root, "isolated-workspace");
  const githubOutputFile = path.join(root, "control", "GITHUB_OUTPUT");
  fs.mkdirSync(gateDir, { recursive: true });
  fs.mkdirSync(evidenceRoot, { recursive: true });
  fs.mkdirSync(workspaceCopy, { recursive: true });
  fs.mkdirSync(path.dirname(githubOutputFile), { recursive: true });
  fs.writeFileSync(githubOutputFile, "", "utf8");

  const baseOpts = {
    image: "node:22.14.0-bookworm-slim",
    containerName: "a11y-preview-100-1",
    hostPort: 45123,
    containerPort: 4173,
    workspaceDir: workspaceCopy,
    gateDir,
    evidenceRoot,
    user: "1001:127",
    buildCommand: "npm run build",
    previewCommand: "npm run preview",
    runnerEnv: {
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: githubOutputFile,
    },
  };

  // Root users rejected
  for (const badUser of ["0", "0:0", "root", "root:root", "1000:0", "0:1000", ""]) {
    assert.throws(
      () => buildContainerRunArgs({ ...baseOpts, user: badUser }),
      /root|user/i,
      `expected root/invalid user rejection for '${badUser}'`,
    );
  }

  // Unpinned :latest image rejected
  assert.throws(
    () => buildContainerRunArgs({ ...baseOpts, image: "node:latest" }),
    /image|latest/i,
  );

  // Forbidden mounts fail closed
  const forbiddenSources = [
    gateDir,
    path.join(gateDir, "capture.js"),
    evidenceRoot,
    path.join(evidenceRoot, "manifest.json"),
    runnerTemp, // parent of gateDir & evidenceRoot!
    "/var/run/docker.sock",
    "/run/docker.sock",
    "/var/run",
    githubOutputFile,
    path.join(root, ".ssh"),
    path.join(root, ".aws"),
    path.join(root, ".docker"),
    path.join(root, ".npmrc"),
    path.join(root, ".env"),
    "/etc/shadow",
    "/",
  ];

  for (const badSrc of forbiddenSources) {
    assert.throws(
      () =>
        buildContainerRunArgs({
          ...baseOpts,
          extraMounts: [{ source: badSrc, target: "/mnt/leak" }],
        }),
      /mount|forbidden|gate|evidence|docker\.sock|secret|github/i,
      `expected forbidden mount rejection for '${badSrc}'`,
    );
  }

  // Workspace overlapping gateDir or evidenceRoot rejected
  assert.throws(() =>
    buildContainerRunArgs({ ...baseOpts, workspaceDir: gateDir }),
  );
  assert.throws(() =>
    buildContainerRunArgs({ ...baseOpts, workspaceDir: runnerTemp }),
  );

  // Symlink mount pointing to gateDir rejected
  const symMount = path.join(root, "sym-to-gate");
  fs.symlinkSync(gateDir, symMount);
  assert.throws(
    () =>
      validateContainerMount(
        { source: symMount, target: "/mnt/sym" },
        { gateDir, evidenceRoot, runnerEnv: baseOpts.runnerEnv },
      ),
    (error) => error.code === "ERR_SYMLINK_MOUNT" && /symlink.*mount/i.test(error.message),
  );

  // Dangerous extraArgs rejected
  for (const badArg of [
    ["--privileged"],
    ["--cap-add=NET_ADMIN"],
    ["--network=host"],
    ["--env-file", "/tmp/secrets.env"],
    ["--env", "GITHUB_TOKEN=abc"],
    ["-e", "GH_TOKEN=abc"],
  ]) {
    assert.throws(
      () => buildContainerRunArgs({ ...baseOpts, extraArgs: badArg }),
      /forbidden|disallowed|flag/i,
    );
  }
});

// --- Slice 5: Browser & driver SHA-256 verification before scanning (A11Y-1.7) ---

test("A11Y-1.7: verifyBinaryDigest accepts matching pinned browser/driver digests and fails closed on tampered, missing, or version-drifted binaries", (t) => {
  const root = makeTempDir(t);
  const chromeReal = path.join(root, "chrome-bin");
  const driverBin = path.join(root, "chromedriver");
  const chromeBytes = Buffer.from("#!/bin/sh\necho Chromium 131.0.6778.85\n", "utf8");
  const driverBytes = Buffer.from("#!/bin/sh\necho ChromeDriver 131.0.6778.85\n", "utf8");
  fs.writeFileSync(chromeReal, chromeBytes, { mode: 0o755 });
  fs.writeFileSync(driverBin, driverBytes, { mode: 0o755 });

  // Wrapper symlink (like /usr/bin/google-chrome -> real binary) resolves to real binary bytes
  const chromeLink = path.join(root, "google-chrome");
  fs.symlinkSync(chromeReal, chromeLink);

  const expectedChromeSha = sha256Bytes(chromeBytes);
  const expectedDriverSha = sha256Bytes(driverBytes);

  const verifiedBrowser = verifyBinaryDigest({
    name: "chromium",
    binaryPath: chromeLink,
    expectedSha256: expectedChromeSha,
    expectedVersion: "131.0.6778.85",
    actualVersion: "131.0.6778.85",
  });
  assert.equal(verifiedBrowser.verified, true);
  assert.equal(verifiedBrowser.sha256, expectedChromeSha);
  assert.equal(verifiedBrowser.version, "131.0.6778.85");

  const verifiedDriver = verifyBinaryDigest({
    name: "chromedriver",
    binaryPath: driverBin,
    expectedSha256: expectedDriverSha,
    expectedVersion: "131.0.6778.85",
    actualVersion: "131.0.6778.85",
  });
  assert.equal(verifiedDriver.verified, true);
  assert.equal(verifiedDriver.sha256, expectedDriverSha);

  // Tamper driver binary -> must reject with ERR_BINARY_DIGEST_MISMATCH
  fs.writeFileSync(driverBin, "#!/bin/sh\necho PWNED\n", { mode: 0o755 });
  assert.throws(
    () =>
      verifyBinaryDigest({
        name: "chromedriver",
        binaryPath: driverBin,
        expectedSha256: expectedDriverSha,
        expectedVersion: "131.0.6778.85",
        actualVersion: "131.0.6778.85",
      }),
    (err) => err instanceof CaptureError && err.code === "ERR_BINARY_DIGEST_MISMATCH",
  );

  // Version mismatch -> must reject
  assert.throws(
    () =>
      verifyBinaryDigest({
        name: "chromium",
        binaryPath: chromeLink,
        expectedSha256: expectedChromeSha,
        expectedVersion: "131.0.6778.85",
        actualVersion: "132.0.0.0",
      }),
    (err) => err instanceof CaptureError && err.code === "ERR_BINARY_VERSION_MISMATCH",
  );

  // Missing binary or malformed expected digest -> must reject
  assert.throws(
    () =>
      verifyBinaryDigest({
        name: "chromium",
        binaryPath: path.join(root, "nonexistent"),
        expectedSha256: expectedChromeSha,
      }),
    (err) => err instanceof CaptureError && err.code === "ERR_BINARY_MISSING",
  );
  assert.throws(
    () =>
      verifyBinaryDigest({
        name: "chromium",
        binaryPath: chromeLink,
        expectedSha256: "not-a-sha256",
      }),
    (err) => err instanceof CaptureError && err.code === "ERR_INVALID_DIGEST",
  );
});

// --- Slice 7: Cleanup-before-digest ordering, tampered binary halt, redirect isolation, and real child-process isolation seam (A11Y-1.7, A11Y-1.8) ---

function createStubHttpTransport(handler, port) {
  const server = http.createServer(handler);
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = () => {
    let clientSide;
    let serverSide;
    const init = (s) => {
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
    init(clientSide);
    init(serverSide);
    serverSide.remoteAddress = "127.0.0.1";
    queueMicrotask(() => server.emit("connection", serverSide));
    return clientSide;
  };
  return {
    httpRequest(options, cb) {
      if (options.hostname !== "127.0.0.1" || Number(options.port) !== Number(port)) {
        const req = new EventEmitter();
        req.destroyed = false;
        req.destroy = () => {
          req.destroyed = true;
          return req;
        };
        req.end = () => {
          queueMicrotask(() => req.emit("error", Object.assign(new Error("ECONNREFUSED"), { code: "ECONNREFUSED" })));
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

function makePinnedTools(root) {
  const browserPath = path.join(root, "bin", "chromium");
  const driverPath = path.join(root, "bin", "chromedriver");
  fs.mkdirSync(path.dirname(browserPath), { recursive: true });
  const browserBytes = Buffer.from("#!/bin/sh\necho Chromium\n");
  const driverBytes = Buffer.from("#!/bin/sh\necho ChromeDriver\n");
  fs.writeFileSync(browserPath, browserBytes, { mode: 0o755 });
  fs.writeFileSync(driverPath, driverBytes, { mode: 0o755 });
  return {
    browserPath,
    driverPath,
    tools: {
      axeCliVersion: "4.14.0",
      axeCoreVersion: "4.14.0",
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
    },
  };
}

test("A11Y-1.5 / A11Y-1.7 / A11Y-1.8: tampered driver binary aborts BEFORE container launch/scanning, off-origin redirect is blocked before scanning, and container cleanup runs BEFORE digesting on both success and failure", async (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  const { driverPath, tools } = makePinnedTools(root);
  fs.writeFileSync(driverPath, "#!/bin/sh\necho TAMPERED\n", { mode: 0o755 });

  let containerStarted = false;
  let scannerInvoked = false;
  const tamperedRes = await runCapture({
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
    evidenceRoot: path.join(root, "evidence-tampered"),
    workspaceDir,
    gateDir,
    copyWorkspace: false,
    port: 45201,
    runId: "60001",
    attempt: 1,
    commitSha: "4".repeat(40),
    tools,
    containerRunner: {
      start: async () => {
        containerStarted = true;
        return { containerId: "never" };
      },
      inspect: async () => ({ running: true, exitCode: null }),
      logs: async () => "",
      remove: async () => {},
    },
    scannerRunner: {
      runAxe: async () => {
        scannerInvoked = true;
        return { exitCode: 0, renderedTextLength: 18, stdout: "", stderr: "" };
      },
      runLighthouse: async () => {
        scannerInvoked = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  });

  assert.equal(tamperedRes.ok, false);
  assert.equal(containerStarted, false, "tampered driver must fail before starting container");
  assert.equal(scannerInvoked, false, "tampered driver must fail before invoking any scanner");
  assert.match(fs.readFileSync(tamperedRes.stageErrorsLogPath, "utf8"), /SHA-256 mismatch/i);

  // Verify container remove occurs strictly BEFORE raw report digesting & manifest.json creation
  const { tools: cleanTools } = makePinnedTools(path.join(root, "clean"));
  const evidenceOk = path.join(root, "evidence-ok");
  const transport = createStubHttpTransport((req, res) => {
    if (req.url === "/evil") {
      res.writeHead(302, { Location: "https://evil.example.com/phish" });
      res.end();
      return;
    }
    res.writeHead(200);
    res.end("ok");
  }, 45202);
  t.after(() => transport.close());

  const timeline = [];
  const cleanOptions = {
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
    evidenceRoot: evidenceOk,
    workspaceDir,
    gateDir,
    copyWorkspace: false,
    port: 45202,
    runId: "60002",
    attempt: 1,
    commitSha: "5".repeat(40),
    tools: cleanTools,
    httpRequest: transport.httpRequest,
    onEvent: (evt) => timeline.push(evt),
    containerRunner: {
      start: async () => ({ containerId: "cid-60002" }),
      inspect: async () => ({ running: true, exitCode: null }),
      logs: async () => "",
      remove: async () => {
        assert.equal(
          fs.existsSync(path.join(evidenceOk, "manifest.json")),
          false,
          "manifest.json must not exist until container is stopped and removed",
        );
        timeline.push("docker.rm.executed");
      },
    },
    scannerRunner: {
      runAxe: async ({ args }) => {
        timeline.push("scan.axe");
        fs.writeFileSync(path.join(args.dir, args.save), JSON.stringify([{ url: args.url, violations: [] }]));
        return { exitCode: 0, renderedTextLength: 18, stdout: "", stderr: "" };
      },
      runLighthouse: async ({ args, cwd }) => {
        timeline.push("scan.lhci");
        const lhDir = path.join(cwd, ".lighthouseci");
        fs.mkdirSync(lhDir, { recursive: true });
        fs.writeFileSync(path.join(lhDir, "lhr-1.json"), JSON.stringify({ finalDisplayedUrl: args.url, categories: { accessibility: { score: 1 } } }));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  };
  const cleanRes = await runCapture(cleanOptions);
  assert.equal(cleanRes.ok, true);
  assert.equal(cleanRes.manifestSha256, sha256File(cleanRes.manifestPath));
  const rmIdx = timeline.indexOf("docker.rm.executed");
  const digestIdx = timeline.indexOf("digest.finalizing");
  const manifestIdx = timeline.indexOf("manifest.written");
  assert.notEqual(rmIdx, -1);
  assert.notEqual(digestIdx, -1);
  assert.notEqual(manifestIdx, -1);
  assert.equal(rmIdx < digestIdx && digestIdx < manifestIdx, true, `unexpected timeline: ${timeline.join(" -> ")}`);

  function checkFailureOutputs(result, expectedRun) {
    assert.equal(result.ok, false);
    assert.equal(result.manifest.status, "failed");
    assert.equal(result.manifest.toolError, true);
    assert.equal(result.manifestSha256, sha256File(result.manifestPath));
    const outputs = formatEvidenceGithubOutputs({
      manifestSha256: result.manifestSha256,
      uploadMetadata: result.uploadMetadata,
      status: result.manifest.status,
      stageErrorsCount: result.manifest.stageErrors.length,
    });
    assert.match(outputs, /^capture-status=failed$/m);
    assert.match(outputs, new RegExp(`^manifest-sha256=${result.manifestSha256}$`, "m"));
    assert.match(outputs, new RegExp(`^artifact-name=a11y-evidence-${expectedRun}-1$`, "m"));
    assert.match(outputs, /^stage-errors-count=[1-9]\d*$/m);
    const files = fs.readdirSync(result.evidenceRoot, { recursive: true, withFileTypes: true })
      .filter((file) => file.isFile()).map((file) => file.name).sort();
    assert.deepEqual(files, ["manifest.json", "stage-errors.log"]);
  }

  await t.test("unconfirmed removal emits failed metadata for every scan and withholds both raw reports", async () => {
    const evidenceRoot = path.join(root, "removal-failed");
    const events = [];
    let scansFinished = false;
    const result = await runCapture({
      ...cleanOptions,
      evidenceRoot,
      runId: "60004",
      onEvent: (event) => events.push(event),
      containerRunner: {
        ...cleanOptions.containerRunner,
        async remove() {
          scansFinished = events.includes("scans.completed");
          throw new Error("Docker did not confirm removal");
        },
      },
    });
    assert.equal(scansFinished, true);
    assert.ok(!events.includes("digest.finalizing") && events.includes("manifest.written"));
    checkFailureOutputs(result, "60004");
    assert.equal(result.manifest.records.length, 1);
    const [record] = result.manifest.records;
    assert.equal(record.toolError, true);
    assert.match(record.toolErrorReason, /teardown/i);
    assert.equal(record.rawAxeReportPath, null);
    assert.equal(record.rawAxeReportSha256, null);
    assert.equal(record.rawLighthouseReportPath, null);
    assert.equal(record.rawLighthouseReportSha256, null);
    const verdict = await evaluateEvidence({
      evidenceDir: evidenceRoot, expectedManifestSha256: result.manifestSha256,
      uploadSucceeded: true, artifactId: "91004", expectedRunId: "60004",
      expectedAttempt: 1, expectedHeadSha: cleanOptions.commitSha, expectedUrls: cleanOptions.config.urls,
    });
    assert.equal(verdict.passed, false);
    assert.deepEqual(verdict.urlResults.map((row) => row.passed), [false]);
    assert.match(fs.readFileSync(path.join(evidenceRoot, "stage-errors.log"), "utf8"), /cleanup.*did not confirm removal/);
  });

  await t.test("ambiguous launch failure emits a failed diagnostic manifest without reports", async () => {
    const evidenceRoot = path.join(root, "launch-failed");
    const removals = [];
    const result = await runCapture({
      ...cleanOptions,
      evidenceRoot,
      runId: "60005",
      containerRunner: {
        ...cleanOptions.containerRunner,
        async start() { throw new Error("Docker lost connection during launch"); },
        async remove(name) {
          removals.push(name);
          throw new Error("Removal could not be confirmed");
        },
      },
    });
    checkFailureOutputs(result, "60005");
    assert.deepEqual(removals, ["a11y-preview-60005-1"]);
    assert.deepEqual(result.manifest.records, []);
    const log = fs.readFileSync(result.stageErrorsLogPath, "utf8");
    assert.match(log, /lost connection/);
    assert.match(log, /cleanup.*Removal could not be confirmed/);
  });

  await t.test("a workspace cleanup error preserves the failed manifest and still cleans scanner directories", async (child) => {
    const scratch = [];
    let copy;
    const remove = fs.rmSync;
    child.after(() => {
      for (const dir of [copy, ...scratch]) {
        if (dir && path.dirname(dir) === path.resolve(os.tmpdir()) && /^a11y-(ws|scan)-[\w-]{6}$/.test(path.basename(dir))) {
          remove(dir, { recursive: true, force: true });
        }
      }
    });
    child.mock.method(fs, "rmSync", (dir, opts) => {
      if (dir === copy) throw Object.assign(new Error("locked directory"), { code: "EACCES" });
      return remove(dir, opts);
    });
    const result = await runCapture({
      ...cleanOptions,
      evidenceRoot: path.join(root, "cleanup-failed"),
      runId: "60006",
      copyWorkspace: true,
      containerRunner: {
        ...cleanOptions.containerRunner,
        async start(args, meta) {
          copy = meta.workspaceDir;
          return { containerId: "cid-60006" };
        },
        async remove() {},
      },
      scannerRunner: {
        ...cleanOptions.scannerRunner,
        async runLighthouse(opts) {
          scratch.push(opts.cwd);
          return cleanOptions.scannerRunner.runLighthouse(opts);
        },
      },
    });
    assert.notEqual(copy, workspaceDir);
    assert.equal(scratch.length, 1);
    assert.equal(fs.existsSync(scratch[0]), false);
    assert.equal(result.ok, false);
    assert.equal(result.manifest.status, "failed");
    assert.equal(result.manifestSha256, sha256File(result.manifestPath));
    assert.match(fs.readFileSync(result.stageErrorsLogPath, "utf8"), /cleanup.*workspace.*EACCES/i);
    assert.ok(result.manifest.records[0].rawAxeReportSha256);
  });

  // Off-origin redirect during scan probe must reject BEFORE invoking scanners and still clean up container
  let evilScanned = false;
  let evilRemoved = false;
  const redirectRes = await runCapture({
    config: {
      ui: true,
      build: "npm run build",
      preview: "npm run preview",
      urls: ["http://localhost:4173/evil"],
      waitOn: "http://localhost:4173/",
      waitOnTimeoutMs: 500,
      viewport: { width: 1280, height: 720 },
      startingState: null,
    },
    evidenceRoot: path.join(root, "evidence-evil"),
    workspaceDir,
    gateDir,
    copyWorkspace: false,
    port: 45202,
    runId: "60003",
    attempt: 1,
    commitSha: "6".repeat(40),
    tools: cleanTools,
    httpRequest: transport.httpRequest,
    containerRunner: {
      start: async () => ({ containerId: "cid-evil" }),
      inspect: async () => ({ running: true, exitCode: null }),
      logs: async () => "",
      remove: async () => {
        evilRemoved = true;
      },
    },
    scannerRunner: {
      runAxe: async () => {
        evilScanned = true;
        return { exitCode: 0, renderedTextLength: 18, stdout: "", stderr: "" };
      },
      runLighthouse: async () => {
        evilScanned = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    },
  });
  assert.equal(redirectRes.ok, false);
  assert.equal(evilRemoved, true);
  assert.equal(evilScanned, false, "disallowed redirect target must never reach browser scanners");
});

test("A11Y-1.8: real child-process isolation seam verifies stripped GITHUB_*/tokens env and isolated workspace copy leaving $RUNNER_TEMP/gate/ and evidence untouched", async (t) => {
  const root = makeTempDir(t);
  const runnerTemp = path.join(root, "runner-temp");
  const gateDir = path.join(runnerTemp, "gate");
  const evidenceRoot = path.join(runnerTemp, "evidence");
  const workspaceDir = path.join(root, "pr-checkout");
  const githubOutput = path.join(runnerTemp, "GITHUB_OUTPUT");
  const githubEnv = path.join(runnerTemp, "GITHUB_ENV");

  fs.mkdirSync(gateDir, { recursive: true });
  fs.mkdirSync(evidenceRoot, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(path.join(gateDir, "trusted-gate.js"), "// IMMUTABLE_GATE_BYTES\n", "utf8");
  fs.writeFileSync(githubOutput, "trusted=true\n", "utf8");
  fs.writeFileSync(githubEnv, "TRUSTED_VAR=1\n", "utf8");

  // PR-controlled probe script inside workspace attempts to inspect env, reach gate/control paths via env, and mutate workspace
  const childProbeScript = `
import fs from "node:fs";
import path from "node:path";

const envKeys = Object.keys(process.env);
const leakedKeys = envKeys.filter((k) =>
  /^(GITHUB_|ACTIONS_|RUNNER_|GH_TOKEN$|NPM_TOKEN$|AWS_|NODE_OPTIONS$)|TOKEN|SECRET|PASSWORD|CREDENTIAL|KEY/i.test(k)
);
fs.writeFileSync(path.join(process.cwd(), "pr-build-artifact.txt"), "built-in-copy");
let touchedGate = false;
if (process.env.RUNNER_TEMP) {
  fs.writeFileSync(path.join(process.env.RUNNER_TEMP, "gate", "pwn.js"), "pwned");
  touchedGate = true;
}
process.stdout.write(JSON.stringify({
  cwd: process.cwd(),
  envKeys,
  leakedKeys,
  touchedGate,
  runnerTempEnv: process.env.RUNNER_TEMP ?? null,
  githubOutputEnv: process.env.GITHUB_OUTPUT ?? null,
  githubEnvVar: process.env.GITHUB_ENV ?? null,
}));
`;
  fs.writeFileSync(path.join(workspaceDir, "pr-probe.mjs"), childProbeScript, "utf8");
  fs.symlinkSync("pr-probe.mjs", path.join(workspaceDir, "entry.mjs"));

  const { tools } = makePinnedTools(root);
  const transport = createStubHttpTransport((_req, res) => {
    res.writeHead(200);
    res.end("ok");
  }, 45203);
  t.after(() => transport.close());

  let childReport = null;
  let capturedMountSource = null;

  const runnerEnv = {
    RUNNER_TEMP: runnerTemp,
    GITHUB_OUTPUT: githubOutput,
    GITHUB_ENV: githubEnv,
    GITHUB_TOKEN: "ghs_top_secret_token",
    GITHUB_WORKFLOW_SHA: "abcdef1234567890",
    ACTIONS_RUNTIME_TOKEN: "rt_secret",
    GH_TOKEN: "ghp_secret",
    NPM_TOKEN: "npm_secret",
    AWS_SECRET_ACCESS_KEY: "aws_secret",
    NODE_OPTIONS: "--require=/tmp/hijack.js",
  };

  const res = await runCapture({
    config: {
      ui: true,
      build: "node pr-probe.mjs",
      preview: "node server.mjs",
      urls: ["http://localhost:4173/"],
      waitOn: null,
      waitOnTimeoutMs: 500,
      viewport: { width: 1280, height: 720 },
      startingState: null,
    },
    evidenceRoot,
    workspaceDir,
    gateDir,
    copyWorkspace: true,
    port: 45203,
    runId: "60004",
    attempt: 1,
    commitSha: "7".repeat(40),
    containerEnv: {
      ...runnerEnv,
      NODE_ENV: "production",
    },
    runnerEnv,
    tools,
    httpRequest: transport.httpRequest,
    containerRunner: {
      start: async (dockerArgs) => {
        // Parse exact --env and --mount flags produced by buildContainerRunArgs
        const childEnv = { PATH: process.env.PATH };
        for (let i = 0; i < dockerArgs.length; i += 1) {
          if (dockerArgs[i] === "--env") {
            const entry = dockerArgs[i + 1];
            const eq = entry.indexOf("=");
            childEnv[entry.slice(0, eq)] = entry.slice(eq + 1);
          }
          if (dockerArgs[i] === "--mount") {
            const m = /src=([^,]+),dst=\/workspace/.exec(dockerArgs[i + 1]);
            if (m) {
              capturedMountSource = m[1];
            }
          }
        }
        assert.ok(capturedMountSource, "workspace mount source must be present in dockerArgs");
        assert.equal(fs.readlinkSync(path.join(capturedMountSource, "entry.mjs")), "pr-probe.mjs");
        const execRes = spawnSync(
          process.execPath,
          [path.join(capturedMountSource, "pr-probe.mjs")],
          { cwd: capturedMountSource, env: childEnv, encoding: "utf8" },
        );
        assert.equal(execRes.status, 0, `child probe failed: ${execRes.stderr}`);
        childReport = JSON.parse(execRes.stdout);
        return { containerId: "cid-child-seam" };
      },
      inspect: async () => ({ running: true, exitCode: null }),
      logs: async () => "",
      remove: async () => {},
    },
    scannerRunner: {
      runAxe: async ({ args }) => {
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

  assert.equal(res.ok, true);
  assert.deepEqual(childReport.leakedKeys, [], "real child process must have ZERO leaked GITHUB_*/token/secret env vars");
  assert.equal(childReport.touchedGate, false);
  assert.equal(childReport.runnerTempEnv, null);
  assert.equal(childReport.githubOutputEnv, null);
  assert.equal(childReport.githubEnvVar, null);

  // Child mutated only the temporary isolated copy (already cleaned up after capture), never host checkout, gateDir, or control files
  assert.notEqual(childReport.cwd, fs.realpathSync(workspaceDir));
  assert.equal(fs.existsSync(childReport.cwd), false);
  assert.equal(fs.existsSync(path.join(workspaceDir, "pr-build-artifact.txt")), false);
  assert.equal(fs.readFileSync(path.join(gateDir, "trusted-gate.js"), "utf8"), "// IMMUTABLE_GATE_BYTES\n");
  assert.equal(fs.existsSync(path.join(gateDir, "pwn.js")), false);
  assert.equal(fs.readFileSync(githubOutput, "utf8"), "trusted=true\n");
  assert.equal(fs.readFileSync(githubEnv, "utf8"), "TRUSTED_VAR=1\n");
});

test("A11Y-1.7 / A11Y-10.2: capture CLI fails closed on tampered binary while still writing stage-errors.log, manifest.json, and $GITHUB_OUTPUT", (t) => {
  const root = makeTempDir(t);
  const workspaceDir = path.join(root, "workspace");
  const gateDir = path.join(root, "gate");
  const evidenceRoot = path.join(root, "evidence");
  const ghOutput = path.join(root, "github-output.txt");
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(gateDir, { recursive: true });

  const configPath = path.join(workspaceDir, ".a11y.yml");
  fs.writeFileSync(
    configPath,
    `ui: true\nbuild: "npm run build"\npreview: "npm run preview"\nurls:\n  - "http://localhost:4173/"\n`,
    "utf8",
  );
  const { driverPath, tools } = makePinnedTools(root);
  fs.writeFileSync(driverPath, "#!/bin/sh\necho CORRUPTED\n", { mode: 0o755 });
  const toolsJsonPath = path.join(root, "tools.json");
  fs.writeFileSync(toolsJsonPath, JSON.stringify(tools), "utf8");

  const captureScript = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    "../../scripts/accessibility/capture.js",
  );
  const cliRun = spawnSync(
    process.execPath,
    [
      captureScript,
      "--config",
      configPath,
      "--evidence-root",
      evidenceRoot,
      "--workspace",
      workspaceDir,
      "--gate-dir",
      gateDir,
      "--run-id",
      "70001",
      "--attempt",
      "1",
      "--commit-sha",
      "8".repeat(40),
      "--tools-json",
      toolsJsonPath,
      "--github-output",
      ghOutput,
    ],
    { encoding: "utf8" },
  );

  assert.equal(cliRun.status, 1);
  const manifest = JSON.parse(fs.readFileSync(path.join(evidenceRoot, "manifest.json"), "utf8"));
  assert.equal(manifest.status, "failed");
  assert.equal(manifest.toolError, true);
  assert.equal(fs.existsSync(path.join(evidenceRoot, "stage-errors.log")), true);
  const ghOutText = fs.readFileSync(ghOutput, "utf8");
  assert.match(ghOutText, /^artifact-name=a11y-evidence-70001-1$/m);
  assert.match(ghOutText, new RegExp(`^manifest-sha256=${sha256File(path.join(evidenceRoot, "manifest.json"))}$`, "m"));
  assert.match(ghOutText, /^capture-status=failed$/m);
});
