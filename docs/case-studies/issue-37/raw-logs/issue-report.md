```
box@6539b9e4afc6:~$ gh-setup-git-identity 

Fetching GitHub user information...
  GitHub user: konard
  GitHub email: drakonard@gmail.com

Configuring git (global)...
  Git identity configured successfully!
Git credential helper configured for GitHub CLI

  Git configured:
    user.name:  konard
    user.email: drakonard@gmail.com
  Scope: global (--global)

Git identity setup complete!

You can verify your configuration with:
  gh auth status
  git config --global user.name
  git config --global user.email
box@6539b9e4afc6:~$ cat /home/box/.gitconfig
[credential "https://github.com"]
	helper = 
	helper = !/usr/bin/gh auth git-credential
[credential "https://gist.github.com"]
	helper = 
	helper = !/usr/bin/gh auth git-credential
[user]
	name = msidoai
	email = 219087574+msidoai@users.noreply.github.com
box@6539b9e4afc6:~$ 
```

We don't actually detect that configuration does not match the gh tool account, so that is clearly the bug.

Here we must reconfigure if mismatch detected (with no error or warning, just info).

```
box@6539b9e4afc6:~$ gh-setup-git-identity --repair

Fetching GitHub user information...
  GitHub user: konard
  GitHub email: drakonard@gmail.com

Configuring git (global)...
  Git identity configured successfully!
Git credential helper configured for GitHub CLI

  Git configured:
    user.name:  konard
    user.email: drakonard@gmail.com
  Scope: global (--global)

Git identity setup complete!

You can verify your configuration with:
  gh auth status
  git config --global user.name
  git config --global user.email
box@6539b9e4afc6:~$ cat /home/box/.gitconfig 
[credential "https://github.com"]
	helper = 
	helper = !/usr/bin/gh auth git-credential
[credential "https://gist.github.com"]
	helper = 
	helper = !/usr/bin/gh auth git-credential
[user]
	name = msidoai
	email = 219087574+msidoai@users.noreply.github.com
box@6539b9e4afc6:~$ 
```

Repair also didn't work.

```
box@6539b9e4afc6:~$ gh-setup-git-identity --verify
Verifying git identity configuration...

1. GitHub CLI authentication status:
   $ gh auth status

github.com
  ✓ Logged in to github.com account konard (/home/box/.config/gh/hosts.yml)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'user', 'workflow'

  ✓ Logged in to github.com account msidoai (/home/box/.config/gh/hosts.yml)
  - Active account: false
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo', 'workflow'

2. Git user.name (global):
   $ git config --global user.name
   konard

3. Git user.email (global):
   $ git config --global user.email
   drakonard@gmail.com

Verification complete!
box@6539b9e4afc6:~$ cat /home/box/.gitconfig 
[credential "https://github.com"]
	helper = 
	helper = !/usr/bin/gh auth git-credential
[credential "https://gist.github.com"]
	helper = 
	helper = !/usr/bin/gh auth git-credential
[user]
	name = msidoai
	email = 219087574+msidoai@users.noreply.github.com
box@6539b9e4afc6:~$ 
```

Verification also does not see that.

We also have no option to reset configuration to clean defaults (no auth), and we also should have --refresh alias similar to --repair.

```
box@6539b9e4afc6:~$ gh-setup-git-identity --version
0.8.2
```

We need to download all logs and data related about the issue to this repository, make sure we compile that data to `./docs/case-studies/issue-{id}` folder, and use it to do deep case study analysis (also make sure to search online for additional facts and data), in which we will reconstruct timeline/sequence of events, list of each and all requirements from the issue, find root causes of the each problem, and propose possible solutions and solution plans for each requirement (we should also check known existing components/libraries, that solve similar problem or can help in solutions).

If there is not enough data to find actual root cause, add debug output and verbose mode if not present, that will allow us to find root cause on next iteration.

If issue related to any other repository/project, where we can report issues on GitHub, please do so. Each issue must contain reproducible examples, workarounds and suggestions for fix the issue in code. Also double check to fully apply requirements to entire codebase, so if we have issue in multiple places, it should be fixed in all them.

Please plan and execute everything in this single pull request, you have unlimited time and context, as context auto-compacts and you can continue indefinitely, until it is each and every requirement fully addressed, and everything is totally done.
