/**
 * Regression tests for issue #37: git identity mismatches must be detected and repaired,
 * including global config files git ignores while GIT_CONFIG_GLOBAL is set
 */

import { test, assert } from 'test-anywhere';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { runCliWithMockAuth, configCalls } from './helpers/mock-cli.js';

// The gh mock reports "old-account" / "old@example.test" for the healthy scenario.
const expectedIdentity = '[user]\n\tname = old-account\n\temail = old@example.test\n';
const staleIdentity = '[user]\n\tname = stale-account\n\temail = stale@example.test\n';
const overrideEnv = { GIT_CONFIG_GLOBAL: '<home>/.config/git/config' };

function readIdentity(read, path) {
  const content = read(path) ?? '';
  return {
    name: content.match(/name = (.*)/)?.[1] ?? null,
    email: content.match(/email = (.*)/)?.[1] ?? null
  };
}

const bothFiles = ({ read }) => ({
  user: readIdentity(read, '.gitconfig'),
  override: readIdentity(read, '.config/git/config')
});

const matching = { name: 'old-account', email: 'old@example.test' };

test('Default run repairs a stale ~/.gitconfig hidden by GIT_CONFIG_GLOBAL (issue #37)', () => {
  const result = runCliWithMockAuth('healthy', [], {
    realGit: true,
    env: overrideEnv,
    files: { '.gitconfig': staleIdentity, '.config/git/config': expectedIdentity },
    inspect: bothFiles
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(result.inspected.user, matching);
  assert.deepEqual(result.inspected.override, matching);
  assert.ok(result.stdout.includes('Existing git identity does not match the GitHub account:'));
  assert.ok(result.stdout.includes(
    'user.name is "stale-account" in <home>/.gitconfig (not read by git while GIT_CONFIG_GLOBAL=<home>/.config/git/config), expected "old-account"'
  ));
  assert.ok(result.stdout.includes('Updated stale identity in <home>/.gitconfig'));
  assert.ok(result.stdout.includes('Config file: <home>/.config/git/config'));
  assert.ok(!/warning|error/i.test(result.stdout));
});

test('--repair and its --refresh alias fix the mismatch in every global config file', () => {
  for (const option of ['--repair', '--refresh']) {
    const result = runCliWithMockAuth('healthy', [option], {
      realGit: true,
      env: overrideEnv,
      files: { '.gitconfig': staleIdentity, '.config/git/config': staleIdentity },
      inspect: bothFiles
    });
    assert.equal(result.status, 0, `${option}: ${result.stderr}`);
    assert.deepEqual(result.inspected.user, matching, option);
    assert.deepEqual(result.inspected.override, matching, option);
  }
});

test('--verify detects a mismatch and passes once the identity is repaired', () => {
  const files = { '.gitconfig': staleIdentity, '.config/git/config': expectedIdentity };
  const mismatch = runCliWithMockAuth('healthy', ['--verify'], { realGit: true, env: overrideEnv, files });
  assert.equal(mismatch.status, 1, mismatch.stdout);
  assert.ok(mismatch.stdout.includes('✓ user.name "old-account" in <home>/.config/git/config (global)'));
  assert.ok(mismatch.stdout.includes('✗ user.name "stale-account" in <home>/.gitconfig (not read by git'));
  assert.ok(mismatch.stdout.includes('Verification failed: git identity does not match the GitHub account.'));
  assert.ok(mismatch.stdout.includes('Run gh-setup-git-identity --repair to fix it.'));
  assert.deepEqual(configCalls(mismatch.calls), []);

  const repaired = runCliWithMockAuth('healthy', ['--verify'], {
    realGit: true,
    env: overrideEnv,
    files: { '.gitconfig': expectedIdentity, '.config/git/config': expectedIdentity }
  });
  assert.equal(repaired.status, 0, repaired.stdout);
  assert.ok(repaired.stdout.includes('Verification complete! Git identity matches the GitHub account.'));

  const unset = runCliWithMockAuth('healthy', ['--verify'], { realGit: true });
  assert.equal(unset.status, 1, unset.stdout);
  assert.ok(unset.stdout.includes('✗ user.name is not set (global)'));
  assert.ok(unset.stdout.includes('Verification failed: git identity is not set.'));
});

test('--verify still checks that an identity is set when GitHub cannot be reached', () => {
  const result = runCliWithMockAuth('bare-404', ['--verify'], {
    realGit: true,
    files: { '.gitconfig': staleIdentity }
  });
  // user.name can still be compared without email access.
  assert.equal(result.status, 1, result.stdout);
  assert.ok(result.stdout.includes('GitHub email: (unavailable:'));
  assert.ok(result.stdout.includes('✗ user.name "stale-account" in <home>/.gitconfig (global)'));
});

test('The XDG global config file is repaired when it holds a stale identity', () => {
  const result = runCliWithMockAuth('healthy', [], {
    realGit: true,
    files: { '.gitconfig': expectedIdentity, '.config/git/config': staleIdentity },
    inspect: bothFiles
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.inspected.user, matching);
  assert.deepEqual(result.inspected.override, matching);
  assert.ok(result.stdout.includes('user.name is "stale-account" in <home>/.config/git/config (global)'));

  const onlyXdg = runCliWithMockAuth('healthy', [], {
    realGit: true,
    files: { '.config/git/config': staleIdentity },
    inspect: bothFiles
  });
  assert.equal(onlyXdg.status, 0, onlyXdg.stderr);
  assert.deepEqual(onlyXdg.inspected.override, matching);
  assert.deepEqual(onlyXdg.inspected.user, { name: null, email: null });
});

test('A matching identity is left untouched', () => {
  const result = runCliWithMockAuth('healthy', [], {
    realGit: true,
    env: overrideEnv,
    files: { '.gitconfig': expectedIdentity, '.config/git/config': expectedIdentity }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('Git identity (global) already matches the GitHub account.'));
  assert.ok(!result.stdout.includes('does not match'));
  assert.deepEqual(configCalls(result.calls), []);
});

test('Local and environment identities that take precedence are reported', () => {
  const result = runCliWithMockAuth('healthy', [], {
    realGit: true,
    env: { GIT_AUTHOR_EMAIL: 'env@example.test' },
    setup: ({ git }) => {
      git('init', '-q');
      git('config', '--local', 'user.name', 'repo-account');
    }
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('Note: user.name "repo-account" from <cwd>/.git/config (local) takes precedence here'));
  assert.ok(result.stdout.includes('Note: user.email "env@example.test" from environment variable GIT_AUTHOR_EMAIL takes precedence here'));

  const verify = runCliWithMockAuth('healthy', ['--verify'], {
    realGit: true,
    files: { '.gitconfig': expectedIdentity },
    setup: ({ git }) => {
      git('init', '-q');
      git('config', '--local', 'user.name', 'repo-account');
    }
  });
  assert.equal(verify.status, 1, verify.stdout);
  assert.ok(verify.stdout.includes('✗ user.name "repo-account" in <cwd>/.git/config (local)'));
});

test('Dry run reports stale files without changing them', () => {
  const result = runCliWithMockAuth('healthy', ['--dry-run'], {
    realGit: true,
    env: overrideEnv,
    files: { '.gitconfig': staleIdentity },
    inspect: bothFiles
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('git config --file <home>/.gitconfig --replace-all user.name "old-account"'));
  assert.deepEqual(result.inspected.user, { name: 'stale-account', email: 'stale@example.test' });
  assert.deepEqual(configCalls(result.calls), []);
});

for (const message of ['Device or resource busy', 'Resource busy']) test(`A global config that cannot be replaced (single-file bind mount, "${message}") is rewritten in place`, () => {
  const result = runCliWithMockAuth('healthy', [], {
    realGit: true,
    env: { MOCK_GIT_BUSY: '1', MOCK_GIT_BUSY_MESSAGE: message },
    files: { '.gitconfig': staleIdentity },
    setup: ({ home }) => statSync(join(home, '.gitconfig')).ino,
    inspect: ({ home, read }) => ({
      identity: readIdentity(read, '.gitconfig'),
      inode: statSync(join(home, '.gitconfig')).ino,
      content: read('.gitconfig')
    })
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  // gh auth setup-git is retried against a copy that is written back in place.
  assert.ok(result.inspected.content.includes('helper = !/usr/bin/gh auth git-credential'));
  assert.ok(!result.stdout.includes('Warning'));
  assert.deepEqual(result.inspected.identity, matching);
  assert.equal(result.inspected.inode, result.prepared);
  assert.ok(configCalls(result.calls).some((call) => call.startsWith('git config --file ')));
});

const accountsJson = JSON.stringify({
  hosts: {
    'github.com': [
      { active: true, host: 'github.com', login: 'old-account', state: 'success', tokenSource: 'keyring' },
      { active: false, host: 'github.com', login: 'other-account', state: 'success', tokenSource: '/home/u/.config/gh/hosts.yml' },
      { active: false, host: 'github.com', login: 'env-account', state: 'success', tokenSource: 'GH_TOKEN' }
    ]
  }
});

const ghHelpers = '[credential "https://github.com"]\n\thelper = \n\thelper = !/usr/bin/gh auth git-credential\n' +
  '[credential "https://gist.github.com"]\n\thelper = \n\thelper = !/usr/bin/gh auth git-credential\n';

test('--reset logs out locally and removes the gh credential helper and git identity', () => {
  const result = runCliWithMockAuth('healthy', ['--reset'], {
    realGit: true,
    env: { ...overrideEnv, MOCK_ACCOUNTS_JSON: accountsJson },
    files: {
      '.gitconfig': staleIdentity + ghHelpers + '[core]\n\teditor = vi\n',
      '.config/git/config': expectedIdentity + '[credential "https://github.com"]\n\thelper = store\n'
    },
    inspect: ({ read }) => ({ user: read('.gitconfig'), override: read('.config/git/config') })
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const logouts = result.calls.filter((call) => call.startsWith('gh auth logout '));
  assert.deepEqual(logouts, [
    'gh auth logout --hostname github.com --user old-account --no-revoke',
    'gh auth logout --hostname github.com --user other-account --no-revoke'
  ]);
  assert.ok(result.stdout.includes('env-account: provided by the GH_TOKEN environment variable'));
  assert.equal(result.inspected.user, '[core]\n\teditor = vi\n');
  // A helper not written by gh is kept.
  assert.equal(result.inspected.override, '[credential "https://github.com"]\n\thelper = store\n');
  assert.ok(result.stdout.includes('Kept credential.https://github.com.helper in <home>/.config/git/config'));
  assert.ok(result.stdout.includes('Reset complete!'));
});

test('--reset --dry-run changes nothing', () => {
  const files = { '.gitconfig': staleIdentity + ghHelpers };
  const result = runCliWithMockAuth('healthy', ['--reset', '--dry-run'], {
    realGit: true,
    env: { MOCK_ACCOUNTS_JSON: accountsJson },
    files,
    inspect: ({ read }) => read('.gitconfig')
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.inspected, files['.gitconfig']);
  assert.ok(result.stdout.includes('Would log out old-account'));
  assert.ok(result.stdout.includes('Would remove user.name "stale-account" from <home>/.gitconfig'));
  assert.deepEqual(result.calls.filter((call) => call.startsWith('gh auth logout ')), []);
  assert.deepEqual(configCalls(result.calls), []);
});

test('--reset supports gh releases without JSON status or --no-revoke', () => {
  const result = runCliWithMockAuth('legacy-gh', ['--reset'], {
    realGit: true,
    env: { MOCK_ACCOUNTS_TEXT: 'github.com\\n  ✓ Logged in to github.com as old-account (/home/u/.config/gh/hosts.yml)\\n' }
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.calls.filter((call) => call.startsWith('gh auth logout ')), [
    'gh auth logout --hostname github.com --user old-account --no-revoke',
    'gh auth logout --hostname github.com --user old-account'
  ]);
  assert.ok(result.stdout.includes('No GitHub CLI credential helper is configured.'));
  assert.ok(result.stdout.includes('No git identity is configured.'));
});

test('--verify, --repair and --reset are mutually exclusive', () => {
  const result = runCliWithMockAuth('healthy', ['--verify', '--reset']);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('Arguments verify and reset are mutually exclusive'));
});
