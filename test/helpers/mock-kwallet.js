// Preload only in isolated CLI subprocesses. Never edit the runner's /etc or
// contact its PAM daemon, even when tests run with write privileges.
import { mock } from 'bun:test';
import * as commands from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import * as config from '../../src/kwallet-config.js';

const configure = config.configurePam;
const suReady = config.suReady;
const pam = { dir: join(process.env.HOME, 'pam.d'), module: 'pam_kwallet5.so' };
if (process.env.NO_SUDO) pam.execute = () => false;
mock.module('../../src/kwallet-config.js', () => ({
  ...config,
  initScripts: [join(process.env.HOME, 'pam_kwallet_init')],
  installedModule: () => pam.module,
  configurePam: () => configure(pam),
  suReady: () => suReady({ ...pam, uid: 1000 })
}));

// Model an interactive terminal without ever calling the host's su.
if (process.env.MOCK_TTY) Object.defineProperty(process.stdin, 'isTTY', { value: true });
const execute = commands.spawnSync;
mock.module('node:child_process', () => ({
  ...commands,
  spawnSync(command, args, options) {
    if (command === process.execPath && args[0].endsWith('/kwallet-pam.mjs')) {
      appendFileSync(process.env.MOCK_CALLS, `wallet-pam ${args.slice(-2).join(' ')}\n`);
      if (process.env.PAM_INTERRUPT) return { status: null, signal: 'SIGINT' };
      if (!process.env.MOCK_TTY || !process.env.NO_SUDO || process.env.PAM_DENIED ||
          options.env.PAM_KWALLET5_LOGIN || options.stdio !== 'inherit') return { status: 1 };
      return execute(args.at(-1), [], { ...options, env: { ...options.env, PAM_KWALLET5_LOGIN: 'private' } });
    }
    if (command !== '/usr/bin/su') return execute(command, args, options);
    appendFileSync(process.env.MOCK_CALLS, `su ${args.join(' ')}\n`);
    if (!process.env.MOCK_TTY || process.env.SU_DENIED || options.env.PAM_KWALLET5_LOGIN) return { status: 1 };
    return execute('/bin/sh', ['-c', args[3], ...args.slice(6)], {
      ...options, env: { ...options.env, PAM_KWALLET5_LOGIN: 'fresh' }
    });
  }
}));

// Keep the race regression fast without a production environment override.
if (process.env.WALLET === 'race') {
  const library = await import('../../src/index.js');
  const status = library.isGhAuthenticated;
  mock.module('../../src/index.js', () => ({
    ...library,
    isGhAuthenticated: (options) => status({ ...options, timeoutMs: 100 })
  }));
}
