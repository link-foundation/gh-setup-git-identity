// One unprivileged Linux-PAM transaction. misc_conv reads the password
// directly from the terminal. No JavaScript callback receives it.
import { dlopen } from 'bun:ffi';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

function startWallet(directory, module, init) {
  const uid = process.getuid();
  if (!uid || uid !== process.geteuid() || !process.stdin.isTTY) {
    console.error('KWallet PAM requires a non-root user terminal.');
    return false;
  }

  const pam = dlopen('libpam.so.0', {
    pam_start_confdir: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
    pam_authenticate: { args: ['ptr', 'i32'], returns: 'i32' },
    pam_open_session: { args: ['ptr', 'i32'], returns: 'i32' },
    pam_getenv: { args: ['ptr', 'ptr'], returns: 'cstring' },
    pam_end: { args: ['ptr', 'i32'], returns: 'i32' }
  }).symbols;
  const misc = dlopen('libpam_misc.so.0', {
    misc_conv: { args: ['i32', 'ptr', 'ptr', 'ptr'], returns: 'i32' }
  }).symbols;
  // Bun's Linux targets are 64-bit. struct pam_conv holds the conversation
  // function pointer followed by a null application data pointer.
  const conv = new BigUint64Array([BigInt(misc.misc_conv.ptr), 0n]);
  const handle = new BigUint64Array(1);
  const cString = (value) => Buffer.from(value + '\0');

  // pam_kwallet returns PAM_IGNORE after collecting the password. Restrict
  // the transaction to our own uid. This stack grants no login access.
  writeFileSync(join(directory, 'wallet'),
    `auth requisite pam_succeed_if.so quiet uid = ${uid}\n` +
    `auth optional ${module}\n` +
    `session required ${module} auto_start force_run socketPath=${directory}\n`,
    { mode: 0o600, flag: 'wx' });
  const user = execFileSync('/usr/bin/id', ['-un'], { encoding: 'utf8' }).trim();
  let status = pam.pam_start_confdir(cString('wallet'), cString(user), conv, cString(directory), handle);
  if (status) {
    console.error(`Could not initialize the private KWallet stack (PAM status ${status}).`);
    return false;
  }
  const session = Number(handle[0]);
  try {
    status = pam.pam_authenticate(session, 0);
    if (!status) status = pam.pam_open_session(session, 0);
    if (status) {
      console.error(`Could not start the KWallet session (PAM status ${status}).`);
      return false;
    }
    const socket = String(pam.pam_getenv(session, cString('PAM_KWALLET5_LOGIN')));
    if (dirname(socket) !== directory || !lstatSync(socket).isSocket()) return false;
    return spawnSync(init, [], {
      env: { ...process.env, PAM_KWALLET5_LOGIN: socket }, stdio: 'ignore', timeout: 3000, killSignal: 'SIGKILL'
    }).status === 0;
  } finally {
    pam.pam_end(session, status);
  }
}

try {
  if (!startWallet(...process.argv.slice(2))) process.exitCode = 1;
} catch {
  console.error('Cannot initialize KWallet. Check Linux-PAM, pam_start_confdir, libpam_misc and pam_kwallet_init.');
  process.exitCode = 1;
}
