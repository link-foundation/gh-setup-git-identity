#!/bin/bash
# Needs gh, Bun, gnome-keyring, secret-tool, expect, systemd-ask-password,
# libsecret and dbus-run-session. PREFIX may point to extracted packages.
set -eu
root=$(mktemp -d)
trap 'rm -r "$root"' EXIT
mkdir -p "$root/.config/gh" "$root/.local/share/keyrings" "$root/.local/share/kwalletd"
printf 'github.com:\n  user: fixture\n  users:\n    fixture:\n' > "$root/.config/gh/hosts.yml"
printf 'http_unix_socket: %s/api.sock\n' "$root" > "$root/.config/gh/config.yml"
touch "$root/.local/share/kwalletd/kdewallet.kwl"
env -i HOME="$root" XDG_RUNTIME_DIR="$root" PATH="${PREFIX:-}/usr/bin:$PATH" LOGIN_COLLECTION="${LOGIN_COLLECTION:-}" \
  LD_LIBRARY_PATH="${PREFIX:-}/usr/lib/$(cc -dumpmachine)" dbus-run-session -- bash -eu <<'FIXTURE'
# The real gh talks only to a local fixture over a Unix socket.
bun experiments/issue-39-api.mjs &
api=$!
trap 'kill "$api" "$daemon"; wait || true' EXIT
wait_for_service() {
    for i in {1..30}; do
        if busctl --user list | grep -q '^org.freedesktop.secrets '; then return; fi
        sleep 0.1
    done
    exit 1
}
printf disposable-fixture | gnome-keyring-daemon --foreground --unlock --components=secrets > "$HOME/out" &
daemon=$!
wait_for_service
printf fixture-value | secret-tool store --label="Password for 'fixture' on 'gh:github.com'" service gh:github.com username fixture
test "$(gh auth token --hostname github.com)" = fixture-value
kill "$daemon"
wait "$daemon" || true
# LOGIN_COLLECTION=1 reproduces the later report on the login collection.
path=/org/freedesktop/secrets/collection/login
if [[ -z $LOGIN_COLLECTION ]]; then
    mv "$HOME/.local/share/keyrings/"{login,Default_keyring}.keyring
    printf Default_keyring > "$HOME/.local/share/keyrings/default"
    path=/org/freedesktop/secrets/collection/Default_5fkeyring
fi
gnome-keyring-daemon --foreground --components=secrets > "$HOME/out" &
daemon=$!
wait_for_service
locked() {
    busctl --user get-property org.freedesktop.secrets "$path" org.freedesktop.Secret.Collection Locked
}
test "$(locked)" = 'b true'
# Never touch the host's PAM files, including on a broken implementation.
cat > "$HOME/test.js" <<'MOCK'
import { mock } from 'bun:test';
import * as fs from 'node:fs';
const readlink = fs.readlinkSync;
mock.module('node:fs', () => ({ ...fs, readlinkSync(path) {
  const file = readlink(path);
  return file === process.env.DAEMON ? '/usr/bin/gnome-keyring-daemon' : file;
} }));
const config = await import(process.env.CONFIG);
mock.module(process.env.CONFIG, () => ({ ...config, configurePam: () => false }));
MOCK
export CONFIG="$PWD/src/kwallet-config.js"
export DAEMON="$(command -v gnome-keyring-daemon)"
touch "$HOME/limited"
for mode in interrupt wrong normal; do
    MODE="$mode" expect <<'TCL'
spawn bun --preload $env(HOME)/test.js src/cli.js --verbose
expect {
    "GNOME Keyring password" {
        switch $env(MODE) {
            interrupt { send "\003"; set code 130 }
            wrong { send "wrong-fixture\r"; set code 1 }
            normal { send "disposable-fixture\r"; set code 0 }
        }
    }
    timeout { exit 1 }
    eof { exit 1 }
}
expect {
    -re {Stack trace|disposable-fixture|wrong-fixture|GNOME Keyring password} { exit 1 }
    eof { exit [expr {[lindex [wait] 3] != $code}] }
    timeout { exit 1 }
}
TCL
    if [[ $mode != normal ]]; then
        test "$(locked)" = 'b true'
        test ! -f "$HOME/.gitconfig"
    fi
done
test "$(locked)" = 'b false'
test "$(git config --file "$HOME/.gitconfig" user.email)" = 123+fixture@users.noreply.github.com
# Repeat with the already unlocked collection and the same limited scopes.
bun --preload "$HOME/test.js" src/cli.js --verbose
bun --preload "$HOME/test.js" src/cli.js --verify
test "$(gh auth token --hostname github.com)" = fixture-value
rm "$HOME/limited"
bun --preload "$HOME/test.js" src/cli.js --repair
test "$(git config --file "$HOME/.gitconfig" user.email)" = fixture@example.test
# A separate process on the original bus, with no inherited token or wrapper.
bun -e 'import { execFileSync } from "node:child_process"; execFileSync("gh", ["auth", "status"], { stdio: "inherit", timeout: 5000 })'
FIXTURE
