---
name: outcome-verify
description: Independently check the ticket goal, acceptance criteria and scope against a candidate commit.
---

# Independent outcome review

Use a verifier from a different provider than the implementer. Read the goal,
criteria, scope exclusions, binding owner decisions and the actual diff.
Inspect relevant tests and available machine receipts. The initial delivery
review precedes final gates, so distinguish code coverage from an observed run.

For each criterion cite the relevant code and checks. Mark it `met` when the
evidence demonstrates the outcome, `unmet` when the implementation contradicts
it or omits it, or `unclear` when evidence remains insufficient. Identify the
specific missing evidence and check for changes outside the agreed scope.

Request revision if the goal is unmet, any criterion is unmet or unclear, or
the change crosses the agreed boundary. In a workflow review, end with one
unquoted line, `Verdict: approve` or `Verdict: revise`. If you could not do the
review, say why and end with `Verdict: not reviewed`. Standalone callers
can record the structured judgements through `verify_outcome`.
