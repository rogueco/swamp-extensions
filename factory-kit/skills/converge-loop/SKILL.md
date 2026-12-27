---
name: converge-loop
description: Implement, test and repair a ticket on its isolated branch during factory-deliver.
---

# Build and repair

Work in the assigned worktree on the ticket branch. Follow the ticket, the design
note and the owner's recorded decisions. Check the current code and
tests when a comment, file map or example disagrees with them. Fix a workaround
at its source and cover the failure it concealed.

## Decision boundaries

Choose implementation details and tests within the agreed design.
In Full Delivery, apply the recommended in-scope behaviour, record why and
continue without asking for input. An unresolved escalation parks the ticket. If a change
needs new acceptance criteria, paid infrastructure, destructive migration or
additional budget, finish independent work, leave that change unimplemented
and explain the reason and recommendation. End each implementation, test or
repair response with exactly one unformatted final line. Use `Escalation: required`
when the owner needs to decide. Otherwise use `Escalation: none`. Missing,
duplicated or conflicting declarations block delivery.
Do not weaken verification or security. Only the controller can publish in
Full Delivery. Builders and repair agents never push, merge or deploy.

## Build

1. Trace the relevant callers, state changes and trust boundaries. Validate external
   input at the boundary and enforce domain rules where the state is owned.
2. Implement the change and run focused tests. On medium and large tickets, commit
   the core change with unit tests in phase one. In phase two, check the combined
   diff, add integration, compatibility and failure cases and run the relevant suite.
   On smaller tickets complete both tasks in one pass.
3. Review the diff from the merge base against every criterion. Check for exposed
   secrets, unintended scope and changes to ordering, database or sensitive behaviour.
   For affected formal properties, apply the formal-model skill and the shared
   allowance. Keep mutations in the model and regression tests in the implementation.
4. Commit the intended changes and check the worktree status. Report the commit,
   checks run, results and remaining gaps. The workflow runs independent checks and
   review. Leave pushing, publication and merging to the authorised driver.

## Long checks

Start a check once. Keep its task ID, commit, selection and result location.
Prefer completion notifications when supported. Continue independent work
on disjoint inputs. Collect the exit status and result before handing off.
Keep foreground-only runners, simulator ownership and formal budgets intact.

If notifications are unavailable and a short status check is needed, use one
bounded task wait of at most 180 seconds. Inspect the last event before
deciding how to proceed. Avoid chaining waits just to stay below five
minutes or refreshing a cache with extra turns. Avoid sleep loops, process-name
searches and polling private tool output files. If a monitor is refused,
respect the refusal and inspect authorised task status. Do not retry the
same monitor or bypass its permission check. A wait ending does not end
the job. Check whether it is running before retrying anything.

## Disposable iOS simulators

Use the project's device runner if it already creates and deletes a temporary
device. For one-off checks and repairs, use the `simulator.py` beside this skill.
Pass the pinned runtime and device type identifiers to `run` and use
`-destination 'id={udid}' -parallel-testing-enabled NO` in the Xcode command.
For a focused check select the affected suites together in one invocation.
A bare `-only-testing:Target` runs the whole target. For a nested Swift suite
use `-only-testing:Target/ParentTests/ChildTests` or pass `ParentTests/ChildTests`
to a runner that supplies the target. Check the actual case count and scope.
When the unit runner builds its own products, skip a redundant manual build.
Leave the full suite to the final gate, which runs it whatever you ran before.
Run it yourself only to investigate a failure that needs it. Leave repeats and
extra devices for the whole suite to the ticket's test matrix, not your own loop.
Keep required build and final gates. Use the project runner's repeat
option or compatible build-for-testing products for repeat checks on unchanged
inputs. Keep fresh simulators where required. The wrapper owns the simulator until
the foreground command finishes. Leave existing owner and ticket devices alone.
Report a pending cleanup receipt if removal fails. See the verification guide
for the gate invocation and interrupted-run recovery.

## When a check fails

- Read the command, exit status and first relevant error. For a failed test gate,
  inspect the receipt and its private diagnostic file under the controller’s
  `.swamp/factory-evidence` directory. Reproduce with the smallest relevant test. Preserve the runner's
  exit status when shortening logs.
- Check setup, dependencies and runner configuration against the repository.
  Repair what is in scope and retry after addressing the cause. If two attempts
  share a failed assumption, test that assumption directly. If a report is missing,
  locate or regenerate it with the trusted runner.
- Keep working on independent changes and checks while a dependency is unavailable.
  Track helpers by task ID. Check the last event on failure or after four
  quiet minutes. Confirm a helper has stopped before taking over its work.
- When the factory owns a device matrix, reproduce the named case and its
  surrounding suite on the affected device. Check fixture setup and cleanup
  when a case passes alone. Leave the full sequence to final verification.
  A passing focused check cannot replace a failed full run.
- For review repairs, verify each finding against the current code. Address all
  confirmed blockers together, preserve regression coverage and rerun affected
  checks. Explain disputed findings with evidence. Return one coherent repair
  commit per workflow repair step. Keep the same run, scope and budget.
- Respect denied permissions, required approvals and exhausted allowances. If work
  remains blocked, preserve the worktree and report the exact failed check, evidence,
  attempted recovery, completed work and the smallest decision or resource needed.
  Keep unverified checks explicit. Never waive a gate or mark missing evidence as a pass.

## Verification during implementation and repair

When demonstrating before-and-after behaviour, use focused tests. For
new features and bug fixes, record the test that fails on the baseline
and passes after the fix. For unchanged behaviour, run the same guard on
both versions. In a disposable copy introduce a plausible regression, verify
that the intended assertion fails, then discard the copy. Report the test,
the regression and the observed results. Keep the deliberate fault out of
commits. A broken setup or unrelated failure proves nothing.

Trace each changed behaviour through its callers, readers and writers. Run the
affected tests during implementation and after mechanical or council repairs.
Repeat timing-sensitive cases in isolation on the same build. Record the
selection and results. Broaden the selection when impact is unclear.

When the controller has `earlyChecks`, preview the selection from its root
with `deno task factory impact REPOSITORY PATH [PATH ...]`. Use the source
repository's directory name and repository-relative paths. Confirm callers and
dependencies beyond the map. The machine runs the selected probes on the clean
commit before review and after a mechanical repair. Avoid repeating the same
passing check manually on that commit. Reproduce failures on the smallest
relevant selection. Keep broad stability reruns in the scheduled job.

The final machine gate runs the complete required suite against the clean
candidate HEAD. Use its receipt for that SHA. A subsequent commit needs fresh
verification. Keep explicit repeat counts, required CI and acceptance checks.
Use scheduled runs for additional whole-suite flake detection.
