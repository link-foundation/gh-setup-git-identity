#!/bin/sh
# Issue #37 reproduction: GIT_CONFIG_GLOBAL redirects `git config --global`, so a
# stale ~/.gitconfig keeps the previous account's identity while the CLI (and
# `--verify`) report the new one.
#
# Usage: sh experiments/issue-37-git-config-global-shadowing.sh [cli-path]
# Runs fully isolated: temporary HOME, fake `gh`, no system git config.
set -eu
repo_dir=$(cd "$(dirname "$0")/.." && pwd)
cli=${1:-"$repo_dir/src/cli.js"}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/home/.config/git" "$work/bin"

cat > "$work/bin/gh" <<'GH'
#!/bin/sh
case "$1:$2" in
  auth:status) exit 0 ;;
  auth:setup-git) git config --global --replace-all credential.https://github.com.helper '' &&
    git config --global --add credential.https://github.com.helper '!/usr/bin/gh auth git-credential' ;;
  api:user) echo konard ;;
  api:user/emails) echo konard@example.test ;;
  *) echo "unexpected: gh $*" >&2; exit 2 ;;
esac
GH
chmod +x "$work/bin/gh"

printf '[user]\n\tname = msidoai\n\temail = 219087574+msidoai@users.noreply.github.com\n' > "$work/home/.gitconfig"

run() {
  env -i PATH="$work/bin:$PATH" HOME="$work/home" GIT_CONFIG_NOSYSTEM=1 \
    GIT_CONFIG_GLOBAL="$work/home/.config/git/config" "$@"
}
show() { sed "s#$work#<tmp>#g"; }

echo '$ env | grep GIT_CONFIG_GLOBAL'
echo "GIT_CONFIG_GLOBAL=$work/home/.config/git/config" | show
echo '$ gh-setup-git-identity --verify   # before: ~/.gitconfig still has the previous account'
status=0; run "${BUN:-bun}" "$cli" --verify > "$work/out" 2>&1 || status=$?
show < "$work/out"; echo "exit code: $status"
echo '$ gh-setup-git-identity'
run "${BUN:-bun}" "$cli" 2>&1 | show || true
echo '$ cat ~/.gitconfig'
cat "$work/home/.gitconfig"
echo "\$ cat \$GIT_CONFIG_GLOBAL"
cat "$work/home/.config/git/config"
echo '$ git config --global --show-origin --get user.name'
run git config --global --show-origin --get user.name | show
echo '$ env -u GIT_CONFIG_GLOBAL git config --global --show-origin --get user.name   # e.g. a shell or service without the variable'
env -i PATH="$work/bin:$PATH" HOME="$work/home" GIT_CONFIG_NOSYSTEM=1 git config --global --show-origin --get user.name | show
echo '$ gh-setup-git-identity --verify'
status=0; run "${BUN:-bun}" "$cli" --verify > "$work/out" 2>&1 || status=$?
show < "$work/out"; echo "exit code: $status"
