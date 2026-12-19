# gh-setup-git-identity

A tool to setup git identity based on current GitHub user.

[![npm version](https://img.shields.io/npm/v/gh-setup-git-identity)](https://www.npmjs.com/package/gh-setup-git-identity)
[![License: Unlicense](https://img.shields.io/badge/license-Unlicense-blue.svg)](http://unlicense.org/)
[![Bun Version](https://img.shields.io/badge/bun-%3E%3D1.0.0-brightgreen.svg)](https://bun.sh/)

## Overview

`gh-setup-git-identity` is a CLI tool that simplifies setting up your git identity using your GitHub account. It automatically fetches your GitHub username and primary email address, then configures git with these values.

Instead of manually running:

```bash
printf "y" | gh auth login -h github.com -s repo,workflow,user,read:org,gist --git-protocol https --web
gh auth setup-git -h github.com

USERNAME=$(gh api user --jq '.login')
EMAIL=$(gh api user/emails --jq '.[] | select(.primary==true) | .email')

git config --global user.name "$USERNAME"
git config --global user.email "$EMAIL"
```

You can simply run:

```bash
gh-setup-git-identity
```

## Features

- **Automatic identity setup**: Fetches username and email from GitHub
- **Global and local configuration**: Configure git globally or per-repository
- **Authentication recovery**: Starts login when signed out and preserves saved headless keyring logins with restricted email access
- **Mismatch detection and repair**: Finds identities that differ from the GitHub account in every global config file (including files hidden by `GIT_CONFIG_GLOBAL`) and fixes them
- **Verification**: `--verify` compares the git identity with the GitHub account and exits with code 1 on mismatch
- **Reset**: `--reset` returns to clean defaults (no login, no gh credential helper, no git identity)
- **Git credential helper setup**: Automatically runs `gh auth setup-git` to configure git to use GitHub CLI for HTTPS authentication
- **Dry-run mode**: Preview changes without making them
- **Cross-platform**: Works on macOS, Linux, and Windows
- **Verbose mode**: Built-in verbose mode for debugging

## Prerequisites

- Bun >= 1.0.0
- Git (installed and configured)
- GitHub CLI (`gh`) installed

To install Bun, see: https://bun.sh/
To install GitHub CLI, see: https://cli.github.com/

## Installation

### Global Installation (CLI)

```bash
bun install -g gh-setup-git-identity
```

### Local Installation (Library)

```bash
bun install gh-setup-git-identity
```

## CLI Usage

### Basic Usage

```bash
# Setup git identity globally (default)
gh-setup-git-identity

# Setup git identity for current repository only
gh-setup-git-identity --local

# Preview what would be configured (dry run)
gh-setup-git-identity --dry-run

# Verify that git uses the GitHub account's identity (exit code 1 on mismatch)
gh-setup-git-identity --verify

# Repair the identity without logging in (--refresh is an alias)
gh-setup-git-identity --repair

# Reset to clean defaults (log out, remove gh credential helper and git identity)
gh-setup-git-identity --reset

# Enable verbose output
gh-setup-git-identity --verbose
```

### CLI Options

```
Usage: gh-setup-git-identity [options]

Git Identity Options:
  --global, -g         Set git config globally (default: true)
  --local, -l          Set git config locally (in current repository)
  --dry-run, --dry     Dry run - show what would be done without making changes
  --verify             Verify that the git identity matches the GitHub account (exit code 1 on mismatch)
  --repair, --refresh  Repair git identity without triggering login (requires existing auth)
  --reset              Reset to clean defaults: log out locally, remove gh credential helper and git identity
  --no-auto-login      Disable automatic login and re-login
  --no-keyring-fix     Disable automatic headless keyring configuration and unlock
  --configure-kwallet-pam  Only configure system PAM rules for KWallet
  --verbose, -v        Enable verbose output

GitHub Authentication Options:
  --hostname           GitHub hostname to authenticate with (default: github.com)
  --scopes, -s         Authentication scopes, comma-separated (default: repo,workflow,user,read:org,gist)
  --git-protocol, -p   Protocol for git operations: ssh or https (default: https)
  --web, -w            Open a browser to authenticate (default unless using --with-token)
  --with-token         Read token from standard input
  --skip-ssh-key       Skip generate/upload SSH key prompt
  --insecure-storage   Save credentials in plain text instead of credential store
  --clipboard          Copy one-time OAuth device code to clipboard

General Options:
  --help, -h           Show help
  --version            Show version number
```

### Advanced Authentication Examples

```bash
# Authenticate with GitHub Enterprise
gh-setup-git-identity --hostname enterprise.github.com

# Use SSH protocol instead of HTTPS
gh-setup-git-identity --git-protocol ssh

# Authenticate with custom scopes
gh-setup-git-identity --scopes repo,user,gist

# Use token-based authentication (reads from stdin)
echo "ghp_xxxxx" | gh-setup-git-identity --with-token

# Copy OAuth code to clipboard automatically
gh-setup-git-identity --clipboard

# Skip SSH key generation prompt
gh-setup-git-identity --git-protocol ssh --skip-ssh-key

# Store credentials in plain text (not recommended for production)
gh-setup-git-identity --insecure-storage
```

### First Run (Not Authenticated)

If you haven't authenticated with GitHub CLI yet, the tool will automatically start the authentication process:

```
GitHub CLI is not authenticated. Starting authentication...

Starting GitHub CLI authentication...

! First copy your one-time code: XXXX-XXXX
Press Enter to open github.com in your browser...
```

The tool runs `gh auth login` automatically with the required scopes (`repo,workflow,user,read:org,gist`), followed by `gh auth setup-git` to configure git to use GitHub CLI as the credential helper. Follow the browser-based authentication flow to complete login.

If automatic authentication fails, you can run the commands manually:

```bash
printf "y" | gh auth login -h github.com -s repo,workflow,user,read:org,gist --git-protocol https --web
gh auth setup-git -h github.com
```

### When the Active Account Lacks Email Access

GitHub CLI can be signed in with a credential that cannot read the account's primary email. On headless Linux, if `gh api user/emails` explicitly reports missing permission for a saved keyring login, the CLI keeps that login and uses the email returned by the authenticated profile. If the profile has no usable email, GitHub.com accounts with a numeric ID use `ID+USERNAME@users.noreply.github.com`. This is a commit address. It may differ from the primary email or an older account's [legacy noreply address](https://docs.github.com/en/account-and-profile/reference/email-addresses-reference#your-noreply-email-address).

Setup, `--repair`, `--dry-run` and `--verify` use the same selection and report the address. A plain 404 without a permission hint, a changed account or an Enterprise host without a usable profile email stops setup before Git writes. To use the primary email, grant `user:email` access and run `--repair`.

For other stored logins, the CLI starts `gh auth login` once on a missing permission and retries both identity lookups for the account you authorize. Recovery uses the configured hostname and login options. For OAuth login, it adds the reported email scope when your requested scopes omit both `user` and `user:email`. An explicit `--with-token` can still replace a restricted credential on an already unlocked keyring. Cancelling a GitHub CLI operation exits with status 130.

If an environment token is active, replace it with a classic token that has `user:email` or `user`, or with a fine-grained user token that has **Email addresses: Read**. To use stored credentials or sign in with the browser, clear the environment token for the target host before rerunning the tool. [GitHub's email API permissions](https://docs.github.com/en/rest/users/emails#list-email-addresses-for-the-authenticated-user)

Use `--verbose` to see the authentication decision, login command and retry. The incident transcript, root cause and tests are in the [issue #34 case study](./docs/case-studies/issue-34/).

### Successful Run

```
Fetching GitHub user information...
  GitHub user: your-username
  GitHub email: your-email@example.com

Configuring git (global)...
  Git identity configured successfully!

  Git configured:
    user.name:  your-username
    user.email: your-email@example.com
  Scope: global (--global)
  Config file: /home/you/.gitconfig

Git identity setup complete!

You can verify your configuration with:
  gh-setup-git-identity --verify
  gh auth status
  git config --global user.name
  git config --global user.email
```

### When the Existing Identity Belongs to Another Account

Every run compares the existing identity with the GitHub account before writing. Values that differ are reported as information and replaced, so switching GitHub accounts also switches the git identity:

```
Existing git identity does not match the GitHub account:
  user.name is "previous-account" in /home/you/.gitconfig (not read by git while GIT_CONFIG_GLOBAL=/home/you/.config/git/config), expected "your-username"
  Reconfiguring to match the GitHub account...
```

The tool checks all global config files git knows about:

- `GIT_CONFIG_GLOBAL` (when set, git reads only this file for `--global`)
- `$XDG_CONFIG_HOME/git/config` or `~/.config/git/config`
- `~/.gitconfig`

A stale identity in a file hidden by `GIT_CONFIG_GLOBAL` is updated too, because tools and shells started without that variable still read it. Values that take precedence over the selected scope (a repository's `.git/config`, `GIT_CONFIG_COUNT`/`GIT_CONFIG_PARAMETERS`, or `GIT_AUTHOR_*`/`GIT_COMMITTER_*`) are reported but not changed. Use `--verbose` to see every file and value that was inspected.

If `~/.gitconfig` is a single-file bind mount (common in containers), git cannot replace it and fails with `Device or resource busy`. The tool then updates a temporary copy and writes it back in place, for both the identity and `gh auth setup-git`.

### Verifying Configuration

You can verify your git identity configuration at any time using:

```bash
gh-setup-git-identity --verify
```

It prints `gh auth status`, the values of `git config --global user.name` and `user.email` with the file they come from, and a comparison of every identity source with the GitHub account:

```
4. Comparison with the GitHub account:
   Global git config: /home/you/.config/git/config (GIT_CONFIG_GLOBAL)
   GitHub user:  your-username
   GitHub email: your-email@example.com
   ✓ user.name "your-username" in /home/you/.config/git/config (global)
   ✗ user.name "previous-account" in /home/you/.gitconfig (not read by git while GIT_CONFIG_GLOBAL=/home/you/.config/git/config)

Verification failed: git identity does not match the GitHub account.
Run gh-setup-git-identity --repair to fix it.
```

`--verify` exits with code 1 when the identity is missing, differs from the GitHub account or only the username could be compared. A blocked headless keyring also exits with code 1. For other logins, if the account is entirely unavailable, verification reports whether the local identity is set and marks the comparison incomplete.

Or by running the three verification commands directly:

```bash
gh auth status
git config --global user.name
git config --global user.email
```

For local repository configuration, use `--local`:

```bash
gh-setup-git-identity --verify --local
```

Or:

```bash
gh auth status
git config --local user.name
git config --local user.email
```

### Repairing Configuration

If your git identity configuration becomes corrupted or misconfigured (e.g., empty `user.name` or `user.email`), you can use the `--repair` option to fix it without triggering a new login:

```bash
# Repair git identity using existing authentication
gh-setup-git-identity --repair

# Same as --repair
gh-setup-git-identity --refresh
```

This is useful when:
- Git operations fail with "empty ident name not allowed" error
- The `user.name` or `user.email` was accidentally cleared or corrupted
- The git identity still belongs to a previously used GitHub account
- You want to reconfigure git identity without going through the login flow again

The `--repair` option requires an existing GitHub CLI login and a usable commit email. It reports authentication or permission errors without starting login.

### Resetting to Clean Defaults

`--reset` removes what this tool and GitHub CLI configured, returning to an unauthenticated state:

```bash
# Preview what would be removed
gh-setup-git-identity --reset --dry-run

# Reset
gh-setup-git-identity --reset
```

It:
- logs out every GitHub CLI account on the host with `gh auth logout --user <login> --no-revoke` (tokens are removed locally but not revoked, so other environments sharing them keep working)
- removes the `credential.https://<host>.helper` entries written by `gh auth setup-git` (and `gist.github.com` for `github.com`) from all global config files, keeping entries that contain other helpers
- removes `user.name` and `user.email` from the selected scope (for `--global`, from all global config files)

Credentials from `GH_TOKEN`/`GITHUB_TOKEN` cannot be removed by logging out; `--reset` reports them so you can unset the variable. Run `gh-setup-git-identity` afterwards to log in and configure git again.

### Disabling Auto-Login

By default, the tool starts GitHub CLI login when signed out and can retry a login that lacks email access, subject to the keyring and environment token rules above. You can disable automatic login:

```bash
# Require a usable existing login
gh-setup-git-identity --no-auto-login
```

Use `--dry-run` to preview identity changes with an existing login. It skips login and Git configuration writes.

### Headless Linux, KWallet and GNOME Keyring

On SSH and TTY sessions without X11 or Wayland, the CLI checks the selected host in `gh/hosts.yml` before invoking `gh`. An active inline token or a matching environment token bypasses the check. For a keyring login it uses `dbus-send` to check the session bus, Secret Service owner and collection lock. Like `gh`, it prefers the login collection and otherwise uses the default alias. Run `gh-setup-git-identity --verify --verbose` for diagnostics. Verification and dry runs leave the keyrings, shell profiles and PAM unchanged.

If GNOME Keyring owns the Secret Service, the CLI uses `busctl` to look for matching GitHub account or host metadata. A match in a locked collection triggers an unlock on the current bus, even when a KWallet file also exists. If a password is needed, the CLI verifies the running `/usr/bin/gnome-keyring-daemon`, prompts once via `systemd-ask-password` and uses an encrypted `libsecret` session to unlock that specific collection. It rechecks the owner and lock before running `gh`. The unlocked collection remains available to subsequent `gh auth status` commands in the same session.

#### KWallet configuration

When KWallet is locked or unavailable, setup and `--repair` enable the Secret Service API in `~/.config/kwalletrc`. They also re-enable the daemon if `[Wallet]` or `[KSecretD]` has `Enabled=false`. These settings persist for desktop sessions too. The CLI adds a headless-only Qt and PAM initialization block to `~/.profile` and `~/.bashrc`.

For future password logins the CLI configures the installed KWallet PAM module in the existing `/etc/pam.d/sshd`, `login` and `su` stacks. This affects all users of those services. It tries direct writes and then noninteractive `sudo -n`.

If permission is denied, run the following in the same terminal. This uses sudo's credential cache for the system edits and works with a user-local Bun install even when `sudo gh-setup-git-identity` reports `command not found`.

```bash
sudo -v && gh-setup-git-identity --configure-kwallet-pam
gh-setup-git-identity
```

#### Unlocking KWallet in the current session

The CLI first tries to finish a pending PAM login with `pam_kwallet_init`. If the shell dropped `PAM_KWALLET5_LOGIN`, the CLI looks for the user's `kwallet5.socket` in the private runtime directory. A pending login with a matching password can unlock KWallet without another prompt.

The CLI starts a missing daemon with `QT_QPA_PLATFORM=offscreen` and checks D-Bus at increasing intervals during startup. If a candidate exits without registering, the CLI tries the next installed daemon. When another locked provider owns the bus name, the CLI can reuse an open KWallet or run KWallet on a private bus with `dbus-run-session`. The original service stays running. An early daemon blocking a pending PAM login also triggers a private bus.

If the wallet still needs a password, the CLI tries one fresh PAM session on a terminal. A configured `su` prompts for the current user's Linux password. When permission to configure `su` is unavailable, the KWallet PAM module can prompt for the wallet password directly. This fallback runs under Bun as the current user with a temporary PAM configuration and socket. It requires Linux-PAM with `pam_start_confdir`, `libpam_misc`, the KWallet PAM module and `pam_kwallet_init`. PAM handles password input. The CLI skips interactive recovery with `--with-token` or without a terminal. Ctrl+C cancels the prompt and exits with status 130.

On an empty session bus, the CLI keeps the PAM-started Secret Service available for subsequent `gh` commands. It can stop a locked daemon it just started to let PAM take its place, after verifying the owner's process ID and native lock.

If PAM opens `kdewallet` but KWallet cannot provide `org.freedesktop.secrets`, the CLI uses `kwallet-query` to read the selected account's entry, then tries the host's active entry if needed. It checks the account returned by GitHub against the configured name before writing Git settings. Only the `gh` commands launched for this run receive the credential through `GH_TOKEN` or `GH_ENTERPRISE_TOKEN`. The CLI leaves your shell environment and stored login unchanged. When the CLI reports temporary access through a private bus or native KWallet, standalone `gh` still needs an unlocked Secret Service on the original bus.

Run `gh-setup-git-identity --verbose` to see daemon launch errors, startup times, D-Bus owners and the native wallet lock state after PAM. If you see `kdewallet open` followed by a lookup failure, check that `kwallet-query` is installed and that the selected login was saved in KWallet. A wallet file alone cannot tell you which provider holds the login. Verification, dry runs and opt-outs skip the native credential lookup.

Use `--no-keyring-fix` to skip automatic changes and unlocking independently of `--no-auto-login`. A persistent lock stops setup without starting GitHub login. If a probe is inconclusive or the service stops responding later, a 15-second deadline on `gh auth status` prevents an indefinite wait.

## Library Usage

### Basic Example

```javascript
import { setupGitIdentity, isGhAuthenticated } from 'gh-setup-git-identity';

// Check if authenticated first
const authenticated = await isGhAuthenticated();
if (!authenticated) {
  console.log('Please run: gh auth login');
  process.exit(1);
}

// Setup git identity
const result = await setupGitIdentity();
console.log('Configured:', result.username, result.email);

// Setup with options
const result2 = await setupGitIdentity({
  scope: 'local',      // 'global' or 'local'
  dryRun: true,        // Preview only
  verbose: true        // Enable verbose logging
});
```

### API Reference

#### `isGhAuthenticated(options?)`

Check if GitHub CLI is authenticated.

Pass `options.hostname` to check the active account on that host.

**Returns:** `Promise<boolean>`

#### `runGhAuthLogin(options?)`

Run `gh auth login` with configurable options.

**Parameters:**
- `options.hostname` - GitHub hostname (default: `'github.com'`)
- `options.scopes` - OAuth scopes, comma-separated (default: `'repo,workflow,user,read:org,gist'`)
- `options.gitProtocol` - Git protocol: `'ssh'` or `'https'` (default: `'https'`)
- `options.web` - Open browser to authenticate (default: `true`)
- `options.withToken` - Read token from stdin (default: `false`)
- `options.skipSshKey` - Skip SSH key prompt (default: `false`)
- `options.insecureStorage` - Store credentials in plain text (default: `false`)
- `options.clipboard` - Copy OAuth code to clipboard (default: `false`)
- `options.verbose` - Enable verbose logging (default: `false`)
- `options.logger` - Custom logger (default: `console`)

**Returns:** `Promise<boolean>` - `true` if login was successful

#### `runGhAuthSetupGit(options?)`

Run `gh auth setup-git` to configure git to use GitHub CLI as the credential helper.

This is automatically called after `gh auth login` and also when running `gh-setup-git-identity` to ensure git is properly configured for HTTPS operations. Without this, git push/pull may fail with "could not read Username" error.

**Parameters:**
- `options.hostname` - GitHub hostname (default: `'github.com'`)
- `options.force` - Force setup even if the host is not known (default: `false`)
- `options.verbose` - Enable verbose logging (default: `false`)
- `options.logger` - Custom logger (default: `console`)

**Returns:** `Promise<boolean>` - `true` if setup was successful

#### `defaultAuthOptions`

Default authentication options object that can be imported and used as a reference:

```javascript
{
  hostname: 'github.com',
  scopes: 'repo,workflow,user,read:org,gist',
  gitProtocol: 'https',
  web: true,
  withToken: false,
  skipSshKey: false,
  insecureStorage: false,
  clipboard: false
}
```

#### `getGitHubUserInfo(options?)`

Get GitHub user information (username and primary email).

Pass `options.hostname` to query a specific host.

**Returns:** `Promise<{username: string, email: string}>`

#### `setupGitIdentity(options?)`

Setup git identity based on GitHub user.

**Parameters:**
- `options.scope` - `'global'` or `'local'` (default: `'global'`)
- `options.hostname` - GitHub host for both identity lookups
- `options.authOptions` - Opt in to one re-login on an email permission error. Accepts `runGhAuthLogin` options and defaults the host to `github.com` when neither hostname option is set.
- `options.dryRun` - Preview only, don't make changes (default: `false`)
- `options.verbose` - Enable verbose logging (default: `false`)
- `options.logger` - Custom logger (default: `console`)

Existing identity values that differ from the GitHub account are reported and replaced in the selected scope and, for the global scope, in every global config file (including files hidden by `GIT_CONFIG_GLOBAL`). Nothing is written when the identity already matches.

**Returns:** `Promise<{username: string, email: string, configFile: string|null, updatedFiles: string[]}>` - `configFile` is the file git reads `user.name` from; `updatedFiles` lists other global files whose stale identity was replaced

#### `verifyGitIdentity(options?)`

Get current git identity configuration.

**Returns:** `Promise<{username: string|null, email: string|null}>`

#### `checkGitIdentity(options?)`

Compare the git identity with the GitHub account (`options.scope`, `options.hostname`).

**Returns:** `Promise<{github, githubError, sources, mismatches, missing, overrides, matches}>` - `matches` is `true`/`false`, or `null` when the account or email could not be compared and no mismatch was found

#### `inspectGitIdentity(options?)`

List every `user.name`/`user.email` value with its scope and origin, including global files git ignores while `GIT_CONFIG_GLOBAL` is set (`active: false`) and `GIT_AUTHOR_*`/`GIT_COMMITTER_*` variables.

**Returns:** `Promise<{globalPaths, sources: Array<{key, value, scope, origin, path, active}>}>`

#### `getGlobalGitConfigPaths(env?)`

Resolve the global config files the way git does.

**Returns:** `{override, user, xdg, read: string[], write: string, candidates: string[]}`

#### `resetConfiguration(options?)`

Log out locally, remove the gh credential helper and the git identity (`options.hostname`, `options.scope`, `options.dryRun`).

**Returns:** `Promise<{loggedOut: string[], kept: Array<{login, reason}>, removed: string[], failures: string[]}>`

#### `listGhAccounts(options?)` / `runGhAuthLogout(options?)`

List GitHub CLI accounts for a host, and log one out without revoking its token.

## Multi-Environment Usage

### Important: GitHub OAuth Token Limits

GitHub limits OAuth tokens to **10 per user/application/scope combination**. If you use `gh-setup-git-identity` on more than 10 machines or environments, the oldest tokens will be automatically revoked by GitHub, causing authentication failures on those machines.

For more details, see the [GitHub documentation on token expiration and revocation](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/token-expiration-and-revocation).

### Recommended: Use Personal Access Tokens (PATs)

For multi-environment setups (Docker containers, CI/CD, multiple servers), we recommend using Personal Access Tokens instead of the OAuth device flow:

1. Create a PAT at https://github.com/settings/tokens with these scopes:
   - `repo`, `workflow`, `user`, `read:org`, `gist`

2. Authenticate using the token:

```bash
# Option 1: Via stdin
echo "ghp_your_token_here" | gh-setup-git-identity --with-token

# Option 2: Via environment variable (recommended for automation)
export GH_TOKEN="ghp_your_token_here"
gh-setup-git-identity
```

### Why PATs Are Better for Multi-Environment

- **No token limit**: PATs don't count toward the 10-token OAuth limit
- **Consistent authentication**: Same token works across all environments
- **Explicit control**: You manage the token lifecycle
- **CI/CD friendly**: Easy to inject as a secret

### Revoking Old OAuth Tokens

If you've accumulated OAuth tokens and need to clean up:

1. Go to **GitHub Settings** > **Applications** > **Authorized OAuth Apps**
2. Find "GitHub CLI" in the list
3. Click **Revoke** to remove all OAuth tokens
4. Re-authenticate with `gh-setup-git-identity`

For a detailed case study of this issue, see [docs/case-studies/issue-26/](./docs/case-studies/issue-26/).

## Configuration

### Environment Variables

#### Git Identity Options

- `GH_SETUP_GIT_IDENTITY_GLOBAL` - Set global config (default: `true`)
- `GH_SETUP_GIT_IDENTITY_LOCAL` - Set local config (default: `false`)
- `GH_SETUP_GIT_IDENTITY_DRY_RUN` - Enable dry run mode (default: `false`)
- `GH_SETUP_GIT_IDENTITY_NO_KEYRING_FIX` - Disable automatic headless keyring setup and unlock (default: `false`)
- `GH_SETUP_GIT_IDENTITY_VERBOSE` - Enable verbose output (default: `false`)

#### GitHub Authentication Options

- `GH_AUTH_HOSTNAME` - GitHub hostname (defaults to `GH_HOST`, then `github.com`)
- `GH_AUTH_SCOPES` - Authentication scopes (default: `repo,workflow,user,read:org,gist`)
- `GH_AUTH_GIT_PROTOCOL` - Git protocol: `ssh` or `https` (default: `https`)
- `GH_AUTH_WEB` - Open browser for authentication (default: `true`)
- `GH_AUTH_SKIP_SSH_KEY` - Skip SSH key prompt (default: `false`)
- `GH_AUTH_INSECURE_STORAGE` - Store credentials in plain text (default: `false`)
- `GH_AUTH_CLIPBOARD` - Copy OAuth code to clipboard (default: `false`)

## Testing

Run tests using bun:

```bash
bun test
```

## Development

### Project Structure

```
gh-setup-git-identity/
├── src/
│   ├── index.js          # Core library
│   ├── keyring.js        # Headless Secret Service checks and unlock
│   ├── kwallet-config.js # User and PAM configuration
│   ├── gnome-keyring.mjs # Unlock a specific GNOME Keyring collection
│   ├── kwallet-pam.mjs   # One-time, unprivileged KWallet PAM session
│   └── cli.js            # CLI interface
├── test/
│   ├── index.test.js     # Library tests
│   ├── keyring.test.js   # Headless keyring regression tests
│   ├── cli.test.js       # CLI tests
│   ├── identity.test.js  # Identity mismatch, verify and reset tests
│   └── helpers/          # Mock gh/git runner
├── docs/case-studies/    # Incident case studies
├── experiments/          # Reproduction scripts
├── .changeset/           # Changesets for versioning
├── .github/
│   └── workflows/        # CI/CD workflows
├── package.json
└── README.md
```

## Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

## License

This is free and unencumbered software released into the public domain. See [LICENSE](LICENSE) for details.

## Links

- GitHub Repository: https://github.com/link-foundation/gh-setup-git-identity
- Issue Tracker: https://github.com/link-foundation/gh-setup-git-identity/issues
- Link Foundation: https://github.com/link-foundation

## Related Projects

- [gh-upload-log](https://github.com/link-foundation/gh-upload-log) - Upload log files to GitHub
- [lino-arguments](https://github.com/link-foundation/lino-arguments) - CLI argument parsing
- [log-lazy](https://github.com/link-foundation/log-lazy) - Efficient lazy evaluation logging
- [command-stream](https://github.com/link-foundation/command-stream) - Streamable commands
