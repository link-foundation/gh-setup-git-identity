#!/bin/sh
# Reproduces "could not write config file ~/.gitconfig: Device or resource busy"
# when ~/.gitconfig is bind-mounted as a single file (as hive-mind does for task containers).
# Requires Docker. Uses a throwaway host file; nothing outside the temp directory is touched.
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
printf '[user]\n\tname = previous-account\n\temail = previous@example.test\n' > "$work/gitconfig"
docker run --rm -v "$work/gitconfig:/root/.gitconfig" alpine/git:latest \
  config --global user.name new-account || echo "exit code: $?"
echo '--- workaround: mount a directory and point GIT_CONFIG_GLOBAL at a file inside it'
mkdir "$work/git" && cp "$work/gitconfig" "$work/git/config"
docker run --rm -v "$work/git:/root/.config/git" -e GIT_CONFIG_GLOBAL=/root/.config/git/config \
  alpine/git:latest config --global user.name new-account && echo "exit code: 0"
cat "$work/git/config"
