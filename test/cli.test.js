/**
 * Regression tests for the CLI
 */

import { test, assert } from 'test-anywhere';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCliWithMockAuth, loginCalls, configCalls } from './helpers/mock-cli.js';

const cliPath = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const packageDir = fileURLToPath(new URL('../', import.meta.url));
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

function cliVersion(cwd) {
  return execFileSync(process.execPath, [cliPath, '--version'], {
    cwd,
    encoding: 'utf8',
    timeout: 10000,
    stdio: 'pipe'
  });
}

test('CLI --version matches the package version', () => {
  assert.equal(cliVersion(packageDir), `${version}\n`);
});

test('CLI --version uses its own package from an unrelated directory', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gh-setup-git-identity-version-'));
  try {
    writeFileSync(join(cwd, 'package.json'), JSON.stringify({ version: '99.99.99' }));
    assert.equal(cliVersion(cwd), `${version}\n`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('CLI signs in again when an authenticated account lacks the user scope', () => {
  const { status, stdout, stderr, calls } = runCliWithMockAuth('missing-scope');
  assert.equal(status, 0, stderr);
  assert.deepEqual(loginCalls(calls), [
    'gh auth login -h github.com -s repo,workflow,user,read:org,gist --git-protocol https --web'
  ]);
  assert.equal(calls.filter((call) => call.startsWith('gh api user --')).length, 2);
  assert.equal(calls.filter((call) => call.startsWith('gh api user/emails ')).length, 2);
  assert.deepEqual(configCalls(calls), [
    'git config --global --replace-all user.name new-account',
    'git config --global --replace-all user.email new@example.test'
  ]);
  assert.equal(calls.filter((call) => call === 'gh auth setup-git -h github.com').length, 1);
  assert.ok(calls.indexOf('gh auth setup-git -h github.com') > calls.indexOf(loginCalls(calls)[0]));
  assert.ok(stdout.includes('Git identity setup complete!'));
});

test('CLI recovery uses the selected host, flags, scopes and local Git configuration', () => {
  const { status, stderr, calls } = runCliWithMockAuth('missing-scope', [
    '--hostname', 'enterprise.example.test', '--scopes', 'repo, workflow',
    '--git-protocol', 'ssh', '--skip-ssh-key', '--insecure-storage', '--clipboard', '--local'
  ], { scope: 'user:email' });
  assert.equal(status, 0, stderr);
  assert.deepEqual(loginCalls(calls), [
    'gh auth login -h enterprise.example.test -s repo,workflow,user:email --git-protocol ssh --web --skip-ssh-key --insecure-storage --clipboard'
  ]);
  assert.ok(calls.includes('gh auth status --hostname enterprise.example.test --active'));
  const apiCalls = calls.filter((call) => call.startsWith('gh api '));
  assert.equal(apiCalls.length, 4);
  assert.ok(apiCalls.every((call) => call.includes('--hostname enterprise.example.test')));
  assert.ok(calls.includes('gh auth setup-git -h enterprise.example.test'));
  assert.deepEqual(configCalls(calls), [
    'git config --local --replace-all user.name new-account',
    'git config --local --replace-all user.email new@example.test'
  ]);
});

test('CLI keeps the original authentication failure when recovery is disabled', () => {
  for (const option of ['--repair', '--no-auto-login', '--dry-run']) {
    const { status, stderr, calls } = runCliWithMockAuth('missing-scope', [option]);
    assert.equal(status, 1, option);
    assert.ok(stderr.includes('This API operation needs the "user" scope.'));
    assert.deepEqual(loginCalls(calls), []);
    assert.deepEqual(configCalls(calls), []);
  }
});

test('CLI stops on login denial without reporting the previous API error as the cause', () => {
  const { status, stdout, stderr, calls } = runCliWithMockAuth('cancel', ['--verbose']);
  assert.equal(status, 1);
  assert.ok(stderr.includes('GitHub login did not complete'));
  assert.ok(!/Stack trace|HTTP 404/.test(stdout + stderr));
  assert.equal(loginCalls(calls).length, 1);
  assert.deepEqual(configCalls(calls), []);
});

test('CLI treats interrupted status, email and interactive login as cancellation', () => {
  for (const scenario of ['interrupt-status', 'interrupt-email', 'interrupt-login']) {
    const { status, stderr, calls } = runCliWithMockAuth(scenario, ['--verbose']);
    assert.equal(status, 130, scenario + stderr);
    assert.ok(stderr.includes('Operation cancelled.'));
    assert.ok(!/Stack trace|authentication failed/.test(stderr));
    assert.equal(loginCalls(calls).length, scenario === 'interrupt-login' ? 1 : 0);
    assert.deepEqual(configCalls(calls), []);
    assert.ok(!calls.some(s => s.startsWith('gh auth setup-git')));
  }
});

test('CLI attempts recovery once when permissions remain missing', () => {
  for (const scenario of ['persistent', 'signed-out']) {
    const { status, stderr, calls } = runCliWithMockAuth(scenario);
    assert.equal(status, 1, scenario);
    assert.ok(stderr.includes('This API operation needs the "user" scope.'));
    assert.equal(loginCalls(calls).length, 1);
    assert.deepEqual(configCalls(calls), []);
  }
});

test('CLI leaves unrelated failures and a usable account on the existing path', () => {
  for (const scenario of ['bare-404', 'no-primary', 'healthy']) {
    const { status, calls } = runCliWithMockAuth(scenario);
    assert.equal(status, scenario === 'healthy' ? 0 : 1, scenario);
    assert.deepEqual(loginCalls(calls), []);
    assert.equal(configCalls(calls).length, scenario === 'healthy' ? 2 : 0);
  }
});

test('CLI keeps dry-run read-only and retains first-time login', () => {
  const preview = runCliWithMockAuth('healthy', ['--dry-run']);
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(preview.stdout.includes('[DRY MODE] Would configure'));
  assert.deepEqual(loginCalls(preview.calls), []);
  assert.deepEqual(configCalls(preview.calls), []);
  assert.ok(!preview.calls.some((call) => call.startsWith('gh auth setup-git ')));

  for (const option of ['--repair', '--no-auto-login', '--dry-run']) {
    const signedOut = runCliWithMockAuth('fresh-login', [option]);
    assert.equal(signedOut.status, 1, option);
    assert.ok(signedOut.stderr.includes('GitHub CLI is not authenticated.'));
    assert.deepEqual(loginCalls(signedOut.calls), []);
  }

  const firstRun = runCliWithMockAuth('fresh-login');
  assert.equal(firstRun.status, 0, firstRun.stderr);
  assert.equal(loginCalls(firstRun.calls).length, 1);
  assert.equal(configCalls(firstRun.calls).length, 2);
});

test('CLI still recovers with gh versions without the active-account status flag', () => {
  const { status, stderr, calls } = runCliWithMockAuth('legacy-gh');
  assert.equal(status, 0, stderr);
  assert.deepEqual(calls.slice(0, 2), [
    'gh auth status --hostname github.com --active',
    'gh auth status --hostname github.com'
  ]);
  assert.equal(loginCalls(calls).length, 1);
});

test('CLI explains how to replace an environment token lacking email permission', () => {
  const { status, stderr, calls } = runCliWithMockAuth('pat-denied', [], {
    env: { GH_TOKEN: 'fixture-environment-token' }
  });
  assert.equal(status, 1);
  assert.ok(stderr.includes('Remove or replace GH_TOKEN'));
  assert.ok(stderr.includes('Email addresses: Read'));
  assert.ok(!stderr.includes('fixture-environment-token'));
  assert.deepEqual(loginCalls(calls), []);
  assert.deepEqual(configCalls(calls), []);
});

test('CLI can read a replacement token from stdin during recovery', () => {
  const { status, stderr, calls } = runCliWithMockAuth('missing-scope', ['--with-token'], {
    input: 'fixture-token\n'
  });
  assert.equal(status, 0, stderr);
  assert.deepEqual(loginCalls(calls), [
    'gh auth login -h github.com --git-protocol https --with-token'
  ]);
});

test('Library callers opt in to interactive recovery through setupGitIdentity', () => {
  const moduleUrl = new URL('../src/index.js', import.meta.url).href;
  const runLibrary = (options) => runCliWithMockAuth('missing-scope', [], {
    entrypoint: ['--eval', `import { setupGitIdentity } from ${JSON.stringify(moduleUrl)};
      await setupGitIdentity(${JSON.stringify(options)});`]
  });

  const noninteractive = runLibrary({});
  assert.equal(noninteractive.status, 1);
  assert.ok(noninteractive.stderr.includes('This API operation needs the "user" scope.'));
  assert.deepEqual(loginCalls(noninteractive.calls), []);
  assert.deepEqual(configCalls(noninteractive.calls), []);

  const interactive = runLibrary({ authOptions: { hostname: 'enterprise.example.test' } });
  assert.equal(interactive.status, 0, interactive.stderr);
  assert.equal(loginCalls(interactive.calls).length, 1);
  assert.ok(loginCalls(interactive.calls)[0].startsWith('gh auth login -h enterprise.example.test '));
  assert.equal(configCalls(interactive.calls).length, 2);
});
