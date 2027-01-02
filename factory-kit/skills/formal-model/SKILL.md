---
name: formal-model
description: Check a lifecycle or concurrency/ordering change against a TLA+ (TLC) model, and keep the model true to the code. Use when touching delivery lifecycle transitions, replay/idempotency/outbox state machines, or when formalVerification is enabled in factory-kit.yaml.
---

# Formal Verification with TLA+ (TLC)

Use one plan per model. Omit duplicate check and mutation scripts. Mark opaque TLC gates with `formal: true`. Reuse completed results for the same commit when drafting the PR. Investigate missing results or timeouts and rerun the affected checks within the remaining allowance.

## Bind the model to verification

Check the factory's `skills/verification-registry.json` and the target's
`docs/formal/<id>/factory-model.json` at the branch point first. Reuse a matching
entry. The gate runner selects registered paths automatically. An installation
registry entry with `"location": "controller"` lives in the controller's
`factory/formal/<id>/`. Compare its assumptions to the changed code. Keep the
location out of design notes and product manifests. Use a separate model for
new risks the existing checks do not cover. For a new repository model,
put one plain line like the following in the design note, with the actual names
and every agreed config and fault. Keep the whole JSON object on that line.

```text
FORMAL_MODEL {"id":"counter","module":"Counter","paths":["src/Counter.swift"],"configs":["Counter"],"mutations":[{"config":"mutations/SkipLock","invariant":"NoLostUpdate"}]}
```

The builder implements the approved `docs/formal/counter/Counter.tla`,
`Counter.cfg` and `mutations/SkipLock.cfg` and commits the same JSON without
the prefix as `docs/formal/counter/factory-model.json` for future changes.
Name the production files and shared dependencies that could break the rule.
Use a trailing slash for a directory. A fault for a single temporal property
sets `"temporal":true`. Keep bespoke multi-module runners in trusted workflow gates.
Never include a command in a model declaration. If the case needs a new mapping
after approval, prepare the corrected mapping for approval and continue independent checks.
The council repair has one exception. It may add faults to an approved model without an
escalation. Commit each new configuration, list it in the model's `factory-model.json`
and change nothing else in that file. The factory asks the owner before any gate runs it.
The final gates rerun the approved configurations on the final commit.
Reserve their share of the budget and avoid repeating a full run during build.

## Scope verification to the change

**Model the smallest set of interactions that can break an affected invariant.**
Start with the planned edits. Recheck against the full ticket diff from the branch point,
including repairs, renames and deletions. Apply this rule even on tickets without a design note.

1. Name each changed operation, the state it reads or writes, and what must remain true.
   Trace callers, other readers and writers, and delayed work that can act on an old
   value. Follow shared storage, events and contracts across modules as needed.
   Include each operation that can affect the property.
2. Give one concrete failing sequence per risk. For each, list the functions involved,
   model actions, smallest bounds that allow the failure, and the test or TLC configuration
   that would catch it. Check that the configuration actually enables the triggering actions.
3. Use ordinary tests for deterministic transformations such as formatting. Use TLC for
   affected ordering, replay, concurrency, crash or lifecycle invariants. A false preflight
   flag leaves the decision open. Preserve required checks and bounds from preflight,
   the repository, the ticket and owner decisions.
4. Reuse existing models. Run the affected configurations and mutations. Keep independent
   risks separate. If two paths can interfere through shared state, include a check of their
   interaction. Widen coverage when dependencies are unclear, a shared guard changes or
   a new counterexample crosses the proposed boundary. Explain exclusions and residual gaps.
5. Split the single delivery allowance across configurations, retries and mutations.
   Reserve enough time for the final machine checks, including each required mutation.
   Use the supplied `… formal-model/budget.py UUID SECONDS -- COMMAND`
   prefix for every exploratory TLC command in this worktree. Give helpers the same
   prefix. Run one foreground check at a time, preserving existing shorter limits.
   On Windows start a script through its shell, as in `-- bash scripts/check.sh`. In
   PowerShell put `&` before a quoted program.
   Create TLC state under the inherited temporary directory using `mktemp -d "$TMPDIR/tlc.XXXXXX"`
   or Python's `TemporaryDirectory`. Set `-metadir` there. Record the verdict
   and any counterexample outside scratch before the command exits.
   Keep the prefix out of gate declarations because Factory Kit wraps those commands.
   If the prefix is missing, establish the budget before starting TLC. Never reset the
   allowance to retry. On timeout, record incomplete
   coverage and inspect progress before retrying. Change the plan or resources before a
   repeat. Never silently reduce agreed bounds, waive a mandatory suite or count a
   narrower pass as completion of the original check.

For example, a late response must never undo a newer preference. Model the read,
a write, the revision update and the late response, even if only the revision
update changed. Include a repeated write of the same value.
If the change also affects account ownership, include a pending response across an
account switch. The repeated-write check alone cannot establish account isolation.

## Retained mutation checks

For every **critical invariant**, keep at least one model-only mutation that
deliberately breaks the guard protecting it. Store the configuration, model
switch or reproducible patch, runner and mapping alongside the model in
version control. Keep the default model intact. Never add fault switches to
production code. Keep the Swift, Go or other implementation regression test too.

1. In the formal README map each named invariant to the guarded functions,
   dependencies, mutation IDs, commands, bounds and expected counterexample.
   For a defect found in review or by TLC, retain its precise mechanism. For
   example, advancing a revision only when the value changes reproduces a
   stale reply after a repeated write. Removing revision checks entirely tests a different fault.
2. Use the full ticket diff and shared readers, writers and guards to select
   affected critical invariants. Reassess after repairs. Run all their mapped
   cases. Widen to full regression for a shared model change with unclear impact,
   a full regression request or a mandatory suite. Retain unrelated cases in the catalogue.
3. Supply that invariant list and the retained mutation catalogue on the required
   `tla` gate. The gate first runs the intact check. Every selected mutation must
   fail on exactly its expected invariant. A surviving mutation, wrong invariant,
   timeout, deadlock, parse error or missing mapping leaves verification incomplete.
   Keep agreed bounds and a time budget for each case.
4. Prefer one targeted fault. Where redundant guards mask one another, retain the
   combined case and explain why it is needed. Never claim this tests each guard
   independently. Confirm that the counterexample matches the intended sequence.
5. Record per-case details with the model. Put the aggregate result, link and
   material gaps in the PR. Count mutations separately from application tests.

## Keep models aligned with the application

Use the project's terms and atomic step boundaries in the spec. Include failure
and replay paths. Explain the harm each safety invariant prevents. Record the
guarded functions, dependencies, commit SHA, configuration, state count, bounds,
assumptions, elapsed time and mutation results. Revisit the mapping when a
dependency changes. State what remains outside the model.

Explain counterexamples as a sequence of application events. Where a state
diagram helps, draw one in Mermaid with up to 20 arrows for the design note and PR.

## Report discoveries to the local telemetry dashboard

When an intact TLC run finds a real defect, connect the counterexample to a
specific design or code path and record a reproducible trace in the model notes.
In your final agent output include one unindented line per confirmed root cause.
Use the following format, replacing every example value with actual evidence.

```text
TLC_FINDING {"kind":"bug","id":"lost-update","model":"Counter","component":"Shared counter","invariant":"NoLostUpdate","summary":"Two writers read the same value and one increment was lost.","evidence":"docs/formal/counter/README.md#trace-1","round":1,"fix":"abc1234"}
```

Reuse the same id across retries and later fixes on the ticket. Omit fix until
there is a real commit. Omit round when unknown. Use kind "incomplete" with
a unique attempt id for a stopped check, or "model-error" for a modelling
mistake. Never count an injected fault, speculative concern, repeated trace
or an ordinary test failure as a bug. Keep evidence short and free of secrets.
Use the final agent response, outside application files and structured PR JSON.
If no finding occurred, omit the line.

## Check the affected transitions

Trace changes to functions, shared state, callers and dependencies. Keep every
affected model and every explicitly requested proof. Only the installation's
reviewed impact rules can narrow an inherited path match for an exact edit.
Unmapped edits, changed dependencies and uncertain scope retain file coverage.
