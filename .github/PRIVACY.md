# Before sharing a change

This repository is public. Use a feature branch and open a pull request into main.
Keep controller profiles, controller integrations, monitoring settings, real examples and
private documentation outside the checkout. Review file names, diffs, author details, branch
names and commit messages before pushing. Check the pull request text and screenshots separately.

From the repository root, install the pinned scanner and check the index.

```sh
python3 -I factory-kit/skills/setup-factory/betterleaks.py --install
python3 -I .github/check-privacy.py staged
python3 -I .github/check-files.py source
```

## What the checks look for

| Check | Finds | Cannot find |
| --- | --- | --- |
| `check-files.py` | Any tracked, staged or packaged file that nobody has reviewed, and any change to the dependencies a package bundles | Private wording inside a file that is already listed |
| `check-privacy.py` | Private and controller files, home paths, private addresses, internal host names, personal email addresses, computer names in author details, links, binaries and credentials | A name it was not given. Without private patterns the result says that names were not checked |
| Private patterns | Names listed in a private file, in content, file names, branch names, commit messages and author details | A name nobody listed, or a private idea described in ordinary words |

Neither replaces reading the diff.

## Test data and examples

Invent them. No tool can tell that a fixture is a real ticket, plan, model or code sample with the names
changed. For each new or changed fixture and example, ask where it came from. If the answer is real work,
choose another subject and another structure. Changing names, shortening it or splitting a string is not enough.

## Adding a file

Each extension has a reviewed list in `.github/release-files`. `source` lines are tracked files,
`stage` lines are files prepared for packaging, `archive` lines are files in the built package and
`dependency` lines are the libraries it bundles. `repository.txt` covers everything outside the extensions.

A new file fails the check and its line is printed. Read the file as a stranger would, then add the
line in the same pull request. No tool updates these lists. A new extension needs its own list, and
an output line in the `build` job of `publish.yml`.

## Local hooks

Install trusted copies of the checker and the pinned scanner helper together outside the working tree.
Keep a private pattern file there, readable only by you. It holds one case-insensitive regular
expression per line, for customer names, product names, internal IDs and paths.

- Lines starting with `# ` are comments.
- One line must be `privacy-canary-[0-9]{8}`. The checker refuses a file without it, so a truncated copy is noticed.
- `identity Name <address>` lines list who may author or commit on this computer. CI accepts other
  authors, because main holds merged contributions, and checks their details for private names.

| Hook | Command |
| --- | --- |
| pre-commit and pre-merge-commit | `check-privacy.py staged --require-patterns --patterns PATH` |
| commit-msg | `check-privacy.py message "$1" --require-patterns --patterns PATH` |
| pre-push | `check-privacy.py push --require-patterns --patterns PATH`, keeping the hook's standard input |

The push check reads every outgoing commit, so removing something in a later commit does not hide it.
It uses `refs/remotes/origin/main` as the public baseline. Reinstall trusted copies after reviewing
any change to the checks. Worktrees share the hooks of their clone. Each new clone needs its own.

Hooks do not run for `--no-verify`, for a clone that sets `core.hooksPath`, for edits and merges made
on GitHub, or for text typed into a pull request. Factory Kit turns hooks off for the pushes it makes itself.

## Pull requests

CI reads every new commit, the branch name and the pull request text. It uses no Swamp credentials and
no private patterns, so forks work and a pass there does not cover private names. By that stage a
pushed branch is already public. If something private was pushed, tell the maintainer rather than
only adding a commit that removes it. The test exceptions cover only specific synthetic values in specific files.

## Protected validation and release

Restrict the `validation` and `publish` environments to main.

| Secret | Environment | Use |
| --- | --- | --- |
| `SWAMP_VALIDATION_API_KEY` | validation and publish | A separate least-privilege key. Swamp needs a login even for local commands |
| `SWAMP_API_KEY` | publish only | Upload and promotion |
| `PRIVACY_PATTERNS` | publish only | The full text of the private pattern file. Publishing stops without it |

Never configure any of them as a repository secret, where pull request jobs could reach them. Logs of a
public repository are public, so with these patterns a match says only that a private reference was found. No file is named. Run the
check locally to see where.

A release moves through these steps, and each one stops the rest.

1. CI passes on main, including the package checks on macOS and Linux.
2. The publish workflow checks the same commit again, builds each new version, compares it with its
   reviewed list and tests it. This job never holds the publishing key.
3. The checked package waits for approval in the `publish` environment. Its SHA-256 is in the run summary.
4. After approval, the workflow refuses a commit that is no longer the newest on main. It then checks the
   source and the same package again, this time with the private patterns.
5. It uploads that package. Swamp would silently build another one if anything differed, so a dry run
   must first leave the checked package in place. The registry's checksum is compared afterwards.

A newer commit on main replaces a run that is still waiting. Only this workflow should upload. A push
from a signed-in computer skips every step above.

To promote a version to stable, run the workflow by hand. It downloads the published package and checks
those exact bytes before promoting them. A new version cannot go straight to stable.

The package checks pass the validation key to Swamp through a temporary launcher and a private key file outside
the stage. No child receives the key value through the environment. The CLI fixture excludes that launcher.
The validator removes the file on exit. Use clean disposable runners without saved logins. This limits
inheritance and does not isolate untrusted code running under the same account.
