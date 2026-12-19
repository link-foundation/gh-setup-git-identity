#!/bin/bash
# Run as a non-root user on Ubuntu 24.04 with gh, Bun, @particle/dbus-next, libkf5wallet-bin,
# libqca-qt5-2-plugins, libpam-kwallet5, socat, libsecret-tools, libnss-wrapper,
# libpam0g-dev, expect and dbus-run-session. PREFIX may point to extracted packages.
set -eu
prefix=${PREFIX:-}
arch=$(cc -dumpmachine)
lib=$prefix/usr/lib/$arch
module=$prefix/lib/$arch/security/pam_kwallet5.so
init=$prefix/usr/share/libpam-kwallet-common/pam_kwallet_init
root=$(mktemp -d)
trap 'rm -r "$root"' EXIT
# The fixture's home, PAM stack and encrypted wallet are all temporary.
cc -I"$prefix/usr/include" experiments/issue-39-pam.c -l:libpam.so.0 -o "$root/session"
mkdir -p "$root/.local/share/kwalletd" "$root/.config/gh"
echo "wallet-fixture:x:$(id -u):$(id -g)::$root:/bin/sh" > "$root/passwd"
echo "wallet-fixture:x:$(id -g):" > "$root/group"
cat > "$root/wallet-test" <<RULES
auth required pam_permit.so
-auth optional $module
session required pam_permit.so
-session optional $module auto_start force_run kwalletd=$prefix/usr/bin/kwalletd5
RULES
printf '[org.freedesktop.secrets]\napiEnabled=true\n' > "$root/.config/kwalletrc"
printf 'github.com:\n  user: fixture\n  users:\n    fixture:\n' > "$root/.config/gh/hosts.yml"
sandbox=(env -i HOME="$root" REAL_GH="$(command -v gh)" PATH="$root:$prefix/usr/bin:$PATH" LD_PRELOAD="$lib/libnss_wrapper.so"
    NSS_WRAPPER_PASSWD="$root/passwd" NSS_WRAPPER_GROUP="$root/group"
    XDG_RUNTIME_DIR="$root" LD_LIBRARY_PATH="$lib" QCA_PLUGIN_PATH="$lib/qca-qt5" QT_PLUGIN_PATH="$lib/qt5/plugins")
"${sandbox[@]}" QT_QPA_PLATFORM=offscreen dbus-run-session -- "$root/session" /bin/sh -ec '
    "$1"
    trap "dbus-send --session --print-reply --dest=org.kde.kwalletd5 /MainApplication org.qtproject.Qt.QCoreApplication.quit" EXIT
    for i in $(seq 1 30); do
        dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.ListNames | grep -q org.freedesktop.secrets && break
        sleep 0.1
    done
    printf fixture-value | secret-tool store --label="$2" service gh:github.com username fixture
    test "$(secret-tool lookup service gh:github.com username fixture)" = fixture-value
' sh "$init" "Password for 'fixture' on 'gh:github.com'"
test -s "$root/.local/share/kwalletd/kdewallet.kwl"
cat > "$root/gh" <<'MOCK'
#!/bin/sh
set -e
# Use the installed gh for the credential lookup. Only simulate network results.
if [ -n "${NATIVE_ONLY:-}" ]; then
    # --user explicitly bypasses environment tokens in gh.
    test "$("$REAL_GH" auth token --hostname github.com)" = fixture-value
else
    test -z "${GH_TOKEN:-}"
    test "$("$REAL_GH" auth token --hostname github.com --user fixture)" = fixture-value
fi
case "$*" in
    "auth status "*|"auth setup-git "*) ;;
    "api user "*) echo fixture ;;
    "api user/emails "*) echo fixture@example.test ;;
    *) exit 1 ;;
esac
MOCK
chmod +x "$root/gh"
cat > "$root/test.js" <<'MOCK'
import { mock } from 'bun:test';
import * as commands from 'node:child_process';
const run = commands.spawnSync;
mock.module('node:child_process', () => ({
  ...commands,
  spawnSync(file, args, options) {
    if (file !== '/usr/bin/su') return run(file, args, options);
    if (process.env.PENDING || process.env.NO_SUDO) throw new Error('Unexpected su');
    return run(process.env.HOME + '/session', ['/bin/sh', '-c', args[3], ...args.slice(6)], options);
  }
}));
const config = await import(process.env.CONFIG);
mock.module(process.env.CONFIG, () => ({
  ...config, configurePam: () => !process.env.NO_SUDO, suReady: () => !process.env.NO_SUDO,
  installedModule: () => process.env.MODULE, initScripts: [process.env.INIT]
}));
Object.defineProperty(process.stdin, 'isTTY', { value: true });
MOCK
# An enabled Secret Service API alone cannot start a disabled wallet.
# Reproduce a normal invocation with no pending PAM login first.
printf '[Wallet]\nEnabled=false\n[org.freedesktop.secrets]\napiEnabled=false\n' > "$root/.config/kwalletrc"
"${sandbox[@]}" CONFIG="$PWD/src/kwallet-config.js" INIT="$init" \
    NODE_PATH="${NODE_PATH:-}" dbus-run-session -- bun \
    experiments/issue-39-secret-service.mjs "$(command -v bun)" \
    --preload "$root/test.js" src/cli.js --verbose
test "$(git config --file "$root/.gitconfig" user.email)" = fixture@example.test
rm "$root/.gitconfig"

# Match the report with a competing Secret Service. Try both a pending PAM
# login and a session that requires fresh authentication via the fixture.
for pending in 1 lost-env ''; do
    session=()
    if [[ -n $pending ]]; then session+=("$root/session"); fi
    if [[ $pending == lost-env ]]; then session+=(/usr/bin/env -u PAM_KWALLET5_LOGIN); fi
    "${sandbox[@]}" CONFIG="$PWD/src/kwallet-config.js" INIT="$init" PENDING="$pending" \
        NODE_PATH="${NODE_PATH:-}" dbus-run-session -- bun \
        experiments/issue-39-secret-service.mjs "${session[@]}" "$(command -v bun)" \
        --preload "$root/test.js" src/cli.js --repair --verbose
    test "$(git config --file "$root/.gitconfig" user.email)" = fixture@example.test
    rm "$root/.gitconfig"
done

# Run the real unprivileged PAM fallback with a disposable password and a
# pseudo-terminal. The wrapper supplies the library path for extracted packages.
cat > "$root/daemon" <<EOF
#!/bin/sh
export LD_LIBRARY_PATH="$lib"
if [ -f "$root/slow" ]; then sleep 3; fi
exec "$prefix/usr/bin/kwalletd5" "\$@"
EOF
chmod +x "$root/daemon"
# Reproduce #39 with kwalletd5 alive even after PAM, but no Secret Service
# registration. A system KConfig setting in this fixture disables only that API.
mkdir "$root/policy"
printf '[org.freedesktop.secrets]\napiEnabled[$i]=false\n' > "$root/policy/kwalletrc"
for mode in interrupt normal native slow; do
    # Delay only the daemon that PAM launches, after the password prompt.
    if [[ $mode == slow ]]; then touch "$root/slow"; fi
    policy=()
    if [[ $mode == native ]]; then policy=(XDG_CONFIG_DIRS="$root/policy" NATIVE_ONLY=1); fi
    "${sandbox[@]}" CONFIG="$PWD/src/kwallet-config.js" INIT="$init" \
        "${policy[@]}" MODULE="$module kwalletd=$root/daemon" NO_SUDO=1 NODE_PATH="${NODE_PATH:-}" MODE="$mode" \
        dbus-run-session -- bun experiments/issue-39-secret-service.mjs /usr/bin/expect <<'TCL'
spawn bun --preload $env(HOME)/test.js src/cli.js --verbose
expect {
    "Password: " {
        if {$env(MODE) eq "interrupt"} {
            send "\003"
            expect {
                -re {Traceback|Stack trace|Error:} { exit 1 }
                eof { exit [expr {[lindex [wait] 3] != 130}] }
                timeout { exit 1 }
            }
        }
        send "disposable-wallet-fixture\r"
    }
    timeout { exit 1 }
    eof { exit 1 }
}
expect eof
exit [lindex [wait] 3]
TCL
    if [[ $mode == interrupt ]]; then test ! -f "$root/.gitconfig"; continue; fi
    test "$(git config --file "$root/.gitconfig" user.email)" = fixture@example.test
    rm "$root/.gitconfig"
done

# An early D-Bus activation can also leave a locked kwalletd5 blocking
# the pending PAM instance from registering on the same bus.
"${sandbox[@]}" CONFIG="$PWD/src/kwallet-config.js" INIT="$init" PENDING=1 \
    QT_QPA_PLATFORM=offscreen dbus-run-session -- "$root/session" /bin/sh -ec '
    env -u PAM_KWALLET5_LOGIN kwalletd5 &
    pid=$!
    trap "dbus-send --session --print-reply --dest=org.kde.kwalletd5 /MainApplication org.qtproject.Qt.QCoreApplication.quit" EXIT
    for i in $(seq 1 30); do
        dbus-send --session --print-reply --dest=org.freedesktop.DBus /org/freedesktop/DBus org.freedesktop.DBus.ListNames | grep -q org.freedesktop.secrets && break
        sleep 0.1
    done
    dbus-send --session --print-reply --dest=org.kde.kwalletd5 /modules/kwalletd5 org.kde.KWallet.isOpen string:kdewallet | grep -q "boolean false"
    bun --preload "$HOME/test.js" src/cli.js --repair --verbose
    kill -0 "$pid"
'
test "$(git config --file "$root/.gitconfig" user.email)" = fixture@example.test

# No competing provider. A fresh PAM daemon must stay on the original bus
# after the CLI exits. Run real gh for both setup and standalone verification.
rm "$root/gh" "$root/slow" "$root/.gitconfig"
printf 'http_unix_socket: %s/api.sock\n' "$root" > "$root/.config/gh/config.yml"
"${sandbox[@]}" CONFIG="$PWD/src/kwallet-config.js" INIT="$init" MODULE="$module kwalletd=$root/daemon" \
    NO_SUDO=1 dbus-run-session -- bash -eu <<'FIXTURE'
bun experiments/issue-39-api.mjs &
api=$!
cleanup() {
    kill "$api"
    wait "$api" || true
    dbus-send --session --print-reply --dest=org.kde.kwalletd5 /MainApplication org.qtproject.Qt.QCoreApplication.quit
}
trap cleanup EXIT
expect <<'TCL'
spawn bun --preload $env(HOME)/test.js src/cli.js --repair --verbose
expect {
    "Password: " { send "disposable-wallet-fixture\r" }
    timeout { exit 1 }
    eof { exit 1 }
}
expect eof
exit [lindex [wait] 3]
TCL
test "$(git config --file "$HOME/.gitconfig" user.email)" = fixture@example.test
bun -e 'import { execFileSync } from "node:child_process"; execFileSync("gh", ["auth", "status"], { stdio: "inherit", timeout: 5000 })'
FIXTURE
