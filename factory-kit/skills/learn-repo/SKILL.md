---
name: learn-repo
description: Map a project's code, CI and domain rules into its factory-kit.yaml profile and project-owned skills.
---

# Learn a repository
## Controller credential scanner

Record `secretScanner` from discovery. It lists the pinned Betterleaks
version, host platform and installation status. Run the setup skill's
`betterleaks.py` to verify synthetic clean and blocked samples. Keep
existing project and CI secret scanning checks in place.

## Static analysis discovery

For each target run `python3 -B <factory>/skills/learn-repo/discover.py <checkout>`.
Use the intended branch. Check each nested project, CI references, scripts and
`verifyWiring` against actual workflow calls. Report already enforced checks,
gaps, missing tools and the proposed scope. Include unrecognised stacks for
manual inspection. Never copy commands from a candidate into trusted gates
without review.

Use `--proposal` for a draft containing only supported adapters in observation
mode. Follow `skills/learn-repo/ANALYSIS.md` for baselines and enrolment.
On refresh compare with the existing profile, retain local rules, and avoid
adding duplicates. Discovery alone never installs tools or changes delivery.


## Discover the project

Read the repository instructions, build manifests, CI workflows, task definitions,
tests and relevant domain code. Identify the toolchain versions, target kind,
domain terms and boundaries around permissions, migrations, payments and events.
Check reference repositories and specifications when relevant and permitted.
Available telemetry can help identify repeated findings.

## Map checks to the target

- Extract the project's formatting, lint, type, build and test commands. Preserve
  mandatory CI checks. Give each a unique ID, kind and trusted check-only command
  in `stage5Gates`. Confirm that failures return nonzero and tests report a real
  executed count. Changed-file checks can use `FACTORY_BASE` and `FACTORY_HEAD`.
- For iOS, check simulator creation, test destination and deletion on every exit.
  Prefer an existing disposable runner. Otherwise use `FACTORY_SIMULATOR_RUNNER`
  as shown in the verification guide. Keep persistent owner devices out of gates.
- When the ticket requires multiple devices or repeat passes, identify the
  smallest check that reproduces the failure on the affected device. Record a
  named `testMatrices` entry in the trusted registry as described in
  `docs/verification.md`. Preserve the exact full-suite command in one leg.
- For affected ordering risks, map guarded functions and dependencies to formal
  models. Record the sync commit, critical invariants, retained mutations and
  expected violations. Select affected cases per ticket and retain the full suite.
- Identify recurring issues that a deterministic check can catch. Add a local
  review skill where project knowledge matters, such as transaction boundaries,
  outbox replay, mobile parity or accessibility.

## Apply the requested scope

For a proposal, show the suggested profile, supporting CI paths and unresolved
choices. For authorised setup, update `factory-kit.yaml` and the requested
project skills under `.agents/skills/<name>/SKILL.md`. Preserve existing local
settings and keep project customisations separate from the shared kit.

Include the lane, glossary, target kind, gates and any applicable `referenceRepo`
or `specDirs`. Give each local reviewer a scope, evidence requirements, severity
levels, score and final verdict consistent with the council-review skill.
Check that the delivery caller supplies the selected `stage5Gates` as `gates`.
