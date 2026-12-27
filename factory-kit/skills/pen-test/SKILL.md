---
name: pen-test
description: Review security controls and regression coverage in an authorised repository or isolated test environment.
---

# Defensive Security Review & Pen-Test

Use this skill to perform a thorough, authorized white-box security assessment of a repository, API, client app, or automation pipeline.

## Rules of Engagement
- Operate strictly within authorized local repositories, staging/throwaway test environments, and isolated sandboxes.
- Keep production systems outside the assessment. Use synthetic data, protect credentials and preserve existing controls.

## Methodology
1. **Trust Boundary & Attack Surface Map (Mermaid):** Identify every entry point (HTTP/RPC, webhooks, CLI inputs, queues, file uploads, agent prompts/tools), auth boundary, and data store.
2. **Control review:**
   - **Authentication & Authorization:** Broken object-level auth (IDOR), privilege escalation, missing tenant isolation, token/session replay, weak JWT/signature validation.
   - **Injection & Deserialization:** SQL/NoSQL/command/template/prompt injection, path traversal, SSRF, unsafe parser defaults.
   - **Data & Secret Exposure:** PII/token leakage in logs, error responses, crash reports, screenshots, or caches.
   - **Concurrency & State Integrity:** TOCTOU races, double-spend / duplicate replay, partial failure leaving inconsistent invariants.
   - **Supply Chain & CI/CD:** Unpinned actions/dependencies, overly broad tokens, sandbox/tool-boundary escapes.
3. **Proof & Remediation:**
   - Support critical and high findings with code references, the impact and a safe regression test where feasible.
   - Provide the minimal, domain-consistent fix and the regression test that locks it down.

## Output Format (Minto + Diátaxis)
1. **Verdict & Risk Summary (answer first):** Immediate blockers vs. defense-in-depth hardening.
2. **Trust Boundary Diagram (Mermaid).**
3. **Verified Findings Table:** Severity, CWE/OWASP category, exact file/line, impact, and concrete fix.
4. **Follow-up Tickets:** Ready-to-run `ticket-outcome` items for remediation.
