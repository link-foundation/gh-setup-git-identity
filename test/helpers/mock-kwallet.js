// Preload only in isolated CLI subprocesses. Never edit the runner's /etc or
// contact its PAM daemon, even when tests run with write privileges.
import { mock } from 'bun:test';
import { join } from 'node:path';
import * as config from '../../src/kwallet-config.js';

const configure = config.configurePam;
mock.module('../../src/kwallet-config.js', () => ({
  ...config,
  initScripts: [join(process.env.HOME, 'pam_kwallet_init')],
  configurePam: () => configure({ dir: join(process.env.HOME, 'pam.d'), module: 'pam_kwallet5.so' })
}));
