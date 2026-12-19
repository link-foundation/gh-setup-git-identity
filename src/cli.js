#!/usr/bin/env bun

/**
 * gh-setup-git-identity CLI
 *
 * Command-line interface for setting up git identity based on GitHub user
 */

import { readFileSync } from 'node:fs';
import { prepareKeyring } from './keyring.js';
import { configurePam } from './kwallet-config.js';
import { makeConfig } from 'lino-arguments';
import {
  setupGitIdentity,
  isGhAuthenticated,
  runGhAuthLogin,
  runGhAuthSetupGit,
  verifyGitIdentity,
  checkGitIdentity,
  describeGitIdentitySource,
  getGlobalGitConfigPaths,
  resetConfiguration,
  defaultAuthOptions
} from './index.js';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

// Parse command-line arguments with environment variable and .lenv support
const config = makeConfig({
  yargs: ({ yargs, getenv }) =>
    yargs
      .usage('Usage: $0 [options]')
      // Git identity options
      .option('global', {
        alias: 'g',
        type: 'boolean',
        description: 'Set git config globally (default)',
        default: false
      })
      .option('local', {
        alias: 'l',
        type: 'boolean',
        description: 'Set git config locally (in current repository)',
        default: getenv('GH_SETUP_GIT_IDENTITY_LOCAL', false)
      })
      .option('verbose', {
        alias: 'v',
        type: 'boolean',
        description: 'Enable verbose output',
        default: getenv('GH_SETUP_GIT_IDENTITY_VERBOSE', false)
      })
      .option('dry-run', {
        alias: 'dry',
        type: 'boolean',
        description: 'Dry run mode - show what would be done without making changes',
        default: getenv('GH_SETUP_GIT_IDENTITY_DRY_RUN', false)
      })
      .option('verify', {
        type: 'boolean',
        description: 'Verify that the git identity matches the authenticated GitHub account (exits with 1 on mismatch)',
        default: false
      })
      .option('repair', {
        alias: 'refresh',
        type: 'boolean',
        description: 'Repair (refresh) git identity configuration to match the GitHub account without triggering login (requires existing authentication)',
        default: false
      })
      .option('reset', {
        type: 'boolean',
        description: 'Reset to clean defaults: log out of GitHub CLI locally, remove the gh git credential helper and the git identity',
        default: false
      })
      .option('auto-login', {
        type: 'boolean',
        description: 'Allow automatic login and re-login (disable with --no-auto-login)',
        default: true
      })
      .option('keyring-fix', {
        type: 'boolean',
        description: 'Repair headless keyring access (disable with --no-keyring-fix)',
        default: !getenv('GH_SETUP_GIT_IDENTITY_NO_KEYRING_FIX', false)
      })
      .option('configure-kwallet-pam', {
        type: 'boolean',
        description: 'Only configure system PAM rules for KWallet password logins',
        default: false
      })
      // gh auth login options
      .option('hostname', {
        type: 'string',
        description: 'GitHub hostname to authenticate with',
        default: getenv('GH_AUTH_HOSTNAME', getenv('GH_HOST', defaultAuthOptions.hostname))
      })
      .option('scopes', {
        alias: 's',
        type: 'string',
        description: 'Additional authentication scopes to request (comma-separated)',
        default: getenv('GH_AUTH_SCOPES', defaultAuthOptions.scopes)
      })
      .option('git-protocol', {
        alias: 'p',
        type: 'string',
        description: 'Protocol for git operations: ssh or https',
        choices: ['ssh', 'https'],
        default: getenv('GH_AUTH_GIT_PROTOCOL', defaultAuthOptions.gitProtocol)
      })
      .option('web', {
        alias: 'w',
        type: 'boolean',
        description: 'Open a browser to authenticate (default unless --with-token is used)',
        default: getenv('GH_AUTH_WEB') === '' ? undefined : getenv('GH_AUTH_WEB', defaultAuthOptions.web)
      })
      .option('with-token', {
        type: 'boolean',
        description: 'Read token from standard input',
        default: false
      })
      .option('skip-ssh-key', {
        type: 'boolean',
        description: 'Skip generate/upload SSH key prompt',
        default: getenv('GH_AUTH_SKIP_SSH_KEY', defaultAuthOptions.skipSshKey)
      })
      .option('insecure-storage', {
        type: 'boolean',
        description: 'Save authentication credentials in plain text instead of credential store',
        default: getenv('GH_AUTH_INSECURE_STORAGE', defaultAuthOptions.insecureStorage)
      })
      .option('clipboard', {
        type: 'boolean',
        description: 'Copy one-time OAuth device code to clipboard',
        default: getenv('GH_AUTH_CLIPBOARD', defaultAuthOptions.clipboard)
      })
      .check((argv) => {
        // --global and --local are mutually exclusive
        if (argv.global && argv.local) {
          throw new Error('Arguments global and local are mutually exclusive');
        }
        // --verify, --repair and --reset are mutually exclusive
        const modes = ['verify', 'repair', 'reset'].filter((mode) => argv[mode]);
        if (modes.length > 1) {
          throw new Error(`Arguments ${modes.join(' and ')} are mutually exclusive`);
        }
        // --web and --with-token are mutually exclusive
        if (argv.web && argv.withToken) {
          throw new Error('Arguments web and with-token are mutually exclusive');
        }
        return true;
      })
      .example('$0', 'Setup git identity globally using GitHub user')
      .example('$0 --local', 'Setup git identity for current repository only')
      .example('$0 --dry-run', 'Show what would be configured without making changes')
      .example('$0 --verify', 'Verify current git identity configuration')
      .example('$0 --hostname enterprise.github.com', 'Authenticate with GitHub Enterprise')
      .example('$0 --scopes repo,user,gist', 'Authenticate with custom scopes')
      .example('$0 --git-protocol ssh', 'Use SSH protocol for git operations')
      .example('$0 --with-token < token.txt', 'Authenticate using a token file')
      .example('$0 --repair', 'Repair git identity without triggering login')
      .example('$0 --refresh', 'Same as --repair')
      .example('$0 --reset', 'Log out and remove the git identity and gh credential helper')
      .example('$0 --reset --dry-run', 'Show what --reset would remove')
      .example('$0 --no-auto-login', 'Require an existing login')
      .help('h')
      .alias('h', 'help')
      .version(version)
      .strict(),
});

/**
 * Run verification commands and display results
 * @param {string} scope - 'global' or 'local'
 * @param {string} hostname - GitHub hostname
 * @param {boolean} verbose - Enable verbose logging
 * @returns {Promise<boolean>} True if the git identity matches the GitHub account
 */
async function runVerify(scope, hostname, verbose, keyring) {
  let githubError = keyring?.error;
  const scopeFlag = scope === 'local' ? '--local' : '--global';

  console.log('Verifying git identity configuration...');
  console.log('');

  // 1. Run gh auth status
  console.log('1. GitHub CLI authentication status:');
  if (githubError) {
    console.log(`   Skipping gh auth status. ${githubError}`);
  } else {
    console.log(`   $ gh auth status --hostname ${hostname} --active`);
    try {
      if (!await isGhAuthenticated({ hostname, verbose, showStatus: true })) {
        githubError = 'Could not confirm GitHub CLI authentication.';
      }
    } catch (error) {
      if (error.code === 'EINTR') throw error;
      githubError = error.message;
    }
  }
  console.log('');

  const identity = await verifyGitIdentity({ scope, verbose });
  const check = await checkGitIdentity({
    scope, hostname, verbose, githubError,
    keyring: Boolean(keyring), expectedLogin: keyring?.expectedLogin
  });
  const origin = (key) => {
    const source = check.sources.filter((item) => item.key === key && item.scope === scope && item.active).at(-1);
    return source ? `   (from ${source.path || source.origin})` : null;
  };

  // 2. Get git config user.name
  console.log(`2. Git user.name (${scope}):`);
  console.log(`   $ git config ${scopeFlag} user.name`);
  console.log(`   ${identity.username ?? '(not set)'}`);
  if (identity.username && origin('user.name')) console.log(origin('user.name'));
  console.log('');

  // 3. Get git config user.email
  console.log(`3. Git user.email (${scope}):`);
  console.log(`   $ git config ${scopeFlag} user.email`);
  console.log(`   ${identity.email ?? '(not set)'}`);
  if (identity.email && origin('user.email')) console.log(origin('user.email'));
  console.log('');

  // 4. Compare with the GitHub account
  console.log('4. Comparison with the GitHub account:');
  if (scope === 'global') {
    const paths = getGlobalGitConfigPaths();
    console.log(`   Global git config: ${paths.read.join(', ')}${paths.override ? ' (GIT_CONFIG_GLOBAL)' : ''}`);
  }
  if (!check.github) {
    console.log(`   Could not read the GitHub account: ${check.githubError}`);
    const isSet = Boolean(identity.username && identity.email);
    console.log('');
    console.log(isSet
      ? 'Verification incomplete (git identity is set, but could not be compared with GitHub).'
      : 'Verification failed: git identity is not set.');
    // Keep the offline configuration check for non-keyring invocations.
    return isSet && !keyring;
  }

  const expected = { 'user.name': check.github.username, 'user.email': check.github.email };
  console.log(`   GitHub user:  ${check.github.username}`);
  console.log(`   GitHub email: ${check.github.email ?? `(unavailable: ${check.githubError})`}`);
  const sources = check.sources.filter((source) => expected[source.key] !== null);
  for (const source of sources) {
    const ok = source.value === expected[source.key];
    console.log(`   ${ok ? '✓' : '✗'} ${source.key} "${source.value}" in ${describeGitIdentitySource(source)}`);
  }
  for (const key of check.missing) {
    console.log(`   ✗ ${key} is not set (${scope})`);
  }

  console.log('');
  if (check.matches === null) {
    console.log('Verification incomplete. Could not compare the Git email with GitHub.');
    return false;
  }
  if (check.matches) {
    console.log('Verification complete! Git identity matches the GitHub account.');
    return true;
  }

  const problems = check.mismatches.length + check.overrides.length;
  console.log(`Verification failed: ${problems > 0 ? 'git identity does not match the GitHub account' : 'git identity is not set'}.`);
  console.log(`Run gh-setup-git-identity --repair${scope === 'local' ? ' --local' : ''} to fix it.`);
  if (check.overrides.length > 0) {
    console.log('Values from the local repository, GIT_CONFIG_* or GIT_AUTHOR_*/GIT_COMMITTER_* take precedence and must be changed where they are set.');
  }
  return false;
}

/**
 * Reset configuration to clean defaults and display results
 * @param {string} scope - 'global' or 'local'
 * @param {string} hostname - GitHub hostname
 * @param {boolean} dryRun - Only show what would be done
 * @param {boolean} verbose - Enable verbose logging
 * @returns {Promise<boolean>} True if everything was reset
 */
async function runReset(scope, hostname, dryRun, verbose) {
  console.log(dryRun ? 'DRY MODE - No actual changes will be made' : 'Resetting to clean defaults...');
  const summary = await resetConfiguration({ scope, hostname, dryRun, verbose });

  console.log('');
  if (summary.failures.length > 0) {
    console.log('Reset finished with errors:');
    for (const failure of summary.failures) console.log(`  ${failure}`);
    return false;
  }
  console.log(dryRun ? 'Dry run complete.' : 'Reset complete!');
  if (!dryRun) {
    console.log('Run gh-setup-git-identity to log in and configure git again.');
  }
  return true;
}

/**
 * Main CLI function
 */
async function main() {
  try {
    // Determine scope
    const scope = config.local ? 'local' : 'global';

    if (config.configureKwalletPam) {
      if (process.platform !== 'linux' || config.verify || config.dryRun || config.reset || !config.keyringFix) {
        throw new Error('--configure-kwallet-pam requires Linux and enabled keyring writes.');
      }
      process.exit(configurePam() ? 0 : 1);
    }

    let keyring = await prepareKeyring(config);
    if (keyring?.error && !config.verify) {
      console.error(keyring.error);
      process.exit(1);
    }

    // Handle --verify mode
    if (config.verify) {
      const verified = await runVerify(scope, config.hostname, config.verbose, keyring);
      process.exit(verified ? 0 : 1);
    }

    // Handle --reset mode
    if (config.reset) {
      const reset = await runReset(scope, config.hostname, config.dryRun, config.verbose);
      process.exit(reset ? 0 : 1);
    }

    const statusOptions = { hostname: config.hostname, verbose: config.verbose, ghEnv: keyring?.ghEnv };
    let authenticated;
    try {
      authenticated = await isGhAuthenticated(statusOptions);
    } catch (error) {
      // The service can lock after a successful probe. Only retry after a
      // confirmed repair, never for a network timeout or a read-only run.
      if (error.code !== 'ETIMEDOUT' || !keyring || !config.keyringFix || config.dryRun) throw error;
      const retry = await prepareKeyring(config);
      if (retry?.error) {
        console.error(retry.error);
        process.exit(1);
      }
      if (!retry?.repaired) throw error;
      keyring = retry;
      statusOptions.ghEnv = retry.ghEnv;
      authenticated = await isGhAuthenticated(statusOptions);
    }
    const skipAutoLogin = config.repair || !config.autoLogin || config.dryRun;
    const authOptions = {
      hostname: config.hostname,
      scopes: config.scopes,
      gitProtocol: config.gitProtocol,
      web: config.web ?? (defaultAuthOptions.web && !config.withToken),
      withToken: config.withToken,
      skipSshKey: config.skipSshKey,
      insecureStorage: config.insecureStorage,
      clipboard: config.clipboard,
      verbose: config.verbose
    };

    // An explicit replacement token can still be used with an already
    // accessible keyring. Never replace a recovered or temporary login.
    const replaceToken = config.withToken && !skipAutoLogin && keyring?.available && !keyring.repaired && !keyring.privateBus;
    if (!authenticated) {
      if (keyring && !replaceToken && (!keyring.available || keyring.repaired || keyring.privateBus || keyring.expectedLogin)) {
        throw new Error('Could not confirm keyring access. Check D-Bus and KWallet before retrying. Saved GitHub credentials were left intact.');
      }
      if (skipAutoLogin) {
        console.error('GitHub CLI is not authenticated.');
        console.error('');
        if (config.repair) {
          console.error('The --repair option requires existing authentication.');
        } else if (config.dryRun) {
          console.error('The --dry-run option requires existing authentication.');
        } else {
          console.error('Automatic login is disabled (--no-auto-login).');
        }
        console.error('Please authenticate manually using one of these methods:');
        console.error('');
        console.error('  # Option 1: Interactive web-based login');
        console.error(`  gh auth login -h ${config.hostname} -s ${config.scopes} --git-protocol ${config.gitProtocol} --web`);
        console.error('');
        console.error('  # Option 2: Token-based login');
        console.error('  echo "ghp_your_token" | gh auth login --with-token');
        console.error('');
        console.error('  # Option 3: Use GH_TOKEN environment variable');
        console.error('  export GH_TOKEN="ghp_your_token"');
        process.exit(1);
      }

      console.log('GitHub CLI is not authenticated. Starting authentication...');
      console.log('');

      // Show token limit warning for OAuth device flow (not when using --with-token)
      if (!config.withToken) {
        console.log('Note: GitHub limits OAuth tokens to 10 per user/application.');
        console.log('      For multi-environment setups, consider using Personal Access Tokens.');
        console.log('      See: https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation');
        console.log('');
      }

      // Automatically run gh auth login with configured options
      const loginSuccess = await runGhAuthLogin(authOptions);

      if (!loginSuccess) {
        console.log('');
        console.log('Authentication failed. Please try running manually:');
        console.log(`  printf "y" | gh auth login -h ${config.hostname} -s ${config.scopes} --git-protocol ${config.gitProtocol} --web`);
        process.exit(1);
      }
    }

    // Prepare options
    const options = {
      scope,
      hostname: config.hostname,
      dryRun: config.dryRun,
      verbose: config.verbose
    };

    if (options.verbose) {
      console.log('Options:', options);
    }

    if (options.dryRun) {
      console.log('');
      console.log('DRY MODE - No actual changes will be made');
    }

    const result = await setupGitIdentity({
      ...options,
      ghEnv: keyring?.ghEnv,
      expectedLogin: authenticated ? keyring?.expectedLogin : undefined,
      // Protect the saved login on subsequent runs too, after it is unlocked.
      keyring: authenticated && Boolean(keyring) && !replaceToken,
      authOptions: authenticated && !skipAutoLogin && (!keyring || replaceToken) ? authOptions : undefined
    });

    if (!options.dryRun) {
      const setupGitSuccess = await runGhAuthSetupGit({ ...options, ghEnv: keyring?.ghEnv });
      if (!setupGitSuccess) {
        console.log('');
        console.log('Warning: Failed to setup git credential helper. You may need to run manually:');
        console.log(`  gh auth setup-git -h ${config.hostname}`);
      }
    }

    // Display results
    console.log('');
    console.log(`  ${options.dryRun ? '[DRY MODE] Would configure' : 'Git configured'}:`);
    console.log(`    user.name:  ${result.username}`);
    console.log(`    user.email: ${result.email}`);
    console.log(`  Scope: ${scope === 'global' ? 'global (--global)' : 'local (--local)'}`);
    if (result.configFile) {
      console.log(`  Config file: ${result.configFile}`);
    }

    if (!options.dryRun) {
      console.log('');
      console.log('Git identity setup complete!');
      console.log('');
      if (keyring?.ghEnv || keyring?.privateBus) {
        console.log('This run used temporary keyring access. Standalone gh still needs an unlocked Secret Service on your session bus.');
      } else {
        console.log('You can verify your configuration with:');
        console.log(`  gh-setup-git-identity --verify${scope === 'local' ? ' --local' : ''}`);
        console.log('  gh auth status');
      }
      console.log(`  git config ${scope === 'global' ? '--global' : '--local'} user.name`);
      console.log(`  git config ${scope === 'global' ? '--global' : '--local'} user.email`);
    }

    process.exit(0);
  } catch (error) {
    if (error.code === 'EINTR') {
      console.error('Operation cancelled.');
      process.exit(130);
    }
    console.error('');
    console.error('Error:', error.message);

    if (config.verbose && error.code !== 'LOGIN_FAILED') {
      console.error('Stack trace:');
      console.error(error.stack);
    }

    process.exit(1);
  }
}

// Run the CLI
main();
