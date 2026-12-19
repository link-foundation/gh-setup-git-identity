import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

export const initScripts = [
  '/usr/share/libpam-kwallet-common/pam_kwallet_init',
  '/usr/lib/pam_kwallet_init',
  '/usr/libexec/pam_kwallet_init',
  '/usr/lib/x86_64-linux-gnu/libexec/pam_kwallet_init'
];

function readOptional(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

export function enableSecretService(text) {
  const section = '[org.freedesktop.secrets]';
  const lines = text.split('\n');
  let group;
  let start = -1;
  let found = false;
  for (const [i, line] of lines.entries()) {
    if (/^\s*\[/.test(line)) {
      group = line.trim();
      if (group === section) start = i;
    }
    // Both daemons can exit immediately, even with the API enabled. Leave
    // their default-on switches implicit unless explicitly disabled.
    if ((group === '[Wallet]' || group === '[KSecretD]') && /^\s*Enabled\s*=\s*(false|no|off|0)\s*$/i.test(line)) {
      lines[i] = 'Enabled=true';
    }
    if (group === section && /^\s*apiEnabled\s*=/.test(line)) {
      lines[i] = 'apiEnabled=true';
      found = true;
    }
  }
  if (start === -1) {
    if (lines.at(-1) === '') lines.pop();
    lines.push(section, 'apiEnabled=true', '');
    return lines.join('\n');
  }
  if (!found) lines.splice(start + 1, 0, 'apiEnabled=true');
  return lines.join('\n');
}

// Keep graphical logins untouched. A login shell can source both files.
const profileBlock = `# gh-setup-git-identity: headless KWallet
if [ -z "\${DISPLAY:-}" ] && [ -z "\${WAYLAND_DISPLAY:-}" ]; then
  export QT_QPA_PLATFORM=offscreen
  if [ -n "\${PAM_KWALLET5_LOGIN:-}" ] && [ -z "\${_gh_kwallet_init:-}" ]; then
    for _gh_kwallet_init in ${initScripts.join(' ')}; do
      if [ -x "$_gh_kwallet_init" ]; then
        "$_gh_kwallet_init"
        break
      fi
    done
  fi
fi
`;

export function configureUser(home, configDir, log = console.log) {
  mkdirSync(configDir, { recursive: true });
  const rc = join(configDir, 'kwalletrc');
  const original = readOptional(rc);
  const updated = enableSecretService(original);
  if (updated !== original) {
    writeFileSync(rc, updated, { mode: 0o600 });
    log(`Enabled KWallet and the Secret Service API in ${rc}`);
  }
  for (const name of ['.profile', '.bashrc']) {
    const file = join(home, name);
    const text = readOptional(file);
    if (!text.includes(profileBlock)) {
      appendFileSync(file, (text && !text.endsWith('\n') ? '\n' : '') + profileBlock);
      log(`Configured headless Qt and PAM wallet initialization in ${file}`);
    }
  }
}

export function installedModule() {
  const dirs = ['/usr/lib/security', '/usr/lib64/security', '/lib/security', '/lib64/security'];
  for (const name of readdirSync('/usr/lib')) {
    if (name.includes('-linux-')) dirs.push(join('/usr/lib', name, 'security'));
  }
  return ['pam_kwallet6.so', 'pam_kwallet5.so'].find((name) =>
    dirs.some((dir) => existsSync(join(dir, name))));
}

// Only add missing rules/options. Preserve the distribution's PAM stack and
// the control flag of any existing rule.
export function pamEdits(text, module) {
  const edits = [];
  const lines = text.split('\n');
  for (const type of ['auth', 'session']) {
    const rule = new RegExp(`^\\s*-?${type}\\s+\\S+\\s+(?:/\\S*/)?pam_kwallet[56]\\.so(?:\\s|$)`);
    const index = lines.findIndex((line) => rule.test(line));
    const options = type === 'session' ? ['auto_start', 'force_run'] : [];
    if (index < 0) {
      edits.push(`$a-${type} optional ${module}${options.length ? ' ' + options.join(' ') : ''}`);
    } else {
      const fields = lines[index].split('#')[0].trim().split(/\s+/);
      const missing = options.filter((option) => !fields.includes(option));
      if (missing.length) edits.push(`${index + 1}s/pam_kwallet[56]\\.so/& ${missing.join(' ')}/`);
    }
  }
  return edits;
}

function run(command, args) {
  return spawnSync(command, args, { stdio: 'ignore', timeout: 5000, killSignal: 'SIGKILL' }).status === 0;
}

// Other services may be missing or read-only. Check su's actual stack before
// attempting an authentication that would otherwise have no effect.
export function suReady({ dir = '/etc/pam.d', module = installedModule(), uid = process.getuid() } = {}) {
  if (!uid || !module || !existsSync('/usr/bin/su')) return false;
  const text = readOptional(join(dir, 'su'));
  return pamEdits(text, module).length === 0;
}

export function configurePam({
  dir = '/etc/pam.d', module = installedModule(), execute = run, log = console.log, warn = console.warn
} = {}) {
  if (!module) {
    warn('KWallet PAM module missing. Install pam_kwallet5.so or pam_kwallet6.so for automatic unlock on password login.');
    return false;
  }
  let sudo;
  let success = true;
  const denied = [];
  for (const service of ['sshd', 'login', 'su']) {
    const file = join(dir, service);
    // Never create a partial stack for a missing service or replace a symlink.
    if (!existsSync(file)) continue;
    const text = lstatSync(file).isFile() && readFileSync(file, 'utf8');
    if (!text || !text.trim()) {
      warn(`Skipped non-regular or empty PAM file ${file}`);
      success = false;
      continue;
    }
    const edits = pamEdits(text, module);
    if (!edits.length) continue;
    const args = ['-i', ...edits.flatMap((edit) => ['-e', edit]), file];
    // Fixed system executables. No shell or file contents in privileged code.
    if (!execute('/usr/bin/sed', args)) {
      sudo ??= execute('/usr/bin/sudo', ['-n', 'true']);
      if (!sudo || !execute('/usr/bin/sudo', ['-n', '/usr/bin/sed', ...args])) {
        denied.push(file);
        continue;
      }
    }
    log(`Configured ${module} for password login and automatic unlock in ${file}`);
  }
  if (denied.length) {
    warn(`Cannot update ${denied.join(', ')} for KWallet auto-unlock (${module}, optional auth and session with auto_start force_run). Authorize sudo and rerun as your user with sudo -v && gh-setup-git-identity --configure-kwallet-pam`);
    return false;
  }
  return success;
}
