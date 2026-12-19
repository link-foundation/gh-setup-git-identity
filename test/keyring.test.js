import { test, assert } from 'test-anywhere';
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { usesKeyring } from '../src/keyring.js';
import { configurePam, enableSecretService, pamEdits } from '../src/kwallet-config.js';
import { cliPath, configCalls, loginCalls, runCliWithMockAuth } from './helpers/mock-cli.js';

test('keyring storage is scoped to the requested host and active account', () => {
  const hosts = `github.com:
  user: me
  users:
    other:
      oauth_token: inline
    me:
work.example:
  oauth_token: inline
`;
  assert.equal(usesKeyring(hosts, 'GITHUB.com'), true);
  assert.equal(usesKeyring(hosts.replace('user: me', 'user: other'), 'github.com'), false);
  assert.equal(usesKeyring(hosts, 'work.example'), false);
  assert.equal(usesKeyring(hosts, 'missing.example'), false);
});

test('enabling the API preserves unrelated keys, sections and comments', () => {
  const text = '[Wallet]\napiEnabled=false\n[org.freedesktop.secrets]\n# keep\napiEnabled = false\n[Other]\nkey=value';
  const enabled = enableSecretService(text);
  assert.equal(enabled, text.replace('apiEnabled = false', 'apiEnabled=true'));
  assert.equal(enableSecretService(enabled), enabled);
  assert.equal(enableSecretService(''), '[org.freedesktop.secrets]\napiEnabled=true\n');
});

test('enable disabled daemons even when the Secret Service API is already enabled', () => {
  const text = '[Wallet]\nEnabled=false\n[KSecretD]\nEnabled = no\n[Other]\nEnabled=false\n';
  const enabled = enableSecretService(text);
  assert.equal(enabled, '[Wallet]\nEnabled=true\n[KSecretD]\nEnabled=true\n[Other]\nEnabled=false\n[org.freedesktop.secrets]\napiEnabled=true\n');
  assert.equal(enableSecretService(enabled), enabled);
  assert.equal(enableSecretService(text + '[org.freedesktop.secrets]\napiEnabled=true\n'), enabled);
});

test('PAM rules are idempotent and only missing flags are added', () => {
  const rules = 'auth optional pam_kwallet6.so\n-session optional pam_kwallet6.so auto_start force_run';
  assert.deepEqual(pamEdits(rules, 'pam_kwallet6.so'), []);
  assert.equal(pamEdits(rules.replace('force_run', '# force_run'), 'pam_kwallet6.so').length, 1);
});

test('PAM escalates only with noninteractive sudo and gives recovery instructions on denial', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wallet-pam-'));
  try {
    const services = ['sshd', 'login', 'su'];
    for (const service of services) writeFileSync(join(dir, service), '@include common-auth\n');
    for (const allow of [false, true]) {
      const calls = [];
      const warnings = [];
      const ok = configurePam({
        dir, module: 'pam_kwallet6.so', log: () => {}, warn: (msg) => warnings.push(msg),
        execute(command, args) {
          calls.push([command, ...args]);
          return allow && command === '/usr/bin/sudo';
        }
      });
      assert.equal(ok, allow);
      assert.deepEqual(calls[1], ['/usr/bin/sudo', '-n', 'true']);
      if (allow) {
        assert.deepEqual(calls[2], ['/usr/bin/sudo', '-n', ...calls[0]]);
        assert.equal(warnings.length, 0);
      } else {
        assert.equal(calls.length, services.length + 1);
        assert.equal(warnings.length, 1);
        for (const service of services) assert.ok(warnings[0].includes(join(dir, service)));
        assert.ok(warnings[0].includes('sudo -v && gh-setup-git-identity'));
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const dbus = `#!/bin/sh
echo "dbus-send $*" >> "$MOCK_CALLS"
if [ "$WALLET" = gnome ]; then
  case "$*" in
    *ListNames*) echo 'string "org.freedesktop.secrets" string "org.gnome.keyring"' ;;
    *GetNameOwner*)
      if [ "$NEW_OWNER" ] && [ -f "$HOME/open" ]; then echo 'string ":1.78"'
      else echo 'string ":1.77"'; fi ;;
    *Properties.Get*Collections*)
      if [ "$LOGIN_COLLECTION" ]; then echo 'object path "/org/freedesktop/secrets/collection/login"'; fi ;;
    *ReadAlias*) echo 'object path "/org/freedesktop/secrets/collection/Default_5fkeyring"' ;;
    *Properties.Get*Locked*)
      if [ -e "$HOME/open" ]; then echo 'variant boolean false'; else echo 'variant boolean true'; fi ;;
    *Unlock*) [ "$REFUSE" ] || touch "$HOME/open" ;;
    *) exit 1 ;;
  esac
  exit 0
fi
if { [ "$WALLET" = early ] || [ "$WALLET" = foreign ]; } && [ "$DBUS_SESSION_BUS_ADDRESS" = private ]; then WALLET=pending; fi
if [ "$WALLET" = stopped ] && [ "$DBUS_SESSION_BUS_ADDRESS" = private ]; then WALLET=pending; fi
if [ "$WALLET" = native-only ] && [ "$DBUS_SESSION_BUS_ADDRESS" != private ] && [ "$DBUS_SESSION_BUS_ADDRESS" != pam ]; then WALLET=conflict; fi
if [ "$WALLET" = conflict ] || [ "$WALLET" = disabled ] || [ "$WALLET" = stale ]; then
  if [ "$DBUS_SESSION_BUS_ADDRESS" = private ]; then
    WALLET=stopped
  elif [ "$DBUS_SESSION_BUS_ADDRESS" = pam ]; then
    WALLET=pending
  elif [ "$WALLET" = stale ]; then
    echo 'Failed to open connection to "session" message bus' >&2
    exit 1
  elif [ "$WALLET" = disabled ]; then
    case "$*" in
      *ListNames*) echo 'string "org.kde.kwalletd6"'; exit 0 ;;
    esac
  else
    case "$*" in
      *ListNames*) echo 'string "org.freedesktop.secrets"'; exit 0 ;;
      *GetNameOwner*) echo 'string ":1.77"'; exit 0 ;;
      *Unlock*) exit 1 ;;
    esac
  fi
fi
case "$*" in
  *ListNames*)
    if [ "$WALLET" = native-only ]; then
      if { [ "$DBUS_SESSION_BUS_ADDRESS" = private ] && [ -e "$HOME/started" ]; } || [ -e "$HOME/open" ]; then
        if [ "$EXPECTED" = enterprise ]; then echo 'string "org.kde.secretservicecompat" string "org.kde.ksecretd"'
        else echo 'string "org.kde.kwalletd5"'; fi
      else echo 'string "org.freedesktop.DBus"'; fi
      exit 0
    fi
    if [ "$WALLET" = pending ] && [ ! -e "$HOME/ready" ]; then
      [ ! -e "$HOME/open" ] || touch "$HOME/ready"
      echo 'string "org.freedesktop.DBus"'
      exit 0
    fi
    [ "$WALLET" != inconclusive ] || exit 1
    if [ "$WALLET" != stopped ] || [ -e "$HOME/started" ] || [ -e "$HOME/open" ]; then
      echo 'string "org.kde.kwalletd6" string "org.freedesktop.secrets"'
    else
      echo 'string "org.freedesktop.DBus"'
    fi ;;
  *GetNameOwner*kwalletd6*)
    if [ "$WALLET" = foreign ]; then echo 'string ":1.99"'
    else echo 'string ":1.43"'; fi ;;
  *GetNameOwner*) echo 'string ":1.43"' ;;
  *GetConnectionUnixProcessID*)
    if [ "$DAEMON_CHANGED" ]; then echo "uint32 1"; else echo "uint32 $(cat "$HOME/started")"; fi ;;
  *QCoreApplication.quit*) rm -f "$HOME/started" ;;
  *ReadAlias*)
    [ "$WALLET" != stuck ] || exit 1
    echo 'object path "/org/freedesktop/secrets/collection/kdewallet"' ;;
  *Properties.Get*)
    if [ "$WALLET" = foreign ]; then echo 'variant boolean true'; exit 0; fi
    if [ "$WALLET" = open ] || [ -e "$HOME/open" ] || { [ "$WALLET" = race ] && [ ! -e "$HOME/timed-out" ]; }; then echo 'variant boolean false'
    else echo 'variant boolean true'; fi ;;
  *Unlock*)
    if [ "$WALLET" = native ] || [ "$WALLET" = refused ]; then
      echo 'array [] object path "/org/freedesktop/secrets/prompt/p0"'
      exit 0
    fi
    if [ -z "$REQUIRE_PAM" ]; then touch "$HOME/open"; fi ;;
  *KWallet.isOpen*)
    if [ "$WALLET" = native ] || [ -e "$HOME/open" ]; then echo 'boolean true'; else echo 'boolean false'; fi ;;
  *Prompt.Prompt*) touch "$HOME/open" ;;
  *) exit 1 ;;
esac
`;

const preload = fileURLToPath(new URL('./helpers/mock-kwallet.js', import.meta.url));
const hosts = 'github.com:\n  user: me\n';
function runWallet(wallet, args = [], env = {}, files = {}) {
  return runCliWithMockAuth(env.SIGNED_OUT ? 'signed-out' : 'healthy', args, {
    entrypoint: ['--preload', preload, cliPath],
    realGit: args.includes('--verify'),
    input: args.includes('--with-token') ? 'fixture-token\n' : undefined,
    env: {
      DISPLAY: '', WAYLAND_DISPLAY: '', DBUS_SESSION_BUS_ADDRESS: 'unix:path=<home>/bus',
      PAM_KWALLET5_LOGIN: '', XDG_RUNTIME_DIR: '<home>/run', XDG_DATA_HOME: '<home>/.local/share',
      MOCK_USERNAME: 'me', WALLET: wallet, ...env
    },
    files: {
      '.config/gh/hosts.yml': hosts,
      '.local/share/kwalletd/kdewallet.kwl': 'saved wallet',
      '.profile': '# keep',
      'pam.d/sshd': '@include common-auth\n',
      'pam.d/login': '@include common-auth\n',
      'pam.d/su': 'auth optional pam_kwallet5.so\nsession optional pam_kwallet5.so auto_start\n',
      ...files
    },
    setup({ home, bin }) {
      if (wallet === 'native-only' || (wallet === 'foreign' && 'open' in files)) {
        writeFileSync(join(bin, 'kwallet-query'), `#!/bin/sh
echo "kwallet-query $*" >> "$MOCK_CALLS"
test -e "$HOME/open" && test "$QT_QPA_PLATFORM" = offscreen || exit 1
echo 'sensitive-fixture' >&2
[ -z "$QUERY_FAILURE" ] || exit 4
if [ "$EMPTY_NAMED" ]; then
  case "$4" in
    "Password for 'me'"*) exit 0 ;;
  esac
fi
if [ "$INVALID_OUTPUT" ]; then echo "not a sensitive-fixture credential"; exit 0; fi
echo sensitive-fixture
`, { mode: 0o755 });
        writeFileSync(join(bin, 'gh'), `#!/bin/sh
echo "gh $*" >> "$MOCK_CALLS"
if [ "$EXPECTED" = enterprise ]; then
  test "$GH_ENTERPRISE_TOKEN" = sensitive-fixture || exit 1
else
  test "$GH_TOKEN" = sensitive-fixture || exit 1
fi
if [ "$1" = api ]; then
  if [ "$2" = user ] && [ -z "$MISMATCH" ]; then echo me; else echo fixture; fi
fi
`, { mode: 0o755 });
        writeFileSync(join(bin, 'git'), `#!/bin/sh
echo "git $*" >> "$MOCK_CALLS"
if [ -n "$GH_TOKEN$GH_ENTERPRISE_TOKEN" ]; then echo leaked >> "$MOCK_CALLS"; exit 1; fi
`, { mode: 0o755 });
      }
      if (wallet === 'race') {
        writeFileSync(join(bin, 'gh'), `#!/bin/sh
if [ "$2" = status ] && [ ! -e "$HOME/timed-out" ]; then
  touch "$HOME/timed-out"
  echo 'gh auth status (stalled)' >> "$MOCK_CALLS"
  exec sleep 2
fi
echo "gh $*" >> "$MOCK_CALLS"
if [ "$1" = api ]; then echo me; fi
`, { mode: 0o755 });
      }
      writeFileSync(join(bin, 'dbus-send'), dbus, { mode: 0o755 });
      writeFileSync(join(bin, 'busctl'), `#!/bin/sh
echo "busctl $*" >> "$MOCK_CALLS"
if [ "$NO_MATCH" ] || [ "$SLOT" != "\${13}" ]; then echo 'ao 0'
else echo "ao 1 \\"$5/1\\""; fi
`, { mode: 0o755 });
      writeFileSync(join(bin, 'dbus-run-session'), `#!/bin/sh
echo "dbus-run-session" >> "$MOCK_CALLS"
test "$1" = -- || exit 1
shift
if [ "$DBUS_SESSION_BUS_ADDRESS" = private ]; then
  export DBUS_SESSION_BUS_ADDRESS=pam
else
  export DBUS_SESSION_BUS_ADDRESS=private
fi
exec "$@"
`, { mode: 0o755 });
      for (const daemon of ['ksecretd', 'kwalletd6', 'kwalletd5']) {
        writeFileSync(join(bin, daemon), `#!/bin/sh
echo "${daemon} $QT_QPA_PLATFORM" >> "$MOCK_CALLS"
if [ -n "$ONLY_DAEMON" ] && [ "$ONLY_DAEMON" != "${daemon}" ]; then exit 0; fi
if [ "$SLOW_START" ]; then sleep 2; fi
echo $$ > "$HOME/started"
`, { mode: 0o755 });
      }
      writeFileSync(join(home, 'pam_kwallet_init'), `#!/bin/sh
case "$PAM_KWALLET5_LOGIN" in
  */kwallet5.socket)
    test -z "$UNRELATED_SECRET" && test "$QT_QPA_PLATFORM" = offscreen && touch "$HOME/open"
    exit $? ;;
esac
echo "pam_kwallet_init $QT_QPA_PLATFORM" >> "$MOCK_CALLS"
[ "$PAM_KWALLET5_LOGIN" != stale ] || exit 1
touch "$HOME/open"
`, { mode: 0o755 });
    },
    inspect({ read }) {
      return ['.config/gh/hosts.yml', '.local/share/kwalletd/kdewallet.kwl', '.profile', '.bashrc',
        '.config/kwalletrc', 'pam.d/sshd', 'pam.d/login', 'pam.d/su'].map(read);
    }
  });
}

if (process.platform === 'linux' && process.versions.bun) {
  test('unlock the matching GNOME collection on the original bus, preferring login over default like gh', () => {
    const yaml = 'github.com:\n  user: me\n  users:\n    me:\n';
    for (const [args, env, collection, config = yaml] of [
      [[], { SLOT: 'me' }, 'Default_5fkeyring'],
      [[], { SLOT: 'me' }, 'Default_5fkeyring', hosts],
      [['--repair'], { LOGIN_COLLECTION: '1' }, 'login']
    ]) {
      const { calls, stdout, stderr, status, inspected } = runWallet('gnome', args, env, { '.config/gh/hosts.yml': config });
      assert.equal(status, 0, stdout + stderr);
      const lookup = calls.findIndex((s) => s.startsWith('busctl ') && s.includes('service gh:github.com username me'));
      const unlock = calls.findIndex((s) => s.includes('.Unlock array:objpath:/org/freedesktop/secrets/collection/' + collection));
      const check = calls.findLastIndex((s) => s.includes('string:Locked'));
      assert.ok(lookup > 0 && lookup < unlock && unlock < check && check < calls.findIndex((s) => s.startsWith('gh ')), calls.join('\n'));
      if (env.LOGIN_COLLECTION) {
        assert.ok(!calls.some((s) => s.includes('ReadAlias')));
        assert.ok(calls.some((s) => s.endsWith('service gh:github.com username ')));
      }
      assert.ok(!calls.some((s) => /dbus-run-session|kwallet-query|auth login|^su |wallet-pam/.test(s)));
      assert.deepEqual(inspected.slice(2, 6), ['# keep', null, null, '@include common-auth\n']);
    }
  });

  test('GNOME recovery respects opt-outs, identity, terminal restrictions and owner changes', () => {
    for (const [args, env, unlock] of [
      [['--verify']], [['--dry-run']], [['--no-keyring-fix']], [[], { GH_SETUP_GIT_IDENTITY_NO_KEYRING_FIX: 'true' }],
      [[], { NO_MATCH: '1', XDG_DATA_HOME: '<home>/empty' }], [[], { NEW_OWNER: '1' }, true],
      [[], { REFUSE: '1' }, true], [['--with-token'], { REFUSE: '1', MOCK_TTY: '1' }, true]
    ]) {
      const { calls, status } = runWallet('gnome', args, env);
      assert.equal(status, 1);
      assert.equal(calls.some((s) => s.includes('.Unlock')), !!unlock);
      assert.ok(!calls.some((s) => /^(gh |dbus-run-session|kwallet-query|wallet-pam)|Prompt.Prompt|GetConnectionUnixProcessID/.test(s)));
    }
  });

  test('an unlocked empty GNOME collection still allows first-time GitHub login', () => {
    const { status, stderr, calls } = runWallet('gnome', [], {
      NO_MATCH: '1', XDG_DATA_HOME: '<home>/empty', MOCK_SCENARIO: 'fresh-login'
    }, { open: '', '.config/gh/hosts.yml': 'github.com:\n  git_protocol: https\n' });
    assert.equal(status, 0, stderr);
    assert.equal(loginCalls(calls).length, 1);
    assert.ok(!calls.some((s) => /busctl |dbus-run-session|\.Unlock/.test(s)));
  });

  test('restricted email scope preserves a saved login after unlock and on subsequent runs', () => {
    const env = { MOCK_SCENARIO: 'missing-scope', MOCK_PROFILE: '{"login":"me","id":123,"email":null}' };
    for (const [wallet, args, files] of [
      ['gnome', ['--verbose'], {}], ['gnome', [], { open: '' }],
      ['locked', ['--repair'], {}], ['open', ['--no-auto-login'], {}], ['open', ['--dry-run'], {}]
    ]) {
      const { calls, stdout, stderr, status, inspected } = runWallet(wallet, args, env, files);
      assert.equal(status, 0, stdout + stderr);
      assert.ok(stdout.includes('123+me@users.noreply.github.com'));
      assert.ok(!/HTTP 404|Stack trace|auth refresh|Warning:/.test(stdout + stderr));
      assert.deepEqual(loginCalls(calls), []);
      assert.equal(inspected[0], hosts);
      assert.deepEqual(configCalls(calls), args.includes('--dry-run') ? [] : [
        'git config --global --replace-all user.name me',
        'git config --global --replace-all user.email 123+me@users.noreply.github.com'
      ]);
    }
  });

  test('a usable profile email takes priority over noreply, including on enterprise hosts', () => {
    const { status, stderr, calls } = runWallet('open', ['--hostname', 'work.example'], {
      MOCK_SCENARIO: 'pat-denied', MOCK_PROFILE: '{"login":"me","id":123,"email":"me@example.test"}'
    }, { '.config/gh/hosts.yml': 'work.example:\n  user: me\n' });
    assert.equal(status, 0, stderr);
    assert.ok(configCalls(calls).includes('git config --global --replace-all user.email me@example.test'));
    assert.ok(calls.filter(s => s.startsWith('gh api ')).every(s => s.endsWith('--hostname work.example')));
    assert.deepEqual(loginCalls(calls), []);
  });

  test('verify compares the fallback email and cannot certify a locked or incomplete account', () => {
    const files = { '.gitconfig': '[user]\nname = me\nemail = 123+me@users.noreply.github.com\n' };
    for (const [wallet, scenario, id, expected] of [
      ['open', 'missing-scope', 123, 0], ['open', 'missing-scope', 321, 1],
      ['open', 'bare-404', 123, 1], ['locked', 'healthy', 123, 1]
    ]) {
      const { calls, status, stdout, stderr } = runWallet(wallet, ['--verify'], {
        MOCK_SCENARIO: scenario, MOCK_PROFILE: JSON.stringify({ login: 'me', id, email: null })
      }, files);
      assert.equal(status, expected, stdout + stderr);
      assert.equal(stdout.includes('Git identity matches'), expected === 0);
      assert.deepEqual(configCalls(calls), []);
      assert.deepEqual(loginCalls(calls), []);
    }
  });

  test('an explicit replacement token still works on an already unlocked keyring', () => {
    const { status, stderr, calls } = runWallet('open', ['--with-token'], { MOCK_SCENARIO: 'missing-scope' });
    assert.equal(status, 0, stderr);
    assert.equal(loginCalls(calls).length, 1);
    assert.ok(configCalls(calls).includes('git config --global --replace-all user.name new-account'));
  });

  test('never replace a saved login or guess an email on unrelated errors or account changes', () => {
    const profile = '{"login":"me","id":123,"email":null}';
    for (const [scenario, response, host = 'github.com', username = 'me'] of [
      ['missing-scope', profile, 'work.example'], ['missing-scope', 'broken'],
      ['missing-scope', '{"login":"me","id":0}'], ['missing-scope', '{"login":"other","id":123}'],
      ['healthy', profile, 'github.com', 'other'], ['signed-out', profile],
      ['bare-404', profile], ['no-primary', profile]
    ]) {
      const { status, calls, stdout } = runWallet('open', ['--hostname', host], {
        MOCK_SCENARIO: scenario, MOCK_PROFILE: response, MOCK_USERNAME: username
      }, { '.config/gh/hosts.yml': host + ':\n  user: me\n' });
      assert.equal(status, 1, scenario + stdout);
      assert.deepEqual(loginCalls(calls), []);
      assert.deepEqual(configCalls(calls), []);
      assert.ok(!calls.some(s => s.startsWith('gh auth setup-git')));
      assert.equal(calls.some(s => s.includes('{login, id, email}')), scenario === 'missing-scope');
    }
  });

  test('a successful process exit without Secret Service registration tries the next daemon', () => {
    const { status, stderr, stdout, calls, inspected } = runWallet('conflict', ['--verbose'],
      { ONLY_DAEMON: 'kwalletd5' }, { '.config/kwalletrc': '[Wallet]\nEnabled=false\n' });
    assert.equal(status, 0, stdout + stderr);
    assert.ok(inspected[4].includes('[Wallet]\nEnabled=true'));
    assert.ok(stdout.includes('ksecretd did not register the Secret Service (exit 0)'));
    assert.ok(!stdout.includes('Started ksecretd') && stdout.includes('Started kwalletd5'));
    assert.deepEqual(calls.filter((s) => s.endsWith(' offscreen')), ['ksecretd offscreen', 'kwalletd6 offscreen', 'kwalletd5 offscreen']);
    assert.deepEqual(loginCalls(calls), []);
  });

  test('a slow daemon can register after the original 1.5 second window without a second password login', () => {
    const { status, stderr, stdout, calls } = runWallet('conflict', ['--verbose'],
      { MOCK_TTY: '1', ONLY_DAEMON: 'kwalletd5', SLOW_START: '1' });
    assert.equal(status, 0, stdout + stderr);
    assert.ok(stdout.includes('Started kwalletd5') && stdout.includes('after '));
    assert.ok(!calls.some((s) => /^(su |wallet-pam )/.test(s)));
    assert.equal(calls.filter((s) => s.startsWith('gh auth status')).length, 1);
  });

  test('a locked Secret Service without a KDE owner uses the saved KWallet on a private bus', () => {
    for (const args of [[], ['--repair']]) {
      const { calls, status, inspected, stdout, stderr } = runWallet('conflict', [...args, '--verbose']);
      assert.equal(status, 0, stdout + stderr);
      assert.ok(stdout.includes('KWallet running: false'));
      const session = calls.indexOf('dbus-run-session');
      const start = calls.indexOf('ksecretd offscreen');
      const gh = calls.findIndex((call) => call.startsWith('gh '));
      assert.ok(session > 0 && session < start && start < gh, calls.join('\n'));
      assert.ok(!calls.some((call) => call.includes('--dest=:1.77') && call.includes('.Unlock')));
      assert.deepEqual(loginCalls(calls), []);
      assert.equal(configCalls(calls).length, 2);
      assert.deepEqual(inspected.slice(0, 2), [hosts, 'saved wallet']);
      assert.ok(inspected[4].includes('apiEnabled=true'));
      assert.ok(inspected[7].includes('force_run'));
    }
  });

  test('a private bus never substitutes a new GitHub login for missing saved credentials', () => {
    const { status, calls, stderr } = runWallet('conflict', [], { SIGNED_OUT: '1' });
    assert.equal(status, 1);
    assert.ok(calls.some((call) => call.startsWith('gh auth status')));
    assert.deepEqual(loginCalls(calls), []);
    assert.ok(stderr.includes('left intact'));
  });

  test('recover from a stale bus address or a daemon started with its Secret Service API disabled', () => {
    for (const wallet of ['stale', 'disabled']) {
      const { calls, status, inspected, stderr } = runWallet(wallet);
      assert.equal(status, 0, stderr);
      const isolated = calls.indexOf('dbus-run-session');
      assert.ok(isolated > 0 && calls.indexOf('ksecretd offscreen') > isolated);
      assert.ok(inspected[4].includes('apiEnabled=true'));
      assert.deepEqual(loginCalls(calls), []);
    }
  });

  test('a locked wallet falls back once to same-user PAM on a terminal', () => {
    const env = { MOCK_TTY: '1', REQUIRE_PAM: '1', PAM_KWALLET5_LOGIN: 'stale' };
    const { status, stderr, stdout, calls } = runWallet('conflict', ['--repair'], env);
    assert.equal(status, 0, stdout + stderr);
    const su = calls.findIndex((call) => call.startsWith('su '));
    const init = calls.lastIndexOf('pam_kwallet_init offscreen');
    const gh = calls.findIndex((call) => call.startsWith('gh auth status'));
    assert.ok(su > calls.findIndex((call) => call.includes('.Unlock')) && su < init && init < gh);
    assert.equal(calls.filter((call) => call.startsWith('su ')).length, 1);
    assert.deepEqual(loginCalls(calls), []);
    assert.ok(calls.some((call) => call.includes('QCoreApplication.quit')));
    const denied = runWallet('conflict', [], { ...env, SU_DENIED: '1' });
    assert.equal(denied.status, 1);
    assert.equal(denied.calls.filter((call) => call.startsWith('su ')).length, 1);
    assert.ok(!denied.calls.some((call) => call.startsWith('gh ')));
  });

  test('fresh PAM stays on the session bus only when the locked daemon is ours', () => {
    for (const changed of ['', '1']) {
      const { calls, status, stdout, stderr } = runWallet('stopped', ['--repair'],
        { MOCK_TTY: '1', REQUIRE_PAM: '1', DAEMON_CHANGED: changed });
      assert.equal(status, 0, stdout + stderr);
      const pam = calls.findIndex((s) => s.startsWith('su '));
      const quit = calls.findIndex((s) => s.includes('QCoreApplication.quit'));
      assert.ok(pam > 0);
      assert.equal(quit > 0 && quit < pam, !changed);
      assert.equal(calls.includes('dbus-run-session'), !!changed);
      assert.equal(stdout.includes('temporary keyring access'), !!changed);
    }
  });

  test('denied sudo does not block a one-time wallet login when no daemon registers', () => {
    const env = { MOCK_TTY: '1', NO_SUDO: '1', ONLY_DAEMON: 'none', PAM_KWALLET5_LOGIN: 'stale' };
    for (const args of [[], ['--repair']]) {
      const { calls, status, stdout, stderr, inspected } = runWallet('conflict', args, env);
      assert.equal(status, 0, stdout + stderr);
      assert.ok(stderr.includes('sudo -v && gh-setup-git-identity --configure-kwallet-pam'));
      assert.ok(!stdout.includes('Started kwalletd5'));
      const login = calls.findIndex((call) => call.startsWith('wallet-pam pam_kwallet5.so '));
      const gh = calls.findIndex((call) => call.startsWith('gh auth status'));
      assert.ok(login > calls.indexOf('kwalletd5 offscreen') && login < calls.lastIndexOf('pam_kwallet_init offscreen') && login < gh);
      assert.ok(!calls.some((call) => call.startsWith('su ')));
      assert.deepEqual(loginCalls(calls), []);
      assert.equal(configCalls(calls).length, 2);
      assert.deepEqual(inspected.slice(0, 2), [hosts, 'saved wallet']);
      assert.deepEqual(inspected.slice(5), ['@include common-auth\n', '@include common-auth\n',
        'auth optional pam_kwallet5.so\nsession optional pam_kwallet5.so auto_start\n']);
    }
  });

  test('native KWallet unlock works without Secret Service registration after PAM', () => {
    for (const [args, env, host] of [
      [[], { MOCK_TTY: '1', NO_SUDO: '1' }, 'github.com'],
      [['--repair', '--hostname', 'work.example'], { PAM_KWALLET5_LOGIN: 'pending', EXPECTED: 'enterprise' }, 'work.example']
    ]) {
      const yaml = host + ':\n  user: me\n  users:\n    me:\n';
      const { calls, status, stdout, stderr, inspected } = runWallet('native-only', [...args, '--verbose'], env,
        { '.config/gh/hosts.yml': yaml });
      assert.equal(status, 0, stdout + stderr);
      const query = calls.indexOf("kwallet-query -f Secret Service -r Password for 'me' on 'gh:" + host + "' kdewallet");
      assert.ok(query > calls.lastIndexOf('pam_kwallet_init offscreen') && query < calls.findIndex((s) => s.startsWith('gh ')));
      const daemon = env.EXPECTED ? 'org.kde.ksecretd' : 'org.kde.kwalletd5';
      assert.ok(stdout.includes(daemon) && stdout.includes('kdewallet open'));
      if (env.EXPECTED) assert.ok(calls.some((s) => s.includes('/ksecretd org.kde.KWallet.isOpen')));
      assert.ok(![stdout, stderr, ...calls].some((s) => s.includes('sensitive-fixture') || s.includes('leaked')));
      assert.equal(calls.filter((s) => s.includes('QCoreApplication.quit')).length, env.NO_SUDO ? 2 : 1);
      assert.deepEqual(loginCalls(calls), []);
      assert.deepEqual(inspected.slice(0, 2), [yaml, 'saved wallet']);
      assert.equal(configCalls(calls).length, 2);
    }
  });

  test('empty successful kwallet-query output falls back only to the active host slot and checks the account', () => {
    const yaml = 'github.com:\n  user: me\n  users:\n    me:\n    other:\n';
    for (const extra of [{}, { INVALID_OUTPUT: '1' }, { MISMATCH: '1' }]) {
      const { calls, status, stdout, stderr } = runWallet('native-only', ['--verbose'],
        { PAM_KWALLET5_LOGIN: 'pending', EMPTY_NAMED: '1', ...extra }, { '.config/gh/hosts.yml': yaml });
      assert.deepEqual(calls.filter((s) => s.startsWith('kwallet-query')), ['me', ''].map((name) =>
        "kwallet-query -f Secret Service -r Password for '" + name + "' on 'gh:github.com' kdewallet"));
      assert.ok(!/sensitive-fixture|exit 0|auth login/.test(stdout + stderr + calls.join('\n')));
      assert.equal(status, extra.INVALID_OUTPUT || extra.MISMATCH ? 1 : 0, stdout + stderr);
      if (extra.INVALID_OUTPUT) assert.ok(!calls.some((s) => s.startsWith('gh ')));
      assert.equal(configCalls(calls).length, status === 0 ? 2 : 0);
    }
  });

  test('reuse an open native wallet alongside a locked provider without switching buses', () => {
    const { status, stderr, stdout, calls, inspected } = runWallet('foreign', ['--verbose'], { EMPTY_NAMED: '1' }, { open: '' });
    assert.equal(status, 0, stdout + stderr);
    // Single-account gh stored its active credential with an empty username.
    assert.ok(calls.includes("kwallet-query -f Secret Service -r Password for '' on 'gh:github.com' kdewallet"));
    assert.ok(!calls.some((s) => /dbus-run-session|\.Unlock|QCoreApplication.quit|auth login/.test(s)));
    assert.deepEqual(inspected.slice(2, 6), ['# keep', null, null, '@include common-auth\n']);
    for (const [args, env] of [[['--verify']], [['--dry-run']], [['--no-keyring-fix']],
      [[], { GH_SETUP_GIT_IDENTITY_NO_KEYRING_FIX: 'true' }]]) {
      const check = runWallet('foreign', args, env, { open: '' });
      assert.ok(check.stdout.includes('kdewallet open'));
      assert.ok(!check.calls.some((s) => /^(gh |kwallet-query|dbus-run-session)|\.Unlock/.test(s)));
    }
  });

  test('native lookup is never attempted while locked and fails closed without exposing output', () => {
    for (const env of [{}, { PAM_KWALLET5_LOGIN: 'pending', QUERY_FAILURE: '1', MOCK_TTY: '1' }]) {
      const { calls, status, stdout, stderr } = runWallet('native-only', ['--verbose'], env);
      assert.equal(status, 1);
      assert.equal(calls.filter((s) => s.startsWith('kwallet-query')).length, env.QUERY_FAILURE ? 2 : 0);
      assert.ok(!calls.some((s) => /^(gh |su |wallet-pam )/.test(s)));
      assert.ok(!(stdout + stderr).includes('sensitive-fixture') && stderr.includes('left intact'));
      assert.ok(!stderr.includes('Stack trace'));
    }
  });

  test('interrupting private PAM exits quietly with 130 and never calls gh', () => {
    const { status, calls, stdout, stderr } = runWallet('conflict', ['--verbose'],
      { MOCK_TTY: '1', REQUIRE_PAM: '1', NO_SUDO: '1', PAM_INTERRUPT: '1' });
    assert.equal(status, 130, stdout + stderr);
    assert.equal(calls.filter((s) => s.startsWith('wallet-pam ')).length, 1);
    assert.ok(!calls.some((s) => s.startsWith('gh ')));
    assert.ok(!/Traceback|Stack trace|Error:|failed/i.test(stderr));
  });

  test('a private PAM login requires a terminal and stops after one failed attempt', () => {
    for (const [args, env, attempts] of [[[], {}, 0], [['--with-token'], { MOCK_TTY: '1' }, 0],
      [[], { MOCK_TTY: '1', PAM_DENIED: '1' }, 1]]) {
      const { status, calls, stderr } = runWallet('conflict', args, { NO_SUDO: '1', REQUIRE_PAM: '1', ...env });
      assert.equal(status, 1, stderr);
      assert.equal(calls.filter((call) => call.startsWith('wallet-pam ')).length, attempts);
      assert.ok(!calls.some((call) => /^(gh |su )/.test(call)));
      assert.ok(stderr.includes('left intact'));
    }
  });

  test('complete a pending Secret Service request only for a natively open wallet', () => {
    const { status, stderr, calls } = runWallet('native');
    assert.equal(status, 0, stderr);
    const native = calls.findIndex((call) => call.includes('--dest=:1.43 /modules/kwalletd6 org.kde.KWallet.isOpen string:kdewallet'));
    const prompt = calls.findIndex((call) => call.includes('--dest=:1.43 /org/freedesktop/secrets/prompt/p0 org.freedesktop.Secret.Prompt.Prompt'));
    const check = calls.findLastIndex((call) => call.includes('.Properties.Get'));
    assert.ok(native > 0 && native < prompt && prompt < check && check < calls.findIndex((call) => call.startsWith('gh ')));
    assert.ok(!calls.some((call) => call.startsWith('su ')));
  });

  test('no terminal or token input never starts su after a refused unlock', () => {
    for (const [args, env] of [[[], {}], [['--with-token'], { MOCK_TTY: '1' }]]) {
      const { calls, status } = runWallet('refused', args, env);
      assert.equal(status, 1);
      assert.ok(!calls.some((call) => /^(su |gh |dbus-run-session)|QCoreApplication.quit|Prompt.Prompt/.test(call)));
    }
  });

  test('provider conflicts respect inspection modes, opt-outs and missing wallet files', () => {
    for (const [args, env] of [[['--verify']], [['--dry-run']], [['--no-keyring-fix']],
      [[], { GH_SETUP_GIT_IDENTITY_NO_KEYRING_FIX: 'true' }], [[], { XDG_DATA_HOME: '<home>/empty' }]]) {
      const { calls, inspected, stdout } = runWallet('conflict', args, env);
      assert.ok(stdout.includes('locked'));
      assert.ok(!calls.some((call) => /^(gh |dbus-run-session|ksecretd|pam_kwallet_init)|\.Unlock/.test(call)));
      assert.deepEqual(inspected.slice(2, 6), ['# keep', null, null, '@include common-auth\n']);
    }
  });

  test('setup and repair start the daemon offscreen, unlock and recheck before gh', () => {
    for (const args of [[], ['--repair']]) {
      const { calls, status, inspected, stderr } = runWallet('stopped', args);
      assert.equal(status, 0, stderr);
      const start = calls.indexOf('ksecretd offscreen');
      const unlock = calls.findIndex((call) => call.includes('.Unlock array:objpath:'));
      const check = calls.findLastIndex((call) => call.includes('.Properties.Get'));
      const gh = calls.findIndex((call) => call.startsWith('gh '));
      assert.ok(start > 0 && start < unlock && unlock < check && check < gh, calls.join('\n'));
      assert.deepEqual(loginCalls(calls), []);
      assert.equal(configCalls(calls).length, 2);
      assert.deepEqual(inspected.slice(0, 2), [hosts, 'saved wallet']);
      assert.ok(inspected[2].startsWith('# keep\n'));
      for (const profile of inspected.slice(2, 4)) {
        assert.ok(profile.includes('export QT_QPA_PLATFORM=offscreen') && profile.includes('/usr/lib/pam_kwallet_init'));
      }
      assert.equal(inspected[4], '[org.freedesktop.secrets]\napiEnabled=true\n');
      for (const stack of inspected.slice(5)) {
        assert.equal(stack.match(/pam_kwallet5.so/g).length, 2);
        assert.ok(stack.includes('auto_start') && stack.includes('force_run'));
      }
    }
  });

  test('PAM initialization can unlock the wallet without another daemon or D-Bus prompt', () => {
    const { status, stderr, calls } = runWallet('pending', [], { PAM_KWALLET5_LOGIN: '<home>/socket' });
    assert.equal(status, 0, stderr);
    assert.ok(calls.includes('pam_kwallet_init offscreen'));
    assert.ok(!calls.some((call) => call.includes('.Unlock') || call.startsWith('ksecretd')));
  });

  test('recover a missing PAM variable only from a private runtime socket', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wallet-runtime-'));
    const server = createServer();
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(join(dir, 'kwallet5.socket'), resolve);
      });
      const env = { XDG_RUNTIME_DIR: dir, UNRELATED_SECRET: 'do-not-forward', REQUIRE_PAM: '1' };
      const result = runWallet('early', [], env);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.ok(result.stdout.includes('Completing KWallet PAM initialization'));
      assert.ok(!result.calls.some((call) => /^(su |wallet-pam |ksecretd)|\.Unlock/.test(call)));
      chmodSync(dir, 0o755);
      const shared = runWallet('early', [], env);
      assert.equal(shared.status, 1);
      assert.ok(!shared.stdout.includes('Completing KWallet PAM initialization'));
    } finally {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a leftover PAM socket does not divert a locked wallet to a private bus', async () => {
    if (!existsSync('/proc/net/unix')) return;
    const dir = mkdtempSync(join(tmpdir(), 'wallet-stale-'));
    const server = createServer();
    try {
      const path = join(dir, 'old.socket');
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(path, resolve);
      });
      // Leave the socket file behind after the server stops listening.
      renameSync(path, join(dir, 'kwallet5.socket'));
      await new Promise(resolve => server.close(resolve));
      for (const login of ['', join(dir, 'kwallet5.socket')]) {
        const result = runWallet('early', [], { XDG_RUNTIME_DIR: dir, PAM_KWALLET5_LOGIN: login });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.ok(!result.calls.includes('dbus-run-session'));
        assert.ok(!result.stdout.includes('Completing KWallet PAM initialization'));
      }
    } finally {
      if (server.listening) server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a locked competing provider and closed KWallet leave the pending login for a private bus', () => {
    const { status, stderr, calls } = runWallet('foreign', [], { PAM_KWALLET5_LOGIN: '<home>/socket' });
    assert.equal(status, 0, stderr);
    const bus = calls.indexOf('dbus-run-session');
    assert.ok(bus > 0 && bus < calls.indexOf('pam_kwallet_init offscreen'));
    assert.ok(!calls.some((s) => /\.Unlock|auth login|^su /.test(s)));
  });

  test('an early locked daemon does not consume the pending PAM login on the wrong bus', () => {
    const { status, stderr, calls } = runWallet('early', [], { PAM_KWALLET5_LOGIN: '<home>/socket' });
    assert.equal(status, 0, stderr);
    const native = calls.findIndex((call) => call.includes('KWallet.isOpen'));
    const bus = calls.indexOf('dbus-run-session');
    const init = calls.indexOf('pam_kwallet_init offscreen');
    assert.ok(native > 0 && native < bus && bus < init && init < calls.findIndex((call) => call.startsWith('gh ')));
    assert.ok(!calls.some((call) => call.startsWith('su ') || call.includes('.Unlock')));
  });

  test('a lock between preflight and status triggers one repair and retry', () => {
    const { status, stderr, calls } = runWallet('race');
    assert.equal(status, 0, stderr);
    const stalled = calls.indexOf('gh auth status (stalled)');
    const unlock = calls.findIndex((call) => call.includes('.Unlock'));
    assert.ok(stalled > 0 && stalled < unlock && calls.indexOf('gh auth status --hostname github.com --active') > unlock);
    assert.deepEqual(loginCalls(calls), []);
  });

  test('missing bus, inconclusive probes and a different provider never trigger speculative writes', () => {
    const noBus = runWallet('locked', ['--dry-run'], { DBUS_SESSION_BUS_ADDRESS: '', XDG_RUNTIME_DIR: '<home>/run' });
    assert.ok(noBus.stdout.includes('no session D-Bus address'));
    assert.deepEqual(noBus.calls, []);
    for (const state of ['foreign', 'inconclusive']) {
      const { calls, inspected, status } = runWallet(state);
      assert.equal(status, state === 'foreign' ? 1 : 0);
      assert.ok(!calls.some((call) => call.includes('.Unlock')));
      assert.deepEqual(inspected.slice(2, 6), ['# keep', null, null, '@include common-auth\n']);
    }
  });

  test('verify, dry run and both opt-outs inspect a locked wallet without writes or gh', () => {
    for (const [args, env] of [[['--verify']], [['--dry-run']], [['--no-keyring-fix']],
      [[], { GH_SETUP_GIT_IDENTITY_NO_KEYRING_FIX: 'true' }]]) {
      const { calls, inspected, stdout } = runWallet('locked', args, env);
      assert.ok(stdout.includes('locked'), stdout);
      assert.ok(calls.some((call) => call.includes('Properties.Get')));
      assert.ok(!calls.some((call) => /^(gh |ksecretd|pam_kwallet_init)|\.Unlock/.test(call)));
      assert.deepEqual(inspected.slice(2, 6), ['# keep', null, null, '@include common-auth\n']);
    }
  });

  test('an unresponsive service or refused unlock never leads to gh login', () => {
    for (const state of ['refused', 'stuck']) {
      const { status, calls, stderr } = runWallet(state);
      assert.equal(status, 1);
      assert.ok(stderr.includes('left intact'));
      assert.ok(!calls.some((call) => call.startsWith('gh ')));
    }
  });

  test('a healthy wallet needs no repair, inline and environment tokens bypass probing', () => {
    const open = runWallet('open', ['--dry-run']);
    assert.ok(open.stdout.includes('unlocked'));
    assert.equal(open.status, 0, open.stderr);
    assert.equal(open.inspected[4], null);
    for (const [env, files] of [[{ GH_TOKEN: 'override' }], [{ GITHUB_TOKEN: 'override' }],
      [{ DISPLAY: ':1' }], [{}, { '.config/gh/hosts.yml': hosts + '  oauth_token: inline\n' }]]) {
      const { calls, status } = runWallet('locked', [], env, files);
      assert.equal(status, 0);
      assert.ok(calls[0].startsWith('gh auth status'));
    }
  });
}

test('last-resort status deadline terminates a stuck gh without treating it as signed out', () => {
  const url = new URL('../src/index.js', import.meta.url).href;
  const result = runCliWithMockAuth('healthy', [], {
    entrypoint: ['--eval', `import { isGhAuthenticated } from '${url}';
      await isGhAuthenticated({ timeoutMs: 100 });`],
    setup({ bin }) {
      writeFileSync(join(bin, 'gh'), '#!/bin/sh\nexec sleep 2\n', { mode: 0o755 });
    }
  });
  assert.equal(result.status, 1);
  assert.ok(result.stderr.includes('gh auth status timed out'), result.stderr);
});
