import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { checkDesignNote, checkTicket, ticketCoverage } from "./_lib/writing_check.ts";
import { renderMermaidSection } from "./_lib/mermaid.ts";
import { evaluateScorecard, medianWithUnknowns, unionIntervalsMs } from "./_lib/eval_scorecard.ts";
import {
  evaluateCouncil,
  evaluateOutcomeVerification,
  resolveOrchestration,
} from "./_lib/orchestration.ts";
import {
  aggregateChunkVerdicts,
  callGemini,
  chunkDiffByFile,
  DIFF_EXCLUDE_PATHSPECS,
  extractReviewVerdict,
  geminiDeps,
  parseAgyJsonOutput,
  parseCodexReview,
  sumReviewUsage,
} from "./_lib/gemini_client.ts";
import { callCopilotCli, copilotDeps } from "./_lib/copilot_client.ts";
import { evaluateGates } from "./_lib/gates.ts";
import { runHygieneCheck } from "./_lib/hygiene_check.ts";
import { evaluateDeliveryTerminalState, renderPrMarkdown } from "./factory_kit.ts";

Deno.test("checkTicket passes a well-formed Minto/EARS/Shape Up ticket", () => {
  const result = checkTicket({
    goal: "An operator can pause scheduled notifications without dropping pending security alerts.",
    criteria: [
      "Operator control: When the operator pauses notifications, no new marketing messages are queued.",
      "Operator control: While notifications are paused, the admin panel displays the paused state.",
      "Security priority: If a security alert is triggered while paused, it is still sent immediately.",
    ],
    outOfScope: "Editing notification templates or changing retry backoffs.",
    watchOutFor: "Shared queue workers between marketing and security lanes.",
    appetite: "Half a day, direct lane.",
  });

  assertEquals(result.passed, true);
  assertEquals(result.stats.errorCount, 0);
  assertEquals(result.stats.groupCount, 2);
});

Deno.test("checkTicket catches missing goal, missing group prefix, and duplicate criteria", () => {
  const result = checkTicket({
    goal: "",
    criteria: [
      "No group prefix here.",
      "Dup: When X happens, Y follows.",
      "Dup: When X happens, Y follows.",
    ],
    outOfScope: "",
  });

  assertEquals(result.passed, false);
  const codes = result.findings.map((f) => f.code);
  assertEquals(codes.includes("ticket.goal.missing"), true);
  assertEquals(codes.includes("ticket.criterion.missing-group"), true);
  assertEquals(codes.includes("ticket.criterion.duplicate"), true);
  assertEquals(codes.includes("ticket.out-of-scope.missing"), true);
});

Deno.test("checkDesignNote validates Minto top, Needs from you, ticket groups, and DDD section", () => {
  const ok = checkDesignNote({
    ticketGroups: ["Operator control", "Security priority"],
    requireDdd: true,
    markdown: `# Pause notifications

Add a PauseState value object on the NotificationLane aggregate so operators can halt marketing dispatches while security alerts bypass the pause.

**Needs from you:** none.

## Domain Design
Bounded context: Notifications. Aggregate: NotificationLane enforces the invariant that security alerts never check PauseState.

## How it meets the ticket
- Operator control: PauseState toggled via pause/resume commands.
- Security priority: Security lane bypasses pause check.

## Blast Radius & Risks
Only touches NotificationLane and its admin endpoint.
`,
  });
  assertEquals(ok.passed, true);
});

Deno.test("renderMermaidSection draws valid sequence diagram and gracefully skips invalid specs", () => {
  const good = renderMermaidSection({
    kind: "sequence",
    nodes: [
      { id: "op", label: "Operator" },
      { id: "lane", label: "NotificationLane" },
    ],
    edges: [{ from: "op", to: "lane", label: "pause()" }],
    lines: ["Operator pauses the marketing lane without blocking security alerts."],
  });
  assertEquals(good.markdown !== null, true);
  assertStringIncludes(good.markdown!, "sequenceDiagram");
  assertStringIncludes(good.markdown!, "op->>lane: pause()");

  const badEdge = renderMermaidSection({
    kind: "flow",
    nodes: [{ id: "a", label: "A" }],
    edges: [{ from: "a", to: "missing", label: "oops" }],
  });
  assertEquals(badEdge.markdown, null);

  const skipped = renderMermaidSection({
    kind: "none",
    noDiagramReason: "copy-only",
  });
  assertEquals(skipped.markdown, null);
  assertEquals(skipped.reason, "copy-only");
});

Deno.test("renderPrMarkdown produces Minto/EARS/Diataxis PR with Mermaid explainer", () => {
  const pr = renderPrMarkdown({
    workItem: "proj-42",
    title: "Pause marketing notifications safely",
    problem: "Operators had no way to halt marketing mail during incidents.",
    change: "Added PauseState to NotificationLane while keeping security alerts unblocked.",
    criteriaCoverage: [
      {
        group: "Operator control",
        criterion: "When paused, no new marketing messages are queued.",
        shownBy: "notification_lane_test.ts",
      },
    ],
    verification: {
      commitSha: "abcdef1234567",
      passed: true,
      testCount: 42,
      reviewRoles: ["ddd", "security", "engineering"],
      reviewRounds: 2,
    },
    explainer: {
      kind: "domain",
      nodes: [
        { id: "lane", label: "NotificationLane" },
        { id: "state", label: "PauseState" },
      ],
      edges: [{ from: "lane", to: "state", label: "enforces" }],
      lines: ["NotificationLane owns PauseState."],
    },
    notDoing: "Template edits.",
    appetite: "Half day",
    actualEffort: "18 minutes, 2 review rounds",
  });

  assertEquals(pr.hasMermaid, true);
  assertStringIncludes(pr.title, "proj-42:");
  assertStringIncludes(pr.body, "## 1. It does what the ticket asked");
  assertStringIncludes(pr.body, "## How it works");
  assertStringIncludes(pr.body, "flowchart TD");
});

Deno.test("evaluateScorecard keeps unknowns explicit and unionIntervalsMs merges overlap", () => {
  const card = {
    id: "test-card",
    version: 1,
    criteria: [
      { id: "passed", description: "Checks passed", rule: { op: "isTrue", path: "checks.ok" } },
      { id: "cost", description: "Cost known", rule: { op: "lte", path: "cost.usd", value: 10 } },
    ],
  };

  const withUnknown = evaluateScorecard({ checks: { ok: true } }, card);
  assertEquals(withUnknown.verdict, "unknown");
  assertEquals(withUnknown.score, { passed: 1, failed: 0, unknown: 1, of: 2 });

  const merged = unionIntervalsMs([
    [100, 300],
    [200, 500],
    [600, 700],
  ]);
  assertEquals(merged, 500);

  const stats = medianWithUnknowns([10, null, 30, undefined, 20]);
  assertEquals(stats, { median: 20, min: 10, max: 30, known: 3, unknown: 2 });
});

Deno.test("resolveOrchestration drives lead, planAdversaries, and implementer from one family and keeps council/outcome cross-provider", () => {
  const neonRun = resolveOrchestration({ driver: "neon", targetKind: "frontend" });
  assertEquals(neonRun.lead.model, "gemini-4-neon");
  assertEquals(neonRun.lead.effort, "high");
  assertEquals(neonRun.implementer.model, "gemini-4-neon");
  assertEquals(neonRun.implementer.effort, "low");
  assertEquals(neonRun.planAdversaries.length, 4);
  assertEquals(
    neonRun.planAdversaries.every((a) => a.provider === "google" && a.effort === "medium"),
    true,
  );
  assertEquals(neonRun.outcomeVerifier.provider !== "google", true);
  assertEquals(neonRun.outcomeVerifier.model, "claude-fable-5-2");
  assertEquals(neonRun.outcomeVerifier.effort, "medium");
  assertEquals(neonRun.distinctProviders, 3);

  const pentest = resolveOrchestration({
    driver: "fable",
    mode: "pen-test",
    sensitive: true,
  });
  assertEquals(pentest.lead.model, "claude-fable-5-2");
  assertEquals(pentest.maxRounds, 5);
  assertEquals(pentest.council.some((s) => s.lens === "pen-test"), true);
});

Deno.test("evaluateCouncil iterates on high findings, converges when clean, and escalates at cap", () => {
  const iter = evaluateCouncil({
    round: 1,
    maxRounds: 4,
    minScore: 8,
    reviews: [
      {
        seat: "ddd-architect",
        lens: "ddd",
        model: "opus-5.6",
        effort: "xhigh",
        score: 9,
        verdict: "approve",
        findings: [],
      },
      {
        seat: "security-adversary",
        lens: "security",
        model: "gpt-6.2-sol",
        effort: "high",
        score: 6,
        verdict: "revise",
        findings: [{
          id: "sec-1",
          severity: "high",
          summary: "Missing tenant check",
          resolved: false,
        }],
      },
    ],
  });
  assertEquals(iter.decision, "iterate");
  assertEquals(iter.unresolvedHigh, 1);

  const escalated = evaluateCouncil({
    round: 4,
    maxRounds: 4,
    minScore: 8,
    reviews: [
      {
        seat: "security-adversary",
        lens: "security",
        model: "gpt-6.2-sol",
        effort: "high",
        score: 6,
        verdict: "revise",
        findings: [{ id: "sec-1", severity: "high", summary: "Still open", resolved: false }],
      },
    ],
  });
  assertEquals(escalated.decision, "escalate");

  const converged = evaluateCouncil({
    round: 2,
    maxRounds: 4,
    minScore: 8,
    reviews: [
      {
        seat: "ddd-architect",
        lens: "ddd",
        model: "opus-5.6",
        effort: "xhigh",
        score: 9,
        verdict: "approve",
        findings: [],
      },
      {
        seat: "security-adversary",
        lens: "security",
        model: "gpt-6.2-sol",
        effort: "high",
        score: 9,
        verdict: "approve",
        findings: [{ id: "sec-1", severity: "high", summary: "Fixed", resolved: true }],
      },
    ],
  });
  assertEquals(converged.decision, "converged");
  assertStringIncludes(
    converged.summaryTableMarkdown,
    "| ddd-architect | ddd | opus-5.6 (xhigh) | 9/10 | approve | 0/0/0 |",
  );
});

Deno.test("outcome verification enforces cross-provider rule and checks all criteria", () => {
  assertThrows(
    () =>
      evaluateOutcomeVerification({
        implementerProvider: "anthropic",
        verifierProvider: "anthropic",
        verifierModel: "opus-5.6",
        goalMet: true,
        criteria: [{ criterion: "C1", status: "met", evidence: "test_1" }],
        summary: "Self-checked",
      }),
    Error,
    "cross-provider",
  );

  const ok = evaluateOutcomeVerification({
    implementerProvider: "anthropic",
    verifierProvider: "google",
    verifierModel: "gemini-4-neon",
    goalMet: true,
    criteria: [
      { criterion: "Operator pauses marketing", status: "met", evidence: "lane_test.ts:14" },
      { criterion: "Security alerts bypass pause", status: "met", evidence: "lane_test.ts:42" },
    ],
    outOfScopeViolations: [],
    summary: "All EARS criteria verified against diff and test receipts.",
  });
  assertEquals(ok.passed, true);
  assertEquals(ok.metCount, 2);

  const scopeCreep = evaluateOutcomeVerification({
    implementerProvider: "anthropic",
    verifierProvider: "openai",
    verifierModel: "gpt-6.2-sol",
    goalMet: true,
    criteria: [{ criterion: "C1", status: "met", evidence: "test_1" }],
    outOfScopeViolations: ["Modified email template copy listed in Not doing"],
    summary: "Criteria met but crossed Not doing boundary.",
  });
  assertEquals(scopeCreep.passed, false);
  assertEquals(scopeCreep.outOfScopeCount, 1);
});

Deno.test("planAdversaries stay in the driver family at medium effort and add accessibility-ux for frontend/mobile", () => {
  const backend = resolveOrchestration({
    driver: "opus",
    targetKind: "backend",
  });
  assertEquals(backend.planAdversaries.length, 3);
  assertEquals(
    backend.planAdversaries.every((a) => a.provider === "anthropic" && a.effort === "medium"),
    true,
  );
  assertEquals(backend.planAdversaries.some((a) => a.lens === "accessibility-ux"), false);

  const mobile = resolveOrchestration({
    driver: "sol",
    targetKind: "mobile",
  });
  assertEquals(mobile.planAdversaries.length, 4);
  assertEquals(
    mobile.planAdversaries.every((a) => a.provider === "openai" && a.effort === "medium"),
    true,
  );
  assertEquals(mobile.planAdversaries.some((a) => a.lens === "accessibility-ux"), true);
});

Deno.test("formal checks follow declared ordering, database and sensitive risks across sizes", () => {
  for (const complexity of ["xs", "small", "medium", "large"] as const) {
    const routine = resolveOrchestration({ complexity });
    assertEquals(routine.requireTla, false);
    assertEquals(routine.requireDesignNote, true);
    for (const risk of [{ orderingRisk: true }, { sensitive: true }, { touchesDatabase: true }]) {
      const scoped = resolveOrchestration({ complexity, ...risk });
      assertEquals(scoped.requireTla, true);
      assertEquals(scoped.requireDesignNote, true);
      assertEquals(scoped.requireOutcomeVerify, true);
    }
  }
});

Deno.test("small tickets use single-family code adversaries and support 2-provider fallback", () => {
  const smallUi = resolveOrchestration({
    driver: "neon",
    complexity: "small",
    targetKind: "frontend",
  });
  assertEquals(smallUi.useCouncil, false);
  assertEquals(smallUi.requireTla, false);
  assertEquals(smallUi.planAdversaries.length, 4);
  assertEquals(smallUi.council.every((s) => s.provider === "google"), true);
  assertEquals(smallUi.outcomeVerifier.provider !== "google", true);

  const smallDb = resolveOrchestration({
    driver: "opus",
    complexity: "small",
    touchesDatabase: true,
  });
  assertEquals(smallDb.requireTla, true);

  const twoProviders = resolveOrchestration({
    driver: "opus",
    complexity: "large",
    availableProviders: ["anthropic", "openai"],
  });
  assertEquals(twoProviders.useCouncil, true);
  assertEquals(twoProviders.distinctProviders, 2);
  assertEquals(twoProviders.outcomeVerifier.provider, "openai");
});

Deno.test("provider fallback ladder degrades 3 -> 2 -> 1 transparently without blocking", () => {
  const two = resolveOrchestration({
    driver: "opus",
    complexity: "large",
    availableProviders: ["anthropic", "google"],
  });
  assertEquals(two.distinctProviders, 2);
  assertEquals(two.outcomeVerifier.provider, "google");
  assertEquals(two.crossProviderOutcome, true);
  assertEquals(two.degradationNotices.length, 1);

  const one = resolveOrchestration({
    driver: "neon",
    complexity: "large",
    availableProviders: ["google"],
  });
  assertEquals(one.distinctProviders, 1);
  assertEquals(one.outcomeVerifier.provider, "google");
  assertEquals(one.crossProviderOutcome, false);
  assertEquals(one.degradationNotices.length, 2);

  const fallbackVerify = evaluateOutcomeVerification({
    implementerProvider: "google",
    verifierProvider: "google",
    verifierModel: "gemini-4-neon",
    allowSameProviderFallback: true,
    goalMet: true,
    criteria: [{ criterion: "C1", status: "met", evidence: "test_1" }],
    summary: "Verified with single-provider fallback.",
  });
  assertEquals(fallbackVerify.passed, true);
  assertEquals(fallbackVerify.crossProvider, false);
});

Deno.test("xs UI tickets keep a design record and focused review without automatic TLA+", () => {
  const xsUi = resolveOrchestration({
    driver: "neon",
    complexity: "xs",
    targetKind: "frontend",
  });
  assertEquals(xsUi.requireDesignNote, true);
  assertEquals(xsUi.requireOutcomeVerify, false);
  assertEquals(xsUi.requireTla, false);
  assertEquals(xsUi.useCouncil, false);
  assertEquals(xsUi.planAdversaries.length, 0);
  assertEquals(xsUi.council.length, 1);
  assertEquals(xsUi.council[0].lens, "accessibility-ux");
  assertEquals(xsUi.council[0].effort, "medium");
});

Deno.test("runHygieneCheck blocks leaked secrets, flags stale/history comments, and auto-upgrades xs on DB/auth edits", () => {
  const dirty = runHygieneCheck({
    declaredComplexity: "xs",
    changedFiles: ["src/ui/LoginButton.tsx", "migrations/0001_example_auth.sql"],
    addedLines: [
      {
        file: "src/ui/LoginButton.tsx",
        line: 12,
        text: "// Previously used for PROJ-122 temporary hack",
      },
      {
        file: "src/config.ts",
        line: 4,
        text: "ghp_" + "x".repeat(36),
      },
    ],
  });

  assertEquals(dirty.passed, false);
  assertEquals(dirty.secretFindings, 1);
  assertEquals(dirty.commentFindings, 2);
  assertEquals(dirty.scopeUpgradeRequired, true);
  assertEquals(dirty.upgradedComplexity, "medium");
  assertEquals(dirty.upgradedRequireTla, true);

  const clean = runHygieneCheck({
    declaredComplexity: "xs",
    changedFiles: ["src/ui/LoginButton.tsx"],
    addedLines: [
      {
        file: "src/ui/LoginButton.tsx",
        line: 8,
        text: "export const LoginButton = () => <button>Sign in</button>;",
      },
    ],
  });
  assertEquals(clean.passed, true);
  assertEquals(clean.scopeUpgradeRequired, false);
  assertEquals(clean.upgradedComplexity, "xs");
});

Deno.test("renderPrMarkdown embeds before/after visual screenshots when provided", () => {
  const pr = renderPrMarkdown({
    workItem: "web-14",
    title: "Tighten sign-in button spacing",
    problem: "Sign-in button clipped on narrow viewports.",
    change: "Adjusted horizontal padding to 16px.",
    verification: {
      commitSha: "1234567",
      passed: true,
      testCount: 12,
      reviewRoles: ["accessibility-ux"],
      reviewRounds: 1,
    },
    screenshots: [
      {
        label: "Sign-in narrow viewport",
        beforeUrl: "https://example.com/before.png",
        afterUrl: "https://example.com/after.png",
      },
    ],
  });
  assertStringIncludes(pr.body, "## Visual Changes");
  assertStringIncludes(pr.body, "| Before | After |");
  assertStringIncludes(pr.body, "https://example.com/after.png");
});

Deno.test("evaluateGates enforces zero-LLM Stage 05 CI gates and rejects zero-test passes", () => {
  const green = evaluateGates({
    commitSha: "e4a91c2",
    receipts: [
      { id: "fmt", kind: "fmt", command: "cargo fmt --check", exitCode: 0, durationMs: 800 },
      {
        id: "clippy",
        kind: "lint",
        command: "cargo clippy -- -D warnings",
        exitCode: 0,
        durationMs: 4200,
      },
      {
        id: "test",
        kind: "test",
        command: "cargo test",
        exitCode: 0,
        durationMs: 12000,
        testCount: 3014,
      },
      {
        id: "tla",
        kind: "tla",
        command: "bash formal/check.sh",
        exitCode: null,
        skippedReason: "not-applicable",
      },
    ],
  });
  assertEquals(green.passed, true);
  assertEquals(green.totalTestsRun, 3014);
  assertEquals(green.skippedGates, ["tla"]);
  assertStringIncludes(green.summaryMarkdown, "**clippy** (`lint`): pass");

  const red = evaluateGates({
    commitSha: "e4a91c2",
    receipts: [
      {
        id: "clippy",
        kind: "lint",
        command: "cargo clippy -- -D warnings",
        exitCode: 1,
        durationMs: 2100,
      },
      {
        id: "test",
        kind: "test",
        command: "cargo test --filter bogus",
        exitCode: 0,
        durationMs: 500,
        testCount: 0,
      },
    ],
  });
  assertEquals(red.passed, false);
  assertEquals(red.failedGates.length, 2);
});

Deno.test("Gemini errors never echo the provider response or API key", async () => {
  const origFetch = geminiDeps.fetch;
  try {
    geminiDeps.fetch = (() =>
      Promise.resolve(
        new Response("private payload with test-key", { status: 400 }),
      )) as typeof fetch;
    const error = await assertRejects(() =>
      callGemini({
        apiKey: "test-key",
        systemInstruction: "Verify outcome",
        prompt: "Check diff",
      }), Error);
    assertEquals(error.message, "Gemini API error (400)");
  } finally {
    geminiDeps.fetch = origFetch;
  }
});

Deno.test("callGemini parses response usage and flags 429 as capacityStop without throwing", async () => {
  const origFetch = geminiDeps.fetch;
  try {
    geminiDeps.fetch = (() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            candidates: [{
              content: { parts: [{ text: "Outcome verified: all 7 criteria met." }] },
            }],
            usageMetadata: { promptTokenCount: 12000, candidatesTokenCount: 450 },
          }),
          { status: 200 },
        ),
      )) as typeof fetch;

    const ok = await callGemini({
      apiKey: "test-key",
      model: "gemini-2.5-pro",
      systemInstruction: "Verify outcome",
      prompt: "Check diff",
    });
    assertEquals(ok.capacityStop, false);
    assertEquals(ok.inputTokens, 12000);
    assertEquals(ok.outputTokens, 450);
    assertStringIncludes(ok.text, "all 7 criteria met");

    geminiDeps.fetch = (() =>
      Promise.resolve(new Response("rate limited", { status: 429 }))) as typeof fetch;
    const limited = await callGemini({
      apiKey: "test-key",
      systemInstruction: "Verify outcome",
      prompt: "Check diff",
    });
    assertEquals(limited.capacityStop, true);
  } finally {
    geminiDeps.fetch = origFetch;
  }
});

Deno.test("runHygieneCheck does not flag SHA-256, UTF-8, or RFC-7636 as ticket IDs", () => {
  const res = runHygieneCheck({
    declaredComplexity: "small",
    changedFiles: ["src/auth.rs"],
    addedLines: [
      {
        file: "src/auth.rs",
        line: 1,
        text: "// Store SHA-256 digest per RFC-7636 using UTF-8 bytes.",
      },
    ],
  });
  assertEquals(res.passed, true);
  assertEquals(res.commentFindings, 0);
});

Deno.test("runHygieneCheck auto-triggers TLA+ on EDA outbox and consumer paths", () => {
  const eda = runHygieneCheck({
    declaredComplexity: "xs",
    changedFiles: ["internal/outbox/relay.go"],
    addedLines: [{
      file: "internal/outbox/relay.go",
      line: 10,
      text: "func PublishNext() error {",
    }],
  });
  assertEquals(eda.passed, true);
  assertEquals(eda.scopeUpgradeRequired, true);
  assertEquals(eda.upgradedComplexity, "medium");
  assertEquals(eda.upgradedRequireTla, true);
});

Deno.test("astra driver uses gpt-6.3-astra as OpenAI default across lead, plan/impl, and council", () => {
  const astraDefault = resolveOrchestration({
    driver: "astra",
    complexity: "large",
  });
  assertEquals(astraDefault.lead.model, "gpt-6.3-astra");
  assertEquals(astraDefault.lead.effort, "high");
  assertEquals(astraDefault.implementer.model, "gpt-6.3-astra");
  assertEquals(astraDefault.implementer.effort, "low");
  assertEquals(
    astraDefault.planAdversaries.every((a) => a.model === "gpt-6.3-astra" && a.effort === "medium"),
    true,
  );
  assertEquals(
    astraDefault.council.find((s) => s.provider === "anthropic")?.model,
    "claude-opus-5-6",
  );
  assertEquals(astraDefault.council.find((s) => s.provider === "anthropic")?.effort, "high");
  assertEquals(astraDefault.council.find((s) => s.provider === "openai")?.model, "gpt-6.3-astra");
  assertEquals(astraDefault.council.find((s) => s.provider === "openai")?.effort, "medium");
  assertEquals(astraDefault.council.find((s) => s.provider === "google")?.model, "gemini-4-neon");
  assertEquals(astraDefault.outcomeVerifier.model, "gemini-4-neon");
  assertEquals(astraDefault.outcomeVerifier.effort, "medium");

  const astraNoGoogle = resolveOrchestration({
    driver: "astra",
    complexity: "large",
    availableProviders: ["openai", "anthropic"],
  });
  assertEquals(astraNoGoogle.outcomeVerifier.model, "claude-fable-5-2");
  assertEquals(astraNoGoogle.outcomeVerifier.effort, "medium");
});

Deno.test("parseAgyJsonOutput reads real agy response key and rejects empty responses", () => {
  const realSample = [
    "warning: --mode plan has no effect while slash command expansion is disabled.",
    JSON.stringify({
      conversation_id: "c43e736b",
      status: "SUCCESS",
      response: "Approve 9/10 — all criteria met.\n",
      usage: { input_tokens: 16494, output_tokens: 24 },
    }),
  ].join("\n");

  const pretty = JSON.stringify({ status: "SUCCESS", response: "Complete" }, null, 2);
  assertEquals(parseAgyJsonOutput("warning: disabled\n" + pretty).text, "Complete");
  assertThrows(() => parseAgyJsonOutput(pretty + "\n" + pretty), Error, "non-JSON");
  const parsed = parseAgyJsonOutput(realSample);
  assertEquals(parsed.text, "Approve 9/10 — all criteria met.");
  assertEquals(parsed.inputTokens, 16494);
  assertEquals(parsed.outputTokens, 24);

  assertThrows(
    () =>
      parseAgyJsonOutput(
        JSON.stringify({
          status: "SUCCESS",
          response: "   ",
          usage: { input_tokens: 100, output_tokens: 0 },
        }),
      ),
    Error,
    "empty response body",
  );
});

Deno.test("driver selection is predictable: opus stays claude-opus-5-6 and never silently upgrades to fable", () => {
  const opusRun = resolveOrchestration({ driver: "opus", complexity: "large" });
  assertEquals(opusRun.lead.model, "claude-opus-5-6");
  assertEquals(opusRun.lead.effort, "high");
  assertEquals(opusRun.implementer.model, "claude-opus-5-6");

  const fableRun = resolveOrchestration({ driver: "fable", complexity: "large" });
  assertEquals(fableRun.lead.model, "claude-fable-5-2");
  assertEquals(fableRun.implementer.model, "claude-opus-5-6");

  const solRun = resolveOrchestration({ driver: "sol", complexity: "large" });
  assertEquals(solRun.lead.model, "gpt-6.2-sol");
});

Deno.test("extractReviewVerdict fails closed on tool-aborted replies and parses explicit verdicts", () => {
  assertThrows(
    () =>
      extractReviewVerdict(
        "I'm starting the independent outcome verification. First, I'll check the worktree git state and run tests.",
      ),
    Error,
    "no explicit APPROVE/REVISE verdict",
  );

  const ok = extractReviewVerdict("All criteria met.\n\nVERDICT: APPROVE (Score: 9/10)");
  assertEquals(ok.verdict, "approve");
  assertEquals(ok.score, 9);

  const rev = extractReviewVerdict('{"verdict": "revise", "score": 6, "summary": "Missing test"}');
  assertEquals(rev.verdict, "revise");
  assertEquals(rev.score, 6);
});

Deno.test("small non-sensitive tickets use medium lead effort while medium/large keep high", () => {
  const small = resolveOrchestration({ driver: "opus", complexity: "small" });
  assertEquals(small.lead.effort, "medium");

  const smallSensitive = resolveOrchestration({
    driver: "opus",
    complexity: "small",
    sensitive: true,
  });
  assertEquals(smallSensitive.lead.effort, "high");

  const large = resolveOrchestration({ driver: "opus", complexity: "large" });
  assertEquals(large.lead.effort, "high");
});

Deno.test("runHygieneCheck flags lint/type suppressions across TS, Go, and C#/.NET", () => {
  const res = runHygieneCheck({
    declaredComplexity: "small",
    changedFiles: ["src/service.ts", "Api/Controller.cs", "pkg/handler.go"],
    addedLines: [
      { file: "src/service.ts", line: 10, text: "// @ts-ignore quick bypass" },
      { file: "Api/Controller.cs", line: 22, text: "#pragma warning disable CS8602" },
      { file: "pkg/handler.go", line: 40, text: "x := foo() //nolint:errcheck" },
    ],
  });
  assertEquals(res.passed, true);
  assertEquals(res.commentFindings, 3);
  assertEquals(res.findings.every((f) => f.code === "comment.lint-suppression"), true);
});

Deno.test("quoted lint examples are inert and trailing directives remain visible", () => {
  const lines = [
    'const fixture = "// @ts-ignore";',
    "const fixture = '#pragma warning disable CS8602';",
    "const fixture = `//nolint:errcheck`;",
    'const result = "text"; // eslint-disable-line no-unused-vars',
    "/* eslint-disable no-console */",
    "#[allow(dead_code)]",
  ];
  const report = runHygieneCheck({
    addedLines: lines.map((text, i) => ({ file: "sample.ts", line: i + 1, text })),
  });
  assertEquals(report.findings.map((f) => f.line), [4, 5, 6]);
  assertEquals(report.passed, true);
});

Deno.test("callCopilotCli parses fail-closed review verdicts and handles 429 capacityStop", async () => {
  const origExec = copilotDeps.exec;
  try {
    copilotDeps.exec = () =>
      Promise.resolve({
        success: true,
        code: 0,
        stdout: "Checked authz boundaries.\nVERDICT: REVISE (Score: 7/10)",
        stderr: "",
      });
    const rev = await callCopilotCli({
      workingDir: "/tmp",
      model: "gpt-6.3-astra",
      readOnly: true,
      requireVerdict: true,
      prompt: "Review diff",
    });
    assertEquals(rev.verdict, "revise");
    assertEquals(rev.score, 7);
    assertEquals(rev.needsRepair, true);

    copilotDeps.exec = () =>
      Promise.resolve({
        success: false,
        code: 1,
        stdout: "",
        stderr: "HTTP 429 rate limit exceeded",
      });
    const cap = await callCopilotCli({
      workingDir: "/tmp",
      model: "gpt-6.3-astra",
      readOnly: true,
      requireVerdict: true,
      prompt: "Review diff",
    });
    assertEquals(cap.capacityStop, true);
  } finally {
    copilotDeps.exec = origExec;
  }
});

Deno.test("review chunks preserve all UTF-8 bytes, including long lines in oversized files", () => {
  assertEquals(DIFF_EXCLUDE_PATHSPECS, []);
  const f1 = `diff --git a/src/a.ts b/src/a.ts\n+${"a".repeat(80)}`;
  const f2 = `diff --git a/src/b.ts b/src/b.ts\n+${"b".repeat(80)}`;
  const f3 = `diff --git a/src/c.ts b/src/c.ts\n+${"☀️".repeat(80)}\n+last line  \n`;
  const patch = [f1, f2, f3].join("\n");
  const res = chunkDiffByFile(patch, 200);
  assertEquals(res.chunks.map((c) => c.patch).join(""), patch);
  assertEquals(res.chunks.every((c) => new TextEncoder().encode(c.patch).length <= 200), true);
  assertEquals(res.chunks[0].files, ["src/a.ts"]);
  assertEquals(res.chunks[1].files, ["src/b.ts"]);
  assertEquals(res.reviewedFiles, ["src/a.ts", "src/b.ts", "src/c.ts"]);
  assertEquals(res.truncatedFiles, []);
  assertThrows(() => chunkDiffByFile("☀", 2), Error, "smaller than a character");
});

Deno.test("renderPrMarkdown accepts string outcomeVerification without crashing schema", () => {
  const pr = renderPrMarkdown({
    workItem: "ex-101",
    title: "Check document status",
    problem: "Archived files appeared in search.",
    change: "Exclude archived files.",
    verification: {
      commitSha: "abcdef1",
      passed: true,
      testCount: 42,
      reviewRoles: ["ddd", "security", "engineering"],
      reviewRounds: 1,
    },
    outcomeVerification: "Passed (9/10) — all EARS criteria verified against diff.",
  });
  assertStringIncludes(pr.body, "Passed (9/10) — all EARS criteria verified against diff.");
});

Deno.test("evaluateDeliveryTerminalState distinguishes review-incomplete, changes-required, verified, and pr-ready", () => {
  assertEquals(
    evaluateDeliveryTerminalState({
      workItem: "w1",
      reviewIncomplete: true,
      unresolvedRevision: false,
      checksPassed: true,
      prWriteupReady: true,
    }).state,
    "review-incomplete",
  );
  assertEquals(
    evaluateDeliveryTerminalState({
      workItem: "w2",
      reviewIncomplete: false,
      unresolvedRevision: true,
      checksPassed: true,
      prWriteupReady: true,
    }).state,
    "changes-required",
  );
  assertEquals(
    evaluateDeliveryTerminalState({
      workItem: "w3",
      reviewIncomplete: false,
      unresolvedRevision: false,
      checksPassed: true,
      prWriteupReady: false,
    }).state,
    "verified",
  );
  for (const prHeadSha of [undefined, "b".repeat(40)]) {
    assertEquals(
      evaluateDeliveryTerminalState({
        workItem: "w4",
        reviewIncomplete: false,
        unresolvedRevision: false,
        checksPassed: true,
        prWriteupReady: true,
        verifiedSha: "a".repeat(40),
        prHeadSha,
      }).state,
      "verified",
    );
  }
  const ready = evaluateDeliveryTerminalState({
    verifiedSha: "a".repeat(40),
    prHeadSha: "a".repeat(40),
    workItem: "w4",
    reviewIncomplete: false,
    unresolvedRevision: false,
    checksPassed: true,
    prWriteupReady: true,
  });
  assertEquals(ready.state, "pr-ready");
  assertEquals(ready.prReady, true);
});

Deno.test("aggregateChunkVerdicts requires every chunk to approve and uses lowest score", () => {
  const mixed = aggregateChunkVerdicts([
    "Looks clean.\nVERDICT: APPROVE (Score: 9/10)",
    "Found SQL injection.\nVERDICT: REVISE (Score: 3/10)",
  ]);
  assertEquals(mixed.verdict, "revise");
  assertEquals(mixed.score, 3);
  assertEquals(mixed.reviewIncomplete, false);

  const incomplete = aggregateChunkVerdicts([
    "Looks clean.\nVERDICT: APPROVE (Score: 9/10)",
    "I'm starting by checking git diff...",
  ]);
  assertEquals(incomplete.verdict, "revise");
  assertEquals(incomplete.reviewIncomplete, true);

  const allOk = aggregateChunkVerdicts([
    "Clean.\nVERDICT: APPROVE (Score: 9/10)",
    "Solid.\nVERDICT: APPROVE (Score: 8/10)",
  ]);
  assertEquals(allOk.verdict, "approve");
  assertEquals(allOk.score, 8);
  assertEquals(allOk.reviewIncomplete, false);
});

Deno.test("renderPrMarkdown keeps empty outcomeVerification unknown and degrades malformed Mermaid gracefully", () => {
  const pr = renderPrMarkdown({
    workItem: "ex-102",
    title: "Document status",
    problem: "Archived files appeared in search.",
    change: "Filter archived files.",
    verification: {
      commitSha: "abcdef1",
      passed: true,
      testCount: 18,
      reviewRoles: ["ddd", "security"],
      reviewRounds: 1,
    },
    outcomeVerification: {},
    explainer: {
      kind: "sequence",
      lines: ["Check status"],
      nodes: [
        { id: "client", label: "Client" },
        { id: "api", label: "API" },
      ],
      edges: [{ from: "client", to: "api", label: "" }],
    },
  });
  assertStringIncludes(pr.body, "**unknown**");
  assertEquals(pr.hasMermaid, false);
  assertStringIncludes(pr.mermaidNote ?? "", "Skipped malformed explainer spec");
});

Deno.test("tool failures never repeat the prompt or a token", async () => {
  const original = copilotDeps.exec;
  const failure = { success: false, code: 1, stdout: "private prompt", stderr: "private token" };
  try {
    copilotDeps.exec = () => Promise.resolve(failure);
    const error = await assertRejects(() =>
      callCopilotCli({
        workingDir: "/tmp",
        model: "test",
        readOnly: true,
        requireVerdict: true,
        prompt: "private prompt",
      }), Error);
    assertEquals(error.message, "copilot CLI failed (exit 1)");
    for (
      const [output, message] of [
        ["private token", "agy CLI returned non-JSON output"],
        ["quota exceeded private token", "Reviewer unavailable: out of usage"],
        [
          '{"status":"ERROR","error":"private token"}',
          "Reviewer unavailable: stopped with an error",
        ],
      ]
    ) assertEquals(assertThrows(() => parseAgyJsonOutput(output), Error).message, message);
  } finally {
    copilotDeps.exec = original;
  }
});

Deno.test("documentation keeps secret scanning without inferring a formal change from its title", () => {
  const file = "skills/formal-model/SKILL.md";
  const report = runHygieneCheck({
    declaredComplexity: "xs",
    changedFiles: [file, "docs/security.md"],
    addedLines: [
      { file, text: ["-----BEGIN", "PRIVATE KEY-----"].join(" ") },
      { file: "src/key.ts", text: "// This key is used to identify the active session." },
    ],
  });
  assertEquals(report.secretFindings, 1);
  assertEquals(report.commentFindings, 0);
  assertEquals(report.upgradedRequireTla, false);
  assertEquals(report.scopeUpgradeRequired, false);
});

Deno.test("review metering distinguishes missing fields from zero across chunks", () => {
  const a = parseAgyJsonOutput(
    JSON.stringify({
      response: "yes",
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_tokens: 5,
        cache_write_tokens: 0,
        num_turns: 3,
        cost_usd: 0,
      },
    }),
  );
  assertEquals([a.cacheReadTokens, a.cacheWriteTokens, a.numTurns, a.costUsd], [5, 0, 3, 0]);
  const b = parseAgyJsonOutput(JSON.stringify({ response: "yes", usage: { output_tokens: 1 } }));
  const sum = sumReviewUsage([a, b]);
  assertEquals([
    sum.inputTokens,
    sum.outputTokens,
    sum.cacheReadTokens,
    sum.cacheWriteTokens,
    sum.numTurns,
    sum.costUsd,
  ], [null, 3, null, null, null, null]);
});
Deno.test("Codex only uses a completed assistant message as evidence", () => {
  const message = JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "verdict: revise" },
  });
  const cmd = JSON.stringify({
    type: "item.completed",
    item: { type: "command_execution", text: "verdict: approve" },
  });
  const done = JSON.stringify({ type: "turn.completed" });
  assertThrows(() => parseCodexReview(message));
  assertThrows(() => parseCodexReview([cmd, done].join("\n")));
  assertThrows(() => parseCodexReview([message, done, '{"type":"turn.failed"}'].join("\n")));
  const result = parseCodexReview([message, cmd, done].join("\n"));
  assertEquals([result.text, result.numTurns, result.inputTokens], ["verdict: revise", 1, null]);
  const usage = {
    input_tokens: 110,
    cached_input_tokens: 80,
    output_tokens: 13,
    reasoning_output_tokens: 3,
  };
  const metered = parseCodexReview(
    [message, JSON.stringify({ type: "turn.completed", usage })].join("\n"),
  );
  assertEquals([
    metered.inputTokens,
    metered.cacheReadTokens,
    metered.outputTokens,
    metered.reasoningOutputTokens,
    metered.costUsd,
  ], [30, 80, 13, 3, null]);
});

Deno.test("the structured ticket supplies missing requirements once, preserving exact group names", () => {
  const criteria = [
    "Overdue notice: When a loan passes its due date, send one email.",
    "Overdue notice: When the book comes back, stop the emails.",
    "Fine total: When a week passes, add the weekly charge.",
  ];
  const brief = "Scope\n- " + criteria[0];
  const { ticketGroups, criteriaSupplement } = ticketCoverage(criteria, brief);
  assertEquals(ticketGroups, ["Overdue notice", "Fine total"]);
  assertEquals(criteriaSupplement.includes(criteria[0]), false);
  for (const item of criteria.slice(1)) assertStringIncludes(criteriaSupplement, item);
  assertEquals(ticketCoverage(criteria, brief + criteriaSupplement).criteriaSupplement, "");
});
