---
name: pr-writeup
description: Prepare structured draft PR content and an optional Mermaid explainer from the ticket, committed diff and verification evidence.
---

# Draft the pull request

Read the ticket, binding decisions and final diff from the merge base. Return
the format requested by the caller. For `save_pr_writeup`, return a single JSON
object without fences or commentary.

1. Set `workItem`, a short `title`, `problem`, `change` and `needsFromOwner`.
2. Include each criterion in `criteriaCoverage` with `group`, `criterion` and
   `shownBy`. Name the exact test, check or remaining evidence gap.
3. The workflow supplies the verified commit, pass status, test count and mutation
   summary. For standalone `render_pr`, provide `verification` with `commitSha`,
   `passed` and `testCount` from the receipt. Use `null` for an unknown count.
   Include review roles, rounds, council table and outcome only when evidenced.
4. Use `leftForOwner` for release steps, deviations and residual risks. Include
   `notDoing`, `appetite` and measured `actualEffort` when available. For formal
   work link the model notes and state the bounds, affected rules and gaps.
5. For `explainer`, use `sequence`, `state`, `flow`, `domain` or `none` as
   `kind`. Use up to 12 nodes with unique IDs matching `^[a-z][a-z0-9_]{0,23}$`
   and 16 edges referencing those IDs by `from` and `to`. Give nodes and edges
   nonempty labels of up to 60 characters. Put up to five summary sentences of
   at most 240 characters each in `lines`. The renderer draws the diagram.

Leave publication to the authorised driver. The workflow confirms readiness
against the open PR head.

## Publication handoff

Leave publication to the authorised operator. Give them the exact
`publicationCommand` from the waiting delivery receipt. Its source is the
full verified SHA and its destination is `refs/heads/factory/<workItem>`.
Never substitute the current branch or `HEAD`. Use the specific publication
wait ID after opening or updating the PR. The factory verifies GitHub's actual
head independently. A changed commit needs new verification and reviews.
