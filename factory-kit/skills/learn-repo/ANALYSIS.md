# Static analysis for an existing repository

Start in the factory checkout. Use Python 3.10 or later.

```sh
python3 -B skills/learn-repo/discover.py /path/to/checkout
python3 -B skills/learn-repo/discover.py /path/to/checkout --proposal
```

Discovery reads manifests, package script names, configuration and CI files
without executing project code. It skips symlinks and common generated,
vendored and dependency trees. It recognises Go, Swift, Node, Vue, React,
Python, Rust, Gradle and .NET projects. CI references and installed dependencies
are leads. Verify which steps actually run and whether they block a pull request.
Review unrecognised frameworks, custom build entry points and nested roots.
Check that tests and release verification scripts are wired even when a build passes.

## Enrol a target

1. Compare the draft against existing gates and the local registry. Keep each
   check in one place. Add repository-specific dependency rules where the
   architecture is clear. Use only reviewed commands for unsupported tools.
2. When setup is authorised, save the reviewed profile under
   `skills/analysis/<name>.json` in the factory. Do not overwrite local rules
   when repeating discovery. An empty proposal needs no enrolment.
3. Provision the selected tools in the factory. For Go and Vue, run
   `python3 -B skills/learn-repo/install-analysis.py go web` with the required
   subset of arguments. It uses Go's module installer and locked npm packages
   under `.swamp/static-tools`. Swift needs SwiftLint and Xcode's swift-format.
   Restore the target's locked dependencies and build required embedded assets
   in an isolated checkout before the baseline.
4. Run the baseline below. Inspect diagnostics and timing, particularly checks
   marked unavailable. Preserve existing mandatory CI and explicit repetitions.
5. Add `"staticAnalysis": "<name>"` to the matching target in the trusted
   `skills/verification-registry.json`. Match the checkout basename via
   `repositories`. Pass the target's sourcePath and absolute kitSkillsDir to delivery.
   The runner adds a reserved `factory-static` lint gate. Never supply it manually.
6. Run a passing and failing example before promoting a rule. Remove the
   registry key to disable this optional gate while keeping existing CI intact.

```sh
factory="$PWD"
cd /path/to/clean/checkout
python3 -B "$factory/skills/learn-repo/analysis.py" \
  "$factory/skills/analysis/example.json" --out "$factory/.swamp/static-analysis"
```

This example covers a repository with a Go service and a Vue application.

```json
{
  "version": 1,
  "scopes": [
    {
      "root": "services/loans",
      "domain": "core",
      "shared": ["core/money", "core/clock"],
      "checks": {"domain": "block", "golangci": "advise"},
      "rules": {"golangci/errcheck": "block"}
    },
    {
      "root": "apps/catalogue",
      "source": "app",
      "checks": {"eslint": "advise", "indexed-access": "advise"},
      "rules": {"eslint/no-console": "observe"}
    }
  ]
}
```

## How checks run

| Mode | Effect |
| --- | --- |
| observe | Record counts and duration only |
| advise | Include a bounded sample of findings in the gate receipt |
| block | Fail for new violations or unavailable required tooling |

Pre-review checks run on changed files at the clean HEAD. Line diagnostics
are limited to added and edited lines against the merge base. File formatters
count whole changed files. Rename destinations count as new files. The
baseline is a full inventory, never a waiver for future checks. Final
verification rechecks the new HEAD and adds Go package analysis and Vue
indexed access checks. These tools analyse the project and filter diagnostics
to affected lines. Preserve full-scope type checks and CI separately.

The optional Go domain check uses the Go parser to flag imports into other
internal packages from domain code. Configure the shared packages explicitly.
Vue lint checks source files, store-to-UI imports, accessibility and promise
handling. On isolated delivery worktrees only, `prepare` set to `npm` or
`pnpm` allows a missing dependency tree to be installed with the lockfile
and lifecycle scripts disabled. `prepareFinal` also prepares an untouched
frontend needed for mandatory final checks. Neither setting runs at discovery.
Use project CI for specialised installation requirements.

Swift supports `swiftlint`, `swift-format` and the optional `swift-policy`
heuristics for sleeps in tests, concurrency bypasses and shared API access.
A profile with `swift-policy` must also state `sharedApi`, beside `version`. This
example reports each use of `Network.shared` in a file whose name starts with
`Screen`, as `shared-api`.

```json
"sharedApi": [{"filePrefix": "Screen", "access": "Network.shared"}]
```

| `sharedApi` | Effect |
| --- | --- |
| A list | Report each listed access in files with that name prefix |
| `[]` | Turn this rule off on purpose. The other two rules still run |
| Missing | Stop in every mode with a message that names the key and both options |

Keep the heuristics advisory. Run compiler diagnostics in the existing native build.
Keep longer dependency and unused-code reviews on the project's maintenance
schedule. Discovery never uploads a dependency list.

## Read the results

The shared dashboard reads aggregate records from `.swamp/static-analysis`.
It separates baselines from delivery, retains distinct pre-review revisions
and counts observed stops. No council savings are assumed. For reviewed
findings an optional local `reviews.json` maps unique review IDs to
`confirmed` or `false-positive`. Unreviewed warnings have no inferred verdict.
