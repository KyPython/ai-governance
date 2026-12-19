import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..", "..");
const A11Y_DIR = path.join(REPO_ROOT, "scripts", "accessibility");
const PKG_PATH = path.join(A11Y_DIR, "package.json");
const LOCK_PATH = path.join(A11Y_DIR, "package-lock.json");
const DEPENDABOT_PATH = path.join(REPO_ROOT, ".github", "dependabot.yml");
const NPMRC_PATH = path.join(A11Y_DIR, ".npmrc");
const BROWSER_PINS_PATH = path.join(A11Y_DIR, "browser-pins.json");

const EXACT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const SHA512_INTEGRITY_RE = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CHROME_FOR_TESTING_VERSION_RE = /^(\d+)\.\d+\.\d+\.\d+$/;
const SIMPLE_NODE_FLOOR_RE = /^>=\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/;
const ALLOWED_TARBALL_HOSTS = new Set(["registry.npmjs.org"]);
const LIFECYCLE_SCRIPT_KEYS = new Set([
  "preinstall",
  "install",
  "postinstall",
  "preuninstall",
  "uninstall",
  "postuninstall",
  "preprepare",
  "prepare",
  "postprepare",
]);

/**
 * Read and parse a UTF-8 JSON file strictly.
 * @param {string} filePath
 * @returns {Record<string, unknown>}
 */
function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

/**
 * Validate that a dependency specifier is a strictly pinned exact semver version.
 * Rejects ranges (^, ~, *, >=, ||, whitespace), workspace/file specs, and URLs.
 * @param {unknown} spec
 * @returns {boolean}
 */
function isExactPinnedSemver(spec) {
  if (typeof spec !== "string" || spec.length === 0) {
    return false;
  }
  if (/[\s^~*><=|]|^(?:workspace|file|link|npm|git|github|http|https):/i.test(spec)) {
    return false;
  }
  return EXACT_SEMVER_RE.test(spec);
}

/**
 * Parse a semver version string into numeric major/minor/patch and prerelease parts.
 * @param {string} version
 * @returns {{ major: number, minor: number, patch: number, prerelease: string[] }}
 */
function parseSemver(version) {
  const match = EXACT_SEMVER_RE.exec(version);
  assert.ok(match, `Invalid semver string: ${String(version)}`);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

/**
 * Compare two semver strings (-1 if a < b, 0 if equal, 1 if a > b).
 * Handles numeric segment ordering and prerelease precedence per SemVer 2.0.0.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareSemver(a, b) {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  for (const field of ["major", "minor", "patch"]) {
    if (va[field] !== vb[field]) {
      return va[field] < vb[field] ? -1 : 1;
    }
  }
  if (va.prerelease.length === 0 && vb.prerelease.length === 0) {
    return 0;
  }
  if (va.prerelease.length === 0) {
    return 1;
  }
  if (vb.prerelease.length === 0) {
    return -1;
  }
  const len = Math.max(va.prerelease.length, vb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= va.prerelease.length) return -1;
    if (i >= vb.prerelease.length) return 1;
    const pa = va.prerelease[i];
    const pb = vb.prerelease[i];
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) {
      const da = Number(pa);
      const db = Number(pb);
      if (da !== db) return da < db ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (pa !== pb) {
      return pa < pb ? -1 : 1;
    }
  }
  return 0;
}

/**
 * Parse a single-clause `>=X[.Y[.Z]]` engines.node range into a full semver floor.
 * Returns null for compound ranges (`||`, `^`, upper bounds), which are not floors.
 * @param {unknown} range
 * @returns {string | null}
 */
function parseSimpleNodeFloor(range) {
  if (typeof range !== "string") return null;
  const match = SIMPLE_NODE_FLOOR_RE.exec(range.trim());
  if (!match) return null;
  return `${Number(match[1])}.${Number(match[2] ?? 0)}.${Number(match[3] ?? 0)}`;
}

/**
 * Run `npm config get <key>` with an isolated HOME so only project config applies.
 * @param {string} key
 * @param {string[]} extraArgs
 * @param {string} cwd
 * @returns {string}
 */
function npmConfigGet(key, extraArgs, cwd) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-npmrc-verify-"));
  try {
    return execFileSync("npm", ["config", "get", key, ...extraArgs], {
      cwd,
      env: {
        ...process.env,
        HOME: tempDir,
        npm_config_cache: path.join(tempDir, ".npm-cache"),
        npm_config_userconfig: path.join(tempDir, ".npmrc"),
        npm_config_ignore_scripts: undefined,
        NPM_CONFIG_IGNORE_SCRIPTS: undefined,
      },
      encoding: "utf8",
    }).trim();
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Strip inline YAML comments outside single/double quotes and trim whitespace.
 * @param {string} line
 * @returns {string}
 */
function stripYamlComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") {
        quote = null;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

/**
 * Guard against prototype-polluting object keys when parsing YAML mappings.
 * @param {string} key
 * @returns {string}
 */
function assertSafeKey(key) {
  assert.ok(
    !["__proto__", "constructor", "prototype"].includes(key),
    `Disallowed YAML key: ${key}`
  );
  return key;
}

/**
 * Parse a simple YAML scalar or single-line flow mapping `{k: v, ...}`.
 * @param {string} rawValue
 * @returns {unknown}
 */
function parseYamlValue(rawValue) {
  const val = rawValue.trim();
  if (val.startsWith("{") && val.endsWith("}")) {
    const inner = val.slice(1, -1).trim();
    const map = Object.create(null);
    if (!inner) return map;
    for (const part of inner.split(",")) {
      const colonIdx = part.indexOf(":");
      assert.ok(colonIdx > 0, `Malformed inline YAML map entry: ${part}`);
      const k = assertSafeKey(unquoteScalar(part.slice(0, colonIdx).trim()));
      map[k] = parseYamlValue(part.slice(colonIdx + 1));
    }
    return map;
  }
  if (/^-?\d+$/.test(val)) {
    return Number(val);
  }
  return unquoteScalar(val);
}

/**
 * Remove matching surrounding YAML quotes from a scalar token.
 * @param {string} token
 * @returns {string}
 */
function unquoteScalar(token) {
  if (
    (token.startsWith('"') && token.endsWith('"')) ||
    (token.startsWith("'") && token.endsWith("'"))
  ) {
    return token.slice(1, -1);
  }
  return token;
}

/**
 * Parse Dependabot v2 YAML configuration into structured `{ version, updates }`.
 * Supports both flow mappings (`{interval: "weekly"}`) and block mappings.
 * @param {string} yamlText
 * @returns {{ version: unknown, updates: Array<Record<string, unknown>> }}
 */
function parseDependabotYaml(yamlText) {
  const root = Object.create(null);
  let inUpdates = false;
  let currentEntry = null;
  let nestedKey = null;
  let nestedIndent = -1;

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const cleaned = stripYamlComment(rawLine);
    if (!cleaned.trim()) continue;

    const indent = cleaned.length - cleaned.trimStart().length;
    const body = cleaned.trimStart();

    if (indent === 0) {
      inUpdates = false;
      currentEntry = null;
      nestedKey = null;
      const colonIdx = body.indexOf(":");
      assert.ok(colonIdx > 0, `Expected top-level key: ${body}`);
      const key = assertSafeKey(body.slice(0, colonIdx).trim());
      const rest = body.slice(colonIdx + 1).trim();
      if (key === "updates" && rest === "") {
        root.updates = [];
        inUpdates = true;
      } else {
        root[key] = parseYamlValue(rest);
      }
      continue;
    }

    assert.equal(inUpdates, true, `Unexpected indented YAML outside updates: ${body}`);

    if (body.startsWith("- ")) {
      currentEntry = Object.create(null);
      root.updates.push(currentEntry);
      nestedKey = null;
      nestedIndent = -1;
      const itemRest = body.slice(2).trim();
      if (itemRest) {
        const colonIdx = itemRest.indexOf(":");
        assert.ok(colonIdx > 0, `Malformed list map item: ${itemRest}`);
        const k = assertSafeKey(itemRest.slice(0, colonIdx).trim());
        const v = itemRest.slice(colonIdx + 1).trim();
        if (v === "") {
          currentEntry[k] = Object.create(null);
          nestedKey = k;
          nestedIndent = indent + 2;
        } else {
          currentEntry[k] = parseYamlValue(v);
        }
      }
      continue;
    }

    assert.ok(currentEntry, `Orphan YAML property inside updates: ${body}`);
    const colonIdx = body.indexOf(":");
    assert.ok(colonIdx > 0, `Malformed YAML property: ${body}`);
    const k = assertSafeKey(body.slice(0, colonIdx).trim());
    const v = body.slice(colonIdx + 1).trim();

    if (nestedKey && indent > nestedIndent) {
      currentEntry[nestedKey][k] = parseYamlValue(v);
    } else if (v === "") {
      currentEntry[k] = Object.create(null);
      nestedKey = k;
      nestedIndent = indent;
    } else {
      nestedKey = null;
      nestedIndent = -1;
      currentEntry[k] = parseYamlValue(v);
    }
  }

  return root;
}

/**
 * Validate a lockfile entry's resolved URL and SHA-512 integrity digest.
 * @param {string} pkgKey
 * @param {Record<string, unknown>} entry
 */
function assertTrustedLockEntry(pkgKey, entry) {
  assert.equal(typeof entry, "object", `${pkgKey} entry must be an object`);
  assert.ok(entry !== null, `${pkgKey} entry must not be null`);
  assert.ok(
    isExactPinnedSemver(entry.version),
    `${pkgKey} resolved version must be exact semver, got ${String(entry.version)}`
  );
  assert.notEqual(entry.link, true, `${pkgKey} must not be a symlinked local package`);
  assert.equal(typeof entry.resolved, "string", `${pkgKey} must declare resolved URL`);

  const parsedUrl = new URL(entry.resolved);
  assert.equal(parsedUrl.protocol, "https:", `${pkgKey} resolved URL must use HTTPS`);
  assert.ok(
    ALLOWED_TARBALL_HOSTS.has(parsedUrl.hostname),
    `${pkgKey} resolved host ${parsedUrl.hostname} is not an allowed registry/GitHub host`
  );
  assert.ok(
    parsedUrl.pathname.length > 1,
    `${pkgKey} resolved URL must include a tarball path`
  );
  assert.equal(typeof entry.integrity, "string", `${pkgKey} must declare integrity hash`);
  assert.match(
    entry.integrity,
    SHA512_INTEGRITY_RE,
    `${pkgKey} integrity must be a sha512 SRI digest`
  );
}

describe("A11Y-1.7: accessibility dependency manifest and frozen lockfile (OD-1)", () => {
  it("A11Y-1.7: keeps repository root free of Node manifests/lockfiles and places them under scripts/accessibility/", () => {
    for (const rootArtifact of [
      "package.json",
      "package-lock.json",
      "pnpm-lock.yaml",
      "yarn.lock",
    ]) {
      assert.equal(
        fs.existsSync(path.join(REPO_ROOT, rootArtifact)),
        false,
        `Repository root must not contain ${rootArtifact} (OD-1)`
      );
    }

    assert.equal(fs.statSync(PKG_PATH).isFile(), true, "scripts/accessibility/package.json must exist");
    assert.equal(fs.statSync(LOCK_PATH).isFile(), true, "scripts/accessibility/package-lock.json must exist");
  });

  it("A11Y-1.7: declares exact pinned @axe-core/cli and @lhci/cli versions without ranges or lifecycle hooks", () => {
    const pkg = readJson(PKG_PATH);

    assert.equal(pkg.private, true, "manifest must be private: true");
    assert.equal(pkg.type, "module", "manifest must declare type: module");
    assert.ok(
      typeof pkg.version === "string" && isExactPinnedSemver(pkg.version),
      "manifest version must be exact semver"
    );
    const manifestFloor = parseSimpleNodeFloor(pkg.engines && pkg.engines.node);
    assert.ok(manifestFloor, "manifest engines.node must be a single >= floor");
    assert.ok(compareSemver(manifestFloor, "22.0.0") >= 0, "manifest engines.node must target Node 22+");

    if (Object.hasOwn(pkg, "scripts") && pkg.scripts && typeof pkg.scripts === "object") {
      for (const scriptName of Object.keys(pkg.scripts)) {
        assert.equal(
          LIFECYCLE_SCRIPT_KEYS.has(scriptName),
          false,
          `manifest must not declare npm lifecycle script ${scriptName}`
        );
      }
    }

    assert.ok(pkg.dependencies && typeof pkg.dependencies === "object", "manifest must declare dependencies");
    assert.ok(Object.hasOwn(pkg.dependencies, "@axe-core/cli"), "dependencies must include @axe-core/cli");
    assert.ok(Object.hasOwn(pkg.dependencies, "@lhci/cli"), "dependencies must include @lhci/cli");

    for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      if (!Object.hasOwn(pkg, section) || !pkg[section]) continue;
      for (const [depName, spec] of Object.entries(pkg[section])) {
        assert.equal(
          isExactPinnedSemver(spec),
          true,
          `${section}.${depName} must be an exact non-range pin, got ${JSON.stringify(spec)}`
        );
      }
    }
  });

  it("A11Y-1.7: maintains a portable lockfileVersion >= 2 matching package.json with HTTPS tarballs and SHA-512 integrity", () => {
    const pkg = readJson(PKG_PATH);
    const lock = readJson(LOCK_PATH);

    assert.ok(
      Number.isInteger(lock.lockfileVersion) && lock.lockfileVersion >= 2,
      `lockfileVersion must be >= 2, got ${String(lock.lockfileVersion)}`
    );
    assert.equal(lock.name, pkg.name, "lockfile top-level name must match package.json");
    assert.equal(
      lock.version,
      pkg.version,
      "lockfile top-level version must match package.json (no local file: path)"
    );
    assert.ok(lock.packages && typeof lock.packages === "object", "lockfile must declare packages map");
    assert.ok(Object.hasOwn(lock.packages, ""), "lockfile packages must contain root '' entry");

    const rootEntry = lock.packages[""];
    assert.equal(rootEntry.name, pkg.name, "root lockfile entry name must match package.json");
    assert.equal(rootEntry.version, pkg.version, "root lockfile entry version must match package.json");
    assert.deepEqual(
      rootEntry.dependencies,
      pkg.dependencies,
      "root lockfile dependencies must match package.json dependencies"
    );

    const packageKeys = Object.keys(lock.packages);
    assert.ok(packageKeys.length > 3, "lockfile must contain resolved dependency tree entries");

    for (const key of packageKeys) {
      if (key === "") continue;
      assert.ok(
        key.startsWith("node_modules/"),
        `lockfile package key must be relative to node_modules/, got ${key}`
      );
      assert.equal(
        key.includes("..") || key.includes("private/tmp") || key.includes("a11y-worktrees"),
        false,
        `lockfile key must not contain traversal or local checkout path: ${key}`
      );
      assertTrustedLockEntry(key, lock.packages[key]);
    }

    for (const requiredKey of [
      "node_modules/@axe-core/cli",
      "node_modules/@lhci/cli",
      "node_modules/axe-core",
      "node_modules/chromedriver",
      "node_modules/lighthouse",
    ]) {
      assert.ok(
        Object.hasOwn(lock.packages, requiredKey),
        `lockfile must contain ${requiredKey}`
      );
      assertTrustedLockEntry(requiredKey, lock.packages[requiredKey]);
    }

    assert.equal(
      lock.packages["node_modules/@axe-core/cli"].version,
      pkg.dependencies["@axe-core/cli"],
      "locked @axe-core/cli version must match package.json pin"
    );
    assert.equal(
      lock.packages["node_modules/@lhci/cli"].version,
      pkg.dependencies["@lhci/cli"],
      "locked @lhci/cli version must match package.json pin"
    );
  });

  it("A11Y-1.7: resolves the frozen lockfile graph cleanly via npm ls --package-lock-only", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-lock-verify-"));
    try {
      const stdout = execFileSync(
        "npm",
        ["ls", "--package-lock-only", "--all", "--json"],
        {
          cwd: A11Y_DIR,
          env: {
            ...process.env,
            HOME: tempDir,
            npm_config_cache: path.join(tempDir, ".npm-cache"),
          },
          encoding: "utf8",
        }
      );
      const tree = JSON.parse(stdout);
      const pkg = readJson(PKG_PATH);
      assert.equal(tree.name, pkg.name);
      assert.equal(tree.dependencies["@axe-core/cli"].version, pkg.dependencies["@axe-core/cli"]);
      assert.equal(tree.dependencies["@lhci/cli"].version, pkg.dependencies["@lhci/cli"]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("A11Y-1.7: sets engines.node to at least the highest Node floor required by any locked package", () => {
    const pkg = readJson(PKG_PATH);
    const lock = readJson(LOCK_PATH);
    const manifestFloor = parseSimpleNodeFloor(pkg.engines.node);
    assert.ok(manifestFloor, "manifest engines.node must be a single >= floor");
    assert.equal(
      lock.packages[""].engines && lock.packages[""].engines.node,
      pkg.engines.node,
      "root lockfile engines.node must match package.json"
    );

    let checked = 0;
    for (const [key, entry] of Object.entries(lock.packages)) {
      if (key === "") continue;
      const floor = parseSimpleNodeFloor(entry.engines && entry.engines.node);
      if (!floor) continue;
      checked += 1;
      assert.ok(
        compareSemver(manifestFloor, floor) >= 0,
        `engines.node ${pkg.engines.node} is below ${key}@${entry.version} requirement ${entry.engines.node}`
      );
    }
    assert.ok(checked > 0, "expected locked packages declaring engines.node floors");
  });

  it("A11Y-1.7: resolves @axe-core/cli to a locked axe-core >= 4.14.0 so SC 2.5.3 label-content-name-mismatch is native", () => {
    // Guard the comparator against lexicographic traps ("4.9.0" > "4.14.0") and prereleases.
    assert.equal(compareSemver("4.9.0", "4.14.0"), -1);
    assert.equal(compareSemver("4.14.0-rc.1", "4.14.0"), -1);
    assert.equal(compareSemver("4.14.0", "4.14.0"), 0);

    const lock = readJson(LOCK_PATH);
    const cliEntry = lock.packages["node_modules/@axe-core/cli"];
    assert.ok(cliEntry, "lockfile must contain @axe-core/cli");
    assert.ok(
      cliEntry.dependencies && Object.hasOwn(cliEntry.dependencies, "axe-core"),
      "@axe-core/cli must depend on axe-core"
    );

    // Node resolution: a nested copy under the CLI wins over the hoisted copy.
    const resolvedKey = [
      "node_modules/@axe-core/cli/node_modules/axe-core",
      "node_modules/axe-core",
    ].find((key) => Object.hasOwn(lock.packages, key));
    assert.ok(resolvedKey, "lockfile must resolve axe-core for @axe-core/cli");
    const lockedAxeCore = lock.packages[resolvedKey].version;
    assert.ok(
      compareSemver(lockedAxeCore, "4.14.0") >= 0,
      `${resolvedKey}@${lockedAxeCore} must be >= 4.14.0, otherwise the scanner must explicitly enable label-content-name-mismatch`
    );

    for (const [key, entry] of Object.entries(lock.packages)) {
      if (key === "node_modules/axe-core" || key.endsWith("/node_modules/axe-core")) {
        assert.ok(
          compareSemver(entry.version, "4.14.0") >= 0,
          `${key}@${entry.version} must be >= 4.14.0`
        );
      }
    }
  });

  it("A11Y-1.7: neutralizes every locked package install script via scripts/accessibility/.npmrc ignore-scripts=true", () => {
    const lock = readJson(LOCK_PATH);
    const withInstallScripts = Object.entries(lock.packages)
      .filter(([, entry]) => entry && entry.hasInstallScript === true)
      .map(([key]) => key);
    assert.ok(
      withInstallScripts.includes("node_modules/chromedriver"),
      "expected chromedriver's binary-download install script to be recorded in the lockfile"
    );

    assert.equal(fs.statSync(NPMRC_PATH).isFile(), true, "scripts/accessibility/.npmrc must exist");
    const npmrcSettings = new Map(
      fs
        .readFileSync(NPMRC_PATH, "utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("#") && !line.startsWith(";"))
        .map((line) => {
          const eq = line.indexOf("=");
          return [line.slice(0, eq).trim(), line.slice(eq + 1).trim()];
        })
    );
    assert.equal(npmrcSettings.get("ignore-scripts"), "true", ".npmrc must set ignore-scripts=true");

    // Effective config, both from the directory itself and via --prefix from elsewhere.
    assert.equal(npmConfigGet("ignore-scripts", [], A11Y_DIR), "true");
    assert.equal(npmConfigGet("ignore-scripts", ["--prefix", A11Y_DIR], os.tmpdir()), "true");

    for (const key of withInstallScripts) {
      assert.equal(
        npmrcSettings.get("ignore-scripts"),
        "true",
        `${key} declares an install script that must not run during npm ci`
      );
    }
  });

  it("A11Y-1.7: pins Chrome for Testing browser and driver binaries with SHA-256 digests matching the locked chromedriver major", () => {
    const pins = readJson(BROWSER_PINS_PATH);
    const lock = readJson(LOCK_PATH);

    assert.equal(typeof pins.version, "string", "browser-pins.json must declare version");
    const versionMatch = CHROME_FOR_TESTING_VERSION_RE.exec(pins.version);
    assert.ok(versionMatch, `browser-pins.json version must be a 4-part Chrome version, got ${pins.version}`);

    const chromedriverEntry = lock.packages["node_modules/chromedriver"];
    assert.ok(chromedriverEntry, "lockfile must contain chromedriver");
    assert.equal(
      Number(versionMatch[1]),
      parseSemver(chromedriverEntry.version).major,
      "pinned Chrome major must equal the locked chromedriver npm package major"
    );

    for (const [component, archive, binary] of [
      ["chrome", "chrome-linux64.zip", "chrome-linux64/chrome"],
      ["chromedriver", "chromedriver-linux64.zip", "chromedriver-linux64/chromedriver"],
    ]) {
      const pin = pins[component];
      assert.ok(pin && typeof pin === "object", `browser-pins.json must declare ${component}`);

      const url = new URL(pin.url);
      assert.equal(url.protocol, "https:", `${component} url must use HTTPS`);
      assert.equal(url.hostname, "storage.googleapis.com", `${component} url must be on storage.googleapis.com`);
      assert.ok(
        url.pathname.endsWith(`/${pins.version}/linux64/${archive}`),
        `${component} url must reference ${pins.version}/linux64/${archive}`
      );

      assert.match(pin.zip_sha256, SHA256_HEX_RE, `${component} zip_sha256 must be 64 lowercase hex`);
      assert.match(pin.binary_sha256, SHA256_HEX_RE, `${component} binary_sha256 must be 64 lowercase hex`);
      assert.notEqual(pin.zip_sha256, pin.binary_sha256, `${component} zip and binary digests must differ`);
      assert.equal(pin.binary_path, binary, `${component} binary_path must be ${binary}`);
    }
  });

  it("A11Y-1.7: configures .github/dependabot.yml for npm under /scripts/accessibility while preserving github-actions and pip", () => {
    assert.equal(fs.statSync(DEPENDABOT_PATH).isFile(), true, ".github/dependabot.yml must exist");

    const parsed = parseDependabotYaml(fs.readFileSync(DEPENDABOT_PATH, "utf8"));
    assert.equal(parsed.version, 2, "dependabot.yml must specify version: 2");
    assert.ok(Array.isArray(parsed.updates), "dependabot.yml must specify an updates list");

    const seenKeys = new Set();
    for (const entry of parsed.updates) {
      const eco = entry["package-ecosystem"];
      const dir = entry.directory;
      assert.ok(typeof eco === "string" && eco.length > 0, "update entry must specify package-ecosystem");
      assert.ok(typeof dir === "string" && dir.startsWith("/"), "update entry must specify rooted directory");
      const uniqueKey = `${eco}:${dir}`;
      assert.equal(seenKeys.has(uniqueKey), false, `duplicate dependabot update entry for ${uniqueKey}`);
      seenKeys.add(uniqueKey);
    }

    const assertEcosystemEntry = (ecosystem, directory, expectedInterval) => {
      const entry = parsed.updates.find(
        (u) => u["package-ecosystem"] === ecosystem && u.directory === directory
      );
      assert.ok(
        entry,
        `dependabot.yml must configure package-ecosystem: '${ecosystem}' for directory: '${directory}'`
      );
      assert.ok(
        entry.schedule && typeof entry.schedule.interval === "string" && entry.schedule.interval.length > 0,
        `${ecosystem} (${directory}) schedule.interval must be non-empty`
      );
      if (expectedInterval) {
        assert.equal(
          entry.schedule.interval,
          expectedInterval,
          `${ecosystem} (${directory}) schedule.interval must be ${expectedInterval}`
        );
      }
    };

    assertEcosystemEntry("github-actions", "/");
    assertEcosystemEntry("pip", "/");
    assertEcosystemEntry("npm", "/scripts/accessibility", "weekly");
  });
});
