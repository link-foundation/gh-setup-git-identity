/**
 * Runs the CLI with mock `gh` (and optionally mock or real `git`) commands in an isolated
 * working directory and HOME
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const cliPath = fileURLToPath(new URL('../../src/cli.js', import.meta.url));

const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

const mockCommands = `#!/bin/sh
name=$(basename "$0")
printf '%s %s\\n' "$name" "$*" >> "$MOCK_CALLS"
case "$name:$1:$2" in
  git:config:*) exit 0 ;;
  gh:auth:status)
    if [ "$MOCK_SCENARIO" = interrupt-status ]; then kill -INT $$; fi
    case " $* " in *' --json '*)
      if [ -n "$MOCK_ACCOUNTS_JSON" ]; then printf '%s\\n' "$MOCK_ACCOUNTS_JSON"; exit 0; fi
      echo 'unknown flag: --json' >&2
      exit 1 ;;
    esac
    if [ -n "$MOCK_ACCOUNTS_TEXT" ]; then printf '%b' "$MOCK_ACCOUNTS_TEXT" >&2; exit 0; fi
    if [ "$MOCK_SCENARIO" = legacy-gh ] && [ "$5" = --active ]; then
      echo 'unknown flag: --active' >&2
      exit 1
    fi
    case "$MOCK_SCENARIO" in signed-out|fresh-login) exit 1 ;; esac ;;
  gh:auth:logout)
    if [ "$MOCK_SCENARIO" = legacy-gh ]; then
      case " $* " in *' --no-revoke '*) echo 'unknown flag: --no-revoke' >&2; exit 1 ;; esac
    fi
    exit 0 ;;
  gh:auth:login)
    test "$MOCK_SCENARIO" != cancel || exit 1
    test "$MOCK_SCENARIO" != interrupt-login || exit 2
    case " $* " in
      *' --with-token '*)
        case " $* " in *' -s '*|*' --web '*) exit 2 ;; esac
        read -r token
        test "$token" = fixture-token || exit 2 ;;
    esac
    touch "$MOCK_LOGIN"
    ;;
  gh:auth:setup-git)
    # Like gh: write the helper through git config --global (only for the bind-mount scenario).
    if [ "$MOCK_GIT_BUSY" = 1 ]; then
      git config --global --replace-all credential.https://github.com.helper '' &&
        git config --global --add credential.https://github.com.helper '!/usr/bin/gh auth git-credential' ||
        { echo "failed to set up git credential helper: failed to run git: error: could not write config file: \${MOCK_GIT_BUSY_MESSAGE:-Device or resource busy}" >&2; exit 1; }
    fi ;;
  gh:api:user)
    if [ "$4" = '{login, id, email}' ]; then
      printf '%s\\n' "$MOCK_PROFILE"
    elif [ -e "$MOCK_LOGIN" ]; then echo new-account; else echo "\${MOCK_USERNAME:-old-account}"; fi ;;
  gh:api:user/emails)
    test "$MOCK_SCENARIO" != interrupt-email || exit 130
    if [ "$MOCK_SCENARIO" = healthy ]; then
      echo old@example.test
    elif [ -e "$MOCK_LOGIN" ] && [ "$MOCK_SCENARIO" != persistent ] && [ "$MOCK_SCENARIO" != signed-out ]; then
      echo new@example.test
    elif [ "$MOCK_SCENARIO" = no-primary ]; then
      exit 0
    elif [ "$MOCK_SCENARIO" = bare-404 ]; then
      echo 'gh: Not Found (HTTP 404)' >&2
      exit 1
    elif [ "$MOCK_SCENARIO" = pat-denied ]; then
      echo 'gh: Resource not accessible by personal access token (HTTP 403)' >&2
      exit 1
    else
      echo 'gh: Not Found (HTTP 404)' >&2
      printf 'gh: This API operation needs the "%s" scope. To request it, run:  gh auth refresh -h github.com -s %s\\n' "$MOCK_SCOPE" "$MOCK_SCOPE" >&2
      exit 1
    fi ;;
  *) echo "Unexpected command: $name $*" >&2; exit 2 ;;
esac
`;

// Logs calls and runs the real git. With MOCK_GIT_BUSY=1, writes to the global config fail
// like they do when ~/.gitconfig is a single-file bind mount.
const realGitWrapper = `#!/bin/sh
printf 'git %s\\n' "$*" >> "$MOCK_CALLS"
if [ "$MOCK_GIT_BUSY" = 1 ] && [ "$1" = config ] && [ "$2" = --global ] && [ -z "$GIT_CONFIG_GLOBAL" ]; then
  case " $* " in *' --replace-all '*|*' --add '*|*' --unset-all '*)
    echo "error: could not write config file $HOME/.gitconfig: \${MOCK_GIT_BUSY_MESSAGE:-Device or resource busy}" >&2
    exit 4 ;;
  esac
fi
exec ${JSON.stringify(realGitPath)} "$@"
`;

/**
 * @param {string} scenario - MOCK_SCENARIO for the gh mock
 * @param {string[]} args - CLI arguments
 * @param {Object} options
 * @param {string} options.scope - Missing scope reported by the gh mock
 * @param {Object} options.env - Extra environment; "<home>" and "<cwd>" are replaced by the paths
 * @param {string} options.input - Standard input
 * @param {string[]} options.entrypoint - Command (default: the CLI)
 * @param {boolean} options.realGit - Use the real git with an isolated HOME instead of the git mock
 * @param {Object<string, string>} options.files - Files to create, relative to HOME
 * @param {Function} options.setup - Called with ({ cwd, home, git, bin }) before the run
 * @param {Function} options.inspect - Called with ({ cwd, home, git, read }) after the run
 */
export function runCliWithMockAuth(scenario, args = [], options = {}) {
  const { scope = 'user', env = {}, input, entrypoint = [cliPath], realGit = false, files = {}, setup, inspect } = options;
  // Resolve symlinks (macOS: /var -> /private/var) so paths match what git and process.cwd() report.
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gh-setup-git-identity-auth-')));
  const cwd = join(root, 'work');
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  const callsFile = join(root, 'calls');
  const expand = (value) => value.replaceAll('<home>', home).replaceAll('<cwd>', cwd);
  try {
    for (const dir of [cwd, home, bin]) mkdirSync(dir);
    writeFileSync(join(bin, 'gh'), mockCommands, { mode: 0o755 });
    writeFileSync(join(bin, 'git'), realGit ? realGitWrapper : mockCommands, { mode: 0o755 });
    writeFileSync(callsFile, '');
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(home, path)), { recursive: true });
      writeFileSync(join(home, path), content);
    }
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      !/^(GH_|GIT_|XDG_CONFIG_HOME$|GITHUB_(?:ENTERPRISE_)?TOKEN$)/.test(key)
    ));
    const runEnv = {
      ...cleanEnv,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: '1',
      PATH: `${bin}:${cleanEnv.PATH}`,
      MOCK_CALLS: callsFile,
      MOCK_LOGIN: join(root, 'login'),
      MOCK_SCENARIO: scenario,
      MOCK_SCOPE: scope,
      ...Object.fromEntries(Object.entries(env).map(([key, value]) => [key, expand(value)]))
    };
    const git = (...gitArgs) => execFileSync(realGitPath, gitArgs, { cwd, env: runEnv, encoding: 'utf8' }).trim();
    const prepared = setup?.({ cwd, home, git, bin });
    const result = spawnSync(process.execPath, [...entrypoint, ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 20000,
      input,
      env: runEnv
    });
    if (result.error) throw result.error;
    const read = (path) => {
      const file = join(home, path);
      return existsSync(file) ? readFileSync(file, 'utf8') : null;
    };
    const calls = readFileSync(callsFile, 'utf8').trim().split('\n').filter(Boolean);
    const inspected = inspect?.({ cwd, home, git, read });
    const show = (text) => text.replaceAll(home, '<home>').replaceAll(cwd, '<cwd>');
    return { ...result, stdout: show(result.stdout), stderr: show(result.stderr), calls, prepared, inspected };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export const loginCalls = (calls) => calls.filter((call) => call.startsWith('gh auth login '));

// git config calls that change configuration (reads are not included)
export const configCalls = (calls) => calls.filter((call) =>
  call.startsWith('git config ') && / --(?:replace-all|add|unset-all|unset)(?: |$)/.test(call)
);
