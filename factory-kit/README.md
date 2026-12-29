# @rogueco/factory-kit

Tested with Swamp `20261201.011512.0` on macOS. Check `swamp --version`,
run `swamp auth login` and confirm with `swamp auth whoami` before pulling.
Use a private controller. Earlier CLI versions have not been verified.

Factory Kit is a Swamp extension for delivering a ticket on an isolated Git
branch. It validates the brief, coordinates implementation and independent
review and runs project checks. Guided and Delegated prepare text for manual
publication. Full Delivery can publish a verified commit and open a draft PR.
A plan is local. Delivery can incur charges before any design approval.
The USD figure is advisory and does not enforce a spending limit.

**Command line.** [Install the factory command](docs/cli.md) to discover a
project, check a ticket, start a delivery or run an optional local dashboard.
The registry packages include these tools. Follow the [free demo](docs/cli.md#try-the-combined-demo)
to see a priced example and replay without agent logins.

**New project?** Follow [your first ticket](docs/first-ticket.md) to inspect a
checkout, choose checks and take a small change through Guided delivery.
Swamp's default [local storage](docs/storage.md) works out of the box.

[Multi-ticket rollouts](docs/development.md#ticket-launcher-and-rollouts) and
[checks against your own tracker](docs/ticket-sources.md) are optional. See [verification](docs/verification.md) for
the shared iOS runner.

## Install a registry release

From a trusted Swamp controller, pull the kit and check that the delivery workflow
can resolve its Git and agent runner dependencies. Use an empty controller for the
first installation. Keep local policy in `skills/verification-registry.json` and
`skills/analysis/`. The installed skills live under the enrolled tool's directory.

```sh
swamp extension pull @rogueco/factory-kit
swamp workflow validate @rogueco/factory-deliver --json
export PATH="$HOME/.swamp/deno:$PATH"
kit=.swamp/pulled-extensions/@rogueco/factory-kit/files
deno run --allow-read "$kit/scripts/factory.ts" schema
```

Run the [setup wizard](docs/first-ticket.md#3-create-the-controller-profile) or
configure `factory-kit.yaml` using the bundled `profile.example.yaml`. For a
target named `api`, inspect the resolved inputs before starting any agents.

```sh
export PATH="$HOME/.swamp/deno:$PATH"
kit=.swamp/pulled-extensions/@rogueco/factory-kit/files
deno run --allow-read "$kit/scripts/factory.ts" plan api ticket.yaml
```

After authorisation, use `--allow-read --allow-write --allow-run=swamp,git`
and `deliver` in place of `plan`. Append `--confirm-spend` after the ticket path. For owner decisions, use the bundled
`scripts/coordination.ts` with those permissions. It checks the exact design,
relays a single reply and resumes the run. Installation alone never starts a
delivery or publishes a PR.

## Before enabling providers

The kit uses the configured coding and review providers. Plan locally first.
Check each recipient's data terms and retention settings before authorizing
a run. Keep private data out of tickets, screenshots and commit history.

| Recipient | Data and controls |
|---|---|
| Anthropic, Google and OpenAI | Agents may read repository files. Prompts can include tickets, designs, owner decisions, test evidence, diffs and declared screenshots. Review the driver, council, fallback providers and CLI access before launch. Use a separate controller if any provider is prohibited. |
| Swamp and local tools | Controller resources, Git worktrees, local agent histories and caches can persist after delivery. Protect the datastore and its backups. Apply your retention policy to each. Draft text is stored under `.swamp/factory-pr/` in the controller. |
| GitHub Copilot | The optional Copilot method sends the prompt and any supplied diff to Copilot. Keep `readOnly` enabled. Disabling it gives the CLI `--allow-all-tools`. |
| GitHub | Full Delivery can publish verified commits and draft PR text to the configured repository. Choose Guided for manual publication. Secret scanning cannot detect all business or personal information in text or images. |
| Optional tools | A [ticket source](docs/ticket-sources.md) and a lifecycle reporter are your own code, and neither is set by default. Both run with your own permissions. The reporter can read the run summary: run and branch identifiers, the full inputs including the brief, job statuses, usage, costs, supervisor estimates, the verified commit and the review score. Check where it sends them. The improvement advisor defaults to off. Its optional OpenAI mode sends detector IDs, built-in titles and aggregate counts with a process-provided key. |

For CLI review install and authenticate the selected provider tools, including
`agy` for Antigravity. Keep credentials in the relevant vault or CLI credential
store. Use the source checkout for development tasks and optional integrations.

## Set up a project

From a source installation in a trusted controller, use the following commands.
The first only inspects the checkout. The wizard asks before creating a new
profile and never replaces one. Substitute your actual checkout, target and ticket.

```sh
deno task setup ../my-app
deno task setup --examples
deno task setup ../my-app --guided
deno task doctor app ticket.yaml
```

Doctor reports missing tools, workflow and ticket problems before delivery.
Review the separate manual checks for authentication and project-specific
runners. It never starts agents or runs application tests.

1. Install the extension in the factory's Swamp repository. For a local source
   installation use the [sync instructions](docs/development.md#keeping-a-local-installation-aligned).
2. Use [setup-factory](skills/setup-factory/SKILL.md) to configure the available
   tools and [learn-repo](skills/learn-repo/SKILL.md) to identify the project's CI
   commands. Start from [profile.example.yaml](profile.example.yaml) and keep
   `factory-kit.yaml`, stack skills, verification runners and vaults with the project.
3. Write the [ticket](skills/ticket-outcome/SKILL.md) and check it with
   `@rogueco/factory-preflight`. Correct validation errors. Warnings are advisory.

### Controller setup

All lanes check for Betterleaks 2.0.3 before design. On a macOS, Linux or
Windows controller (ARM64 or x64), run `python3 -I skills/setup-factory/betterleaks.py --install`
once as the controller user. For a pulled extension, use the enrolled skills
directory, such as `.agents/skills`. Omit `--install` for an offline self-test.
The installer verifies the archive and binary and never replaces an existing
file. See [verification](docs/verification.md) for offline installation.

## Deliver a ticket

For a source installation, start with `deno task factory plan api ticket.yaml`.
Use `deno task factory deliver api ticket.yaml --confirm-spend` to launch the reviewed plan from
the factory root. See [the profile and ticket contract](docs/development.md#launch-a-delivery).

Direct Swamp invocation starts paid work immediately with no confirmation. To use it, pass `workItem`, `goal`, grouped `criteria`, the full Markdown `ticketBrief`,
`sourcePath`, `worktreeRoot` and an absolute `kitSkillsDir` to
[factory-deliver](workflows/workflow-factory-deliver.yaml). Pass the selected
target's `stage5Gates` as `gates`. The launcher reads the profile. Guided and Delegated
use the controller's `targets[].repositoryUrl` when present. Targets sharing a checkout, remote
and base must agree on that destination. With no profile on a direct run, or no configured URL,
manual publication checks the current fetch and push URLs only. Set the URL before delivery to
protect against both changing together. See the
[verification guide](docs/verification.md) for examples and required evidence.

## Choose a delivery mode

| Ticket `lane` | Design decisions | Where it finishes |
| --- | --- | --- |
| `delegated` | The factory records routine choices. You decide exceptions. | Verified draft, then waits for publication and confirms the PR head |
| `guided` (default) | You approve the exact design for this run. | Same manual publication process |
| `full-delivery` | Unattended. The factory follows in-scope recommendations and parks exceptions. | Pushes the verified commit, opens or reuses a PR and checks its head |
| `design-only` | The lead investigates and recommends a plan. | Saved note, no worktree, build or publication |

**Upgrading an existing factory?** A ticket or rollout without an explicit lane or configured default now waits for design approval. Check existing profiles for explicit Delegated settings. Manual delivery requires `--confirm-spend` because design uses credits before approval. Finish or resume existing work in its original controller. New local worktrees include a controller and source identifier to prevent collisions.

Keep `complexity` separate (`xs`, `small`, `medium`, `large`). A tiny sign-in change
still needs its risk checks. Any mode accepts `designNoteMarkdown`. Legacy
`design-gate` maps to Guided, `shaped` also requires a supplied note, and
`direct` uses Delegated. Every mode now records a design. An unresolved decision list blocks automatic implementation. Audit and pen-test are separate assessments.

[Configure decision authority](docs/development.md#delivery-authority) before
using Full Delivery. Publication is disabled in the sample profile. Merge and
deployment always stay with you. See [approval for this run](docs/development.md#source-checkout-helpers).
When an authorised agent is attending, answer in plain language. The agent
relays your decision and resumes the matching run. A revision gets one new
read-only draft and a fresh decision before implementation.
The digest covers the exact note, mode, run and owner decisions. Save implementation
notes separately. Declare
`touchesDatabase`, `sensitive` and `orderingRisk` when applicable. Each requires
a design note and formal checks even on a small change. The factory also
checks the brief, changed files and registered models for additional risks.

The implementer runs focused tests and commits the change. The workflow allows
one repair for mechanical checks, one for combined review findings and one for
actionable final check failures. The workflow verifies the repaired commit
and repeats every required review if the commit changed. Outstanding findings
after that round block publication. For recovery steps see [Build and repair](skills/converge-loop/SKILL.md).

See [cost coverage](docs/development.md#cost-coverage) for per-ticket API
estimates, supervising session attribution and run summaries.

## Verify and publish

The bundled workflow uses Claude or Codex for implementation and Gemini for the
outcome review. If a reviewer is unavailable, [another one stands in](docs/verification.md#when-a-reviewer-is-unavailable)
and the PR says so. Sensitive changes and changes promoted by the diff require both security and
engineering reviews, including on `xs` tickets. A formal exception cannot dismiss
those reviews. Each enabled review must finish. Only low-risk `xs` work without an outcome requirement can
finish with local review alone. A later formal risk removes that exemption.

**Verified** means local checks have passed. **PR-ready** also requires complete review, a saved draft and an open GitHub PR from `factory/<workItem>` in the configured source repository. The current clean worktree, this run's final receipt and the PR head must all have the same full SHA. Manual publication modes only read GitHub. Full Delivery also needs push and PR creation access. Missing credentials, ambiguous PRs, forks and unsupported remotes cannot establish readiness.

### Full Delivery

Select `full-delivery` for a ticket with permission to publish. Once launched,
the factory follows the recommended behaviour within the agreed scope, records
each decision and reason, and runs through PR confirmation without a signal.
For example, it can use an existing guard test to protect unchanged behaviour.
It cannot drop a criterion, increase the budget or waive a check.

A decision outside that authority parks the ticket with a `changes-required`
receipt. Swamp shows a failed run with the reason. No approval wait is open.
Independent tickets remain eligible. For a revised design, use a separate
[Guided restart](docs/development.md#restarting-after-a-revised-design). The
controller can also allow up to three unattended restarts after a failed review.

Full Delivery repeats the Betterleaks check on PR text at publication, including
existing PRs. Missing or failed scans block publication.
All four seats review every Full Delivery ticket, even XS. A destructive
SQL finding [parks the ticket before review](docs/verification.md#destructive-sql).
The push disables Git hooks and uses the full verified SHA.

GitHub may briefly return the old head. The factory retries reads for about
30 seconds. If the run fails at `finalize-delivery` after a push, inspect the
remote branch, PR and verified SHA first. For the same clean commit and
unchanged evidence, retry the failed step from the controller.

```sh
swamp workflow resume @rogueco/factory-deliver --run <run-id> --from finalize-delivery --json
```

The publisher looks up the open PR again before writing. A matching head
requires no new push or PR. A changed local commit requires fresh verification.
A wrong repository, fork, base or ambiguous PR needs investigation before retry.

### Manual publication in Guided and Delegated

1. Publish only with the usual authorisation. Use `publicationCommand` from the waiting delivery receipt. It pins the full verified SHA as the push source, for example `git push origin <verified-sha>:refs/heads/factory/<workItem>`. Never substitute a branch name or `HEAD` for the source. Guided and Delegated leave publication to the operator. If the PR is already open at the verified head, the check completes automatically.
2. Otherwise the run waits at `await-publication`. After publication, the driver finds the matching run and wait ID with `swamp workflow waits --json` and sends `swamp workflow signal <wait-id> --payload '{"published":true}'`. Resume with `swamp workflow resume @rogueco/factory-deliver --run <run-id>` to read GitHub again. The signal supplies no SHA or approval.
3. If the remote catches up after a mismatch, retry the read with `swamp workflow resume @rogueco/factory-deliver --run <run-id> --from confirm-pr-head`. For a changed commit, resume from `pre-review-gates` to review and verify the new diff in the same worktree with the remaining budget. Never reuse evidence from an earlier head.

## Other workflows

- `@rogueco/factory-audit` resolves roles for a [code audit](skills/code-audit/SKILL.md)
  or an [authorised defensive review](skills/pen-test/SKILL.md).
- [factory-improve](skills/factory-improve/SKILL.md) analyses local evidence and
  drafts advisory checks. The owner decides which to promote. Integration is a
  separate reviewed change.
- The [developer guide](docs/development.md) covers tests, model checks, role
  selection, parallel deliveries, CLI helpers and package maintenance.

## Discover existing checks

Run `deno task discover /path/to/repository` when onboarding or refreshing a
target. This read-only scan reports existing tools, CI references and gaps
for each project root. See [static analysis](skills/learn-repo/ANALYSIS.md)
for the observation-first rollout and the checks supported by the runner.
