import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { load, FAILSAFE_SCHEMA } from 'js-yaml';
import { environmentTokenVariable } from './index.js';
import { configurePam, configureUser, initScripts } from './kwallet-config.js';

const secrets = 'org.freedesktop.secrets';
const service = 'org.freedesktop.Secret.Service';
const root = '/org/freedesktop/secrets';
const bus = 'org.freedesktop.DBus';

export function usesKeyring(yaml, hostname) {
  const hosts = load(yaml, { schema: FAILSAFE_SCHEMA });
  const host = Object.entries(hosts || {}).find(([name]) => name.toLowerCase() === hostname.toLowerCase())?.[1];
  if (!host || typeof host !== 'object') return false;
  return !host.oauth_token && !host.users?.[host.user]?.oauth_token;
}

// Use a fresh, bounded connection for each operation. Address the unique owner
// so even a race with shutdown cannot activate a service during --verify.
function call(destination, path, method, ...args) {
  const result = spawnSync('dbus-send', [
    '--session', '--print-reply', '--reply-timeout=1000', `--dest=${destination}`, path, method, ...args
  ], { encoding: 'utf8', timeout: 1500, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'ignore'] });
  return result.status === 0 ? result.stdout : '';
}

function getOwner(name) {
  const reply = call(bus, '/org/freedesktop/DBus', bus + '.GetNameOwner', 'string:' + name);
  return reply.match(/string "(:[\d.]+)"/)?.[1];
}

export function inspectWallet() {
  if (!process.env.DBUS_SESSION_BUS_ADDRESS) return { status: 'no session D-Bus address' };
  const names = call(bus, '/org/freedesktop/DBus', bus + '.ListNames');
  if (!names) return { status: 'D-Bus probe inconclusive (check dbus-send and the session bus)' };
  const daemons = [...names.matchAll(/"(org\.kde\.(?:kwalletd[56]|ksecretd|secretservicecompat))"/g)];
  const running = daemons.length > 0;
  if (!names.includes(`"${secrets}"`)) return { running, status: 'Secret Service unavailable' };
  const owner = getOwner(secrets);
  const otherProvider = owner && !daemons.some(([, name]) => getOwner(name) === owner);
  const alias = owner && call(owner, root, service + '.ReadAlias', 'string:default');
  const collection = alias?.match(/object path "(\/org\/freedesktop\/secrets\/[\w/]+)"/)?.[1];
  const locked = collection && call(owner, collection, bus + '.Properties.Get',
    'string:org.freedesktop.Secret.Collection', 'string:Locked');
  const value = locked?.match(/boolean (true|false)/)?.[1];
  const status = value ? (value === 'true' ? 'locked' : 'unlocked') : 'Secret Service unresponsive or missing default collection';
  return { running, status, owner, collection, otherProvider };
}

async function startDaemon() {
  for (const name of ['ksecretd', 'kwalletd6', 'kwalletd5']) {
    const child = spawn(name, [], { stdio: 'ignore', detached: true });
    const started = await new Promise((resolve) => {
      child.once('error', () => resolve(false));
      child.once('spawn', () => resolve(true));
    });
    if (started) {
      child.unref();
      console.log(`Started ${name} with QT_QPA_PLATFORM=offscreen`);
      return;
    }
  }
  console.warn('Could not start ksecretd, kwalletd6 or kwalletd5.');
}

async function waitForService() {
  let state;
  for (let i = 0; i < 10; i++) {
    await delay(150);
    state = inspectWallet();
    if (state.owner || state.running === undefined) break;
  }
  return state;
}

export async function unlock(state) {
  process.env.QT_QPA_PLATFORM = 'offscreen';
  // A PAM-started daemon is already waiting for its environment. Give it
  // priority over a new instance, which would have no login password.
  const init = initScripts.find((file) => existsSync(file));
  if (init && process.env.PAM_KWALLET5_LOGIN) {
    console.log('Completing KWallet PAM initialization for this session...');
    const result = spawnSync(init, [], { stdio: 'ignore', timeout: 3000, killSignal: 'SIGKILL' });
    state = result.status === 0 ? await waitForService() : inspectWallet();
  }
  if (state.running === false && !state.owner) {
    await startDaemon();
    state = await waitForService();
  }
  if (state.status === 'locked' && !state.otherProvider) {
    // Unlock may return a Prompt path. Never try to display it offscreen or
    // assume a successful method return means the wallet actually opened.
    call(state.owner, root, service + '.Unlock', 'array:objpath:' + state.collection);
    state = inspectWallet();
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
  try {
    if (!usesKeyring(readFileSync(hosts, 'utf8'), hostname)) return;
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
  if (readOnly || verbose || state.status !== 'unlocked') {
    console.log(`Headless keyring for ${hostname}: ${state.status}. KWallet file ${wallet ? 'present' : 'absent'}.`);
  }
  if (verbose) console.log(`Session bus address ${env.DBUS_SESSION_BUS_ADDRESS ? 'set' : 'missing'}, KWallet running: ${state.running ?? 'unknown'}`);
  if (state.status === 'unlocked') return { available: true };
  // Neither a stale wallet file nor a missing probe utility establishes that
  // KWallet needs repair. Do not change PAM for a different provider.
  if (state.otherProvider) {
    return { available: false, error: `Secret Service: ${state.status}. Unlock your active keyring and retry. KWallet was left unchanged.` };
  }
  if (!wallet && !state.running) return;
  if (state.running === undefined && env.DBUS_SESSION_BUS_ADDRESS) return { available: null };
  if (!readOnly) {
    configureUser(home, configDir);
    configurePam();
    if (!env.DBUS_SESSION_BUS_ADDRESS && !env.GH_SETUP_GIT_IDENTITY_TEMPORARY_BUS) {
      // No user bus (e.g. a minimal TTY). Keep the temporary bus alive for
      // the entire CLI invocation and let dbus-run-session clean it up.
      const child = spawnSync('dbus-run-session', ['--', process.execPath, ...process.argv.slice(1)], {
        stdio: 'inherit', env: { ...env, GH_SETUP_GIT_IDENTITY_TEMPORARY_BUS: '1' }
      });
      if (!child.error) process.exit(child.status ?? 1);
    } else {
      state = await unlock(state);
    }
    console.log(`KWallet after automatic setup: ${state.status}.`);
  }
  if (state.status === 'unlocked') return { available: true, repaired: true };
  if (state.running === undefined && env.DBUS_SESSION_BUS_ADDRESS) return { available: null };
  const hint = readOnly
    ? 'Automatic keyring configuration and unlock skipped.'
    : 'Start a password login session with KWallet PAM enabled or unlock the wallet in your desktop session, then retry.';
  return { available: false, error: `KWallet: ${state.status}. ${hint} Saved GitHub credentials were left intact.` };
}
