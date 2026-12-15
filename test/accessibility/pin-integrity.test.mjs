import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_WORKFLOW_REPOSITORY,
  PinIntegrityError,
  isActionShaPinned,
  runCli,
  verifyActionShaPin,
  verifyScriptDigests,
  verifyWorkflowIdentity,
} from '../../scripts/accessibility/pin-integrity.js';

const CLI_PATH = fileURLToPath(new URL('../../scripts/accessibility/pin-integrity.js', import.meta.url));

function sha256Hex(content) {
  return createHash('sha256').update(content).digest('hex');
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-integrity-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const WORKFLOW_SHA = '1111111111111111111111111111111111abcdef';
const CALLER_SHA = '2222222222222222222222222222222222fedcba';

describe('A11Y-1.6: called workflow identity verification', () => {
  it('A11Y-1.6 (case 1): succeeds when callerSha differs from workflowSha and resolves script source to workflowRepository@workflowSha', () => {
    const result = verifyWorkflowIdentity({
      workflowRepository: DEFAULT_WORKFLOW_REPOSITORY,
      workflowSha: WORKFLOW_SHA,
      callerSha: CALLER_SHA,
      governanceRef: '',
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.source, {
      repository: 'KyPython/ai-governance',
      ref: WORKFLOW_SHA,
    });
    assert.equal(result.repository, 'KyPython/ai-governance');
    assert.equal(result.ref, WORKFLOW_SHA);
  });

  it('A11Y-1.6 (case 1): succeeds when governanceRef is omitted or whitespace-only while callerSha differs', () => {
    const omitted = verifyWorkflowIdentity({
      workflowRepository: 'KyPython/ai-governance',
      workflowSha: WORKFLOW_SHA,
      callerSha: CALLER_SHA,
    });
    assert.deepEqual(omitted.source, {
      repository: 'KyPython/ai-governance',
      ref: WORKFLOW_SHA,
    });

    const whitespaceOnly = verifyWorkflowIdentity({
      workflowRepository: 'KyPython/ai-governance',
      workflowSha: WORKFLOW_SHA,
      callerSha: CALLER_SHA,
      governanceRef: '   \t\n ',
    });
    assert.deepEqual(whitespaceOnly.source, {
      repository: 'KyPython/ai-governance',
      ref: WORKFLOW_SHA,
    });
  });

  it('A11Y-1.6: fails closed when workflowRepository does not match expected trusted repository', () => {
    assert.throws(
      () =>
        verifyWorkflowIdentity({
          workflowRepository: 'untrusted/fork',
          workflowSha: WORKFLOW_SHA,
          callerSha: CALLER_SHA,
        }),
      (err) => err instanceof PinIntegrityError && err.code === 'E_UNTRUSTED_REPOSITORY',
    );
  });

  it('A11Y-1.6: fails closed when workflowSha is empty, a branch/tag ref, short SHA, or uppercase hex', () => {
    for (const badSha of ['', 'main', 'refs/heads/main', '1111111', WORKFLOW_SHA.toUpperCase(), null, undefined]) {
      assert.throws(
        () =>
          verifyWorkflowIdentity({
            workflowRepository: 'KyPython/ai-governance',
            workflowSha: badSha,
            callerSha: CALLER_SHA,
          }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_INVALID_WORKFLOW_SHA',
      );
    }
  });

  it('A11Y-1.6 (case 2): fails closed on ANY non-empty governanceRef !== workflowSha', () => {
    const conflictingRefs = [
      CALLER_SHA,
      'main',
      'refs/heads/main',
      'v1.0.0',
      WORKFLOW_SHA.slice(0, 7),
      ` ${WORKFLOW_SHA}`,
      `${WORKFLOW_SHA} `,
      WORKFLOW_SHA.toUpperCase(),
    ];

    for (const badRef of conflictingRefs) {
      assert.throws(
        () =>
          verifyWorkflowIdentity({
            workflowRepository: 'KyPython/ai-governance',
            workflowSha: WORKFLOW_SHA,
            callerSha: CALLER_SHA,
            governanceRef: badRef,
          }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_GOVERNANCE_REF_CONFLICT',
      );
    }

    for (const nonString of [null, 123, {}, []]) {
      assert.throws(
        () =>
          verifyWorkflowIdentity({
            workflowRepository: 'KyPython/ai-governance',
            workflowSha: WORKFLOW_SHA,
            callerSha: CALLER_SHA,
            governanceRef: nonString,
          }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_INVALID_GOVERNANCE_REF',
      );
    }
  });

  it('A11Y-1.6 (case 2): succeeds when non-empty governanceRef matches workflowSha exactly', () => {
    const result = verifyWorkflowIdentity({
      workflowRepository: 'KyPython/ai-governance',
      workflowSha: WORKFLOW_SHA,
      callerSha: CALLER_SHA,
      governanceRef: WORKFLOW_SHA,
    });
    assert.deepEqual(result.source, {
      repository: 'KyPython/ai-governance',
      ref: WORKFLOW_SHA,
    });
  });

  it('A11Y-1.6 (case 1): succeeds when callerSha equals workflowSha or is omitted', () => {
    const sameSha = verifyWorkflowIdentity({
      workflowRepository: 'KyPython/ai-governance',
      workflowSha: WORKFLOW_SHA,
      callerSha: WORKFLOW_SHA,
      governanceRef: '',
    });
    assert.equal(sameSha.callerSha, WORKFLOW_SHA);
    assert.equal(sameSha.ref, WORKFLOW_SHA);

    const omittedCaller = verifyWorkflowIdentity({
      workflowRepository: 'KyPython/ai-governance',
      workflowSha: WORKFLOW_SHA,
    });
    assert.equal(omittedCaller.callerSha, '');
    assert.equal(omittedCaller.governanceRef, '');
  });

  it('A11Y-1.6: fails closed on malformed context, expectedRepository, or non-string callerSha', () => {
    for (const badContext of [null, undefined, [], 'str', 42]) {
      assert.throws(
        () => verifyWorkflowIdentity(badContext),
        (err) => err instanceof PinIntegrityError && err.code === 'E_INVALID_CONTEXT',
      );
    }

    assert.throws(
      () =>
        verifyWorkflowIdentity({
          workflowRepository: 'KyPython/ai-governance',
          workflowSha: WORKFLOW_SHA,
          expectedRepository: '../evil',
        }),
      (err) => err instanceof PinIntegrityError && err.code === 'E_INVALID_EXPECTED_REPOSITORY',
    );

    assert.throws(
      () =>
        verifyWorkflowIdentity({
          workflowRepository: 'KyPython/ai-governance',
          workflowSha: WORKFLOW_SHA,
          callerSha: 123,
        }),
      (err) => err instanceof PinIntegrityError && err.code === 'E_INVALID_CALLER_SHA',
    );
  });
});

describe('A11Y-1.6: staged gate script SHA-256 verification', () => {
  it('A11Y-1.6 (case 3): verifies exact SHA-256 digests of staged scripts inside gateDir while ignoring unreferenced repo files', () => {
    withTempDir((tmpDir) => {
      const gateDir = path.join(tmpDir, 'gate');
      const nestedDir = path.join(gateDir, 'scripts', 'accessibility');
      fs.mkdirSync(nestedDir, { recursive: true });

      const classifyBytes = Buffer.from('export function classify() { return "ui:true"; }\n', 'utf8');
      const helperBytes = Buffer.from('export const VERSION = 1;\n', 'utf8');
      fs.writeFileSync(path.join(nestedDir, 'classify.js'), classifyBytes);
      fs.writeFileSync(path.join(gateDir, 'helper.js'), helperBytes);
      fs.writeFileSync(path.join(gateDir, 'README.md'), 'unrelated checkout file\n');

      const manifest = {
        'scripts/accessibility/classify.js': sha256Hex(classifyBytes),
        'helper.js': sha256Hex(helperBytes),
      };

      const result = verifyScriptDigests(gateDir, manifest);
      assert.equal(result.ok, true);
      assert.equal(result.verifiedCount, 2);
      assert.equal(Object.getPrototypeOf(result.digests), null);
      assert.equal(result.digests['scripts/accessibility/classify.js'], manifest['scripts/accessibility/classify.js']);
      assert.equal(result.digests['helper.js'], manifest['helper.js']);
    });
  });

  it('A11Y-1.6 (case 3): fails closed on 1-byte SHA-256 digest mismatch even when prior scripts match', () => {
    withTempDir((tmpDir) => {
      const gateDir = path.join(tmpDir, 'gate');
      fs.mkdirSync(gateDir, { recursive: true });

      const clean = Buffer.from('export const clean = true;\n', 'utf8');
      const original = Buffer.from('export const ok = true;\n', 'utf8');
      const tampered = Buffer.from('export const ok = True;\n', 'utf8'); // 1-byte diff
      fs.writeFileSync(path.join(gateDir, 'clean.js'), clean);
      fs.writeFileSync(path.join(gateDir, 'gate.js'), tampered);

      assert.throws(
        () =>
          verifyScriptDigests(gateDir, {
            'clean.js': sha256Hex(clean),
            'gate.js': sha256Hex(original),
          }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_DIGEST_MISMATCH',
      );
    });
  });

  it('A11Y-1.6 (case 3): fails closed when a manifest script file is missing, gateDir is missing, or gateDir is a file', () => {
    withTempDir((tmpDir) => {
      const gateDir = path.join(tmpDir, 'gate');
      fs.mkdirSync(gateDir, { recursive: true });
      const notADir = path.join(tmpDir, 'not-a-dir');
      fs.writeFileSync(notADir, 'file');

      assert.throws(
        () =>
          verifyScriptDigests(gateDir, {
            'missing.js': sha256Hex(Buffer.from('missing')),
          }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_MISSING_SCRIPT',
      );

      assert.throws(
        () =>
          verifyScriptDigests(path.join(tmpDir, 'does-not-exist'), {
            'gate.js': sha256Hex(Buffer.from('x')),
          }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_INVALID_GATE_DIR',
      );

      assert.throws(
        () =>
          verifyScriptDigests(notADir, {
            'gate.js': sha256Hex(Buffer.from('x')),
          }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_INVALID_GATE_DIR',
      );
    });
  });

  it('A11Y-1.6 (case 3): fails closed on path traversal, absolute paths, and symlink escapes out of gateDir', () => {
    withTempDir((tmpDir) => {
      const gateDir = path.join(tmpDir, 'gate');
      const outsideDir = path.join(tmpDir, 'outside');
      fs.mkdirSync(path.join(gateDir, 'sub'), { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });

      const payload = Buffer.from('export const evil = 1;\n', 'utf8');
      const outsideFile = path.join(outsideDir, 'outside.js');
      fs.writeFileSync(outsideFile, payload);
      const digest = sha256Hex(payload);

      for (const badPath of ['../outside/outside.js', 'sub/../../outside/outside.js', outsideFile, '', '.', './', 'sub//a.js', '..\\outside\\outside.js', 'bad\0.js', 'sub']) {
        assert.throws(
          () => verifyScriptDigests(gateDir, { [badPath]: digest }),
          (err) => err instanceof PinIntegrityError,
          `expected failure for path ${JSON.stringify(badPath)}`,
        );
      }

      // Direct symlink file inside gateDir pointing outside
      fs.symlinkSync(outsideFile, path.join(gateDir, 'linked.js'));
      assert.throws(
        () => verifyScriptDigests(gateDir, { 'linked.js': digest }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_SYMLINK_ESCAPE',
      );

      // Symlinked directory inside gateDir pointing outside
      fs.symlinkSync(outsideDir, path.join(gateDir, 'linked-dir'));
      assert.throws(
        () => verifyScriptDigests(gateDir, { 'linked-dir/outside.js': digest }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_SYMLINK_ESCAPE',
      );

      // Symlinked directory pointing to a sibling directory sharing gateDir's prefix
      const siblingPrefixDir = path.join(tmpDir, 'gate-evil');
      fs.mkdirSync(siblingPrefixDir, { recursive: true });
      fs.writeFileSync(path.join(siblingPrefixDir, 'evil.js'), payload);
      fs.symlinkSync(siblingPrefixDir, path.join(gateDir, 'sub', 'nested-link'));
      assert.throws(
        () => verifyScriptDigests(gateDir, { '../gate-evil/evil.js': digest }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_PATH_TRAVERSAL',
      );
      assert.throws(
        () => verifyScriptDigests(gateDir, { 'sub/nested-link/evil.js': digest }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_SYMLINK_ESCAPE',
      );

      // Broken symlink and circular symlink loop inside gateDir
      fs.symlinkSync(path.join(outsideDir, 'nonexistent.js'), path.join(gateDir, 'broken.js'));
      assert.throws(
        () => verifyScriptDigests(gateDir, { 'broken.js': digest }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_SYMLINK_ESCAPE',
      );

      fs.symlinkSync(path.join(gateDir, 'loop'), path.join(gateDir, 'loop'));
      assert.throws(
        () => verifyScriptDigests(gateDir, { 'loop/evil.js': digest }),
        (err) => err instanceof PinIntegrityError && err.code === 'E_SYMLINK_ESCAPE',
      );
    });
  });

  it('A11Y-1.6 (case 3): fails closed on empty or malformed manifests and remains prototype-safe', () => {
    withTempDir((tmpDir) => {
      const gateDir = path.join(tmpDir, 'gate');
      fs.mkdirSync(gateDir, { recursive: true });
      fs.writeFileSync(path.join(gateDir, 'a.js'), 'a');

      for (const badManifest of [{}, null, undefined, [], { 'a.js': 'not-a-sha256' }, { 'a.js': sha256Hex(Buffer.from('a')).toUpperCase() }]) {
        assert.throws(
          () => verifyScriptDigests(gateDir, badManifest),
          (err) => err instanceof PinIntegrityError,
        );
      }

      const protoManifest = JSON.parse('{"__proto__":"0000000000000000000000000000000000000000000000000000000000000000"}');
      assert.throws(
        () => verifyScriptDigests(gateDir, protoManifest),
        (err) => err instanceof PinIntegrityError,
      );
    });
  });
});

describe('A11Y-1.6: action SHA pin format verification', () => {
  it('A11Y-1.6: accepts owner/repo and subpath references pinned with @[0-9a-f]{40}', () => {
    const checkoutRef = `actions/checkout@${WORKFLOW_SHA}`;
    assert.equal(isActionShaPinned(checkoutRef), true);
    assert.deepEqual(verifyActionShaPin(checkoutRef), {
      ok: true,
      uses: checkoutRef,
      repository: 'actions/checkout',
      subpath: '',
      sha: WORKFLOW_SHA,
    });

    const reusableRef = `KyPython/ai-governance/.github/workflows/accessibility.reusable.yml@${CALLER_SHA}`;
    assert.equal(isActionShaPinned(reusableRef), true);
    assert.deepEqual(verifyActionShaPin(reusableRef), {
      ok: true,
      uses: reusableRef,
      repository: 'KyPython/ai-governance',
      subpath: '.github/workflows/accessibility.reusable.yml',
      sha: CALLER_SHA,
    });
  });

  it('A11Y-1.6: fails closed on tags, branches, short/uppercase SHAs, comments, traversal, or missing repo', () => {
    const invalidRefs = [
      'actions/checkout@v4',
      'actions/checkout@main',
      'actions/checkout@3d3c42e',
      `actions/checkout@${WORKFLOW_SHA.toUpperCase()}`,
      'actions/checkout',
      `@${WORKFLOW_SHA}`,
      `actions/checkout/../evil@${WORKFLOW_SHA}`,
      `actions/checkout@${WORKFLOW_SHA} # v4`,
      `actions/checkout@${WORKFLOW_SHA}@extra`,
      './.github/actions/local',
      'docker://alpine:3.19',
      '',
      null,
      undefined,
    ];

    for (const badUses of invalidRefs) {
      assert.equal(isActionShaPinned(badUses), false, `expected false for ${String(badUses)}`);
      assert.throws(
        () => verifyActionShaPin(badUses),
        (err) => err instanceof PinIntegrityError && err.code === 'E_UNPINNED_ACTION',
      );
    }
  });
});

describe('A11Y-1.6: workflow bootstrap CLI entrypoint', () => {
  it('A11Y-1.6 (case 1 & 3): exits 0 via CLI flags when callerSha differs, governance-ref is empty, and staged gate scripts match manifest', () => {
    withTempDir((tmpDir) => {
      const gateDir = path.join(tmpDir, 'gate');
      fs.mkdirSync(gateDir, { recursive: true });
      const scriptBytes = Buffer.from('export const gate = true;\n', 'utf8');
      fs.writeFileSync(path.join(gateDir, 'classify.js'), scriptBytes);

      const manifestPath = path.join(tmpDir, 'manifest.json');
      fs.writeFileSync(manifestPath, JSON.stringify({ 'classify.js': sha256Hex(scriptBytes) }));

      const proc = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          '--workflow-repository',
          'KyPython/ai-governance',
          '--workflow-sha',
          WORKFLOW_SHA,
          '--caller-sha',
          CALLER_SHA,
          '--governance-ref',
          '',
          '--gate-dir',
          gateDir,
          '--manifest-file',
          manifestPath,
          '--action-pin',
          `actions/checkout@${WORKFLOW_SHA}`,
        ],
        { encoding: 'utf8' },
      );

      assert.equal(proc.status, 0, proc.stderr);
      const parsed = JSON.parse(proc.stdout);
      assert.equal(parsed.ok, true);
      assert.deepEqual(parsed.source, {
        repository: 'KyPython/ai-governance',
        ref: WORKFLOW_SHA,
      });
      assert.equal(parsed.verifiedCount, 1);
      assert.equal(parsed.verifiedActions.length, 1);
      assert.equal(parsed.verifiedActions[0].sha, WORKFLOW_SHA);
    });
  });

  it('A11Y-1.6 (case 1): exits 0 reading GitHub job context env vars when callerSha differs and GOVERNANCE_REF is unset', () => {
    const proc = spawnSync(process.execPath, [CLI_PATH], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        WORKFLOW_REPOSITORY: 'KyPython/ai-governance',
        WORKFLOW_SHA,
        CALLER_SHA,
      },
    });

    assert.equal(proc.status, 0, proc.stderr);
    const parsed = JSON.parse(proc.stdout);
    assert.deepEqual(parsed.source, {
      repository: 'KyPython/ai-governance',
      ref: WORKFLOW_SHA,
    });
  });

  it('A11Y-1.6 (case 2 & 3): exits non-zero on conflicting governance-ref, wrong script digest, incomplete digest flags, or unknown flags', () => {
    const badGovernanceRef = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--workflow-repository',
        'KyPython/ai-governance',
        '--workflow-sha',
        WORKFLOW_SHA,
        '--caller-sha',
        CALLER_SHA,
        '--governance-ref',
        CALLER_SHA,
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(badGovernanceRef.status, 0);
    assert.match(badGovernanceRef.stderr, /E_GOVERNANCE_REF_CONFLICT/);

    withTempDir((tmpDir) => {
      const gateDir = path.join(tmpDir, 'gate');
      fs.mkdirSync(gateDir, { recursive: true });
      fs.writeFileSync(path.join(gateDir, 'classify.js'), 'tampered');

      const badDigest = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          '--workflow-repository',
          'KyPython/ai-governance',
          '--workflow-sha',
          WORKFLOW_SHA,
          '--gate-dir',
          gateDir,
          '--manifest',
          JSON.stringify({ 'classify.js': sha256Hex(Buffer.from('expected')) }),
        ],
        { encoding: 'utf8' },
      );
      assert.notEqual(badDigest.status, 0);
      assert.match(badDigest.stderr, /E_DIGEST_MISMATCH/);

      const missingManifest = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          '--workflow-repository',
          'KyPython/ai-governance',
          '--workflow-sha',
          WORKFLOW_SHA,
          '--gate-dir',
          gateDir,
        ],
        { encoding: 'utf8' },
      );
      assert.notEqual(missingManifest.status, 0);
      assert.match(missingManifest.stderr, /E_INCOMPLETE_DIGEST_ARGS/);
    });

    const badActionPin = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--workflow-repository',
        'KyPython/ai-governance',
        '--workflow-sha',
        WORKFLOW_SHA,
        '--action-pin',
        'actions/checkout@v4',
      ],
      { encoding: 'utf8' },
    );
    assert.notEqual(badActionPin.status, 0);
    assert.match(badActionPin.stderr, /E_UNPINNED_ACTION/);

    const unknownFlag = spawnSync(process.execPath, [CLI_PATH, '--unknown-flag'], { encoding: 'utf8' });
    assert.notEqual(unknownFlag.status, 0);
  });

  it('A11Y-1.6 (case 1 & 2): supports GITHUB_* env vars and fails closed on conflicting GOVERNANCE_REF env var', () => {
    let stdoutText = '';
    let stderrText = '';
    const okCode = runCli(
      [],
      {
        GITHUB_WORKFLOW_REPOSITORY: 'KyPython/ai-governance',
        GITHUB_WORKFLOW_SHA: WORKFLOW_SHA,
        GITHUB_SHA: CALLER_SHA,
        GOVERNANCE_REF: '',
      },
      {
        stdout: { write: (chunk) => { stdoutText += chunk; } },
        stderr: { write: (chunk) => { stderrText += chunk; } },
      },
    );
    assert.equal(okCode, 0, stderrText);
    const parsed = JSON.parse(stdoutText);
    assert.equal(parsed.callerSha, CALLER_SHA);
    assert.deepEqual(parsed.source, {
      repository: 'KyPython/ai-governance',
      ref: WORKFLOW_SHA,
    });

    let errOut = '';
    const badCode = runCli(
      [],
      {
        GITHUB_WORKFLOW_REPOSITORY: 'KyPython/ai-governance',
        GITHUB_WORKFLOW_SHA: WORKFLOW_SHA,
        GITHUB_SHA: CALLER_SHA,
        GOVERNANCE_REF: 'main',
      },
      {
        stdout: { write: () => {} },
        stderr: { write: (chunk) => { errOut += chunk; } },
      },
    );
    assert.equal(badCode, 1);
    assert.match(errOut, /E_GOVERNANCE_REF_CONFLICT/);
  });

  it('A11Y-1.6 (case 3): handles --help, partial io streams, conflicting manifest flags, and invalid manifest inputs', (t) => {
    let helpOut = '';
    const helpCode = runCli(
      ['--help'],
      {},
      { stdout: { write: (chunk) => { helpOut += chunk; } } },
    );
    assert.equal(helpCode, 0);
    assert.match(helpOut, /Usage: pin-integrity\.js/);

    let fallbackErr = '';
    t.mock.method(process.stderr, 'write', (chunk) => {
      fallbackErr += String(chunk);
      return true;
    });
    const partialErrCode = runCli(
      ['--workflow-repository', 'untrusted/fork', '--workflow-sha', WORKFLOW_SHA],
      {},
      { stdout: { write: () => {} } },
    );
    assert.equal(partialErrCode, 1);
    assert.match(fallbackErr, /E_UNTRUSTED_REPOSITORY/);

    withTempDir((tmpDir) => {
      const gateDir = path.join(tmpDir, 'gate');
      fs.mkdirSync(gateDir, { recursive: true });
      const manifestPath = path.join(tmpDir, 'manifest.json');
      fs.writeFileSync(manifestPath, '{}');

      let conflictErr = '';
      const conflictCode = runCli(
        [
          '--workflow-repository',
          'KyPython/ai-governance',
          '--workflow-sha',
          WORKFLOW_SHA,
          '--gate-dir',
          gateDir,
          '--manifest',
          '{}',
          '--manifest-file',
          manifestPath,
        ],
        {},
        {
          stdout: { write: () => {} },
          stderr: { write: (chunk) => { conflictErr += chunk; } },
        },
      );
      assert.equal(conflictCode, 1);
      assert.match(conflictErr, /E_CONFLICTING_MANIFEST_FLAGS/);

      let manifestOnlyErr = '';
      const manifestOnlyCode = runCli(
        [
          '--workflow-repository',
          'KyPython/ai-governance',
          '--workflow-sha',
          WORKFLOW_SHA,
          '--manifest',
          '{}',
        ],
        {},
        {
          stdout: { write: () => {} },
          stderr: { write: (chunk) => { manifestOnlyErr += chunk; } },
        },
      );
      assert.equal(manifestOnlyCode, 1);
      assert.match(manifestOnlyErr, /E_INCOMPLETE_DIGEST_ARGS/);

      let badJsonErr = '';
      const badJsonCode = runCli(
        [
          '--workflow-repository',
          'KyPython/ai-governance',
          '--workflow-sha',
          WORKFLOW_SHA,
          '--gate-dir',
          gateDir,
          '--manifest',
          '{not-json',
        ],
        {},
        {
          stdout: { write: () => {} },
          stderr: { write: (chunk) => { badJsonErr += chunk; } },
        },
      );
      assert.equal(badJsonCode, 1);
      assert.match(badJsonErr, /E_INVALID_MANIFEST/);

      let missingFileErr = '';
      const missingFileCode = runCli(
        [
          '--workflow-repository',
          'KyPython/ai-governance',
          '--workflow-sha',
          WORKFLOW_SHA,
          '--gate-dir',
          gateDir,
          '--manifest-file',
          path.join(tmpDir, 'missing.json'),
        ],
        {},
        {
          stdout: { write: () => {} },
          stderr: { write: (chunk) => { missingFileErr += chunk; } },
        },
      );
      assert.equal(missingFileCode, 1);
      assert.match(missingFileErr, /E_INVALID_MANIFEST/);
    });
  });
});
