# Factory quality backlog

## Comparing deliveries

These are measurement notes for maintainers. They impose no release freeze or extra delivery checks.

Compare deliveries of similar size and risk using receipts, logs and SDLC telemetry.
Include spending on unsuccessful runs when calculating the known cost per distinct
verified PR. Show the number of unpriced calls alongside that figure.

- Record the target, ticket size, risk flags, commit and required checks. Compare like with like.
- Count first-pass failures, mechanical repairs, blocked reviews, owner interventions and repeat failures. Distinguish a tool failure from a code defect.
- Compare elapsed time by check, council findings, agent turns, cache reads and cost. Record missing observations as unknown. The dashboard’s recent averages are per call and may include several calls from one ticket.
- On routine tickets where formal verification is unnecessary, inspect tool history for avoidable reads of the formal-model skill. Compare these reads before and after the prompt change.
- Review missing counts and check durations before expanding support. A small sample can flag a defect but cannot establish typical savings.

## Delivery reliability baseline

Use the same selection criteria and observation window before and after a change.
Count calls made after the workflow ended and their share of known costs.
Compare total calls and costs as well. Moving a check inside the workflow
can lower the follow-up share without reducing the work. Confirm that passing
receipts match the actual PR head and record any differences from the merged commit.

## Recurring findings

[Factory Improvement](../skills/factory-improve/SKILL.md) now replays candidate checks locally and collects shadow evidence. Review the confirmed and false matches after ten eligible deliveries. Extend the detector catalogue when recurring findings lack a reliable check. Compare only confirmed savings with analysis costs.

## Follow-up options

| Improvement | When to revisit | Next step |
| --- | --- | --- |
| Project onboarding | Projects keep duplicating the same setup | Discover real CI commands and tool versions, compare them against the profile and propose a reviewed mapping. Keep commands under project control. |
| More test reports | A target needs a wrapper or returns an ambiguous total | Prioritise fresh Gradle/JUnit XML, Xcode result bundles, .NET TRX and multi-suite reports. Check for stale files, retries, cached suites and double counting. |
| Automatic fixes | The same mechanical correction repeatedly consumes an implementer turn | Try an opt-in formatter limited to changed files. Inspect the diff, reject unrelated edits, commit once and rerun required checks. Retain a clean worktree on failure. |
| More precise scope | Broad checks make routine tickets slow | Map changed files to modules, dependants and contracts. Keep mandatory CI and shared-state interactions. Measure the cost of incorrect exclusions. |
| Toolchain rules | Local and CI results disagree | Pin formatter and linter versions. Consider a baseline for legacy warnings and reject new problems. Evaluate dependency checks per stack. |
| Formal model budgets | A model times out or repeats work | Record per-configuration budgets, elapsed time, distinct states and queue growth. Report incomplete work, change the plan before retrying and preserve agreed bounds. |
| Quality telemetry | Fresh runs show which decisions need better evidence | Surface individual durations, missing checks, repeated rule violations and review findings caught earlier. Estimate savings only against a comparable baseline. |
| Shared extension | Several independent workflows need the same runner | Consider extracting the tested behaviour into a Swamp extension, preserving the existing receipt format. |
