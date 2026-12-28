# From a checkout to a first pull request

Start with a trusted Swamp controller beside a Git checkout of the application.
The controller holds the policy and credentials. The factory creates a separate
Git worktree for the ticket. Use a GitHub repository you can read and push to
for the full walkthrough. Discovery and planning work offline once the tools
and dependencies are available.

## 1. Find the kit

In a controller with the registry extension installed, set these paths.
Replace `.agents` with the directory for your enrolled tool if needed.

```sh
kit=.swamp/pulled-extensions/@rogueco/factory-kit/files
skills=.agents/skills
```

For a source installation use `kit=.` and `skills=skills` instead. Run all
commands from the controller root. Swamp's default [local datastore](storage.md)
needs no extra setup.

### Windows controllers

Install Git for Windows, Python 3.10 or later and the native `.exe` release of each
agent CLI you use. The kit finds Git's `sh.exe` and the real Python itself. It ignores
the Microsoft Store placeholder for `python3`. It never starts `.cmd` or `.bat`
launchers, or programs found in the checkout. Keep folders inside a checkout off your
`PATH`.

In PowerShell, use `python` for `python3` in this guide. Where a command allows
`python3`, allow `python3,python,py`. Quote every option that contains a comma. If only `py` works on your
machine, also allow the path that `py -c "import sys; print(sys.executable)"` prints:

```powershell
$env:PATH = "$HOME\.swamp\deno;$env:PATH"
$kit = ".swamp/pulled-extensions/@rogueco/factory-kit/files"
$skills = ".agents/skills"
python -I "$skills/setup-factory/betterleaks.py" --install
deno run --allow-read "--allow-run=python3,python,py" "$kit/scripts/setup.ts" ../my-app
```

- From source, use the `setup:windows`, `doctor:windows` and `coordinate:windows` tasks.
- Checks run in Git's `sh`. Write paths with `/` and MSBuild switches as `-t:Build`,
  because `sh` rewrites arguments that start with `/`. Call `python3` directly in a
  check. Behind another program, such as `env` or `timeout`, name `python` instead.
- Name a batch file with its folder, as in `cmd //c '.\build.cmd'`. A bare `build.cmd`
  is not found, because checks never search the checkout for programs.
- A timeout or cancellation ends the whole command at once. Checks get no time to
  clean up, so have them recover from an earlier interrupted run.
- Private file modes do not exist on Windows. Keep the controller in a folder that
  only your account can read.
- [Recovery](development.md#recover-a-local-reservation) reads processes with
  `tasklist`. Allow that in place of `/bin/ps`.
- The `factory` command, source sync, Factory Improvement and iOS runners need
  macOS or Linux. Static analysis profiles are only tested there.

## 2. Inspect the application and choose checks

```sh
deno run --allow-read --allow-run=python3 "$kit/scripts/setup.ts" ../my-app
deno run --allow-read "$kit/scripts/setup.ts" --examples
```

The examples command prints a valid six-target profile. Copy the relevant target
and adapt its path and commands. Review the detected projects, CI files, unwired scripts, analysis suggestions
and scanner status. Discovery never runs the application's package scripts.
Review commands yourself before accepting them as trusted gates. Use the
project's CI package manager, environment and mandatory checks.

| Stack | Starting point | What to confirm |
|---|---|---|
| Go | `go vet ./...` and `go test -json -count=1 ./...` | Module root and any required race checks |
| .NET | `dotnet build` and `dotnet test` | SDK and a single test summary per gate. For multiple projects use a named gate per test project |
| TypeScript | `npm run typecheck` and `npm run test:ci` | Existing scripts, a clean dependency install, watch mode off and Jest or Vitest totals |
| Python | `python3 -m pytest -q` | Activate the project's environment first. Keep configured lint and typing checks |
| iOS | `xcodebuild test -scheme App -destination 'platform=iOS Simulator,name=iPhone 16'` | Substitute an installed destination and real scheme on a Mac, or use your controller's simulator runner |
| Android | `./gradlew :app:testDebugUnitTest --rerun-tasks --console=plain` | Substitute the module and variant. Ensure the runner reports actual executed test counts |

A successful build alone cannot satisfy a test gate. For Gradle without a
summary, use the project's trusted wrapper to read fresh results and print
one JUnit XML document to stdout, or one `FACTORY_TESTS` JSON line as
described in [verification](verification.md). Preserve the suite exit code.
Separate required device, snapshot and UI checks from fast unit tests.
Keep them wherever the project requires them.

## 3. Create the controller profile

```sh
deno run --allow-read --allow-run=python3,git --allow-write=factory-kit.yaml "$kit/scripts/setup.ts" ../my-app --guided
```

Choose a target name (this guide uses `app`), base branch, remote, driver
and gates. Accept Guided for a first run so you review the design. The
wizard prints the proposed YAML. Only typing `yes` at the save prompt creates
`factory-kit.yaml`. It cannot overwrite an existing profile. For an existing
factory compare the inventory and edit the intended target only.

For multiple roots the wizard leaves the test command blank. Supply the
repository's approved top-level runner, or add separate named gates for all
required suites. Commands run from the Git root. Check that the generated
profile covers the CI inventory before proceeding. Full Delivery publication
is disabled. No new check is activated by the inventory alone.

## 4. Check the first ticket without starting agents

Copy the [sample ticket](first-ticket.yaml) to a new file in the controller.
Adapt the README task to a real, reproducible example in the application.
Give it a unique lowercase work item and keep the acceptance criteria grouped.
For a visual change, list the exact [screenshot paths](verification.md#review-evidence-and-screenshots)
in the ticket before launch. Check the resolved list in the plan.

```sh
cp -n "$kit/docs/first-ticket.yaml" ticket.yaml
deno run --allow-read "$kit/scripts/factory.ts" plan app ticket.yaml
```

Stop here for a local plan. Replace the example work item and review the scope before proceeding.

### Delivery prerequisites only

The following check requires the delivery tools and scanner.

```sh
python3 -I "$skills/setup-factory/betterleaks.py"
deno run --allow-read --allow-env=PATH,SWAMP_SERVE_URL,SWAMP_SERVER_URL --allow-run=git,python3,swamp "$kit/scripts/setup.ts" doctor app ticket.yaml
```

For a missing scanner use the [pinned installer](verification.md).
Doctor checks the ticket, resolved profile, executable availability, Git
checkout, scanner and workflow. Resolve any problems and review the manual
items. Check agent logins, GitHub access and vault bindings separately.
Doctor does not authenticate, execute project gates or call model providers.
A diff can add further review or formal verification requirements.
Inspect the planned paths, lane, mandatory commands and budget.

## 5. Start the paid run and review the design

If you already launched this ticket, skip to [review a waiting design](#review-a-waiting-design). Launch once only.

Once authorised, run the following on the same local controller you used
for planning. Model calls can use quota or incur charges.

```sh
deno run --allow-read --allow-write --allow-run=swamp,git "$kit/scripts/factory.ts" deliver app ticket.yaml --confirm-spend
```

### Review a waiting design

From the same controller set `kit=.swamp/pulled-extensions/@rogueco/factory-kit/files` or `kit=.` for a source installation. Find the ticket's `runId` in the active reservations. Use the workflow run ID, distinct from the reservation and wait IDs.

```sh
coordinate() {
  deno run --allow-read --allow-write --allow-run=swamp,git "$kit/scripts/coordination.ts" "$@"
}
coordinate status
```

Set `RUN_ID` from that output. Then inspect the exact recorded note.

```sh
coordinate review "$RUN_ID"
```

Read the file at `path` in full and check the owner decisions. For `awaiting-owner`, set `WAIT_ID` from `waitId` and `REVIEWED_DIGEST` from `digest`. Only with explicit approval of those exact contents, run the following once. Use `revise` or `reject` and an appropriate note for a different decision.

```sh
coordinate decide "$RUN_ID" "$WAIT_ID" "$REVIEWED_DIGEST" approve "Reviewed the design"
```

The decision also resumes the run. A changed design needs fresh approval. If review instead reports `decision-received`, do not send another decision. After confirming the prior launcher stopped and continuation is authorised, use `coordinate resume "$RUN_ID"`. If the launcher stopped with a stale reservation, [inspect recovery](development.md#recover-a-local-reservation) first.

## 6. Publish the verified commit

Inspect the reviews, per-gate receipts, actual test counts, verified SHA
and draft PR. If authorised, use the receipt's exact `publicationCommand`
from the ticket worktree after rechecking the fetch and push URLs. If the command is missing, resolve any remote mismatch and repeat verification first. Then open the same-repository PR with the draft.
Keep its branch at the verified SHA. Obtain the **new** publication wait ID
with `swamp workflow waits --json`. If the run is waiting for publication,
set `PUBLICATION_WAIT_ID` and continue.

```sh
swamp workflow signal "$PUBLICATION_WAIT_ID" --payload '{"published":true}'
swamp workflow resume @rogueco/factory-deliver --run "$RUN_ID"
```

Expect `pr-ready` only after the factory reads the open PR and confirms its
head. For a mismatch follow [manual publication recovery](../README.md#manual-publication-in-guided-and-delegated).
Merge and deployment remain separate owner decisions.
