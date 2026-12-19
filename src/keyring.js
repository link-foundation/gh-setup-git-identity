import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { load, FAILSAFE_SCHEMA } from 'js-yaml';
import { environmentTokenVariable, tokenVariableNames } from './index.js';
import { configurePam, configureUser, initScripts, installedModule, suReady } from './kwallet-config.js';

const secrets = 'org.freedesktop.secrets';
const service = 'org.freedesktop.Secret.Service';
const root = '/org/freedesktop/secrets';
const bus = 'org.freedesktop.DBus';

function keyringAccount(yaml, hostname) {
  const hosts = load(yaml, { schema: FAILSAFE_SCHEMA });
  const host = Object.entries(hosts || {}).find(([name]) => name.toLowerCase() === hostname.toLowerCase())?.[1];
  if (!host || typeof host !== 'object' || host.oauth_token || host.users?.[host.user]?.oauth_token) return;
  if (host.user != null && typeof host.user !== 'string') throw new Error('Invalid gh account');
  // gh tries the active name even if the users map is absent. Both
  // lookups below also support older, unkeyed host credentials.
  return host.user ?? '';
}

export function usesKeyring(yaml, hostname) {
  return keyringAccount(yaml, hostname) !== undefined;
}

// Use a fresh, bounded connection for each operation. Address the unique owner
// so even a race with shutdown cannot activate a service during --verify.
function send(destination, path, method, ...args) {
  return spawnSync('dbus-send', [
    '--session', '--print-reply', '--reply-timeout=1000', `--dest=${destination}`, path, method, ...args
  ], { encoding: 'utf8', timeout: 1500, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
}

function call(...args) {
  const result = send(...args);
  return result.status === 0 ? result.stdout : '';
}

function getOwner(name) {
  const reply = call(bus, '/org/freedesktop/DBus', bus + '.GetNameOwner', 'string:' + name);
  return reply.match(/string "(:[\d.]+)"/)?.[1];
}

function nativeLock(owner, daemon) {
  if (!owner || !daemon || daemon === 'org.kde.secretservicecompat') return;
  const path = daemon.startsWith('org.kde.ksecretd') ? '/ksecretd' : '/modules/' + daemon.split('.').pop();
  const reply = call(owner, path, 'org.kde.KWallet.isOpen', 'string:kdewallet');
  if (reply.includes('boolean true')) return false;
  if (reply.includes('boolean false')) return true;
}

export function inspectWallet() {
  if (!process.env.DBUS_SESSION_BUS_ADDRESS) return { noBus: true, status: 'no session D-Bus address' };
  const probe = send(bus, '/org/freedesktop/DBus', bus + '.ListNames');
  if (probe.stderr?.startsWith('Failed to open connection')) return { noBus: true, status: 'session D-Bus unavailable' };
  const names = probe.status === 0 && probe.stdout;
  if (!names) return { inconclusive: true, status: 'D-Bus probe inconclusive (check dbus-send and the session bus)' };
  const daemons = [...names.matchAll(/"(org\.kde\.(?:kwalletd[56]?|ksecretd6?|secretservicecompat))"/g)].map(([, name]) => name);
  // Prefer the actual daemon over compatibility names owned by the same process.
  const native = daemons.find((name) => /(?:kwalletd[56]|ksecretd6?)$/.test(name)) ?? daemons[0];
  const nativeOwner = native && getOwner(native);
  const running = daemons.length > 0;
  if (!names.includes(`"${secrets}"`)) {
    const nativeLocked = nativeLock(nativeOwner, native);
    return { running, daemon: native, nativeOwner, nativeLocked, status: 'Secret Service unavailable' };
  }
  const owner = getOwner(secrets);
  const daemon = owner && (nativeOwner === owner ? native :
    daemons.find((name) => name !== native && getOwner(name) === owner));
  const otherProvider = owner && !daemon;
  // Match go-keyring's GetLoginCollection. A separate login collection can
  // be locked even when the default alias is unlocked (and vice versa).
  const collections = owner && call(owner, root, bus + '.Properties.Get', 'string:' + service, 'string:Collections');
  const login = root + '/collection/login';
  const collection = collections?.includes(`object path "${login}"`) ? login :
    owner && call(owner, root, service + '.ReadAlias', 'string:default')
      .match(/object path "(\/org\/freedesktop\/secrets\/[\w/]+)"/)?.[1];
  const locked = collection && call(owner, collection, bus + '.Properties.Get',
    'string:org.freedesktop.Secret.Collection', 'string:Locked');
  const value = locked?.match(/boolean (true|false)/)?.[1];
  const status = value ? (value === 'true' ? 'locked' : 'unlocked') : 'Secret Service unresponsive or missing login collection';
  const gnome = otherProvider && names.includes('"org.gnome.keyring"') && getOwner('org.gnome.keyring') === owner;
  if (otherProvider && native) {
    const nativeLocked = nativeLock(nativeOwner, native);
    return { running, status, owner, collection, otherProvider, gnome, daemon: native, nativeOwner, nativeLocked };
  }
  return { running, status, owner, collection, otherProvider, gnome, daemon };
}

// Search by exact attributes, including gh's host-wide active slot. Even a
// locked GNOME collection can report a match without disclosing its secret.
function hasGitHubLogin({ owner, collection }, hostname, account) {
  if (!collection || (hostname + account).includes('\0')) return;
  const host = hostname.toLowerCase();
  const slots = [[`gh:${host}`, account]];
  if (account) slots.push([`gh:_refreshable:${host}`, account], [`gh:${host}`, '']);
  for (const [serviceName, user] of slots) {
    // dbus-send cannot encode an empty username in a dictionary.
    const reply = spawnSync('busctl', ['--user', '--timeout=1s', 'call', owner, collection,
      'org.freedesktop.Secret.Collection', 'SearchItems', 'a{ss}', '2', 'service', serviceName, 'username', user
    ], { encoding: 'utf8', timeout: 1500, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
    if (reply.status !== 0 || !/^ao \d+\b/.test(reply.stdout)) return;
    if (reply.stdout.includes(`"${collection}/`)) return true;
  }
  return false;
}

function ownerPid(owner) {
  return Number(call(bus, '/org/freedesktop/DBus', bus + '.GetConnectionUnixProcessID', 'string:' + owner)
    .match(/uint32 (\d+)/)?.[1]);
}

function isGnomeDaemon(owner) {
  const pid = ownerPid(owner);
  try {
    return pid && readlinkSync(`/proc/${pid}/exe`) === '/usr/bin/gnome-keyring-daemon';
  } catch {
    return false;
  }
}

function unlockGnome(state, config) {
  const { owner, collection } = state;
  const sameCollection = () => state.owner === owner && state.collection === collection;
  // First allow the service to complete an unattended unlock. Never
  // start a graphical prompt or create a missing login collection.
  call(owner, root, service + '.Unlock', 'array:objpath:' + collection);
  state = inspectWallet();
  if (sameCollection() && state.status === 'locked' && process.stdin.isTTY && !config.withToken &&
      process.getuid() && isGnomeDaemon(owner)) {
    terminalLogin(process.execPath, [
      fileURLToPath(new URL('./gnome-keyring.mjs', import.meta.url)), owner, collection
    ], process.env);
    state = inspectWallet();
  }
  if (sameCollection() && state.status === 'unlocked') {
    console.log('Unlocked GNOME Keyring on the current session bus.');
    return { available: true, repaired: true };
  }
  return { available: false, error: 'Could not unlock the selected GNOME Keyring. Check the keyring password, libsecret and systemd-ask-password. Saved GitHub credentials were left intact.' };
}

function reportWallet(state) {
  if (state.owner) console.log(`Secret Service owner ${state.owner}, KWallet: ${!state.otherProvider}, collection: ${state.collection ?? 'unknown'}`);
  if (state.daemon && (!state.owner || state.otherProvider)) {
    const lock = state.nativeLocked === undefined ? 'state unknown' : state.nativeLocked ? 'locked' : 'open';
    console.log(`${state.daemon} owner ${state.nativeOwner ?? 'unknown'}, kdewallet ${lock}. This daemon does not own org.freedesktop.secrets.`);
  } else if (state.running === false && !state.owner) {
    console.log('Neither a KWallet daemon nor org.freedesktop.secrets is registered on this bus.');
  }
}

// Before KF 5.97 a running kwalletd5 had no Secret Service API. Newer
// daemons can also expose just the native API. Use go-keyring's exact label
// for the selected account. Never list entries or try other accounts.
function nativeCredential(hostname, account) {
  let reason;
  for (const user of account ? [account, ''] : ['']) {
    const label = `Password for '${user}' on 'gh:${hostname.toLowerCase()}'`;
    const result = spawnSync('kwallet-query', ['-f', 'Secret Service', '-r', label, 'kdewallet'], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, killSignal: 'SIGKILL',
      env: { ...process.env, QT_QPA_PLATFORM: 'offscreen' }
    });
    const token = result.stdout?.trim();
    if (result.status === 0 && /^[\w.~+/-]+=*$/.test(token || '')) {
      console.log('Using the saved GitHub login from the open native KWallet for this run.');
      // Never write a credential to process.env, files, arguments or logs.
      const [name] = tokenVariableNames(hostname);
      return { available: true, repaired: true, expectedLogin: account, ghEnv: { ...process.env, [name]: token } };
    }
    reason = result.status === 0 ? (token ? 'invalid output' : 'empty entry') :
      result.error?.code ?? result.signal ?? `exit ${result.status}`;
    // Like gh's ActiveToken, try the host's unkeyed slot on an entry miss.
    // Do not retry a timeout, missing utility or failed wallet open.
    if (![0, 4].includes(result.status)) break;
  }
  return { available: false, error: `KWallet is open but kwallet-query found no usable GitHub login (${reason}). Check the selected account and keyring provider. Saved GitHub credentials were left intact.` };
}

// Keep the isolated bus alive through status, API calls and Git setup. Never
// stop or replace a competing provider on the user's session bus.
function runOnPrivateBus(mode = 'wallet') {
  process.once('SIGINT', () => process.exit(130));
  const child = spawnSync('dbus-run-session', ['--', process.execPath, ...process.execArgv, ...process.argv.slice(1)], {
    stdio: 'inherit', env: { ...process.env, GH_SETUP_GIT_IDENTITY_TEMPORARY_BUS: mode }
  });
  if (child.error) throw new Error('Cannot start a private KWallet session. Check that dbus-run-session is installed.');
  process.exit(child.signal === 'SIGINT' ? 130 : child.status ?? 1);
}

async function startDaemon(state, verbose) {
  for (const name of ['ksecretd', 'kwalletd6', 'kwalletd5']) {
    const child = spawn(name, [], { stdio: 'ignore', detached: true });
    const failure = await new Promise((resolve) => {
      child.once('error', (error) => resolve(error.code || 'unknown error'));
      child.once('spawn', () => resolve());
    });
    if (failure) {
      if (verbose) console.log(failure === 'ENOENT' ? `Skipping ${name} (not installed).` : `Cannot start ${name} (${failure}).`);
      continue;
    }
    child.unref();
    state = await waitForService(name, verbose, child);
    if (state.owner && !state.otherProvider) {
      console.log(`Started ${name} with QT_QPA_PLATFORM=offscreen`);
      return { ...state, startedPid: child.pid };
    }
    if (verbose) {
      const outcome = child.signalCode || (child.exitCode === null ? 'still running' : `exit ${child.exitCode}`);
      console.log(`${name} did not register the Secret Service (${outcome}).`);
    }
    if (state.running === false && !state.owner && process.env.GH_SETUP_GIT_IDENTITY_TEMPORARY_BUS && child.exitCode === null && !child.signalCode) {
      // Only our own unregistered child. No bus owner exists to quit at exit.
      child.kill();
    }
    if (state.owner || state.nativeLocked !== undefined || state.running === undefined) return state;
  }
  if (verbose) console.log('No KWallet daemon registered the Secret Service during startup.');
  return state;
}

async function waitForService(source, verbose, child) {
  // Cold startup can exceed the old 10 x 150 ms poll loop. Space out probes
  // while a daemon is starting, including the one spawned indirectly by PAM.
  const start = performance.now();
  let state;
  for (const ms of [100, 150, 250, 400, 600, 900, 1200, 1500, 2000]) {
    await delay(ms);
    const previous = state;
    state = inspectWallet();
    if (state.status === 'locked' || state.status === 'unlocked' || state.otherProvider ||
        state.running === undefined || child?.exitCode != null || child?.signalCode) break;
    // Native registration may briefly precede the Secret Service.
    if (state.nativeLocked !== undefined && state.nativeOwner === previous?.nativeOwner) break;
    if (performance.now() - start >= 7000) break;
  }
  if (verbose) console.log(`${source} after ${Math.round(performance.now() - start)} ms: ${state.status}.`);
  return state;
}

// A completed PAM login can leave its socket file behind. Connecting to
// test it would consume the daemon's one-shot login, so check the kernel's
// listening stream sockets when procfs is available.
function hasLoginListener(path) {
  try {
    const sockets = readFileSync('/proc/net/unix', 'utf8');
    // Columns: Num RefCount Protocol Flags (SO_ACCEPTCON) Type State Inode Path
    const listener = /^\S+\s+\S+\s+\S+\s+00010000\s+0001\s+01\s+\d+\s+(.+)$/;
    return sockets.split('\n').some(line => line.match(listener)?.[1] === path);
  } catch {
    // Retain the ownership and permissions checks on restricted systems.
    return true;
  }
}

// Some shells drop PAM_KWALLET5_LOGIN while the login daemon is still
// waiting. Only discover sockets in the user's private runtime directory.
// pam_kwallet_init forwards its environment, so limit what we send there.
function pendingLogin() {
  const env = process.env;
  const uid = process.getuid();
  const runtime = env.XDG_RUNTIME_DIR || `/run/user/${uid}`;
  const path = join(runtime, 'kwallet5.socket');
  // Keep support for custom PAM socket paths.
  if (env.PAM_KWALLET5_LOGIN && env.PAM_KWALLET5_LOGIN !== path) return env;
  try {
    const dir = lstatSync(runtime);
    if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077)) return;
    const socket = lstatSync(path);
    if (!socket.isSocket() || socket.uid !== uid || !hasLoginListener(path)) return;
  } catch {
    return;
  }
  const login = { PAM_KWALLET5_LOGIN: path, XDG_RUNTIME_DIR: runtime };
  for (const key of ['HOME', 'USER', 'PATH', 'LANG', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'LD_LIBRARY_PATH',
    'QT_QPA_PLATFORM', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (env[key]) login[key] = env[key];
  }
  return login;
}

// The parent owns cleanup even if a terminal signal or the deadline stops a
// helper inside a blocking native password conversation with echo disabled.
function terminalLogin(command, args, env, cleanup) {
  const tty = { stdio: ['inherit', 'pipe', 'ignore'], encoding: 'utf8' };
  const saved = spawnSync('/usr/bin/stty', ['-g'], tty).stdout?.trim();
  function restore() {
    if (saved) spawnSync('/usr/bin/stty', [saved], tty);
    cleanup?.();
  }
  const interrupt = () => {
    restore();
    process.exit(130);
  };
  process.once('SIGINT', interrupt);
  process.once('SIGHUP', interrupt);
  let result;
  try {
    result = spawnSync(command, args, { env, stdio: 'inherit', timeout: 60000 });
  } finally {
    restore();
    process.off('SIGINT', interrupt);
    process.off('SIGHUP', interrupt);
  }
  if (result.signal === 'SIGINT' || result.status === 130) process.exit(130);
  return result.status === 0;
}

// A session predating PAM setup has no login secret to forward. Prefer the
// system's su stack. Without permission to configure it, the installed wallet
// module can still run as the current user in a private PAM transaction.
function initWithPam(init, login) {
  const env = { ...process.env };
  delete env.PAM_KWALLET5_LOGIN;
  if (login === 'su') {
    console.log('KWallet needs a fresh password login. su may ask for your Linux login password.');
    const user = spawnSync('/usr/bin/id', ['-un'], { encoding: 'utf8' }).stdout?.trim();
    if (!user) return false;
    return terminalLogin('/usr/bin/su', [
      '-s', '/bin/sh', '-c', 'test -n "$PAM_KWALLET5_LOGIN" && exec "$1"', '--', user, 'sh', init
    ], env);
  }
  console.log('Unlocking KWallet. Enter the wallet password at the PAM prompt.');
  const directory = mkdtempSync('/tmp/gh-kwallet-');
  return terminalLogin(process.execPath, [
    fileURLToPath(new URL('./kwallet-pam.mjs', import.meta.url)), directory, login, init
  ], env, () => rmSync(directory, { recursive: true, force: true }));
}

async function unlockCollection({ owner, collection, daemon }) {
  const reply = call(owner, root, service + '.Unlock', 'array:objpath:' + collection);
  const prompt = reply.match(/object path "(\/org\/freedesktop\/secrets\/prompt\/\w+)"/)?.[1];
  // KWallet 5 can report Locked even after PAM opened the native wallet.
  // Complete the pending request only when the same daemon confirms that
  // kdewallet is already open. Otherwise it could display a password dialog.
  if (prompt && collection === root + '/collection/kdewallet' && nativeLock(owner, daemon) === false) {
    call(owner, prompt, 'org.freedesktop.Secret.Prompt.Prompt', 'string:');
    // Prompt completes asynchronously. Bound retries to this owner.
    for (let i = 0; i < 5; i++) {
      await delay(100);
      const state = inspectWallet();
      if (state.owner !== owner || state.status !== 'locked') return state;
    }
  }
  return inspectWallet();
}

export async function unlock(state, freshLogin = false, verbose = false) {
  process.env.QT_QPA_PLATFORM = 'offscreen';
  // A PAM-started daemon is already waiting for its environment. Give it
  // priority over a new instance, which would have no login password.
  const init = initScripts.find((file) => existsSync(file));
  const login = !freshLogin && init && pendingLogin();
  if (freshLogin) {
    if (!init || !initWithPam(init, freshLogin)) return state;
    state = await waitForService('KWallet PAM session', verbose);
  } else if (login) {
    console.log('Completing KWallet PAM initialization for this session...');
    const result = spawnSync(init, [], { env: login, stdio: 'ignore', timeout: 3000, killSignal: 'SIGKILL' });
    if (verbose && result.status !== 0) console.log(`KWallet PAM initialization failed (${result.error?.code ?? result.signal ?? result.status}).`);
    state = result.status === 0 ? await waitForService('Pending KWallet login', verbose) : inspectWallet();
  }
  if (!freshLogin && state.running === false && !state.owner) {
    state = await startDaemon(state, verbose);
  }
  if (state.status === 'locked' && !state.otherProvider) {
    const { owner, startedPid } = state;
    state = await unlockCollection(state);
    if (startedPid && owner === state.owner) state.startedPid = startedPid;
  }
  return state;
}

// Called once, before any gh command, including status in --verify and --reset.
export async function prepareKeyring(config) {
  const env = process.env;
  const { hostname, verify, dryRun, reset, keyringFix, verbose } = config;
  if (process.platform !== 'linux' || env.DISPLAY || env.WAYLAND_DISPLAY || environmentTokenVariable(hostname)) return;
  const home = homedir();
  const configDir = env.XDG_CONFIG_HOME || join(home, '.config');
  const hosts = join(env.GH_CONFIG_DIR || join(configDir, 'gh'), 'hosts.yml');
  if (!existsSync(hosts)) return;
  let account;
  try {
    account = keyringAccount(readFileSync(hosts, 'utf8'), hostname);
    if (account === undefined) return;
  } catch {
    // Parser errors can contain credential-bearing lines from hosts.yml.
    throw new Error(`Could not inspect GitHub credential storage in ${hosts}`);
  }

  const data = env.XDG_DATA_HOME || join(home, '.local/share');
  const wallet = ['kwalletd', 'kwalletd6'].some((dir) => existsSync(join(data, dir, 'kdewallet.kwl')));
  if (!env.DBUS_SESSION_BUS_ADDRESS) {
    const socket = join(env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, 'bus');
    if (existsSync(socket)) env.DBUS_SESSION_BUS_ADDRESS = 'unix:path=' + socket;
  }

  let state = inspectWallet();
  const readOnly = verify || dryRun || reset || !keyringFix;
  const privateBus = env.GH_SETUP_GIT_IDENTITY_TEMPORARY_BUS;
  if (readOnly || verbose || state.status !== 'unlocked') {
    console.log(`Headless keyring for ${hostname}: ${state.status}. KWallet file ${wallet ? 'present' : 'absent'}.`);
  }
  if (verbose) {
    console.log(`Session bus address ${env.DBUS_SESSION_BUS_ADDRESS ? 'set' : 'missing'}, KWallet running: ${state.running ?? 'unknown'}`);
  }
  if (verbose || (readOnly && state.nativeLocked !== undefined)) reportWallet(state);
  // An unlocked provider can also be ready for a first login. Only look
  // for specific entries when deciding which keyring to recover.
  const checkLogin = state.gnome && !privateBus && (state.status === 'locked' || (wallet && !readOnly));
  const gnomeLogin = checkLogin ? hasGitHubLogin(state, hostname, account) : undefined;
  if (state.status === 'unlocked' && !(privateBus && state.otherProvider) && gnomeLogin !== false) {
    return { available: true, privateBus, expectedLogin: account };
  }
  if (state.otherProvider) {
    if (gnomeLogin && state.status === 'locked') {
      console.log('The selected GitHub login is in the locked GNOME Keyring on this session bus.');
      if (!readOnly) return { ...unlockGnome(state, config), expectedLogin: account };
    }
    if (gnomeLogin === false) {
      console.log('No matching GitHub login found in the GNOME collection used by gh.');
      if (!wallet || readOnly) return { available: false, error: 'No matching login in the active keyring. Saved credentials were left intact.' };
    }
    // Don't unlock or replace the competing service. KWallet may already
    // be open alongside it, or a pending PAM login may still be usable.
    if (!readOnly && wallet && !privateBus) {
      if (state.nativeLocked === false) return nativeCredential(hostname, account);
      if (!state.running || (state.nativeLocked && (pendingLogin() || (process.stdin.isTTY && !config.withToken)))) {
        console.log('Another service owns org.freedesktop.secrets. Trying KWallet on a private session bus.');
        runOnPrivateBus();
      }
    }
    return { available: false, error: `Secret Service: ${state.status}. Unlock your active keyring and retry. KWallet was left unchanged.` };
  }
  if (!wallet && !state.running && !privateBus) {
    // gh may activate a provider itself. Keep a configured account protected
    // even when we have no KWallet to repair.
    return account ? { available: null, expectedLogin: account } : undefined;
  }
  if (state.inconclusive && !privateBus) return { available: null, expectedLogin: account };
  if (!readOnly) {
    // A daemon started before PAM can block the login instance from
    // registering. Route the one-shot init to a fresh bus before using it,
    // but only if the existing daemon confirms the native wallet is closed.
    if (!privateBus) {
      const blockedLogin = wallet && state.status === 'locked' && pendingLogin() &&
        nativeLock(state.owner, state.daemon);
      if (state.noBus || state.nativeLocked || blockedLogin) runOnPrivateBus();
    }
    const freshLogin = privateBus === 'pam';
    function loginMethod() {
      if (!wallet || !process.stdin.isTTY || config.withToken || !initScripts.some((file) => existsSync(file))) return;
      if (suReady()) return 'su';
      if (process.getuid()) return installedModule();
    }
    if (!freshLogin) {
      configureUser(home, configDir);
      configurePam();
    }
    const emptyBus = privateBus && state.running === false && !state.owner;
    state = await unlock(state, freshLogin && emptyBus && loginMethod(), verbose);
    const owner = state.owner ?? state.nativeOwner;
    const quit = () => call(owner, '/MainApplication', 'org.qtproject.Qt.QCoreApplication.quit');
    if (emptyBus && owner && !state.otherProvider) {
      // kwalletd5 can outlive dbus-run-session. Quit only the unique owner
      // that appeared on our previously empty private bus during unlock.
      process.once('exit', quit);
    }
    if (verbose) reportWallet(state);
    if (state.nativeLocked === false) return nativeCredential(hostname, account);
    const method = !freshLogin && !state.otherProvider && !state.inconclusive && state.status !== 'unlocked' && loginMethod();
    if (method) {
      // Older kwalletd releases cannot take over an already registered name.
      // Retire only the still-locked process we just launched, by unique
      // owner. PAM can then serve subsequent gh commands on this same bus.
      if (emptyBus && owner) {
        process.off('exit', quit);
        quit();
      }
      if (!privateBus && state.startedPid && state.status === 'locked' &&
          ownerPid(owner) === state.startedPid && nativeLock(owner, state.daemon) === true) {
        quit();
        for (let i = 0; i < 5; i++) {
          await delay(100);
          state = inspectWallet();
          if (state.owner !== owner) break;
        }
      }
      if (privateBus || state.running !== false || state.owner) runOnPrivateBus('pam');
      state = await unlock(state, method, verbose);
      if (verbose) reportWallet(state);
      if (state.nativeLocked === false) return nativeCredential(hostname, account);
    }
    console.log(`KWallet after automatic setup: ${state.status}.`);
  }
  if (state.status === 'unlocked' && !state.otherProvider) return { available: true, repaired: true, privateBus, expectedLogin: account };
  if (state.inconclusive && !privateBus) return { available: null, expectedLogin: account };
  const hint = readOnly
    ? 'Automatic keyring configuration and unlock skipped.'
    : 'Start a password login session with KWallet PAM enabled or unlock the wallet in your desktop session, then retry.';
  return { available: false, error: `KWallet: ${state.status}. ${hint} Saved GitHub credentials were left intact.` };
}
