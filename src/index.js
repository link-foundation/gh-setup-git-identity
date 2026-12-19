#!/usr/bin/env bun

/**
 * gh-setup-git-identity - Core library for setting up git identity
 *
 * This library provides functionality to:
 * - Check if GitHub CLI is authenticated
 * - Get GitHub user information (username and email)
 * - Configure git user.name and user.email, replacing stale identities
 * - Verify that the git identity matches the GitHub account
 * - Reset to clean defaults (no login, credential helper or identity)
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import makeLog from 'log-lazy';

/**
 * Create a logger instance
 * This can be customized by users when using the library
 */
function createDefaultLogger(options = {}) {
  const { verbose = false, logger = console } = options;

  const log = makeLog({
    level: verbose ? 'development' : 'info',
    log: {
      fatal: logger.error || logger.log,
      error: logger.error || logger.log,
      warn: logger.warn || logger.log,
      info: logger.log,
      debug: logger.debug || logger.log,
      verbose: logger.log,
      trace: logger.log,
      silly: logger.log
    }
  });

  return log;
}

// gh documents exit 2 for cancellation. SIGINT can also arrive as 130
// through a wrapper. Never interpret either as a request to start login.
function interrupted(command, exitCode, signal) {
  return signal === 'SIGINT' || exitCode === 130 || (command === 'gh' && exitCode === 2);
}

function cancellation() {
  return Object.assign(new Error('Operation cancelled.'), { code: 'EINTR' });
}

/**
 * Execute a command and return the result
 *
 * @param {string} command - The command to execute
 * @param {string[]} args - The command arguments
 * @param {Object} options - Spawn options
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number}>}
 */
function execCommand(command, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    const { timeoutMs, ...spawnOptions } = options;
    const child = spawn(command, args, { stdio: 'pipe', shell: false, ...spawnOptions });

    // A keyring can become unavailable between inspection and any gh call.
    // Keep interactive login outside this deadline.
    const timer = command === 'gh' ? setTimeout(() => {
      child.kill('SIGKILL');
      child.stdout.destroy();
      child.stderr.destroy();
      const error = new Error(`gh ${args.slice(0, 2).join(' ')} timed out. Check the session D-Bus and unlock the keyring, then retry.`);
      error.code = 'ETIMEDOUT';
      reject(error);
    }, timeoutMs ?? (args[1] === 'status' ? 15000 : 30000)) : undefined;

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data) => {
      stdout += data.toString();
    });

    child.stderr.on('data', (data) => {
      stderr += data.toString();
    });

    child.on('close', (exitCode, signal) => {
      clearTimeout(timer);
      if (interrupted(command, exitCode, signal)) return reject(cancellation());
      resolve({
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        exitCode: exitCode ?? 1
      });
    });

    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({
        stdout: stdout.trim(),
        stderr: error.message,
        exitCode: 1
      });
    });
  });
}

/**
 * Execute an interactive command (inheriting stdio)
 *
 * @param {string} command - The command to execute
 * @param {string[]} args - The command arguments
 * @param {Object} options - Options
 * @param {string} options.input - Optional input to pipe to stdin
 * @returns {Promise<{exitCode: number}>}
 */
function execInteractiveCommand(command, args = [], options = {}) {
  return new Promise((resolve, reject) => {
    const { input } = options;
    const child = spawn(command, args, {
      stdio: input ? ['pipe', 'inherit', 'inherit'] : 'inherit',
      shell: false
    });

    if (input && child.stdin) {
      // gh can exit before reading the confirmation, e.g. on cancellation.
      child.stdin.on('error', (error) => {
        if (error.code !== 'EPIPE') reject(error);
      });
      child.stdin.end(input);
    }

    child.on('close', (exitCode, signal) => {
      if (interrupted(command, exitCode, signal)) return reject(cancellation());
      resolve({
        exitCode: exitCode ?? 1
      });
    });

    child.on('error', (error) => {
      console.error(`Failed to execute command: ${error.message}`);
      resolve({
        exitCode: 1
      });
    });
  });
}

/**
 * Default options for gh auth login
 */
export const defaultAuthOptions = {
  hostname: 'github.com',
  scopes: 'repo,workflow,user,read:org,gist',
  gitProtocol: 'https',
  web: true,
  withToken: false,
  skipSshKey: false,
  insecureStorage: false,
  clipboard: false
};

/**
 * Run gh auth login interactively
 *
 * @param {Object} options - Options
 * @param {string} options.hostname - GitHub hostname (default: 'github.com')
 * @param {string} options.scopes - OAuth scopes, comma-separated (default: 'repo,workflow,user,read:org,gist')
 * @param {string} options.gitProtocol - Git protocol: 'ssh' or 'https' (default: 'https')
 * @param {boolean} options.web - Open browser to authenticate (default: true)
 * @param {boolean} options.withToken - Read token from stdin (default: false)
 * @param {boolean} options.skipSshKey - Skip SSH key generation/upload prompt (default: false)
 * @param {boolean} options.insecureStorage - Store credentials in plain text (default: false)
 * @param {boolean} options.clipboard - Copy OAuth code to clipboard (default: false)
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<boolean>} True if login was successful
 */
export async function runGhAuthLogin(options = {}) {
  const {
    hostname = defaultAuthOptions.hostname,
    scopes = defaultAuthOptions.scopes,
    gitProtocol = defaultAuthOptions.gitProtocol,
    web = defaultAuthOptions.web,
    withToken = defaultAuthOptions.withToken,
    skipSshKey = defaultAuthOptions.skipSshKey,
    insecureStorage = defaultAuthOptions.insecureStorage,
    clipboard = defaultAuthOptions.clipboard,
    verbose = false,
    logger = console
  } = options;

  const log = createDefaultLogger({ verbose, logger });

  // Build the arguments for gh auth login
  const args = ['auth', 'login'];

  // Add hostname
  if (hostname) {
    args.push('-h', hostname);
  }

  // Add scopes
  if (scopes && !withToken) {
    args.push('-s', scopes);
  }

  // Add git protocol
  if (gitProtocol) {
    args.push('--git-protocol', gitProtocol);
  }

  // Add boolean flags
  if (web && !withToken) {
    args.push('--web');
  }

  if (withToken) {
    args.push('--with-token');
  }

  if (skipSshKey) {
    args.push('--skip-ssh-key');
  }

  if (insecureStorage) {
    args.push('--insecure-storage');
  }

  if (clipboard && web && !withToken) {
    args.push('--clipboard');
  }

  log.debug(() => `Running: gh ${args.join(' ')}`);

  // Run gh auth login
  // Use 'y' as input to confirm default account selection (only needed for interactive mode)
  const inputValue = withToken ? undefined : 'y\n';
  const result = await execInteractiveCommand('gh', args, { input: inputValue });

  if (result.exitCode !== 0) {
    log.error(() => 'GitHub CLI authentication failed');
    return false;
  }

  log(() => '\nGitHub CLI authentication successful!');
  return true;
}

/**
 * Run gh auth setup-git to configure git to use GitHub CLI as credential helper
 *
 * This command configures git to use GitHub CLI as a credential helper for HTTPS operations.
 * Without this, git push/pull may fail with "could not read Username" error when using HTTPS protocol.
 *
 * @param {Object} options - Options
 * @param {string} options.hostname - GitHub hostname (default: 'github.com')
 * @param {boolean} options.force - Force setup even if the host is not known (default: false)
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<boolean>} True if setup was successful
 */
export async function runGhAuthSetupGit(options = {}) {
  const {
    hostname = defaultAuthOptions.hostname,
    force = false,
    verbose = false,
    logger = console
  } = options;

  const log = createDefaultLogger({ verbose, logger });

  // Build the arguments for gh auth setup-git
  const args = ['auth', 'setup-git'];

  // Add hostname
  if (hostname) {
    args.push('-h', hostname);
  }

  // Add force flag if specified
  if (force) {
    args.push('--force');
  }

  log.debug(() => `Running: gh ${args.join(' ')}`);

  let result = await execCommand('gh', args, { env: options.ghEnv });

  const path = getGlobalGitConfigPaths().write;
  if (result.exitCode !== 0 && isBusyError(result.stderr) && existsSync(path)) {
    // gh writes through `git config --global`; let it update a copy and write that back in place.
    log.debug(() => `${path} cannot be replaced atomically (${result.stderr}); rewriting it in place`);
    result = await rewriteConfigInPlace(path, (copy) =>
      execCommand('gh', args, { env: { ...(options.ghEnv ?? process.env), GIT_CONFIG_GLOBAL: copy } }));
  }

  if (result.exitCode !== 0) {
    log.error(() => `Failed to setup git credential helper: ${result.stderr}`);
    return false;
  }

  log(() => 'Git credential helper configured for GitHub CLI');
  return true;
}

/**
 * Check if GitHub CLI is authenticated
 *
 * @param {Object} options - Options
 * @param {string} options.hostname - Check the active account for this host
 * @param {number} options.timeoutMs - Deadline for each status call (default 15000)
 * @param {boolean} options.showStatus - Display gh's status output
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<boolean>} True if authenticated
 */
export async function isGhAuthenticated(options = {}) {
  const { hostname, verbose = false, logger = console } = options;
  const log = createDefaultLogger({ verbose, logger });
  const args = ['auth', 'status'];
  if (hostname) {
    args.push('--hostname', hostname, '--active');
  }

  log.debug(() => `Running: gh ${args.join(' ')}`);

  let result = await execCommand('gh', args, { timeoutMs: options.timeoutMs, env: options.ghEnv });
  if (hostname && result.exitCode !== 0 && /^unknown flag: --active\r?$/m.test(result.stderr)) {
    // Older GitHub CLI releases can scope status to a host but cannot filter by active account.
    args.pop();
    log.debug(() => `Running: gh ${args.join(' ')}`);
    result = await execCommand('gh', args, { timeoutMs: options.timeoutMs, env: options.ghEnv });
  }

  if (options.showStatus) {
    if (result.stdout) logger.log(result.stdout);
    if (result.stderr) logger.error(result.stderr);
  }
  if (result.exitCode !== 0) {
    log.debug(() => `GitHub CLI is not authenticated: ${result.stderr}`);
    return false;
  }

  log.debug(() => 'GitHub CLI is authenticated');
  return true;
}

/**
 * Get GitHub username from authenticated user
 *
 * @param {Object} options - Options
 * @param {string} options.hostname - GitHub hostname (defaults to gh's API host)
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<string>} GitHub username
 */
export async function getGitHubUsername(options = {}) {
  const { hostname, verbose = false, logger = console } = options;
  const log = createDefaultLogger({ verbose, logger });

  log.debug(() => 'Getting GitHub username...');

  const result = await queryGitHub('user', '.login', hostname, options.ghEnv);

  if (result.exitCode !== 0) {
    throw new Error(`Failed to get GitHub username: ${result.stderr}`);
  }

  const username = result.stdout;
  if (!username || /[\s@<>\x00-\x1f]/.test(username)) throw new Error('GitHub returned an invalid username.');
  log.debug(() => `GitHub username: ${username}`);

  return username;
}

function queryGitHub(endpoint, filter, hostname, env) {
  const args = ['api', endpoint, '--jq', filter];
  if (hostname) {
    args.push('--hostname', hostname);
  }
  return execCommand('gh', args, { env });
}

export function tokenVariableNames(hostname) {
  const host = (hostname || process.env.GH_HOST || defaultAuthOptions.hostname).toLowerCase();
  const useCloudToken = /(?:^|\.)(?:github\.com|github\.localhost)$|\.ghe\.com$/.test(host);
  return useCloudToken
    ? ['GH_TOKEN', 'GITHUB_TOKEN']
    : ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
}

export function environmentTokenVariable(hostname) {
  return tokenVariableNames(hostname).find((name) => process.env[name]);
}

class GitHubEmailPermissionError extends Error {
  constructor(stderr, requiredScope, tokenVariable) {
    const guidance = tokenVariable
      ? `\nRemove or replace ${tokenVariable}. Use a classic token with user:email (or user), or a fine-grained token with Email addresses: Read.`
      : '';
    super(`Failed to get GitHub email: ${stderr}${guidance}`);
    this.requiredScope = requiredScope;
    this.tokenVariable = tokenVariable;
  }
}

/**
 * Get primary email from GitHub user
 *
 * @param {Object} options - Options
 * @param {string} options.hostname - GitHub hostname (defaults to gh's API host)
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<string>} Primary email address
 */
export async function getGitHubEmail(options = {}) {
  const { hostname, verbose = false, logger = console } = options;
  const log = createDefaultLogger({ verbose, logger });

  log.debug(() => 'Getting GitHub primary email...');

  const result = await queryGitHub('user/emails', '.[] | select(.primary==true) | .email', hostname, options.ghEnv);

  if (result.exitCode !== 0) {
    const scope = result.stderr.match(/^gh: This API operation needs the "(user(?::email)?)" scope\./m)?.[1];
    const tokenDenied = /^gh: Resource not accessible by (?:personal access token|integration) \(HTTP 403\)$/m.test(result.stderr);
    if (scope || tokenDenied) {
      const tokenVariable = environmentTokenVariable(hostname);
      throw new GitHubEmailPermissionError(result.stderr, scope || 'user:email', tokenVariable);
    }
    throw new Error(`Failed to get GitHub email: ${result.stderr}`);
  }

  const email = result.stdout;

  if (!email) {
    throw new Error('No primary email found on GitHub account. Please set a primary email in your GitHub settings.');
  }

  log.debug(() => `GitHub primary email: ${email}`);

  return email;
}

// A keyring unlock does not grant additional OAuth scopes. Use only data
// returned for the same authenticated account, never an old local Git value.
async function keyringCommitEmail(username, options) {
  const { hostname, ghEnv } = options;
  const log = createDefaultLogger(options);
  const profile = await queryGitHub('user', '{login, id, email}', hostname, ghEnv);
  if (profile.exitCode !== 0) throw new Error(`Could not read the authenticated GitHub profile: ${profile.stderr}`);
  let user;
  try {
    user = JSON.parse(profile.stdout);
  } catch {
    throw new Error('GitHub returned an invalid account profile.');
  }
  if (user?.login !== username) throw new Error('GitHub account changed during email lookup. Please retry.');
  if (typeof user.email === 'string' && /^[^\s@<>\x00-\x1f]+@[^\s@<>\x00-\x1f]+$/.test(user.email)) {
    log(() => 'Primary email access is restricted. Using the GitHub profile email for commits.');
    return user.email;
  }
  if (hostname?.toLowerCase() === 'github.com' && Number.isSafeInteger(user.id) && user.id > 0) {
    log(() => 'Primary email access is restricted. Using the GitHub noreply address for commits.');
    return `${user.id}+${username}@users.noreply.github.com`;
  }
  throw new Error(`No usable commit email for ${username} on ${hostname}. Grant user:email access or set a public profile email. Saved credentials were left intact.`);
}

// Keep a partial result for verification when only the email is unavailable.
async function lookupGitHubIdentity(options) {
  const [username, email] = await Promise.allSettled([
    getGitHubUsername(options),
    getGitHubEmail(options)
  ]);
  if (email.status === 'rejected' && email.reason.code === 'EINTR') throw email.reason;
  if (username.status === 'rejected') throw username.reason;
  const login = username.value;
  if (options.expectedLogin && login.toLowerCase() !== options.expectedLogin.toLowerCase()) {
    throw new Error('The saved keyring login does not match the selected GitHub account. Git identity was left unchanged.');
  }
  if (email.status === 'fulfilled') return { username: login, email: email.value };
  if (options.keyring && email.reason instanceof GitHubEmailPermissionError) {
    return { username: login, email: await keyringCommitEmail(login, options) };
  }
  return { username: login, email: null, emailError: email.reason };
}

/**
 * Get GitHub user information (username and primary email)
 *
 * @param {Object} options - Options
 * @param {string} options.hostname - GitHub hostname (defaults to gh's API host)
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<{username: string, email: string}>} User information
 */
export async function getGitHubUserInfo(options = {}) {
  const identity = await lookupGitHubIdentity(options);
  if (identity.emailError) throw identity.emailError;
  return identity;
}

/**
 * Git identity keys managed by this tool
 */
export const identityKeys = ['user.name', 'user.email'];

const identityEnvironmentVariables = {
  GIT_AUTHOR_NAME: 'user.name',
  GIT_COMMITTER_NAME: 'user.name',
  GIT_AUTHOR_EMAIL: 'user.email',
  GIT_COMMITTER_EMAIL: 'user.email'
};

// Values written by `gh auth setup-git`: an empty entry resetting inherited helpers,
// followed by `!<path to gh> auth git-credential`.
const ghCredentialHelperPattern = /^$|^!.*gh(?:\.exe)?["']? auth git-credential$/;

function unique(values) {
  return [...new Set(values)];
}

/**
 * Resolve the files git uses for its global ("--global") configuration
 *
 * Mirrors git: GIT_CONFIG_GLOBAL replaces both conventional files. Otherwise git reads
 * $XDG_CONFIG_HOME/git/config (or ~/.config/git/config) and then ~/.gitconfig, and writes
 * to ~/.gitconfig unless only the XDG file exists.
 *
 * @param {Object} env - Environment variables (default: process.env)
 * @returns {{override: string|null, user: string, xdg: string, read: string[], write: string, candidates: string[]}}
 */
export function getGlobalGitConfigPaths(env = process.env) {
  const home = env.HOME || homedir();
  const user = resolve(home, '.gitconfig');
  const xdg = resolve(env.XDG_CONFIG_HOME || join(home, '.config'), 'git', 'config');
  const override = env.GIT_CONFIG_GLOBAL ? resolve(env.GIT_CONFIG_GLOBAL) : null;
  const read = override ? [override] : [xdg, user];
  const write = override || (!existsSync(user) && existsSync(xdg) ? xdg : user);
  return { override, user, xdg, read, write, candidates: unique([write, ...read, user, xdg]) };
}

function scopeFlagFor(scope) {
  return scope === 'local' ? '--local' : '--global';
}

// glibc says "Device or resource busy", musl (e.g. Alpine) says "Resource busy".
function isBusyError(stderr) {
  return /(?:Device or )?resource busy|\bEBUSY\b/i.test(stderr);
}

function writeFailureHint(stderr, path) {
  if (/Read-only file system|Permission denied/i.test(stderr)) {
    return `\n${path || 'The git config file'} is not writable (for example, a read-only bind mount). ` +
      'Make it writable, or point GIT_CONFIG_GLOBAL to a writable file.';
  }
  return '';
}

/**
 * Rewrite a config file in place through a temporary copy.
 *
 * git replaces config files by renaming a lock file over them. The rename fails with EBUSY
 * when the file is a single-file bind mount (common in containers), even though the file
 * itself is writable. Writing the result back in place keeps the mounted inode.
 */
async function rewriteConfigInPlace(path, update) {
  const dir = mkdtempSync(join(tmpdir(), 'gh-setup-git-identity-'));
  try {
    const copy = join(dir, 'config');
    writeFileSync(copy, readFileSync(path), { mode: 0o600 });
    const result = await update(copy);
    if (result.exitCode === 0) {
      writeFileSync(path, readFileSync(copy));
    }
    return result;
  } catch (error) {
    if (error.code === 'EINTR') throw error;
    return { stdout: '', stderr: error.message, exitCode: 1 };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run a writing `git config` command against a scope or a specific file
 *
 * @param {{scope?: string, file?: string}} target - Where to write
 * @param {string[]} args - Arguments after the location flag
 * @param {Object} log - Logger
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number, path: string|null}>}
 */
async function runGitConfigWrite(target, args, log) {
  const location = target.file ? ['--file', target.file] : [scopeFlagFor(target.scope)];
  const path = target.file || (target.scope === 'local' ? null : getGlobalGitConfigPaths().write);
  log.debug(() => `Running: git config ${[...location, ...args].join(' ')}`);
  let result = await execCommand('git', ['config', ...location, ...args]);
  if (result.exitCode !== 0 && path && isBusyError(result.stderr)) {
    log.debug(() => `${path} cannot be replaced atomically (${result.stderr}); rewriting it in place`);
    result = await rewriteConfigInPlace(path, (copy) => execCommand('git', ['config', '--file', copy, ...args]));
  }
  return { ...result, path };
}

/**
 * Set git config value
 *
 * @param {string} key - Config key (e.g., 'user.name')
 * @param {string} value - Config value
 * @param {Object} options - Options
 * @param {string} options.scope - 'global' or 'local' (default: 'global')
 * @param {string} options.file - Write to this config file instead of a scope
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<void>}
 */
export async function setGitConfig(key, value, options = {}) {
  const { scope = 'global', file, verbose = false, logger = console } = options;
  const log = createDefaultLogger({ verbose, logger });

  log.debug(() => `Setting git config ${key} = ${value} (${file || scope})`);

  // --replace-all also repairs duplicated keys, which plain `git config key value` rejects.
  const result = await runGitConfigWrite({ scope, file }, ['--replace-all', key, value], log);

  if (result.exitCode !== 0) {
    throw new Error(`Failed to set git config ${key}: ${result.stderr}${writeFailureHint(result.stderr, result.path)}`);
  }

  log.debug(() => `Successfully set git config ${key}`);
}

/**
 * Remove all values of a git config key
 *
 * @param {string} key - Config key (e.g., 'user.name')
 * @param {Object} options - Options
 * @param {string} options.scope - 'global' or 'local' (default: 'global')
 * @param {string} options.file - Remove from this config file instead of a scope
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<boolean>} True if values were removed, false if the key was not set
 */
export async function unsetGitConfig(key, options = {}) {
  const { scope = 'global', file, verbose = false, logger = console } = options;
  const log = createDefaultLogger({ verbose, logger });

  const result = await runGitConfigWrite({ scope, file }, ['--unset-all', key], log);

  // Exit code 5 means the key was not set.
  if (result.exitCode === 5) return false;
  if (result.exitCode !== 0) {
    throw new Error(`Failed to unset git config ${key}: ${result.stderr}${writeFailureHint(result.stderr, result.path)}`);
  }
  return true;
}

/**
 * Get git config value
 *
 * @param {string} key - Config key (e.g., 'user.name')
 * @param {Object} options - Options
 * @param {string} options.scope - 'global' or 'local' (default: 'global')
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<string|null>} Config value or null if not set
 */
export async function getGitConfig(key, options = {}) {
  const { scope = 'global', verbose = false, logger = console } = options;
  const log = createDefaultLogger({ verbose, logger });

  const scopeFlag = scopeFlagFor(scope);

  log.debug(() => `Getting git config ${key} (${scope})`);

  const result = await execCommand('git', ['config', scopeFlag, key]);

  if (result.exitCode !== 0) {
    log.debug(() => `Git config ${key} not set`);
    return null;
  }

  const value = result.stdout;
  log.debug(() => `Git config ${key} = ${value}`);

  return value;
}

async function getConfigFileValues(file, key) {
  const result = await execCommand('git', ['config', '--file', file, '--get-all', key]);
  return result.exitCode === 0 ? result.stdout.split('\n') : [];
}

function parseOrigin(origin) {
  if (!origin.startsWith('file:')) return null;
  const path = origin.slice('file:'.length);
  return resolve(path.startsWith('"') ? JSON.parse(path) : path);
}

async function getActiveConfigValues(key, globalPaths) {
  let result = await execCommand('git', ['config', '--show-origin', '--show-scope', '--get-all', key]);
  let withScope = true;
  if (result.exitCode !== 0 && /show-scope/.test(result.stderr)) {
    // git < 2.26 has no --show-scope.
    withScope = false;
    result = await execCommand('git', ['config', '--show-origin', '--get-all', key]);
  }
  if (result.exitCode !== 0) return [];

  return result.stdout.split('\n').map((line) => {
    const fields = line.split('\t');
    if (fields.length < (withScope ? 3 : 2)) return null;
    const [scope, origin, ...value] = withScope ? fields : [null, ...fields];
    const path = parseOrigin(origin);
    const inferredScope = scope || (origin.startsWith('command line:') ? 'command'
      : path && globalPaths.read.includes(path) ? 'global' : path && /\.git[/\\]config$/.test(path) ? 'local' : 'system');
    return { key, value: value.join('\t'), scope: inferredScope, origin, path, active: true };
  }).filter(Boolean);
}

/**
 * Collect every place that sets the git identity
 *
 * Reports the values git uses in the current directory (with their scope and origin),
 * identity environment variables, and global config files that git ignores because
 * GIT_CONFIG_GLOBAL points elsewhere.
 *
 * @param {Object} options - Options
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<{globalPaths: Object, sources: Array<{key: string, value: string, scope: string, origin: string, path: string|null, active: boolean}>}>}
 */
export async function inspectGitIdentity(options = {}) {
  const { verbose = false, logger = console } = options;
  const log = createDefaultLogger({ verbose, logger });
  const globalPaths = getGlobalGitConfigPaths();

  log.debug(() => `GIT_CONFIG_GLOBAL: ${process.env.GIT_CONFIG_GLOBAL || '(not set)'}`);
  log.debug(() => `Global git config files read by git: ${globalPaths.read.join(', ')}`);
  log.debug(() => `Global git config file written by git: ${globalPaths.write}`);

  const sources = [];
  for (const key of identityKeys) {
    sources.push(...await getActiveConfigValues(key, globalPaths));
  }

  for (const path of globalPaths.candidates) {
    if (globalPaths.read.includes(path) || !existsSync(path)) continue;
    for (const key of identityKeys) {
      for (const value of await getConfigFileValues(path, key)) {
        sources.push({ key, value, scope: 'global', origin: `file:${path}`, path, active: false });
      }
    }
  }

  for (const [name, key] of Object.entries(identityEnvironmentVariables)) {
    if (process.env[name] !== undefined) {
      sources.push({ key, value: process.env[name], scope: 'environment', origin: name, path: null, active: true });
    }
  }

  for (const source of sources) {
    log.debug(() => `Git identity source: ${source.key} = ${source.value} (${source.scope}, ${source.origin}${source.active ? '' : ', not read by git'})`);
  }

  return { globalPaths, sources };
}

const overridingScopes = {
  global: ['local', 'worktree', 'command', 'environment'],
  local: ['worktree', 'command', 'environment']
};

/**
 * Compare the collected identity sources with the GitHub account
 *
 * @param {Array} sources - Sources from inspectGitIdentity
 * @param {{username: string, email: string}} identity - Expected identity
 * @param {Object} options - Options
 * @param {string} options.scope - 'global' or 'local' (default: 'global')
 * @returns {{mismatches: Array, missing: string[], overrides: Array}} Values that differ in the
 *   selected scope (including files git ignores), keys missing from the selected scope, and
 *   differing values with higher precedence than the selected scope
 */
export function findGitIdentityMismatches(sources, identity, options = {}) {
  const { scope = 'global' } = options;
  const expected = { 'user.name': identity.username, 'user.email': identity.email };
  const differs = (source) => source.value !== expected[source.key];
  const inScope = sources.filter((source) => source.scope === scope);

  return {
    mismatches: inScope.filter(differs),
    missing: identityKeys.filter((key) => !inScope.some((source) => source.key === key && source.active)),
    overrides: sources.filter((source) => overridingScopes[scope]?.includes(source.scope) && differs(source))
  };
}

/**
 * Describe where an identity value comes from, for user-facing output
 *
 * @param {Object} source - A source from inspectGitIdentity
 * @returns {string}
 */
export function describeGitIdentitySource(source) {
  if (source.scope === 'environment') return `environment variable ${source.origin}`;
  if (source.scope === 'command') return 'command-line configuration (GIT_CONFIG_COUNT/GIT_CONFIG_PARAMETERS)';
  const where = source.path || source.origin;
  if (source.active) return `${where} (${source.scope})`;
  return `${where} (not read by git while GIT_CONFIG_GLOBAL=${process.env.GIT_CONFIG_GLOBAL})`;
}

async function getConfigOrigin(scope) {
  const result = await execCommand('git', ['config', scopeFlagFor(scope), '--show-origin', '--get', 'user.name']);
  if (result.exitCode !== 0) return null;
  const origin = result.stdout.split('\t')[0];
  return origin.startsWith('file:') ? parseOrigin(origin) : null;
}

/**
 * Setup git identity based on GitHub user
 *
 * Existing identity values that differ from the GitHub account are reported and replaced:
 * the selected scope and, for the global scope, every global config file that still carries
 * an identity (including files hidden by GIT_CONFIG_GLOBAL).
 *
 * @param {Object} options - Options
 * @param {string} options.hostname - GitHub hostname (defaults to gh's API host without authOptions)
 * @param {Object} options.authOptions - Opt in to one login on an email permission error, with runGhAuthLogin options
 * @param {string} options.scope - 'global' or 'local' (default: 'global')
 * @param {boolean} options.dryRun - Dry run mode (default: false)
 * @param {boolean} options.verbose - Enable verbose logging (default: false)
 * @param {Object} options.logger - Custom logger (default: console)
 * @returns {Promise<{username: string, email: string, configFile: string|null, updatedFiles: string[]}>} Configured identity
 */
export async function setupGitIdentity(options = {}) {
  const {
    scope = 'global',
    dryRun = false,
    authOptions,
    verbose = false,
    logger = console
  } = options;

  const hostname = options.hostname ?? authOptions?.hostname ?? (authOptions ? defaultAuthOptions.hostname : undefined);
  const log = createDefaultLogger({ verbose, logger });
  const userInfoOptions = { ...options, hostname, verbose, logger };

  log(() => '\nFetching GitHub user information...');

  let identity;
  try {
    identity = await getGitHubUserInfo(userInfoOptions);
  } catch (error) {
    if (!(error instanceof GitHubEmailPermissionError) || !authOptions || dryRun || error.tokenVariable) {
      throw error;
    }

    log.debug(() => `GitHub email lookup on ${hostname} requires the ${error.requiredScope} scope.`);
    log(() => 'The current GitHub credential cannot read your email addresses. Starting authentication...');
    const scopes = (authOptions.scopes ?? defaultAuthOptions.scopes).split(',').map((value) => value.trim()).filter(Boolean);
    if (!scopes.includes('user') && !scopes.includes('user:email')) {
      scopes.push(error.requiredScope);
    }
    const loginSuccess = await runGhAuthLogin({ ...authOptions, hostname, scopes: scopes.join(','), verbose, logger });
    if (!loginSuccess) {
      throw Object.assign(new Error('GitHub login did not complete. Git identity was left unchanged.'), { code: 'LOGIN_FAILED' });
    }

    log.debug(() => `Retrying GitHub username and primary email lookup on ${hostname}`);
    // Login can change the active account, so refetch both identity fields.
    identity = await getGitHubUserInfo({ ...userInfoOptions, expectedLogin: undefined });
  }
  const { username, email } = identity;
  const expected = { 'user.name': username, 'user.email': email };

  log(() => `  GitHub user: ${username}`);
  log(() => `  GitHub email: ${email}`);

  const { globalPaths, sources } = await inspectGitIdentity({ verbose, logger });
  const { mismatches, missing, overrides } = findGitIdentityMismatches(sources, identity, { scope });

  if (mismatches.length > 0) {
    log(() => '\nExisting git identity does not match the GitHub account:');
    for (const source of mismatches) {
      log(() => `  ${source.key} is "${source.value}" in ${describeGitIdentitySource(source)}, expected "${expected[source.key]}"`);
    }
    log(() => '  Reconfiguring to match the GitHub account...');
  }

  // The file git reads for the selected scope, plus other global files that carry a stale identity.
  const writeKeys = unique([...missing, ...mismatches.filter((source) => source.active).map((source) => source.key)]);
  const staleFiles = new Map();
  for (const source of mismatches) {
    if (scope === 'global' && source.path && source.path !== globalPaths.write) {
      staleFiles.set(source.path, unique([...(staleFiles.get(source.path) || []), source.key]));
    }
  }

  if (dryRun) {
    log(() => 'DRY MODE: Would configure the following:');
    log(() => `  git config --${scope} user.name "${username}"`);
    log(() => `  git config --${scope} user.email "${email}"`);
    for (const [file, keys] of staleFiles) {
      for (const key of keys) {
        log(() => `  git config --file ${file} --replace-all ${key} "${expected[key]}"`);
      }
    }
    reportOverrides(log, overrides, expected);
    return { username, email, configFile: null, updatedFiles: [] };
  }

  const updatedFiles = [];
  if (writeKeys.length === 0 && staleFiles.size === 0) {
    log(() => `\nGit identity (${scope}) already matches the GitHub account.`);
  } else {
    log(() => `\nConfiguring git (${scope})...`);
    for (const key of identityKeys.filter((name) => writeKeys.includes(name))) {
      await setGitConfig(key, expected[key], { scope, verbose, logger });
    }
    for (const [file, keys] of staleFiles) {
      try {
        for (const key of keys) {
          await setGitConfig(key, expected[key], { file, verbose, logger });
        }
        updatedFiles.push(file);
        log(() => `  Updated stale identity in ${file}`);
      } catch (error) {
        if (error.code === 'EINTR') throw error;
        log(() => `  Could not update stale identity in ${file}: ${error.message}`);
      }
    }
    log(() => '  Git identity configured successfully!');
  }

  reportOverrides(log, overrides, expected);

  const configFile = await getConfigOrigin(scope);
  return { username, email, configFile, updatedFiles };
}

function reportOverrides(log, overrides, expected) {
  for (const source of overrides) {
    log(() => `  Note: ${source.key} "${source.value}" from ${describeGitIdentitySource(source)} takes precedence here; expected "${expected[source.key]}"`);
  }
}

/**
 * Verify git identity is configured correctly
 *
 * @param {Object} options - Options
 * @param {string} options.scope - 'global' or 'local' (default: 'global')
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<{username: string|null, email: string|null}>} Current git identity
 */
export async function verifyGitIdentity(options = {}) {
  const { scope = 'global', verbose = false, logger = console } = options;

  const username = await getGitConfig('user.name', { scope, verbose, logger });
  const email = await getGitConfig('user.email', { scope, verbose, logger });

  return { username, email };
}

/**
 * Check whether the git identity matches the authenticated GitHub account
 *
 * @param {Object} options - Options
 * @param {string} options.scope - 'global' or 'local' (default: 'global')
 * @param {string} options.hostname - GitHub hostname (defaults to gh's API host)
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<{github: {username: string, email: string|null}|null, githubError: string|null, sources: Array, mismatches: Array, missing: string[], overrides: Array, matches: boolean|null}>}
 *   matches is null when the GitHub account could not be read
 */
export async function checkGitIdentity(options = {}) {
  const { scope = 'global', verbose = false, logger = console } = options;
  const { sources } = await inspectGitIdentity({ verbose, logger });

  if (options.githubError) {
    return { github: null, githubError: options.githubError, sources, mismatches: [], missing: [], overrides: [], matches: null };
  }
  let github = null;
  let githubError = null;
  try {
    const { username, email, emailError } = await lookupGitHubIdentity(options);
    githubError = emailError?.message ?? null;
    github = { username, email };
  } catch (error) {
    if (error.code === 'EINTR') throw error;
    githubError = error.message;
  }

  if (!github) {
    return { github, githubError, sources, mismatches: [], missing: [], overrides: [], matches: null };
  }

  // Without email access only user.name can be compared.
  const relevant = github.email === null ? sources.filter((source) => source.key === 'user.name') : sources;
  const result = findGitIdentityMismatches(relevant, github, { scope });
  const missing = github.email === null ? result.missing.filter((key) => key === 'user.name') : result.missing;
  const mismatch = result.mismatches.length || missing.length || result.overrides.length;
  const matches = mismatch ? false : github.email === null ? null : true;
  return { github, githubError, sources, ...result, missing, matches };
}

/**
 * List GitHub CLI accounts for a host
 *
 * @param {Object} options - Options
 * @param {string} options.hostname - GitHub hostname (default: 'github.com')
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<Array<{host: string, login: string, active: boolean, tokenSource: string}>>}
 */
export async function listGhAccounts(options = {}) {
  const { hostname = defaultAuthOptions.hostname, verbose = false, logger = console } = options;
  const log = createDefaultLogger({ verbose, logger });

  const args = ['auth', 'status', '--hostname', hostname, '--json', 'hosts'];
  log.debug(() => `Running: gh ${args.join(' ')}`);
  const result = await execCommand('gh', args);
  try {
    const hosts = JSON.parse(result.stdout).hosts || {};
    return Object.values(hosts).flat()
      .filter((account) => account.login && account.host === hostname)
      .map(({ host, login, active, tokenSource }) => ({ host, login, active: Boolean(active), tokenSource: tokenSource || '' }));
  } catch {
    // gh releases before --json support print human-readable status only.
  }

  const textArgs = ['auth', 'status', '--hostname', hostname];
  log.debug(() => `Running: gh ${textArgs.join(' ')}`);
  const text = await execCommand('gh', textArgs);
  const output = `${text.stdout}\n${text.stderr}`;
  const accounts = [];
  for (const match of output.matchAll(/(?:Logged in to|Failed to log in to) (\S+) (?:account|as|using token) (\S+?)(?: \(([^)]*)\))?$/gm)) {
    if (match[1] === hostname) {
      accounts.push({ host: match[1], login: match[2], active: accounts.length === 0, tokenSource: match[3] || '' });
    }
  }
  return accounts;
}

function isEnvironmentTokenSource(tokenSource) {
  return /^[A-Z][A-Z0-9_]*_TOKEN$/.test(tokenSource);
}

/**
 * Log out of a GitHub CLI account locally (without revoking the token)
 *
 * @param {Object} options - Options
 * @param {string} options.hostname - GitHub hostname (default: 'github.com')
 * @param {string} options.user - Account to log out of
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<{success: boolean, error: string}>}
 */
export async function runGhAuthLogout(options = {}) {
  const { hostname = defaultAuthOptions.hostname, user, verbose = false, logger = console } = options;
  const log = createDefaultLogger({ verbose, logger });

  // Recent gh releases revoke the OAuth token on logout, which would break other
  // environments sharing it; reset only removes local state.
  let args = ['auth', 'logout', '--hostname', hostname, ...(user ? ['--user', user] : []), '--no-revoke'];
  for (const flag of ['--no-revoke', '--user']) {
    log.debug(() => `Running: gh ${args.join(' ')}`);
    const result = await execCommand('gh', args);
    if (result.exitCode === 0) return { success: true, error: '' };
    if (!result.stderr.includes(`unknown flag: ${flag}`)) return { success: false, error: result.stderr };
    // Older gh: no token revocation, and a single account per host.
    args = args.filter((arg, index) => arg !== flag && args[index - 1] !== flag);
  }
  log.debug(() => `Running: gh ${args.join(' ')}`);
  const result = await execCommand('gh', args);
  return { success: result.exitCode === 0, error: result.stderr };
}

/**
 * Reset to clean defaults: no GitHub CLI login, no GitHub CLI git credential helper and
 * no git identity
 *
 * Logs out every GitHub CLI account on the host locally (tokens are not revoked), removes the
 * credential helper entries written by `gh auth setup-git` from the global git config files,
 * and removes user.name/user.email from the selected scope (for the global scope, from every
 * global config file, including files hidden by GIT_CONFIG_GLOBAL).
 *
 * @param {Object} options - Options
 * @param {string} options.hostname - GitHub hostname (default: 'github.com')
 * @param {string} options.scope - 'global' or 'local' (default: 'global')
 * @param {boolean} options.dryRun - Only report what would be done (default: false)
 * @param {boolean} options.verbose - Enable verbose logging
 * @param {Object} options.logger - Custom logger
 * @returns {Promise<{loggedOut: string[], kept: Array<{login: string, reason: string}>, removed: string[], failures: string[]}>}
 */
export async function resetConfiguration(options = {}) {
  const {
    hostname = defaultAuthOptions.hostname,
    scope = 'global',
    dryRun = false,
    verbose = false,
    logger = console
  } = options;
  const log = createDefaultLogger({ verbose, logger });
  const summary = { loggedOut: [], kept: [], removed: [], failures: [] };
  const would = dryRun ? 'Would remove' : 'Removed';

  log(() => `\nGitHub CLI accounts (${hostname}):`);
  const accounts = await listGhAccounts({ hostname, verbose, logger });
  if (accounts.length === 0) log(() => '  No accounts are logged in.');
  for (const account of accounts) {
    if (isEnvironmentTokenSource(account.tokenSource)) {
      const reason = `provided by the ${account.tokenSource} environment variable; unset it to remove this credential`;
      summary.kept.push({ login: account.login, reason });
      log(() => `  ${account.login}: ${reason}`);
      continue;
    }
    if (dryRun) {
      log(() => `  Would log out ${account.login}`);
      continue;
    }
    const result = await runGhAuthLogout({ hostname, user: account.login, verbose, logger });
    if (result.success) {
      summary.loggedOut.push(account.login);
      log(() => `  Logged out ${account.login}`);
    } else {
      summary.failures.push(`gh auth logout --hostname ${hostname} --user ${account.login}: ${result.error}`);
      log(() => `  Could not log out ${account.login}: ${result.error}`);
    }
  }

  const globalPaths = getGlobalGitConfigPaths();
  const globalFiles = globalPaths.candidates.filter((path) => existsSync(path));
  const remove = async (key, file, label) => {
    if (dryRun) {
      log(() => `  ${would} ${label} from ${file}`);
      return;
    }
    try {
      await unsetGitConfig(key, file === 'local' ? { scope: 'local', verbose, logger } : { file, verbose, logger });
      summary.removed.push(`${key} (${file})`);
      log(() => `  ${would} ${label} from ${file}`);
    } catch (error) {
      if (error.code === 'EINTR') throw error;
      summary.failures.push(error.message);
      log(() => `  ${error.message}`);
    }
  };

  log(() => '\nGit credential helper:');
  const helperHosts = unique([hostname, ...(hostname === 'github.com' ? ['gist.github.com'] : [])]);
  let helperFound = false;
  for (const file of globalFiles) {
    for (const host of helperHosts) {
      const key = `credential.https://${host}.helper`;
      const values = await getConfigFileValues(file, key);
      if (values.length === 0) continue;
      helperFound = true;
      if (values.every((value) => ghCredentialHelperPattern.test(value))) {
        await remove(key, file, `GitHub CLI credential helper for https://${host}`);
      } else {
        log(() => `  Kept ${key} in ${file}: it contains helpers not written by gh auth setup-git`);
      }
    }
  }
  if (!helperFound) log(() => '  No GitHub CLI credential helper is configured.');

  log(() => `\nGit identity (${scope}):`);
  const identityFiles = scope === 'local' ? ['local'] : globalFiles;
  let identityFound = false;
  for (const file of identityFiles) {
    for (const key of identityKeys) {
      const values = file === 'local'
        ? [await getGitConfig(key, { scope: 'local', verbose, logger })].filter((value) => value !== null)
        : await getConfigFileValues(file, key);
      if (values.length === 0) continue;
      identityFound = true;
      await remove(key, file === 'local' ? 'local' : file, `${key} "${values.join('", "')}"`);
    }
  }
  if (!identityFound) log(() => '  No git identity is configured.');

  return summary;
}

export default {
  defaultAuthOptions,
  identityKeys,
  isGhAuthenticated,
  runGhAuthLogin,
  runGhAuthLogout,
  runGhAuthSetupGit,
  listGhAccounts,
  getGitHubUsername,
  getGitHubEmail,
  getGitHubUserInfo,
  getGlobalGitConfigPaths,
  setGitConfig,
  unsetGitConfig,
  getGitConfig,
  inspectGitIdentity,
  findGitIdentityMismatches,
  describeGitIdentitySource,
  setupGitIdentity,
  verifyGitIdentity,
  checkGitIdentity,
  resetConfiguration
};
