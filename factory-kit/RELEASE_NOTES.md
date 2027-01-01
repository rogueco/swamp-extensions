# 2027.01.01.1

Two owner questions are now narrower, so a long ticket stops less often.

- Destructive SQL needs approval only if the ticket adds it, or changes the statement or the
  function that runs it. Before, editing any part of a file that already contained a delete
  or a drop asked the owner, and asked again for every new commit. Moving, copying,
  uncommenting or renaming still asks. A file with old destructive SQL still gets a full
  review that the builder's model cannot do alone. The check does not notice a new caller
  for an old statement, or a changed value that another function passes to it. Reviewers
  still see those. See [Destructive SQL](docs/verification.md#destructive-sql).
- The council repair can add planted faults to an approved model without a restart. In Guided
  and Delegated the run waits for the owner at `model-list-approval`, then checks the longer
  list. Full Delivery parks, as it did before. Any other change to a model still needs an
  approved design. See [Faults added during a repair](docs/verification.md#faults-added-during-a-repair).

# 2026.12.31.6

The scan before review no longer blocks a change for a line that is already in the base branch and only looks like a password, such as a form field passed along under its own name. Rules that guess from a name now apply only to prompts and added lines. Known credential formats and passwords in connection strings still block anywhere in the change, including lines it removes. A real password without a known format, on an old or removed line, can now reach a reviewer. See [Credential checks](docs/verification.md#credential-checks).

# 2026.12.31.4

The secret scan no longer stops a delivery for a public checksum in Go's `go.sum`. A flagged line passes only if Go's public checksum database holds exactly the same one. Everything else is blocked as before, including when the database can't be reached. The lookup sends only the library's name and version, and is never made when Go is set up with private modules. See [Credential checks](docs/verification.md#credential-checks).

# 2026.12.31.2

A reviewer that declines a review no longer blocks the ticket as if it had asked for a change. It ends its reply with `Verdict: not reviewed`, and the next reviewer in the usual order reviews the whole change. The PR lists it as unavailable, with the reason "declined the review". If nobody can do the review, the ticket still fails. A stand-in for the design or security review now gets that review's own last findings instead of every round's, so a long ticket still fits. See [When a reviewer is unavailable](docs/verification.md#when-a-reviewer-is-unavailable).

# 2026.12.29.3

- Launch a ticket by its key with `deno task ticket EX-123 brief.json --run`. It needs
  only the kit, and it is how tickets in a rollout start, including stacked ones.
  Without `--run`, the command only prints the launch inputs.
  `factory deliver` now refuses a ticket that is in the profile's rollout.
- Add a ticket source, a script of yours that checks each ticket with your own tracker
  before it starts. `tickets.workRoot` chooses the folder for worktrees.
  See [ticket sources](docs/ticket-sources.md).
- Add a lifecycle reporter, a script of yours that runs when any delivery starts and
  finishes. `run_summary.py` gives it the outcome, jobs, usage and costs as JSON.
  See [lifecycle reporter](docs/development.md#lifecycle-reporter).
- Sync leaves the controller's `integrations/` folder alone. Its `--retire PATH`
  option removes an unmodified file that the kit no longer ships. A full sync stops
  until you retire those files, and lists them. See
  [files the kit no longer ships](docs/development.md#files-the-kit-no-longer-ships).
- The `ci` setting in `skills/verification-registry.json` accepts `go-race`, `cargo` or
  `declared`. For any other project script, use `declared` and list the command in
  `extraGates`.
- A target no longer accepts `stackSkills` or `preferredDiagrams`. They had no effect.
  Remove them before you sync, or deliveries will not start.
- An analysis profile that uses `swift-policy` must now list its shared API objects in
  `sharedApi`, or state an empty list to turn that rule off. You can add the key before
  you upgrade. See [how checks run](skills/learn-repo/ANALYSIS.md#how-checks-run).
- More wording about session versions, request order and optimistic changes counts as an
  ordering risk, so some tickets may need a formal check that did not before.

# 2026.12.29.2

Several tickets can build in the same repository at once without declaring their files. A delivery merges the target branch when it has changed the same files, then checks and reviews the new commit. Conflicts go to the normal repair step. Reviews now stay valid when the target branch moves without touching the ticket's files. Migration numbers skip those used by other active tickets. Runs started by an older version keep the previous rule until they finish. See [Parallel deliveries](docs/development.md#parallel-deliveries).

# 2026.12.29.1

Opt-in rollouts can resolve stacked ticket branches from permanent repository profiles. The launcher checks the parent PR and its remote head before reserving a delivery.

Reviewers receive the whole change. The `agy` command drops input past about 192,000 bytes and still reports success, so a long ticket or several rounds of findings could cut the code out of an engineering or outcome review. The kit now splits the change to fit beside the ticket, gives engineering its own last findings instead of every round's, and passes over a reviewer that can't receive a part in full. The PR writer may also return a list for work left out.

The outbound scan accepts a password variable that a call passes under its own name. Quoted values, other names and configuration lines are still blocked.

# 2026.12.28.3

Archive retired rollout plans without deleting ticket history. Restore returns a plan to a paused state. The archive command checks outstanding deliveries against Swamp history before it changes a plan.

# 2026.12.28.2

Rollouts now allow four active tickets by default. An explicit `budget.maxActiveLeads` still takes precedence. Existing locks, stack depth and spending limits are unchanged.

# 2026.12.28.1

Runs on Windows controllers with Git for Windows and Python 3.10 or later. Checks,
reviews, secret scans and formal budgets use the same rules as on macOS and Linux.
Stopping a command on Windows ends everything it started at once, without time to
clean up. See [Windows controllers](docs/first-ticket.md#windows-controllers) for
setup and limits. The optional `factory` command and Factory Improvement still need
macOS or Linux. Let running deliveries finish before upgrading.

# 2026.12.27.4

Enforces outbound review scanning, rechecks approval scope and supports explicit recovery of interrupted local reservations. Includes a guided, unpaid first-run path.

# 2026.12.27.3

Verifies PR targets, requests draft PRs by default and blocks unreviewed intermediate binaries. The example profile now uses Guided. Adds local readiness checks, a synthetic demo and safer controller recovery.

# 2026.12.27.2

Adds a local factory command for discovery, planning, delivery and optional private dashboard and improvement setup.

# 2026.12.27.1

The registry installation includes rollout support. The first-ticket guide
uses the same controller permissions as the launcher. The signal helper resumes
once. The PR writer now saves drafts only under the controller's private
`.swamp/factory-pr/` directory. Callers no longer select a filesystem path.

## 2026.12.26.4

- Never skip a review because its reviewer is unavailable. The next available
  reviewer takes over, and the model that built the change comes last, in a new
  session. Until now a failed design or security reviewer stopped the run. A failed
  Gemini passed to Codex only when it was out of usage.
- Require another company's reviewer on sensitive, database and ordering changes,
  as before. If none is available, that review fails and says why. Restore one and
  resume the run. Only the missing reviews are asked for again.
- List every stand-in in the PR, with who was unavailable and why.
  See [when a reviewer is unavailable](docs/verification.md#when-a-reviewer-is-unavailable).

## 2026.12.26.3

- Use Claude Opus 5.6 for the `opus` driver and the design review seat, in place
  of Opus 5.5. The price is the same. Anthropic keeps prompts and replies for 30
  days, as it already does on ordinary plans. An organisation with a zero data
  retention agreement has to allow that for a workspace or get an exemption from
  Anthropic, or its requests fail.
- Run Claude Code 2.1.358 instead of 2.1.314. The older release does not know
  Opus 5.6 and cuts its replies from 128,000 output tokens to 32,000.

## 2026.12.26.2

- Declare screenshots in a restart when the first launch left them out. The owner
  approves it and sees the paths beside the design. A restart cannot drop a path,
  and an unattended one cannot add any.
- Restart a ticket that ended `review-incomplete` because its images were never
  declared. Any other incomplete review is still resumed.
  See [restarting](docs/development.md#restarting-after-a-revised-design).
- Accept the same brief in a restart when it leaves out a risk flag. Swamp records
  the flag as false, and the launcher treated that as a changed ticket.

## 2026.12.26.1

- Record each iOS simulator before asking for it, so a check that is killed in
  between no longer leaves one behind. Preparation removes what a killed one left.
- Allow 60 seconds for the simulator list and for creating a simulator. A busy Mac
  has needed over 15, and the old limits could fail a check whose tests had passed.
- Build a checkout every time if it has a link that leads out of it, or nowhere,
  instead of failing its checks.

## 2026.12.25.1

- Balance eligible iOS suites across up to three disposable simulators.
  Measure phase times and retain the latest 200 timing receipts.
- Check the full source tree and products before reusing a committed build.
  Working-tree builds can reuse intermediates separately.
- Require recorded ownership and confirm simulator removal. Prepare a clean
  template once per runtime and device type to reduce startup time.
- Preserve parameterised Swift failure names and support controller-specific
  draft pull requests during installation.

## 2026.12.24.8

- Set `maxRestarts` (1 to 3) on the controller's `full-delivery` lane to restart
  a ticket after a failed review without a new approval. It is off by default.
  Owner decisions still stop the ticket, and all checks and reviews run again.
  See [restarting](docs/development.md#restarting-after-a-revised-design).

## 2026.12.24.7

- The shared iOS runner accepts nested suites for focused checks and partitions.
  Its latest timing report separates lock wait, build or reuse, device creation,
  boot, test execution and cleanup, including when a check fails.
  The per-device test timeout is configurable and still defaults to 900 seconds.

## 2026.12.24.6

- Check several deliveries in one read-only call with `deno task coordinate progress RUN [RUN ...]`.
  Running steps with a recorded start are flagged at five minutes.
- Build and repair guidance favours completion notifications and bounds fallback
  waits to three minutes. Verification requirements and job budgets stay unchanged.

## 2026.12.24.5

- Declare screenshot paths on a ticket to review committed PNG, JPEG and WebP
  baselines and list them for the owner in new and existing PRs. Other binaries
  still block publication. A genuine revision still gets its repair round.
- All reviewers receive factory gate receipts for the pinned commit and run.
  Missing, deferred and mismatched results are explicit. Both pre-review gate
  steps now use the delivery run's ID.
- CLI screenshot reviews use read-only Codex image attachments when independent
  and permitted. Gemini API reviews use inline image parts. See
  [review evidence and screenshots](docs/verification.md#review-evidence-and-screenshots).

## 2026.12.24.4

- Run summaries distinguish reported cost, additional API estimates and
  coverage across review rounds, repairs and earlier synced ticket attempts.
- Opt in to directly linked supervisor turn estimates per controller.
  Rollout budget rules stay unchanged.

## 2026.12.24.3

- New Full Delivery runs follow recommended in-scope choices without operator
  input through verified PR publication. This remains opt-in per ticket.
- Material decisions and destructive changes park the ticket without a signal.
  Swamp reports failure and Factory Kit saves a `changes-required` receipt.
  Recover a stopped, unpublished ticket with a revised design in Guided.
- Existing pinned runs, controller defaults, merge and deployment policies stay unchanged.

## 2026.12.24.2

- The controller distinguishes open design questions from replies awaiting
  continuation. Both decision commands now check and resume the same run.
  A received reply can resume once without asking the owner again.

## 2026.12.24.1

- An attending agent can relay an explicit design decision and resume the
  matching run. The coordinator checks the wait and the saved design first.
- New deliveries support one read-only revision and require fresh approval.
  Existing runs keep their previous workflow.
- Guard tests for unchanged behaviour can demonstrate a deliberate regression
  while passing on both versions. Explicit requirements still apply.

## 2026.12.23.7

- Both launchers coordinate repository writes, shared locks and migration
  numbers. Tickets outside a rollout participate in the same admission checks.
- The rollout planner prioritises work that unlocks more downstream tickets.
- Source installations can activate parallel runtime revisions, reserve
  maintenance and resume against the exact revision used at launch.
- A failed review can restart after a recorded unpublished changes-required
  result matches the clean ticket commit. Fresh design approval still applies.
- See [parallel delivery](docs/development.md#parallel-deliveries) and
  [installation updates](docs/development.md#keeping-a-local-installation-aligned).

## 2026.12.23.6

- Run reports include work done after a resume, and cancellations.
- The ticket launcher supports a revised design on an existing clean ticket
  branch. A new approval binds the previous run and starting commit. Rollout
  reservations carry forward recorded spend. See [recovery](docs/development.md#restarting-after-a-revised-design).

## 2026.12.23.5

- The two build phases share a stable prompt prefix. Their tasks remain separate.
- Controllers can opt selected work items into the long analysis helper trial.
  The default helper and main conversation settings stay unchanged.

## 2026.12.23.4

- Ticket prompts include structured criteria omitted from the brief.
- Generated designs get one read-only correction for missing group coverage
  or malformed decisions before the existing validation and approval steps.

## 2026.12.23.3

- Source controllers can opt into ticket routing, run reporting and atomic rollout reservations.
- Shared iOS helpers support a build followed by focused and full XCTest selections.
- Typed web linting now processes large sets of files in bounded batches.
- Rollout previews are read-only. A gate needs a waiting state and an owner note.

## 2026.12.23.2

- Gradle projects can batch multiple affected test classes in one early
  invocation using `suiteFlag: "--tests"`.

## 2026.12.23.1

- Controllers can select focused checks from the changed paths before
  council and after mechanical repair. Preview with `deno task factory impact`.
  Explicit matrix probes take precedence. Required final checks are unchanged.
- The `impact-` gate prefix is reserved for these selections. Upgrade the
  delivery behavior before adding `earlyChecks` to a local registry.

## 2026.12.22.6

- Upgrade the delivery workflow, behavior and converge-loop skill together.
  Each writer must finish with `Escalation: none` or `Escalation: required`.
  Incomplete or conflicting reports stop delivery before publication.
- Preserve the original formal check or simulator exit status when macOS
  denies a final cleanup signal after the child exits.
- Check destructive SQL in command strings following long shell options.
  A module import named `Delete` no longer triggers migration approval.

## 2026.12.22.5

Betterleaks 2.0.3 replaces Gitleaks. Install the pinned binary on every
controller before upgrading. All lanes require the scanner. Discovery reports
its status. Delivery checks history and PR text locally and records timing and
outcomes without credentials. See [controller setup](README.md#controller-setup).

## 2026.12.22.4

The upgrade warning below still applies. Full Delivery remains opt-in.

- Preserve the command exit code when macOS denies the final cleanup signal.
- Recognise owner requests formatted as Markdown in build and repair steps.
- Flag destructive migration helpers in Rails, Alembic, Django, Knex and
  Laravel. Avoid pausing for common UI copy and simple deletes by ID.
- Allow exact environment placeholders and the local PostgreSQL test fixture.
  Removing a credential inherited from the base no longer blocks publication.
  Every outgoing commit is still scanned for additions.
- Ignore known dependency lockfiles for review sizing. Keep them in the
  reported totals and credential checks.

## 2026.12.22.3

**Upgrade warning** — Before the delivery-mode change, tickets and rollout
nodes with no lane or configured default waited for owner approval. They now
use Delegated and routine designs can proceed without you. To retain the old
behaviour set `delivery.defaultLane: guided` in the v2 controller and
`defaults.lane: guided` in rollout manifests. Set `lane: guided` explicitly when
calling the workflow directly. Full Delivery always requires explicit opt-in.

- Reviewers receive the approved design and reasons. Detected destructive SQL
  requires owner approval for the exact commit, including after repairs.
- Full Delivery requires all four seats, a working Gitleaks v8 scanner and
  an unchanged target. Git hooks are disabled for the automatic push.
- Large diffs increase review coverage. Build and type checks run before
  council. Mark a quick test gate `preReview: true` to run it there as well.
- The controller now checks more test and lint configuration paths. See the
  [verification guide](docs/verification.md) before upgrading.

# 2026.12.22.2

Guided is the default. Use `--confirm-spend` for manual delivery. Guided keeps owner approval. Design Only saves
a plan without starting a build. Full Delivery requires opt-in per controller
and ticket, publishes the verified commit and leaves merge and deployment to
the owner. Legacy lane names still resolve. All builds now need a saved note
and a recorded authorization. Supplied notes without a structured decision
list need owner review. Finish outstanding waits before upgrading.

# 2026.12.22.1

First registry candidate. Workflow names use the `@rogueco/` prefix. Update
callers and telemetry filters when moving an existing controller. Wait for
active deliveries and approvals to finish before installing.

- Delivery binds approval to a saved design, checks every required reviewer
  against the verified commit and verifies the open pull request head.
- Standalone checks use the worktree Git directory. Swamp workflows keep
  their shared formal allowance in the controller.
- The package includes the launcher, signal helper and lifecycle model.
  Project profiles and verification policy stay with the installation.
