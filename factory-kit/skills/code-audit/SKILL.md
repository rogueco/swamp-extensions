---
name: code-audit
description: Audit a repository or subsystem for concrete design, reliability, maintainability and test issues.
---

# Code and architecture audit

Trace the requested behaviour through its callers, state owners, dependencies and
tests. Check domain boundaries, circular dependencies, hidden shared state, error
handling, concurrency and missing regression coverage. Verify apparent problems
against the current code. Use the configured reviewers to cross-check findings
when available.

For comments and documentation, compare instructions with the code, actual
workflow inputs and test commands. Look for conflicting defaults, stale blockers
and workarounds. Identify which constraints protect a real invariant and which
just describe an earlier implementation.

Lead with the most consequential finding. For each issue give the severity,
file and line, concrete failure mode and a way to verify the correction. Use a
dependency diagram when it clarifies the affected paths.

For an audit with repairs, fix confirmed issues within scope and run the affected
checks. Report what changed and any remaining gaps. For an assessment alone,
rank the recommended fixes and include ticket-ready criteria where useful.
