# Verification guide

## Design coverage

The controller supplies any structured acceptance criteria missing from the
brief to design, build and review prompts. The generated note gets one
read-only correction if it omits a group or has malformed decision JSON.
Missing groups alone produce an addendum to the original note. Combined
errors share the same retry. Supplied designs go straight to validation.
The save step rechecks the resulting note before computing the approval
digest. An unresolved gap blocks implementation. The group check verifies
the presence of names. Reviewers assess whether the plan meets each requirement.

## What the owner approves

In every mode, `save-design-note` saves a read-only
`<workItem>-design-note-<digest>.md`. The digest covers the work item, delivery
UUID, lane, owner decisions and exact Markdown, including line endings. Guided and escalated Delegated designs require the owner to review those values together. Full Delivery parks a design that needs owner approval. The build receives the validated text directly.
Adding implementation notes to that file invalidates it. Keep them in a
separate work log. A different run needs its own approval even for identical
text. See [sending the decision](development.md#source-checkout-helpers).

## Decisions during a build

The implementation, test and three repair steps all require one plain final
line, either `Escalation: none` or `Escalation: required`. Only the first lets
delivery continue. For a material decision the writer leaves the change
unimplemented, finishes independent work and explains the recommendation.
Review it and approve an updated design before restarting. Missing, duplicated
or contradictory declarations also stop the run. A positive legacy
`FACTORY_ESCALATION_REQUIRED` marker still blocks progress.

## Which commit was reviewed

The council receives the exact saved design, decision categories, reasons and
owner decisions. Each seat must flag misclassification or deviation from scope.
The design digest travels with each seat receipt and is checked at finalization.
The council uses a detached local clone under `.swamp/factory-reviews`.
Each round resolves both Git revisions once. A moved worktree, a dirty
checkout or a changed comparison base invalidates the evidence. The controller
removes the clone at verdict collection. After an interrupted review, check
that the run is inactive before removing the specific abandoned clone.

The delivery receipt lists the architecture seat and any required security,
engineering and outcome seats with their run, snapshot, base, commit and
approval. An unchanged verified commit can reuse that round. After repairs
the full enabled council reads the earlier findings on a new snapshot once
the final checks pass. Missing or stale approvals block publication.

Full Delivery can publish to the explicitly enabled GitHub target. For manual publication use the
literal SHA in the receipt's `publicationCommand`. A local branch can move
between checks and publication. The command still names the original object.
An independent GitHub read must confirm the actual open PR head. Factory Kit
cannot prevent a person from using a different push command outside the workflow.

## When a reviewer is unavailable

A required review is never skipped. If a reviewer is out of usage, signed out, not
installed, fails to answer or declines the review, the next one reviews the whole
change. For a ticket built by Opus the order is:

| Review | First | Then | Last |
|---|---|---|---|
| Design | Opus | Astra | Gemini |
| Security | Astra | Gemini | Opus, only on an ordinary change |
| Engineering and outcome | Gemini | Astra | Opus, only on an ordinary change |

With another driver, the model that builds comes last unless it is a review's first
choice. Companies missing from `availableProviders` never stand in. Each reviewer
starts a new session without the builder's context. A stand-in works from the
ticket, the approved design, the test results and the whole diff. The usual design
and security reviewers can also read the rest of the code and every earlier finding.
A stand-in for them gets the last findings from its own review.

- A change request always stands. Nobody else is asked to overrule it, even if
  the reviewer who made it stopped part-way.
- An unclear reply goes back to the same reviewer. It never brings in a stand-in.
- A reviewer that could not do the review ends with `Verdict: not reviewed`. The usual
  design or security reviewer is asked once more. If it declines again, the next one
  reviews the change. This never counts as an approval or as a change request, and
  anything the first reviewer did find stays in the findings.
- The model that built a change cannot stand in if the ticket is sensitive, touches
  the database, has an ordering risk or changes protected code.
- The PR lists each stand-in, who was unavailable and why. It says if the same model
  built the change.

If nobody is left, that review fails and names everyone it tried. Restore one of
them and resume the run. Only the missing reviews are asked for again.

```sh
swamp workflow resume @rogueco/factory-deliver --run <run-id> --json
```

Stand-ins use the `agy`, `codex` and `claude` commands on the controller's path.
The Claude one is tested with Claude Code 2.1.358. It uses your Claude sign-in and
gets no hooks, project instructions or API keys. API-key mode has no stand-ins.

Swamp's agent-runner sets no time limit. If the first design or security reviewer
hangs, stop its `claude` or `codex` process. The kit asks once more with a
ten-minute limit, then moves on. Do not cancel the run, because Swamp cannot
resume a cancelled one.

## Destructive SQL

Inspect `destructivePaths` and `commitSha` in the ticket's `pre-gates-` or
`gates-` receipt. A suspected destructive operation in the proposed design
already requires an owner decision. Full Delivery parks on either the design or the actual diff without a signal. In Guided and Delegated the actual diff has a separate wait at
`destructive-approval` or `final-destructive-approval` before reviewers start.
Review the named files and the exact commit, including any migration rollback.
Only an authorized owner or relay may signal the matching wait.

```sh
swamp workflow waits --json
swamp workflow signal <wait-id> --payload '{"decision":"approve","commitSha":"<full-sha>","note":"Reviewed the migration and rollback"}'
swamp workflow resume @rogueco/factory-deliver --run <run-id> --json
```

Only SQL that the ticket adds or changes needs approval. A statement already on the
target branch passes if the ticket changes nothing in the statement or in the function that
runs it. Outside a function, the lines beside it count, up to a blank line. Moving the
statement, copying it, uncommenting it or renaming its file counts as a change. The file
still gets a full review that the builder's model cannot do alone.

The check finds functions by indentation and does not follow calls between them. If a
ticket adds a new caller for an old delete, or changes a value that another function passes
to it, only the reviewers can catch that.

Use `reject` with a reason to block the change. The same head reuses its
receipt. A repair that retains destructive SQL needs new approval. The check covers
SQL including shell commands such as `psql --dbname=prod -c` and common migration helpers such as `drop_table`, `op.drop_column`,
`RemoveField`, `dropTableIfExists` and `dropIfExists`. A simple keyed delete
such as `DELETE FROM tasks WHERE id = $1` passes. Broader predicates still
need review. Detection is a text heuristic. Dynamic queries can escape it. Run tests and migrations
against isolated data, since build commands and checks can precede this wait.

## Faults added during a repair

A reviewer may ask for one more planted fault in a model the design already approved. The
repair commits its configuration and lists it in that model's `factory-model.json`. In
Guided and Delegated the run then waits at `model-list-approval`, and no check uses the new
entry before the answer. Full Delivery parks.

The ticket's `model-additions-` record names the commit, and the model, configuration and
invariant of each new fault. Approve or reject that exact commit with the same payload as
[destructive SQL](#destructive-sql), then resume the run. After approval, the later checks
run the longer list and the final reviewers see it. After a rejection the run stops before
the final checks.

Only new faults qualify. A new model, a removed fault, or a change to the module, paths or
configurations still needs an approved design. Faults added after the council repair do too.

## Automatic publication

Full Delivery requires all four seats. Other XS changes get at least medium
review coverage above five files or 150 changed lines. Small changes do so
above 20 files or 750 lines. Additions and deletions both count. Known
dependency lockfiles are excluded only from these size thresholds. The gate
receipt reports the full file and line counts and effective complexity. Size alone
does not require a formal model.

A review is bound to its commit and to the base it was compared with. It still
counts after the base moves forward, provided the newer base changes none of the
ticket's files. If it does change one, or its history was rewritten, repeat the
reviews and checks against the new base. An unchanged PR head alone cannot renew
the evidence. The pull request's own CI should test the merged result, because
separate files can still affect each other.
Run builders without publishing credentials and enforce branch protections.
Tool restrictions cannot isolate an agent with shell and filesystem access.

## Credential checks

All delivery lanes check the pinned Betterleaks executable before design.
Pre-review, repair and final verification scan outgoing history. Before sending review text, the controller scans prompts and patches including removals and context. On lines already in the base, only known credential formats and passwords in connection strings block. Rules that guess from a name such as `password` apply to prompts and added lines, so a change can remove a test password. They don't check removed lines, so a real password without a known format can reach a reviewer. Removing a key or token can still block external review. Revoke the credential, clean up affected history with the repository owner and replan from a clean base. Never submit the raw patch manually. PR rendering
checks drafts before writing. Full Delivery also checks PR text at publication.
The controller sends text over stdin in an empty directory with a clean
environment. The scanner uses built-in rules, redacted silent output, disabled
inline exceptions and no online credential validation or identity analysis.
`secretScan` records the stage, ticket, scanner, duration, result and commit
when available. A finding or incomplete scan stops the step.

The scanner can mistake a public checksum in Go's `go.sum` for a key. If such a
line causes a finding, the helper looks up that library and version in Go's
public checksum database, `sum.golang.org`. The line passes only if the database
holds exactly the same one, and the rest of the text is then scanned again. Only
the library's name and version are sent. There is no lookup, and the finding
stands, if Go isn't installed, if it uses another database or none, or if any
module is set as private (`GOPRIVATE` or `GONOSUMDB`). The finding also stands if
the database can't be reached or more than 20 lines are flagged.

To provision an offline controller, supply the official platform archive with
`python3 -I skills/setup-factory/betterleaks.py --install --archive /path/to/release.tar.gz`.
The helper prefers `~/.local/bin/betterleaks`, then checks PATH. Every scan
checks the executable against the pinned SHA-256 digest.

The controller runs Betterleaks locally. It checks added lines, new file paths and
messages in every outgoing commit, the rendered title and body, and existing
PR text. Removing a credential inherited from the base is allowed. Rotate
any exposed credential. Adding a key and deleting it in a later outgoing
commit still blocks publication.

Built-in patterns also check added lines and drafts in manual modes. They
allow exact environment references such as `${DB_PASSWORD}` and a
local PostgreSQL fixture. The exception applies only to the test account
on a loopback host as defined in the scanner. Nearby text remains in scope. Do not paste
credential findings into tickets. Remove the credential from all outgoing
commits and rerun verification. Scanner errors block automatic publication.
See the [publication recovery steps](../README.md#full-delivery).

## Delivery checks

Pass the selected target’s `stage5Gates` array as the `gates` input of `factory-deliver`. The workflow accepts trusted shell commands from the caller. It does not read a profile automatically. Keep the profile and scripts under review and pass secrets through the runner environment. Commands appear in receipts.

```yaml
gates:
  - id: format
    kind: fmt
    command: ./ci/check-changed-format.sh
  - id: vet
    kind: lint
    command: go vet ./...
  - id: suite
    kind: test
    command: go test ./... -count=1 -shuffle=on -json
```

The example assumes a project-supplied formatting script. Use check-only commands that exit non-zero on violations. The runner exports `FACTORY_BASE` (merge base) and `FACTORY_HEAD` (commit under test). Use those in repository scripts to limit formatting to changed files, exclude generated files and preserve full checks such as `go vet ./...`. A command that only lists violations needs a wrapper that fails when the list is nonempty.

- **Before council**, `run_verify_gates` scans added lines and changed paths across the branch and runs declared `fmt`, `lint`, `hygiene`, `typecheck` and `build` commands. A quick `test` gate with `preReview: true` also runs here. The full suite remains mandatory at final verification. A required failure gets one implementer repair and a recheck. A second failure blocks review. The factory never reformats or commits automatically. The implementer must commit repairs.
- **After review**, the runner repeats hygiene and all declared gates against the clean final commit. It records each command, exit status, elapsed time and available test count under `gates-<workItem>`. The early results use `pre-gates-<workItem>`. Changes to HEAD or a dirty working copy invalidate verification. The saved PR uses the machine result, and finalisation checks the commit again.
- **Required by default**, each gate has a unique ID, kind and command. Use `required: false` only for advisory checks. A required test gate must report a positive count and exit successfully. Each required test gate must pass. Missing or unknown evidence keeps the ticket out of `pr-ready`. Include every mandatory CI command. The runner cannot infer omitted project rules.
- **Formal work** requires a named `tla` gate when preflight or the built-in diff check identifies a risk. The project owns the TLC command and its configuration. Reviewers still check for risks that flags and paths cannot detect.

### Diagnose a failed check

Read the gate ID, command, exit code and summary. For a failed test, open the file
named by `diagnostics.artifact` in the controller’s `.swamp/factory-evidence` directory. Standalone checks use the worktree Git directory. It contains filtered identifiers and hints. Reproduce at the
recorded commit to see the actual log. Check the first error and the runner's
exit status even when the test output is long.

The runner uses the exit status and structured evidence to select final repairs.
For an infrastructure failure, restore the prerequisite and recheck. For an
unknown count, inspect the reporter and use a fresh measured result. A missing
formal mapping needs an approved plan. Keep independent work moving while a
required check is outstanding.

### Test evidence

Prefer `go test -json` (including named subtests) or Jest/Vitest JSON. The runner also recognises Rust, Deno, XCTest outer-suite, Swift Testing, Jest/Vitest, pytest, Gradle, RSpec and .NET summaries. A gate may emit a single JUnit, NUnit or xUnit XML document on stdout. Preserve the test process exit status. For other runners or ambiguous multi-suite output, have the project wrapper aggregate fresh results, exclude skipped tests and print one line in this format.

```text
FACTORY_TESTS {"passed":42,"failed":0}
```

The wrapper must preserve the real exit status and count actual results, including when running Gradle. Avoid truncating output or piping it through a command that hides failures. A plain `BUILD SUCCESSFUL` provides no test count.

Existing `verifyCommand` callers can pass one test command with recognisable evidence. Use either `verifyCommand` or `gates`. To migrate a target with a `checks` list, split its commands into named gates, preserve required coverage and confirm a deliberately failing check blocks readiness before enabling it on real tickets.

## Scope formal checks to affected behaviour

When starting `factory-deliver`, set `orderingRisk=true` if correctness depends on
which operation finishes first, including retries and delayed responses. This
requests a design note and TLA+ even for an `xs` change. Database and sensitive
changes retain their existing requirements. Size alone does not request TLC.

The [formal-model skill](../skills/formal-model/SKILL.md) guides the lead and
implementer through the planned changes and actual diff. Include unchanged code
that can break the same invariant. For example, changing a retry guard can
affect both the worker that retries and the consumer that records completion.
Preflight also checks the goal, acceptance criteria and risks for timing hazards.
Before review and at final verification the runner rechecks changed production lines
and registered paths. A plain read or layout change alone adds no ordering requirement.
These are conservative heuristics. Keep explicit risk flags for cases the text misses.

For new single-module models, include the `FORMAL_MODEL` line described in the
[formal skill](../skills/formal-model/SKILL.md) in the design note. The saved plan
supplies intact configurations and named negative checks to the gate runner.
The runner accepts data only. It never evaluates commands from the note.
Commit that JSON as `docs/formal/<id>/factory-model.json` so future deliveries
inherit it at the merge base. The file includes production paths, with a trailing
slash for a whole directory. The current diff cannot remove its own required checks.
Custom or multi-module models still need explicit trusted gates.

Keep local policy in `skills/verification-registry.json` at the controller root.
The impact command, delivery launcher and gates all use that path. The
`kitSkillsDir` setting locates installed helpers, which may be under an
enrolled tool directory. A minimal controller registry follows.

```json
{"targets":[{"repositories":["orders-api"],"ci":"go-race","models":[]}]}
```

Repository names match the final component of `sourcePath`. Each entry in `models`
uses the same JSON as the design note. The `go-race` profile matches the complete Go
race suite with two concurrent packages, atomic coverage outside the checkout
and JSON diagnostics. The `cargo` profile runs formatting, Clippy, Rust and documentation checks. List additional project scripts in the trusted `extraGates` array. Cargo installations must explicitly set this field, using an empty list only if no additional commands apply. The registry belongs in the factory checkout, outside the candidate worktree.

```json
{"targets":[{"repositories":["orders"],"ci":"cargo","extraGates":[{"id":"local-check","kind":"custom","command":"./tools/check.sh"}]}]}
```

Use `declared`, the default, to keep the caller's commands. Extra gates remain required as declared. Successful custom scripts
cannot substitute for measured test counts. Failures include safe test and package
names and diagnostic hints when available. Unknown failures stay unclassified.

### Formal mutation evidence

For each required `tla` gate, list the **affected critical invariants** in
`criticalInvariants`. Keep a versioned catalogue of deliberate faults under
`mutations`. The delivery lead selects the affected names from the actual change,
including indirect dependencies and repairs. The runner uses those names
literally. It cannot discover an omitted invariant. Reviewers compare the list
with the final diff. Select all critical names for full regression.

For example, add this gate alongside the normal test gate when changing the
pre-review check. Both fault definitions remain available. Only the first runs
for the scope shown.

```yaml
- id: lifecycle
  kind: tla
  command: bash formal/delivery-lifecycle/check.sh
  criticalInvariants: [MechanicalBeforeCouncil]
  mutations:
    - id: BypassFastChecks
      invariant: MechanicalBeforeCouncil
      command: bash formal/delivery-lifecycle/check.sh --mutation BypassFastChecks
    - id: RetryWithoutLimit
      invariant: AtMostOneMechanicalRepair
      command: bash formal/delivery-lifecycle/check.sh --mutation RetryWithoutLimit
```

Keep the
baseline command free of enabled mutations. After it succeeds, the final runner
executes every matching fault separately. Preserve the raw TLC safety exit code
(12) and the exact `Error: Invariant NAME is violated.` diagnostic. A wrapper
that translates catches to success belongs in a separate regression run.
Missing evidence, the wrong invariant or a surviving fault blocks readiness.
The PR shows one aggregate line. Gate receipts store the target, observed
violation, exit code and time per mutation separately from the test count.

Declare each model once. An approved or inherited model replaces its simple check and mutation wrappers. Keep distinct checks separate. Mark opaque scripts that launch TLC with `formal: true`. The factory charges formal gates, custom wrappers, mutations and retries against the same run allowance. Exploratory commands and helpers must use the supplied `budget.py` prefix in the same worktree. Independent shell commands outside the runner require the same wrapper.

For the kit itself, see the [lifecycle model and regression commands](development.md#kit-lifecycle-model).

## Shared TLC allowance and helper monitoring

`formalBudgetSeconds` defaults to 1,800 seconds per delivery, configurable from 1 to
86,400. A fresh orchestration issues an ID. The builder, its helpers and the final
`tla` gates share that ID in one worktree. Reserve time for the intact model and
mutation checks. Keep shorter project timeouts. A timeout stays incomplete. Earlier
checks and retries consume the same allowance. A fresh delivery gets a fresh ID.

Formal commands require Python 3 and `skills/formal-model/budget.py`.
Copy the whole skill directory when installing. Run foreground commands only.
The supervisor locks a ledger under the controller’s `.swamp/factory-evidence` directory (Git directory for standalone checks), exports
`FACTORY_FORMAL_REMAINING_MS` and stops its own command group at the deadline.
It rejects concurrent checks, changed limits and interrupted ledgers. Only wrapped
commands are measurable. Agents receive the wrapper in their prompts. Final declared
TLA+ gates always use it. Direct calls to `run_verify_gates` can pass `formalBudgetId`
and an absolute `formalBudgetScript` to share the same limit across invocations.
Unrelated checks continue when time runs out.

The local @rogueco/sdlc-telemetry dashboard can monitor helper activity while its
server is running. See the dashboard README for the two opt-in paths. Its operational
view shows explicit failures, gaps and formal receipts. It never restarts a helper,
changes permissions, reduces model bounds or schedules other jobs.

## Claude cache pilot

Leave `delivery.longHelperCacheTrial` empty for normal work. To test a particular
controller ticket, set it to a list such as `[app-42]` using the exact lowercase
work item, then preview with the usual launcher. Remove the entry after the trial.
Use Claude Code 2.1.248 or newer. The Swamp runner must pass additional directories
through to Claude. No global environment variables or user settings are changed.

Only the two Claude CLI build phases on the selected tickets load the optional
`factory-long-analysis` agent. It requests a one-hour cache through Claude's
experimental per-agent setting. Only use it for existing read-only investigations
that will resume in the same helper after five to sixty minutes. No extra calls,
delegation or delays are required. Claude can override the request, including
when using paid usage credits. Confirm actual one-hour writes in Cost & Efficiency.
All helpers on a selected ticket appear in the pilot cohort. The label alone
does not establish which helper ran or how it was priced.

The two build prompts place the same constraints, approved design, criteria and
owner decisions before the stage instructions. They remain independent sessions.
Compare matched tickets under similar conditions before expanding the trial.
Cache pricing is API equivalent. An apparent expiry is an estimate and cannot
establish a subscription charge or guarantee savings.

## Focused work and final evidence

Use focused checks for iteration. A trusted target can set `fullTest` to a mandatory
test command that runs once in final verification even when a focused test was supplied.
Use the same command in the profile and gates to avoid duplicate work. Preserve
explicit repeats and required CI. For a runner supporting the `--repeat` option,
set `fullTestRepeatFlag` to that flag to recognise the full command followed
by a count from 1 to 10. A repair that changes HEAD invalidates earlier results.

An optional installation `impactRules` entry names a path, exact before and after
function text, unaffected model IDs and dependency paths (trailing slash for
directories). Only a unique, exact replacement in an otherwise unchanged file
can remove that file's trigger for the named models. Other matched files, model
edits, explicit plans and mandatory gates still apply. Review rules alongside
the dependency graph whenever the behaviour changes.

## Repeated device checks

Add a `testMatrices` map to the matching target in the controller's
`skills/verification-registry.json`. The following example assumes a project
runner named `check`. Replace the commands with the trusted runner's exact
paths, device names and suite selectors. Select it with `testMatrix: dual` in
the ticket. Ordinary tickets keep the normal full suite.

```json
{
  "repositories": ["mobile"],
  "fullTest": "/opt/controller/check unit",
  "testMatrices": {
    "dual": {
      "probe": {"id":"keyboard", "command":"/opt/controller/check unit Hosted/KeyboardTests Hosted/AlertTests --device tablet"},
      "legs": [
        {"id":"tablet", "command":"/opt/controller/check unit --device tablet"},
        {"id":"phone", "command":"/opt/controller/check unit"}
      ],
      "repeat": 2
    }
  }
}
```

Run the short probe before council. Run it again when a repair changes the
commit. Put the historically failing device first. Final verification records
each leg separately and stops the remaining legs on failure. Each command
must emit one passing test count. An exact match for `fullTest` avoids an extra
run. An opaque shell loop cannot establish that equivalence. The project runner
must enforce device identity, case coverage, simulator isolation and skip rules.
Use a single build per identical revision and configuration when supported.
Never carry a green leg across commits. For an intermittent failure, reproduce
the reported test with its neighbouring tests and check teardown and permission
state before restarting the entire sequence.

## Controller evidence and review

Swamp gates keep proof, failure artifacts and formal accounting in
`.swamp/factory-evidence` under the controller. Finalisation checks the proof
digest against the recorded Swamp resource and reads the actual PR head.
Restrict controller writes to a trusted account. A shared user with unrestricted
filesystem access can still modify controller state. Gate commands execute
candidate code. Use an isolated worker for untrusted changes.

The risk receipt distinguishes `none`, `potential` and `required`. A sensitive
path or an isolated idempotency key variable is potential. A literal
`Idempotency-Key` header, a sign-out label, a CSS pointer and the phrase
“wait for update” alone do not require a model. To dismiss a false positive, an owner commits
`factory/formal-exceptions/<full-sha>.json` to the trusted controller with
`workItem`, `commitSha`, `owner` and a specific `reason`. Protect that repository
with owner review. The check trusts its committed contents. No ticket field or
exception overrides explicit requirements, matching registered models or
ordering evidence. Missing mandatory gate definitions and incomplete mutation
plans block paid council review.

Changes to build manifests, scripts, CI workflows and detected runner inputs
require an independent review before execution. Record it in
`factory/runner-approvals/<full-sha>.json` using the same fields plus the exact
`paths` approved. The file check covers common entry points.
Review indirect inputs when defining the trusted runner.

Ordinary gates default to 1,800 seconds per command. Set `timeoutSeconds`
on a gate or matrix leg. Formal commands share the aggregate allowance.
Factory-owned CLI reviewers have a ten-minute deadline per attempt. Review
prompts travel over stdin. Each council round retries only a successful call with
a malformed decision, once, on the same detached snapshot. A valid revision goes
to repair. A second malformed design or security verdict fails that review and
keeps the snapshot. The error names the step to resume from. The outcome reviewer gets the
ticket and owner decisions. On repair it sees its own earlier findings. Swamp's
separate agent-runner controls its own sessions. Text diffs include generated
sources, contracts, snapshots, SVGs and lockfiles.

## Review evidence and screenshots

All enabled reviewers receive the same factory-recorded results for their
detached commit and delivery run. Each entry names the gate, command, exit
code, test count and commit. Formal entries include the critical invariants,
mutation IDs, expected and observed violations and exit codes. A null count
means unknown or inapplicable. The reviewer sees no raw test logs. Keep
credentials in the environment. The kit withholds commands it flags as
containing credentials.

The first round sees the latest pre-review receipts, including any mechanical
recheck. Mark a quick suite `preReview: true` in the trusted gate configuration
when its results should be available then. Checks scheduled for final
verification appear as deferred. A missing receipt or a different run or
commit is identified explicitly and earns no credit. After a repair, reviewers
get the new commit’s final receipts. An unchanged commit still needs passing
final gates. The kit does not repeat the council just to show later results.

List screenshots in the ticket YAML or JSON brief before launching. Use
exact, case-sensitive paths from the repository root. A filename in prose,
a PR writer's link or an image that a builder adds cannot grant permission.
If a ticket was launched without its list, add the paths in an
[owner-approved restart](development.md#restarting-after-a-revised-design).

```yaml
screenshots:
  - web/screenshots/account-desktop.png
  - web/screenshots/account-mobile.png
```

Use synthetic data suitable for sharing with the configured reviewers.
The kit reads the Git blobs from the merge base and reviewed commit. A new
image has an after view, an edited image has both views and a removed image
has a before view. Renames require both names. Unchanged files are ignored.
The architecture and security seats get labelled image files in their
read-only snapshot. Engineering and outcome receive attachments. The PR
includes a checklist of the changed image paths for the owner. Updating an
existing PR replaces the marked Factory Kit verification section and preserves text outside it. Keep owner notes outside those markers. For older PRs without markers, the kit appends the new evidence. Check earlier prose for stale claims before merge.

Gemini API mode sends the bytes inline. The `agy` command takes text only, so
Codex does the whole engineering and outcome review of a ticket with screenshots.
Claude is next [in the usual order](#when-a-reviewer-is-unavailable). The PR lists
Gemini as unavailable because it cannot open screenshots.

The `agy` command reads about the first 192,000 bytes of its input, drops the rest
and still succeeds. The kit splits the change into smaller parts when the ticket and
earlier findings are long. If they leave too little room for the code, the PR lists
Gemini as unavailable because the input is too long, and the next reviewer does the
whole review.

The kit accepts decodable PNG, JPEG and WebP blobs, up to 12 MiB combined
across both versions per review. PNGs are limited to 40 million pixels.
Undeclared images, unsupported binaries, symlinks in place of screenshots,
invalid files and oversized images remain in `excludedFiles` and block
publication. An explicit revision from any reviewer still triggers the
normal repair round. Missing coverage alone does not request a code change.

## Cleanup after verification

Each budgeted formal command gets a private directory through `TMPDIR`,
`TEMP` and `TMP`. The supervisor removes it after the process group exits,
including timeouts and handled cancellation. Registered models use this
directory automatically. Project scripts should put TLC's `-metadir` inside
it and keep durable evidence elsewhere. A forced kill of the supervisor
itself or a power loss can still leave scratch. There is no general temp sweep.

For iOS, prefer an existing disposable runner that binds every test to the
device it creates and deletes it afterwards. For a check without such a runner,
use this pattern in a trusted gate. Supply exact identifiers from the project's
pinned toolchain. Use `exec` so the foreground runner receives cancellation.

```sh
exec python3 "$FACTORY_SIMULATOR_RUNNER" run \
  --device-type "$DEVICE_TYPE" --runtime "$IOS_RUNTIME" --timeout 1200 -- \
  xcodebuild test -scheme App -destination 'id={udid}' \
  -parallel-testing-enabled NO -only-testing:AppTests/HostedTests/AlertTests
```

Set the outer deadline to cover creation, boot, test execution and deletion.
The ordinary command supervisor sends TERM before force-stopping workers,
allowing up to 50 seconds for cleanup. A timeout remains a failure.
The device runner records its unique name, type and runtime in the controller's
`.swamp/factory-simulators` directory before it asks for the device, and the
UDID once there is one. Deletion checks all four. If the runner was killed in
between, the name finds the device, because it holds the record's random token.
A failed cleanup retains a receipt and makes an otherwise successful check
exit 125. Project wrappers must preserve that exit code and test counts.

Use `python3 skills/converge-loop/simulator.py status` to inspect unlocked
receipts. Use `python3 skills/converge-loop/simulator.py cleanup` to retry
removal of matching shutdown devices. Locked or booted devices are skipped.
The helper cannot claim devices without a receipt. Earlier hand-created devices
require individual review. Keep Xcode projects, runtimes and shared caches intact.

Open **Disk usage & cleanup** on the local dashboard at `/#resources`.
The shared Mac inventory includes devices whose names match the factory naming
conventions. Check the device record and active runs before taking any action.
The two helpers update `.swamp/factory-cleanup/tlc.ok` and `simulator.ok` after
cleaning up their own resources. A timestamp reports cleanup even if the test
failed. Other project runners may leave no timestamp.

## Focused checks before review

Set `earlyChecks` on an entry in the controller’s `skills/verification-registry.json`.
For example, the following array selects suites supported by a trusted runner.

```json
[
  {
    "id": "mobile",
    "category": "focused",
    "command": "./ci/focused-tests",
    "timeoutSeconds": 300,
    "rules": [
      {"paths": ["App/TabBar.swift", "App/Keyboard/"], "suites": ["KeyboardTests", "TabTests"]},
      {"paths": ["App/Profile/"], "suites": ["ProfileTests"]}
    ]
  }
]
```

Paths match an exact file or a directory ending in `/`. Include dependent
components and tests explicitly. Swamp uses the whole change from the merge
base, including deleted files and both sides of renames. Each matching check
runs once with sorted, unique trusted suite names. Commands come only from
the controller. A `test` must return a positive count. Use `kind: "custom"` for
a runner that enforces its own exit status without returning a test count.
For Gradle, set `suiteFlag` to `--tests` to repeat the filter for each fully qualified test class.
Categories are `focused`, `logic`, `hosted`, `snapshot`, `journey` and `integration`.

Preview without starting a device or running a command with
`deno task factory impact mobile App/TabBar.swift`. Enter the source directory
name followed by repository-relative paths. This previews the mapping alone.
A configured matrix probe takes precedence. A prior failed required check
or incomplete formal plan suppresses the extra work. Unmapped paths retain
the existing checks. After a mechanical repair Swamp selects again. Council
and final repairs use focused development tests followed by final verification.
No selection changes required CI, repeats or the clean final commit rule.

The dashboard’s Cost & efficiency view imports linked gate receipts. To
classify a failure, map its displayed receipt ID to a confirmed issue key or
`false` in `factory/verified-defects.json` on the controller. For example,
`{"0123456789abcdef0123":"APP-42","0123456789abcdef0124":false}` records one
defect and one non-defect. Omitted entries remain unreviewed. Repeated
successes flag opportunities to investigate, never permission to skip a gate.

## iOS build reuse

A controller runner can import `ios_build.verify` from `skills/converge-loop`.
Pass the controller root, verified HEAD, project, scheme, XCTest target,
(runtime, device type), selected classes and a list of classes that may run
on a second or third simulator. An empty selection always means the full test
target. A selected class that no source file declares stops the check.

The listed classes are dealt out by the time each took in the last full run
that passed, so the simulators finish at about the same time. The last
partition runs every test the others don't name. A new class, or a listed one
that has been renamed, runs there. Side by side, each simulator needs two idle
cores and spare memory and disk. The report's `parallel` has what was measured, how many
`simulators` that allows and, under `refused`, each reason for not using one
more. Set the split list to empty for serial execution.

Run a class alone before listing it. Tests in one process can lean on what an
earlier suite left behind, and splitting them shows it. A common case is a
hosted test that reads accessibility labels without switching accessibility on.

The runner builds a clean Git clone for the host architecture. It holds one
controller lock and caches at most one build in `.swamp/ios-tests`. Reuse
requires the same commit, Xcode, runtime, project, scheme, target and product
digests. Every execution uses fresh simulators and validates their IDs, the
test tree, summary and requested classes. Repeats must cover identical tests.
A checkout with a link that leads out of it, or nowhere, is built every time.
The full successful run clears the build. A failed or focused run retains it
for retry until replacement. A cache hit never supplies a passing test receipt.
The cache assumes a trusted controller account and is unsuitable as a security
boundary against processes with that user's filesystem permissions.

### Building on uncommitted work

While someone is still editing, a clean build for every check is mostly wasted.
A product's own runner can keep one folder for its checks of uncommitted work
and let Xcode rebuild only what changed. Adding or deleting a file can cause
Swift to compile a whole module again. Compare the products with a clean
build before enabling reuse. Hold one lock through all three steps.

1. `ios_build.intact(folder, key)` says whether the last build there succeeded
   and is unchanged. Put the Xcode version, architecture and runner in `key`. If
   it returns nothing, empty the folder.
2. Lay out a fresh checkout with the uncommitted files, then call
   `ios_build.mirror(fresh, folder / "src")`. It makes the source identical and
   touches only the files that differ. Xcode rebuilds every file it finds
   touched, so copying the whole checkout again would save nothing.
3. Delete the folder's `receipt.json`, build, and call `ios_build.keep` if the
   build succeeded. One that fails or is killed then leaves no receipt, and
   the next check starts from nothing.

These checks are for the author. A gate never uses this folder: a commit is
always built from nothing.

### Ready simulators

A new simulator spends its first minutes setting itself up, and the tests wait
behind that work. `simulator.py prepare` starts one, lets it finish, shuts it
down and keeps it. Each check then clones it instead of creating a simulator.

```sh
python3 skills/converge-loop/simulator.py prepare \
  --device-type "$DEVICE_TYPE" --runtime "$IOS_RUNTIME"
```

Install apps only on disposable clones. Measure preparation time and disk
use separately from the time each check takes. Compare the same suites on
new and cloned simulators, including a test that opens the keyboard.

Run `prepare` once for each device type and again after a runtime update. The
device carries a unique token. The Mac keeps its UDID, token, device type,
runtime, runtime build and last use in `~/Library/Caches/factory-kit/ready-simulators`.
Checks use a new simulator if the record no longer matches. Preparation leaves
unrecorded devices alone, including templates made by older versions. It removes
what an interrupted preparation left.

### Hosted UI tests

A hosted test puts real views in a window inside the test process. Nearly all
its time can be waiting. Ask which of these each wait is for:

- **Something that should happen.** Wait for that condition with a limit, then
  until nothing is animating and the layout has stayed the same for a few
  frames, then check the condition again. It can hold before the views around it
  have moved, and "one request was sent" can be followed by a second. Fail when
  the limit passes.
- **Something that must not happen**, such as a second request. Keep the whole
  observation window. Ending it early makes the check meaningless.
- **An animation.** Let it finish. Never disable or speed one up for the test.
  Leave out animations that never end, such as a text cursor's blink, or every
  wait with a keyboard up runs to its limit.

Suspend while waiting. A run loop turned by hand holds the main actor, so
replies and dismissals waiting for it can't arrive. Set up in each test host
whatever the tests rely on, accessibility included.

To check a faster harness still catches bugs, put some into the app on purpose
and confirm the same tests fail.

### iOS timing

With the shared runner, pass nested suites like `ParentTests/ChildTests` in
`selected` or `split`. Group related selections into one invocation so they
share a build and simulator. Check all affected suites, even when that takes
longer than five minutes. A bare Xcode test target selects everything in it.

Read `.swamp/ios-tests/last-run.json` on the controller for the most recent
attempt that reached the lock and finished or raised an error. Check its
`head` and `passed` before interpreting it. A killed process may leave an
older file. Timings are advisory and never satisfy a gate.

- `totalSeconds` includes lock wait. `buildSeconds` covers preparing the
  clone and build, or validating cached products if `reused` is true.
- Each repetition has wall time and partitions with separate seconds for
  creation, boot, the test command and cleanup where available. Parallel
  partitions overlap. Missing phases are unknown. Validation, toolchain
  checks and orchestration also contribute to total time.
- `executionSeconds` is the tests' own time. The rest of `testSeconds` is
  installing and starting the app, and closing the result bundle.
- For comparison, match the commit, suite selection, repeat count, device
  count, toolchain and cache state.

Each repetition that passes also writes one receipt to `.swamp/ios-timings`
with its commit, counts, the time of every test, the simulators' phases and
what `parallel` measured. The newest 200 stay. A parameterised Swift test has
the total of its arguments there. Xcode's own figure is their mean, which can
hide most of a suite's time. Custom controller runners that import only
`ios.py` can use its `timed`, `record`, `last_times`, `balance` and `capacity`.

Set the optional keyword `test_timeout` on `ios_build.verify` to the allowed
test command duration in seconds per device and repetition (default 900,
range 1–86400). Size it for a serial full run even if splitting is enabled.
The outer gate still enforces its own budget, including queue, build, boot,
repetitions and cleanup. Changing this keyword never extends the gate.

## Optional stack conventions

The opt-in `swift-policy` check also reports direct use of a shared API object in
files you choose. The profile must list both, or state an empty list, in
[`sharedApi`](../skills/learn-repo/ANALYSIS.md#how-checks-run).
