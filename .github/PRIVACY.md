# Before sharing a change

This repository is public. Use a feature branch and open a pull request into main.
Keep controller profiles, monitoring settings, real examples, and private documentation
outside the checkout. Review file names, diffs, author details, branch names and commit
messages before pushing. Check the PR text and screenshots separately.

From the repository root, install the pinned scanner and check the index.

```sh
python3 -I factory-kit/skills/setup-factory/betterleaks.py --install
python3 -I .github/check-privacy.py staged
```

For local enforcement, install trusted copies of the checker and the pinned scanner
helper together outside the working tree. Keep a private file of case-insensitive
regular expressions there, one per line, for customer names, internal IDs and paths.
Call the checker with `staged --patterns PATH` from pre-commit and `push --patterns PATH`
from pre-push, preserving the hook's standard input. The push check uses
`refs/remotes/origin/main` as the public baseline. Reinstall trusted copies after
reviewing any changes to the checks. Each clone needs its own hooks.

CI and the publish workflow check the checked-out commit. By that stage a pushed
branch is already public. Local hooks can be bypassed and automated scans cannot
recognise every private detail. Review any blocked file locally. The test exceptions
cover only specific synthetic lines in specific files.

## Protected validation and release

PR checks use no Swamp credentials. Restrict the validation and publish
environments to reviewed main commits. Provide a separate least-privilege
`SWAMP_VALIDATION_API_KEY` in both environments for authenticated package
checks and pulling public dependencies. Swamp requires authentication even for local commands. A temporary Swamp launcher uses a private key file outside the stage. No child receives the key value through the environment. The CLI fixture excludes that launcher. The validator removes the file on exit. Use clean disposable runners without saved logins. This limits inheritance and does not isolate untrusted code running under the same account. Keep the publishing `SWAMP_API_KEY`
in publish only. Require environment approval before uploading. Never configure
either as a repository secret available to PR jobs. A missing credential blocks
validation. The main CI package matrix must pass on macOS and Linux. New manifest
versions on that commit are then offered for upload to rc. After approval, the upload job
repeats the package checks on that same commit before uploading. The upload job requires successful push CI for its main SHA. Use a manual dry run to rehearse a release. Compare the printed archive hash with the installed registry artifact before promoting any release. The upload job
checks its own stage and passes the same manifest to Swamp. Registry processing
and final public repository points still require independent confirmation.
