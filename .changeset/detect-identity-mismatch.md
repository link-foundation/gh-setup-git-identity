---
'gh-setup-git-identity': minor
---

Detect and repair git identities that differ from the GitHub account in every global config file, including `~/.gitconfig` while `GIT_CONFIG_GLOBAL` points elsewhere. `--verify` now compares the identity with the GitHub account and exits with code 1 on mismatch. Add `--refresh` as an alias for `--repair` and `--reset` to return to clean defaults. Rewrite single-file bind-mounted config files in place when git cannot replace them.
