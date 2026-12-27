---
name: domain-design
description: Write the Domain Design Note for a delivery, mapping ticket criteria to code, risks and verification.
---

# Domain Design Note

Inspect the relevant code, tests and permitted dependencies. Trace cross-repository
contracts when the ticket depends on them. Use the project's glossary and name
the existing files and signatures the builder can reuse.

Return one Markdown note. Open with one to three sentences explaining the proposed
change and why it meets the goal. Follow with `Needs from you: none` or list genuine
product or permission decisions with a recommendation. Resolve implementation
questions from evidence in the repository.

## Decision record

Include one plain line in the note, with one JSON entry per proposed decision.

```text
Factory decisions: [{"category":"compatible-design","recommendation":"Reuse the refresh handler","reason":"It already checks the active account."}]
```

Use `implementation`, `naming`, `tests`, `compatible-design` and `review-fix`
for routine decisions. Escalate changed acceptance criteria (`acceptance`),
`paid-infrastructure`, `destructive-migration`, increases to the allowance
(`budget`) and unresolved choices (`other`). Include the question under
`Needs from you`. Never weaken security or verification. Finish independent
investigation and include implementation steps, tests and outstanding risks.

## Domain Design

Name the bounded context, owner of each state transition, invariants and value
types. Show how adapters translate external data and errors. For changes that
leave domain state untouched, explain what preserves the existing rules.

## How it meets the ticket

Use each group name exactly as written before the first colon in the criteria.
Map each criterion to observable behaviour and a specific test or check.
Include requirements supplied separately from the brief. State any proposed thresholds.

Classify the evidence for each criterion as a routine `tests` choice.
For new behaviour show what is missing on the baseline. For a bug reproduce
the defect. Both tests should fail for the intended reason before the change
and pass afterwards. For behaviour that must stay the same, plan a guard
that passes on both versions and fails under a deliberate regression.
Split mixed criteria into separate checks. If a binding instruction explicitly
rules out that evidence, identify the conflict and ask for a decision unless
the owner has already resolved it. Never silently change a requirement.

## Blast Radius & Risks

Check affected callers and consumers, permissions, privacy, performance and
failure paths. Include accessibility and interaction checks for UI changes.
Consider competing writes and late results, including unchanged dependencies.
Use the configured planning reviewers where available and incorporate concrete
fixes. Check these risks directly when working alone.

Name the ordinary tests. When formal verification applies, use the formal-model
skill. State the affected invariants, failing sequences, bounds, exclusions,
mutations and expected violations. Reserve time for final verification. Include
one `FORMAL_MODEL` line per new supported model and a regression for each known defect.

## Build Steps

Give a short numbered plan with paths and relevant types or signatures. For medium
and large tickets separate core work and unit tests from integration, compatibility
and failure cases. Check the headings and group coverage before returning the note.
In factory-deliver the lead is read-only and the workflow saves and validates the reply.

## Owner approval

The read-only lead never sends decisions. In a controller session, present the
saved proposal, binding decisions and recommendation in plain language.
In unattended Full Delivery, choose and record the recommended in-scope
behaviour using the ticket, binding decisions and project conventions.
Prefer compatible, reversible options. Mark a genuine conflict explicitly.
The controller parks the ticket without requesting a reply.
For Guided and Delegated decisions requiring the owner, use the [attending agent procedure](../setup-factory/SKILL.md#factory-kit-design-decisions).
A supplied note skips initial drafting. The same decision rules still apply.
Keep later build observations in a separate work log. If scope or a binding
decision changes, present the revised design for a new decision.
