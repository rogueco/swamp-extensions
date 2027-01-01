import { realPath, windows } from "./_lib/platform.ts";
import {
  councilMatches,
  designDigest,
  finishReview,
  prepareReview,
  publicationCommand,
  recordSeats,
  type SeatReview,
  verifyDesign,
} from "./_lib/delivery_integrity.ts";
import type { Reviewer } from "./_lib/orchestration.ts";
import { affectedModel, earlyChecks, Registry, requireFullTest } from "./_lib/verification_plan.ts";
import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { callCopilotCli, copilotDeps } from "./_lib/copilot_client.ts";
import { runGates } from "./_lib/gate_runner.ts";
import { testCount } from "./_lib/test_counts.ts";
import { model, PrRenderInput, renderPrMarkdown } from "./factory_kit.ts";

const mutation = {
  id: "lose-selection",
  invariant: "SelectionPreserved",
  command: "echo 'Error: Invariant SelectionPreserved is violated.' >&2; exit 12",
};
const formal = {
  id: "selection",
  kind: "tla" as const,
  command: "true",
  criticalInvariants: [mutation.invariant],
  mutations: [mutation],
};

const test = {
  id: "suite",
  kind: "test" as const,
  command: `echo 'FACTORY_TESTS {"passed":3,"failed":0}'`,
};
const fmt = {
  id: "format",
  kind: "fmt" as const,
  command: 'git diff --check "$FACTORY_BASE" "$FACTORY_HEAD"',
};
const lint = { id: "lint", kind: "lint" as const, command: "grep -q clean file.txt" };

const gemini: Reviewer = { provider: "google", model: "gemini-4-neon" };
const astra: Reviewer = { provider: "openai", model: "gpt-6.3-astra" };
const opus: Reviewer = { provider: "anthropic", model: "claude-opus-5-6" };
/** One approval from each seat's usual reviewer. */
function approvals(
  reviewedSha: string,
  reviewBudgetId: string,
  change: Partial<Record<"outcome", Reviewer>> = {},
  missing: Reviewer[] = [],
) {
  const seat = (reviewer: Reviewer, unavailable: SeatReview["unavailable"] = []): SeatReview => ({
    ...reviewer,
    unavailable,
    text: "Verdict: approve",
    needsRepair: false,
    reviewIncomplete: false,
    reviewedSha,
    reviewBudgetId,
  });
  const away = missing.map((r) => ({ ...r, reason: "out of usage" as const }));
  return {
    ddd: seat(opus),
    security: seat(astra),
    engineering: seat(gemini),
    outcome: seat(change.outcome ?? gemini, away),
  };
}

async function repository(
  fn: (cwd: string, git: (...args: string[]) => Promise<string>) => Promise<void>,
) {
  const cwd = await Deno.makeTempDir();
  const git = async (...args: string[]) => {
    const result = await new Deno.Command("git", {
      cwd,
      args: [
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "user.name=Fixture",
        "-c",
        "commit.gpgSign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
    }).output();
    if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout).trim();
  };
  try {
    await git("init", "-q", "-b", "main");
    await git("commit", "--allow-empty", "-qm", "base");
    await git("switch", "-qc", "candidate");
    await Deno.writeTextFile(cwd + "/file.txt", "clean\n");
    await git("add", ".");
    await git("commit", "-qm", "candidate");
    await fn(cwd, git);
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
}

Deno.test("test evidence counts completed tests and rejects ambiguous or absent summaries", () => {
  const stream = [
    { Package: "p", Test: "One", Action: "pass" },
    { Package: "p", Test: "Two", Action: "skip" },
    { Package: "p", Action: "pass" },
  ].map((row) => JSON.stringify(row));
  assertEquals(testCount(stream.join("\n")), 1);
  assertEquals(testCount(stream[0]), null);
  assertEquals(testCount('{"numPassedTests":5,"numFailedTests":0,"success":true}'), 5);
  assertEquals(
    testCount("test result: ok. 7 passed; 0 failed;\ntest result: ok. 0 passed; 0 failed;"),
    7,
  );
  assertEquals(testCount("\x1b[32mok\x1b[0m | 2 passed | 0 failed"), 2);
  assertEquals(testCount("ok | 4 passed | 0 failed (3ms)"), 4);
  assertEquals(testCount("", "Tests:  2 passed, 2 total"), 2);
  assertEquals(testCount(" Tests  3 passed (3)"), 3);
  assertEquals(testCount("Passed!  - Failed:     0, Passed:    10, Skipped: 2"), 10);
  assertEquals(
    testCount(
      "Test Suite 'One' passed\n Executed 2 tests, with 0 failures\nTest Suite 'All tests' passed at 12:00\n Executed 8 tests, with 1 test skipped and 0 failures",
    ),
    7,
  );
  for (
    const text of [
      "",
      "BUILD SUCCESSFUL",
      "ok example 0.43s",
      "Tests: 1 passed, 1 total\nTests: 2 passed, 2 total",
      "FACTORY_TESTS {}",
      'FACTORY_TESTS {"passed":3,"failed":1}',
      "Executed 1 test, with 0 failures",
    ]
  ) {
    assertEquals(testCount(text), null);
  }
});

Deno.test("fast checks precede review, repair changes the SHA and final reruns every gate", () =>
  repository(async (workingDir, git) => {
    const input = {
      workItem: "test",
      workingDir,
      diffBase: "main",
      gates: [fmt, lint, test],
      phase: "pre-review" as const,
    };
    await Deno.writeTextFile(workingDir + "/file.txt", "dirty\n");
    await git("commit", "-qam", "breaking change");
    const first = await runGates(input);
    assertEquals(first.failedGates.map((g) => g.id), ["lint"]);
    assertEquals(first.receipts.map((g) => g.id), ["diff-hygiene", "format", "lint"]);
    assertEquals(first.passed, false);
    await Deno.writeTextFile(workingDir + "/file.txt", "clean again\n");
    await git("commit", "-qam", "mechanical repair");
    const fast = await runGates(input);
    assertEquals(fast.passed, true);
    assertEquals(fast.commitSha === first.commitSha, false);
    const final = await runGates({ ...input, phase: "final" });
    assertEquals(final.passed, true);
    assertEquals(final.totalTestsRun, 3);
    assertEquals(final.receipts.every((r) => r.commitSha === final.commitSha), true);
    assertEquals(final.commitSha, await git("rev-parse", "HEAD"));
    assertEquals(final.receipts.map((g) => g.id), ["diff-hygiene", "format", "lint", "suite"]);
    assertEquals(final.requireTla, false);
  }));

Deno.test("final rejects missing, optional-only, nonzero exit, unknown and zero test results", () =>
  repository(async (workingDir) => {
    const input = { workItem: "test", workingDir, diffBase: "main" };
    for (
      const gates of [
        [],
        [fmt],
        [{ ...test, required: false }],
        [{ ...test, command: "true" }],
        [{ ...test, command: test.command + "; exit 1" }],
        [{ ...test, command: "echo 'ok | 0 passed | 0 failed'" }],
        [test, { ...lint, command: "exit 2" }],
      ]
    ) {
      assertEquals((await runGates({ ...input, gates })).passed, false);
    }
    const legacy = await runGates({ ...input, verifyCommand: "true" });
    assertEquals(legacy.totalTestsRun, null);
    assertEquals(legacy.passed, false);
    assertStringIncludes(legacy.summaryMarkdown, "unverified");
    assertEquals((await runGates({ ...input, verifyCommand: test.command })).totalTestsRun, 3);
    await assertRejects(() => runGates({ ...input, gates: [fmt, fmt] }), Error, "Duplicate");
    await assertRejects(
      () => runGates({ ...input, verifyCommand: "true", gates: [test] }),
      Error,
      "not both",
    );
  }));

Deno.test("diff hygiene scans the full branch without storing matching lines and keeps formal gates", () =>
  repository(async (workingDir, git) => {
    const input = { workItem: "test", workingDir, diffBase: "main", gates: [test] };
    assertEquals((await runGates({ ...input, requireTla: true })).passed, false);
    await Deno.mkdir(workingDir + "/auth");
    const fake = "ghp_" + "x".repeat(36);
    await Deno.writeTextFile(workingDir + "/auth/new file.ts", "line\n" + fake + "\n");
    await git("add", ".");
    await git("commit", "-qm", "sensitive");
    await git("commit", "--allow-empty", "-qm", "later");
    const error = await assertRejects(
      () => runGates({ ...input, phase: "pre-review" }),
      Error,
      "Possible credential",
    );
    assertEquals(String(error).includes(fake), false);
    await Deno.writeTextFile(workingDir + "/auth/new file.ts", "safe\n");
    await git("commit", "-qam", "repair");
    await assertRejects(() => runGates(input), Error, "Possible credential");
    await git("reset", "--soft", "main");
    await git("commit", "-qm", "clean history");
    const final = await runGates(input);
    assertEquals(final.failedGates.map((g) => g.kind), ["tla"]);
    assertEquals(
      (await runGates({ ...input, gates: [test, formal] }))
        .passed,
      true,
    );
  }));

Deno.test("model gate selects affected mutations, retains multiple regressions and records a separate count", () =>
  repository(async (workingDir) => {
    const input = { workItem: "test", workingDir, diffBase: "main", requireTla: true };
    const gates = [test, {
      ...formal,
      mutations: [
        mutation,
        { ...mutation, id: "same-value" },
        { id: "unrelated", invariant: "IdentityCurrent", command: "exit 1" },
      ],
    }];
    const fast = await runGates({ ...input, gates, phase: "pre-review" });
    assertEquals(fast.receipts.map((r) => r.id), ["diff-hygiene"]);
    const report = await runGates({ ...input, gates });
    assertEquals(report.passed, true);
    assertEquals(report.totalTestsRun, 3);
    assertEquals(report.mutationSummary, "2/2 caught");
    assertEquals(report.receipts.at(-1)?.mutations?.map((m) => m.id), [
      "lose-selection",
      "same-value",
    ]);
    const full = await runGates({
      ...input,
      gates: [test, { ...gates[1], criticalInvariants: ["SelectionPreserved", "IdentityCurrent"] }],
    });
    assertEquals(full.passed, false);
    assertEquals(full.mutationSummary, "2/3 caught");
  }));

Deno.test("required formal evidence fails closed on missing, surviving, wrong or crashed mutations", () =>
  repository(async (workingDir) => {
    const input = { workItem: "test", workingDir, diffBase: "main", requireTla: true };
    for (
      const overrides of [
        { criticalInvariants: [] },
        { mutations: [] },
        { criticalInvariants: ["SelectionPreserved", "Other"] },
        { command: "exit 1" },
        ...[
          "true",
          "exit 1",
          "exit 12",
          "exit 124",
          "echo 'Error: Invariant Other is violated.'; exit 12",
          "echo 'Error: Invariant SelectionPreserved is violated.'; exit 124",
          "echo 'Error: Invariant SelectionPreserved is violated.'",
        ].map((command) => ({ mutations: [{ ...mutation, command }] })),
      ]
    ) {
      const report = await runGates({ ...input, gates: [test, { ...formal, ...overrides }] });
      assertEquals(report.passed, false, JSON.stringify(overrides));
      assertEquals(report.failedGates[0].kind, "tla");
    }
  }));

Deno.test("dirty, modified, switched or stale commits cannot be certified", () =>
  repository(async (workingDir, git) => {
    const input = { workItem: "test", workingDir, diffBase: "main" };
    await assertRejects(() => runGates({ ...input, diffBase: "missing" }), Error, "merge-base");
    await assertRejects(
      () => runGates({ ...input, verifyCommand: "echo x > file.txt" }),
      Error,
      "clean worktree",
    );
    await assertRejects(
      () => runGates({ ...input, verifyCommand: test.command }),
      Error,
      "clean worktree",
    );
    await git("restore", "file.txt");
    const verifiedSha = await git("rev-parse", "HEAD");
    await assertRejects(
      () => runGates({ ...input, verifyCommand: "git switch -q main" }),
      Error,
      "HEAD changed",
    );
    await assertRejects(
      () =>
        model.methods.finalize_delivery.execute({
          ...input,
          verifiedSha,
          checksPassed: true,
          prWriteupReady: true,
          reviewIncomplete: false,
          unresolvedRevision: false,
          failIfNotReady: false,
        }, { writeResource: () => Promise.reject(new Error("unexpected write")) }),
      Error,
      "differs",
    );
  }));

Deno.test("saved PR uses the machine result instead of the proposed test count or SHA", async () => {
  const cwd = await Deno.makeTempDir();
  try {
    for (const name of ["formal-model/budget.py", "setup-factory/betterleaks.py"]) {
      const rel = "skills/" + name;
      await Deno.mkdir(cwd + "/" + rel.split("/").slice(0, -1).join("/"), { recursive: true });
      await Deno.copyFile(rel, cwd + "/" + rel);
    }
    const outputPath = cwd + "/.swamp/factory-pr/test-pr.md";
    const data = {
      workItem: "test",
      title: "Title",
      problem: "Problem",
      change: "Change",
      needsFromOwner: "none",
      verification: {
        commitSha: "aaaaaaa",
        passed: true,
        testCount: 999,
        reviewRounds: 999,
        reviewRoles: ["fake-agent"],
      },
      councilSummaryTable: null,
    };
    await model.methods.save_pr_writeup.execute({
      workItem: "test",
      jsonText: JSON.stringify(data),
      machineChecks: {
        commitSha: "b".repeat(40),
        passed: false,
        totalTestsRun: null,
        mutationSummary: "1/2 caught",
      },
    }, { repoDir: cwd, writeResource: () => Promise.resolve({}) });
    const body = await Deno.readTextFile(outputPath);
    assertStringIncludes(body, "b".repeat(40));
    assertStringIncludes(body, "failed (unknown tests)");
    assertEquals(body.includes("999"), false);
    assertEquals(body.includes("fake-agent"), false);
    assertStringIncludes(body, "**Model mutations:** 1/2 caught");
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});

Deno.test("PR write-up tolerates unavailable review fields without inventing a round or a council", () => {
  const verification = { commitSha: "1234567", passed: true, testCount: 12 };
  const input = {
    workItem: "test",
    title: "Fix",
    problem: "Problem",
    change: "Change",
    verification,
  };
  for (const fields of [{ reviewRounds: null }, { reviewRounds: null, reviewRoles: null }, {}]) {
    const result = renderPrMarkdown({
      ...input,
      councilSummaryTable: null,
      verification: { ...verification, ...fields },
    });
    assertStringIncludes(result.body, "round count not recorded");
    assertEquals(result.body.includes("security, engineering"), false);
    assertEquals(result.body.includes("Adversarial Review Council"), false);
  }
  const known = renderPrMarkdown({
    ...input,
    verification: { ...verification, reviewRoles: ["security"], reviewRounds: 2 },
    councilSummaryTable: "Checked by council",
  });
  assertStringIncludes(known.body, "security (2 convergence rounds)");
  assertStringIncludes(known.body, "Checked by council");
  for (const reviewRounds of [-1, 1.5, "two"]) {
    assertEquals(
      PrRenderInput.safeParse({ ...input, verification: { ...verification, reviewRounds } })
        .success,
      false,
    );
  }
  assertEquals(
    PrRenderInput.safeParse({ ...input, verification: { ...verification, passed: null } }).success,
    false,
  );
});

Deno.test("formal allowance spans configurations, mutations and retries, leaves ordinary gates alone", async () =>
  await repository(async (workingDir) => {
    const input = {
      workItem: "budget",
      workingDir,
      diffBase: "main",
      // Starting a check takes longer on Windows.
      formalBudgetSeconds: windows ? 5 : 1,
      formalBudgetId: crypto.randomUUID(),
    };
    const slow = {
      ...formal,
      command: "sleep 0.3",
      mutations: [{
        ...mutation,
        command: "echo 'Error: Invariant SelectionPreserved is violated.'; sleep 9; exit 12",
      }],
    };
    const report = await runGates({
      ...input,
      gates: [slow, { ...formal, id: "next", command: "touch should-not-run" }, test],
    });
    assertEquals(report.passed, false);
    assertEquals(report.formalBudget?.exhausted, true);
    assertEquals(report.formalBudget?.attempts, 2);
    assertEquals(report.formalBudget?.timeouts, 1);
    assertEquals(report.totalTestsRun, 3);
    assertEquals(report.receipts[1].mutations?.[0].exitCode, 124);
    assertEquals(report.receipts[2].exitCode, null);
    assertEquals(report.mutationSummary, "0/1 caught");
    const again = await runGates({ ...input, gates: [formal, test] });
    assertEquals(again.passed, false);
    assertEquals(again.formalBudget, report.formalBudget);
    const fresh = await runGates({
      ...input,
      formalBudgetId: crypto.randomUUID(),
      gates: [formal, test],
    });
    assertEquals(fresh.passed, true);
    assertEquals(fresh.formalBudget?.attempts, 2);
  }));

import {
  alignCI,
  attachModels,
  designModels,
  ModelPlan,
  orderingRisks,
  productionPath,
  targetFor,
} from "./_lib/verification_plan.ts";
import { GateCommand, modelAdditions } from "./_lib/gate_runner.ts";
import { failureSummary } from "./_lib/test_counts.ts";

const plan = {
  id: "seats",
  module: "Seats",
  paths: ["src/Seats.swift"],
  configs: ["Seats"],
  mutations: [{ config: "mutations/SkipCount", invariant: "NeverOversold" }],
};

Deno.test("only controller policy selects local models and mutations", () => {
  const local = { ...plan, location: "controller" };
  const settings = (models: unknown[]) =>
    Registry.safeParse({ targets: [{ repositories: ["demo"], models }] });
  assertEquals(settings([local]).success, true);
  assertEquals(settings([local, plan]).success, false);
  assertEquals(settings([{ ...plan, location: "../" }]).success, false);
  assertEquals(ModelPlan.safeParse(local).success, false);
  const gates: ReturnType<typeof GateCommand.parse>[] = [];
  attachModels(gates, [plan], "/trusted/skills", new Set(["seats"]));
  assertStringIncludes(gates[0].command, "--controller seats Seats Seats");
  assertStringIncludes(
    gates[0].mutations![0].command,
    "--controller seats Seats mutations/SkipCount",
  );
});

Deno.test("approved plans bind intact and per-mutation commands and reject injected shell syntax", () => {
  const [m] = designModels("Approval\nFORMAL_MODEL " + JSON.stringify(plan));
  const gates = [
    GateCommand.parse({ id: "seats", kind: "tla", command: "docs/formal/seats/check.sh" }),
    GateCommand.parse({
      id: "seats-mutations",
      kind: "tla",
      command: "docs/formal/seats/check-mutations.sh",
    }),
  ];
  attachModels(gates, [m], "/tmp/kit's skills");
  assertEquals(gates.length, 1);
  assertEquals(gates[0].criticalInvariants, ["NeverOversold"]);
  assertStringIncludes(gates[0].mutations![0].command, "mutations/SkipCount NeverOversold safety");
  assertStringIncludes(gates[0].command, "Seats NeverOversold intact Seats");
  for (
    const bad of [{ ...plan, command: "true" }, { ...plan, module: "X; true" }, {
      ...plan,
      mutations: [],
    }, { ...plan, configs: ["../x"] }]
  ) {
    let accepted = false;
    try {
      designModels("FORMAL_MODEL " + JSON.stringify(bad));
      accepted = true;
    } catch { /* invalid plan */ }
    assertEquals(accepted, false);
  }
});

Deno.test("CI profiles keep custom gates and match full-suite commands", async () => {
  const d = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(
      d + "/verification-registry.json",
      JSON.stringify({ targets: [{ repositories: ["go-api"], ci: "go-race" }] }),
    );
    const target = await targetFor(d, "/example/go-api/");
    const gates = [
      GateCommand.parse({ ...test, command: "go test ./... -count=1 -race -json" }),
      GateCommand.parse({ ...test, id: "compat" }),
    ];
    alignCI(gates, target?.ci);
    assertStringIncludes(gates[0].command, "go test ./... -count=1 -race -p 2 -coverprofile=");
    assertEquals(gates[1].command, test.command);
    alignCI(gates, "go-race");
    assertEquals(gates.length, 2);
    assertEquals(await targetFor(d, "/example/api"), undefined);
    alignCI(gates, "cargo");
    assertEquals(gates.length, 6);
    assertEquals(gates.some((g) => g.command.startsWith("python3")), false);
    const local = [{ id: "site-check", kind: "custom" as const, command: "./tools/site-check" }];
    alignCI(gates, "cargo", local);
    alignCI(gates, "cargo", local);
    assertEquals(gates.length, 7);
    assertEquals(gates.at(-1)?.required, true);
    await Deno.writeTextFile(
      d + "/verification-registry.json",
      JSON.stringify({ targets: [{ repositories: ["legacy"], ci: "cargo" }] }),
    );
    await assertRejects(() => targetFor(d, "/example/legacy"), Error, "extraGates");
  } finally {
    await Deno.remove(d, { recursive: true });
  }
});

Deno.test("source risk and inherited model select only affected paths", () =>
  repository(async (workingDir, git) => {
    assertEquals(productionPath("app/FooTests.swift"), false);
    for (
      const text of [
        "basic layout change",
        "deduplicated display choices",
        "with conn.cursor() as cursor:\n cursor.execute('DELETE FROM users')",
        "cursor = db.cursor()\ncursor.execute('DELETE FROM queue')",
        'deleteButton.style = {cursor: "pointer"}',
        'headers["Idempotency-Key"] = input',
        'Text("Sign out")',
        "<button>Sign out</button>",
        "wait for update",
        "Return an error when token generation fails",
        "The estimate is optimistic here",
        "Reconcile the invoices against the bank statement",
        "Send the API request version in a header",
      ]
    ) assertEquals(orderingRisks(text), [], text);
    for (
      const risk of [
        "signOut",
        "signOut()",
        "SELECT * FROM users FOR UPDATE",
        "deduplicateRequests",
        "deleteRecord(); refresh(cursor)",
        'refresh({cursor: "next_page_token"})',
        "retryRequest(idempotencyKey)",
        "loadOlder then refresh",
        "replay of idempotent write",
        "LateReply",
        "optimisticUpdate",
        "competing publishers",
        "offline queue",
        "sessionVersion",
        "credential generation",
        "tokenEpoch",
        "reloadSequence",
        "optimistic entry",
        "reconcile server state",
      ]
    ) {
      assertEquals(orderingRisks(risk).length > 0, true, risk);
    }
    const dir = workingDir + "/docs/formal/seats";
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(dir + "/factory-model.json", JSON.stringify(plan));
    await git("add", ".");
    await git("commit", "-qm", "register");
    const diffBase = await git("rev-parse", "HEAD");
    await Deno.mkdir(workingDir + "/src");
    await Deno.writeTextFile(workingDir + "/src/Layout.swift", "let x=1");
    await git("add", ".");
    await git("commit", "-qm", "layout");
    const input = {
      workItem: "model",
      workingDir,
      diffBase,
      gates: [test],
      phase: "pre-review" as const,
    };
    assertEquals((await runGates(input)).requireTla, false);
    await Deno.writeTextFile(workingDir + "/src/Seats.swift", "func retryRequest() {}");
    await git("add", ".");
    await git("commit", "-qm", "seats");
    const fast = await runGates(input);
    assertEquals(fast.requireTla, true);
    assertEquals(fast.riskReasons.includes("model seats"), true);
    assertEquals(fast.receipts.length, 1);
    const final = await runGates({ ...input, phase: "final" });
    assertEquals(final.passed, false);
    assertEquals(final.failedGates[0].id, "seats");
  }));

Deno.test("a repair can only add faults to an approved model, and the owner decides on that commit", () =>
  repository(async (workingDir, git) => {
    const extra = { config: "mutations/SkipLock", invariant: "SeatsKept" };
    const wider = { ...plan, mutations: [...plan.mutations, extra] };
    const list = async (id: string, value: unknown) => {
      const dir = workingDir + "/docs/formal/" + id;
      await Deno.mkdir(dir, { recursive: true });
      await Deno.writeTextFile(dir + "/factory-model.json", JSON.stringify(value));
      await git("add", ".");
      await git("commit", "--allow-empty", "-qm", "list");
      return await git("rev-parse", "HEAD");
    };
    const approved = JSON.stringify([plan]);
    const added = async (formalPlan = approved, diffBase = "main") =>
      (await modelAdditions(workingDir, diffBase, formalPlan)).added;
    const registered = await list("seats", plan);
    assertEquals(await added(), []);
    for (
      const other of [
        { ...wider, paths: [...plan.paths, "src/Other.swift"] },
        { ...wider, configs: ["Seats", "Smaller"] },
        { ...wider, module: "Other" },
        { ...plan, mutations: [extra] },
        { ...plan, mutations: [] },
        { ...wider, command: "true" },
      ]
    ) {
      await list("seats", other);
      assertEquals(await added(), [], JSON.stringify(other));
    }
    await list("seats", plan);
    // A model that nobody approved needs a design, however small it is.
    await list("queue", { ...wider, id: "queue" });
    assertEquals(await added(), []);

    const commitSha = await list("seats", wider);
    assertEquals(await added(), [{ model: "seats", ...extra }]);
    assertEquals(await added(JSON.stringify([wider])), []);
    // The same rule covers a model the target branch already has.
    assertEquals(await added("[]", registered), [{ model: "seats", ...extra }]);

    const input = { workItem: "case", workingDir, diffBase: "main" };
    const check = (lane: "guided" | "full-delivery") =>
      model.methods.check_model_list.execute({
        ...input,
        lane,
        runId: crypto.randomUUID(),
        formalPlan: approved,
      }, evidenceContext);
    await assertRejects(() => check("full-delivery"), Error, "Full Delivery parked");
    const [found] = (await check("guided")).dataHandles as { commitSha: string; added: unknown }[];
    assertEquals([found.commitSha, found.added], [commitSha, [{ model: "seats", ...extra }]]);

    const design = { workItem: "case", digest: "d", formalPlan: approved };
    const decide = (decision: string, sha = commitSha, workItem = "case") =>
      model.methods.approve_model_list.execute({
        ...input,
        // deno-lint-ignore no-explicit-any
        design: { ...design, workItem } as any,
        response: { decision, commitSha: sha, note: "Agreed" },
      }, evidenceContext);
    await assertRejects(() => decide("approve", registered), Error, "current commit");
    await assertRejects(() => decide("reject"), Error, "did not approve");
    await assertRejects(() => decide("approve", commitSha, "other"), Error, "Wrong design");
    const [saved] = (await decide("approve")).dataHandles as unknown[];
    assertEquals(saved, {
      ...design,
      formalPlan: JSON.stringify([wider]),
      modelApproval: { commitSha, added: [{ model: "seats", ...extra }], note: "Agreed" },
    });

    const gates = (formalPlan: unknown[]) =>
      runGates({
        ...input,
        diffBase: registered,
        gates: [test],
        phase: "pre-review",
        formalPlan: JSON.stringify(formalPlan),
      });
    assertEquals((await gates([wider])).deferredGates?.includes("seats"), true);
    const narrower = { ...plan, mutations: [extra] };
    await assertRejects(() => gates([narrower]), Error, "conflicts with registered");
  }));

Deno.test("failed Go receipts retain safe test and package identifiers without output", () =>
  repository(async (workingDir) => {
    const event = JSON.stringify({
      Test: "TestFoo/customer-data",
      Package: "internal/foo",
      Action: "fail",
      Output: "secret customer-data",
    });
    const report = await runGates({
      workItem: "test",
      workingDir,
      diffBase: "main",
      gates: [{ ...test, command: "echo '" + event + "'; exit 1" }],
    });
    assertStringIncludes(report.failedGates[0].reason, "TestFoo");
    assertStringIncludes(report.failedGates[0].reason, "internal/foo");
    assertEquals(report.failedGates[0].reason.includes("customer-data"), false);
    assertStringIncludes(failureSummary("", "port 5432/tcp not found", 1), "Docker");
    assertStringIncludes(
      failureSummary("Test Case '-[Suite testName]' failed", "", 65),
      "Suite.testName",
    );
  }));

import { matchingPR, requireProof } from "./_lib/delivery_head.ts";

Deno.test("Custom check scripts collapse into one approved plan without losing unrelated checks", () => {
  const [m] = designModels("FORMAL_MODEL " + JSON.stringify(plan));
  const gates = ["check.sh", "check-mutations.sh"].map((name, i) =>
    GateCommand.parse({
      id: "alias-" + i,
      kind: "custom",
      command: "perl -e 'alarm shift; exec @ARGV' 900 docs/formal/seats/" + name,
    })
  );
  gates.push(
    GateCommand.parse({ id: "other", kind: "custom", command: "docs/formal/other/check.sh" }),
  );
  attachModels(gates, [m], "/tmp/kit");
  assertEquals(gates.map((g) => g.id), ["other", "seats"]);
  assertEquals(gates[1].mutations?.length, 1);
});

Deno.test("custom aliases, opaque scripts and standalone retries debit one shared allowance", () =>
  repository(async (workingDir) => {
    const wrapper = {
      kind: "custom" as const,
      id: "tlc-script",
      command: 'test -n "$FACTORY_FORMAL_REMAINING_MS"',
    };
    const input = {
      workingDir,
      workItem: "opaque",
      diffBase: "main",
      formalBudgetSeconds: 10,
      gates: [wrapper, { ...wrapper, id: "duplicate", formal: true }, {
        kind: "custom" as const,
        id: "other",
        formal: true,
        command: "true",
      }, test],
    };
    const first = await runGates(input);
    assertEquals(first.passed, true);
    assertEquals(first.formalBudget?.attempts, 2);
    const retry = await runGates({ ...input, gates: [wrapper, test] });
    assertEquals(retry.formalBudgetId, first.formalBudgetId);
    assertEquals(retry.formalBudget?.attempts, 3);
    await assertRejects(
      () => runGates({ ...input, previousHead: first.commitSha }),
      Error,
      "No repair commit",
    );
    await assertRejects(
      () => runGates({ ...input, phase: "pre-review", gates: [{ ...wrapper, kind: "lint" }] }),
      Error,
      "mechanical",
    );
  }));

Deno.test("final receipts bind the run, work item and clean commit and retain private XCTest failure evidence", () =>
  repository(async (workingDir, git) => {
    const id = crypto.randomUUID(), sha = await git("rev-parse", "HEAD");
    const args = {
      workingDir,
      formalBudgetId: id,
      workItem: "ios",
      diffBase: "main",
      gates: [test],
    };
    const ctx = {
      writeResource: (_spec: string, _name: string, value: unknown) => Promise.resolve(value),
    };
    const run = model.methods.run_verify_gates.execute;
    await run({ ...args, phase: "pre-review" }, ctx);
    await assertRejects(() => requireProof(workingDir, "ios", id, sha));
    await run(args, ctx);
    assertEquals((await requireProof(workingDir, "ios", id, sha)).tests, 3);
    await assertRejects(() => requireProof(workingDir, "wrong", id, sha));
    await assertRejects(() => requireProof(workingDir, "ios", crypto.randomUUID(), sha));
    await assertRejects(() => requireProof(workingDir, "ios", id, "b".repeat(40)));
    const failure = await run({
      ...args,
      gates: [{
        ...test,
        command: "echo \"Test Case '-[Inbox testHistory]' failed\"; echo 'private log'; exit 65",
      }],
    }, ctx);
    const report = failure.dataHandles[0] as Awaited<ReturnType<typeof runGates>>;
    assertEquals(report.repairable, true);
    const path = await git("rev-parse", "--absolute-git-dir") + "/" +
      report.receipts[1].diagnostics!.artifact;
    const artifact = await Deno.readTextFile(path);
    assertEquals(JSON.parse(artifact).tests, ["Inbox.testHistory"]);
    assertEquals(JSON.parse(artifact).commitSha, sha);
    assertEquals(artifact.includes("private log"), false);
    if (!windows) assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
    await assertRejects(() => requireProof(workingDir, "ios", id, sha));
  }));

Deno.test("PR evidence needs one open pull in the expected repository on the exact branch and commit", () => {
  const sha = "1".repeat(40), ref = "factory/ios", repo = { full_name: "owner/app" };
  const row = { head: { sha, ref, repo }, base: { repo, ref: "main" }, number: 22, state: "open" };
  const check = (rows: unknown) => matchingPR(rows, repo.full_name, ref, sha, "main");
  assertEquals(check([row])?.prNumber, 22);
  for (
    const bad of [
      [],
      [row, row],
      [{ ...row, state: "closed" }],
      [{ ...row, base: { repo, ref: "other" } }],
      [{ ...row, head: { ref, repo, sha: "a".repeat(40) } }],
      [{ ...row, head: { ref: "other", repo, sha } }],
      [{ ...row, head: { ref, repo: { full_name: "fork/app" }, sha } }],
    ]
  ) assertEquals(check(bad), undefined);
});

import {
  callAgyCli,
  geminiDeps,
  readableVerdict,
  readFilteredGitDiffChunks,
  reviewCliDeps,
  reviewDeclined,
} from "./_lib/gemini_client.ts";

const evidenceContext = {
  writeResource: (_spec: string, _name: string, value: unknown) => Promise.resolve(value),
};
Deno.test("invalid ticket saves evidence and blocks execution while warnings alone do not", async () => {
  const method = model.methods.validate_ticket;
  const record: unknown[] = [];
  const input = method.arguments.parse({
    workItem: "story",
    goal: "Show it.",
    criteria: ["No group"],
    outOfScope: "Other work.",
  });
  await assertRejects(
    () =>
      method.execute(input, {
        writeResource: (_s, _n, v) => {
          record.push(v);
          return Promise.resolve(v);
        },
      }),
    Error,
    "ticket.criterion.missing-group",
  );
  assertEquals(record.length, 1);
  await method.execute(
    { ...input, criteria: ["Inbox: When opened, show items."] },
    evidenceContext,
  );
});

Deno.test("a reviewer's reply counts only with one complete, unquoted final verdict", () => {
  for (
    const [text, verdict] of [
      [
        "Earlier feedback mentioned verdict: revise in passing.\n> Verdict: revise\n**Verdict:** approve (Score: 9/10)",
        "approve",
      ],
      ["**Verdict: REVISE**", "revise"],
      ["Starting the review", undefined],
      ["> Verdict: approve", undefined],
      ["Verdict: approve\nVerdict: revise", undefined],
      ['Quoted {"verdict":"approve"}', undefined],
      ["Verdict: approve\nunfinished", undefined],
      ["```\nVerdict: approve\n```", undefined],
      ["Verdict: approve with nits", undefined],
      ["Verdict: not reviewed", undefined],
      ["", undefined],
    ] as const
  ) assertEquals(readableVerdict(text), verdict, text);
});

Deno.test("API and CLI use the same merge-base diff and the actual aggregate chunk verdict", () =>
  repository(async (workingDir, git) => {
    await git("switch", "main");
    await Deno.writeTextFile(workingDir + "/unrelated.txt", "merged later");
    await git("add", ".");
    await git("commit", "-qm", "advance main");
    await git("switch", "candidate");
    const data = await readFilteredGitDiffChunks(workingDir, "main");
    assertEquals(data.reviewedFiles, ["file.txt"]);
    const before = geminiDeps.fetch;
    let prompt = "", url = "", end = "STOP";
    try {
      geminiDeps.fetch = ((u, init) => {
        url = String(u);
        prompt = JSON.parse(String(init?.body)).contents[0].parts[0].text;
        return Promise.resolve(
          Response.json({
            candidates: [{
              finishReason: end,
              content: { parts: [{ text: "**Verdict:** approve" }] },
            }],
          }),
        );
      }) as typeof fetch;
      const method = model.methods.gemini_review;
      const input = method.arguments.parse({
        workItem: "inbox",
        workingDir,
        diffBase: "main",
        auth: "apiKey",
        model: "selected-model",
        systemInstruction: "Read",
        prompt: "Review",
        reviewBudgetId: crypto.randomUUID(),
      });
      const run = async () =>
        (await method.execute(input, { ...evidenceContext, globalArgs: { geminiApiKey: "fake" } }))
          .dataHandles[0] as { reviewedSha: string; verdict: string; reviewIncomplete: boolean };
      const good = await run();
      assertStringIncludes(prompt, "+clean");
      assertEquals(prompt.includes("unrelated.txt"), false);
      assertStringIncludes(url, "selected-model");
      assertEquals(good.reviewedSha, await git("rev-parse", "HEAD"));
      assertEquals(good.verdict, "approve");
      end = "MAX_TOKENS";
      assertEquals((await run()).reviewIncomplete, true);
    } finally {
      geminiDeps.fetch = before;
    }
  }));

Deno.test("a stale, absent or same-provider outcome cannot authorise a final PR", () =>
  repository(async (workingDir, git) => {
    const id = crypto.randomUUID(), sha = await git("rev-parse", "HEAD");
    await model.methods.run_verify_gates.execute({
      workItem: "inbox",
      formalBudgetId: id,
      workingDir,
      gates: [test],
    }, evidenceContext);
    const baseSha = await git("rev-parse", "main");
    const receiptsFrom = (outcome: Reviewer, ...missing: Reviewer[]) =>
      JSON.stringify(
        recordSeats(
          {
            workItem: "inbox",
            workingDir,
            runId: id,
            commitSha: sha,
            diffBase: "main",
            baseSha,
            snapshotDir: "unused",
            nonce: crypto.randomUUID(),
          },
          { securityExpected: false, engineeringExpected: false, outcomeExpected: true },
          approvals(sha, id, { outcome }, missing),
          false,
        ),
      );
    const receipts = receiptsFrom(gemini);
    const method = model.methods.finalize_delivery;
    const run = async (
      verifierProvider: string,
      reviewedSha = sha,
      reviewBudgetId = id,
      outcomeRequired = true,
      councilReceipts = receipts,
    ) => {
      const args = method.arguments.parse({
        workItem: "inbox",
        workingDir,
        formalBudgetId: id,
        verifiedSha: sha,
        checksPassed: true,
        prWriteupReady: true,
        verifierProvider,
        reviewedSha,
        reviewBudgetId,
        outcomeRequired,
        councilReceipts,
      });
      const result = await method.execute(args, evidenceContext);
      return (result.dataHandles[0] as { state: string }).state;
    };
    assertEquals(await run("anthropic"), "review-incomplete");
    assertEquals(await run("", sha, id, false), "review-incomplete");
    assertEquals(await run(""), "review-incomplete");
    assertEquals(await run("google", "b".repeat(40)), "review-incomplete");
    assertEquals(await run("openai", sha, crypto.randomUUID()), "review-incomplete");
    assertEquals(await run("google", sha, id, true, "[]"), "review-incomplete");
    assertEquals(await run("google"), "verified");
    // The builder's own model counts only after everyone else was unavailable.
    const own = (receipts: string) => run("anthropic", sha, id, true, receipts);
    assertEquals(await own(receiptsFrom(opus)), "review-incomplete");
    assertEquals(await own(receiptsFrom(opus, gemini, astra)), "verified");
    await model.methods.run_verify_gates.execute({
      workItem: "inbox",
      formalBudgetId: id,
      workingDir,
      gates: [test],
      priorOutsideReview: true,
    }, evidenceContext);
    assertEquals(await own(receiptsFrom(opus, gemini, astra)), "review-incomplete");
    assertEquals(await run("google"), "verified");
  }));

Deno.test("zero exit with a mixed Jest or Vitest summary cannot pass", () => {
  assertEquals(testCount("Tests: 5 passed, 1 failed, 6 total"), null);
  assertEquals(testCount("Tests 5 passed, 2 failed (7)"), null);
  assertEquals(testCount("Tests: 5 passed, 0 failed, 5 total"), 5);
});

Deno.test("Copilot includes the last part of a large file in the verdict and score", () =>
  repository(async (workingDir, git) => {
    await Deno.writeTextFile(workingDir + "/file.txt", "prefix\n".repeat(100) + "last-change\n");
    await git("commit", "-qam", "large patch");
    const original = copilotDeps.exec;
    const input = {
      workingDir,
      model: "test",
      diffBase: "main",
      prompt: "Review",
      maxDiffBytes: 200,
      requireVerdict: true,
    };
    const prompts: string[] = [];
    try {
      copilotDeps.exec = (_, _args, _cwd, prompt = "") => {
        prompts.push(prompt);
        const stdout = prompt.includes("+last-change")
          ? "Verdict: revise (Score: 6/10)"
          : "Verdict: approve (Score: 9/10)";
        return Promise.resolve({ success: true, code: 0, stdout, stderr: "" });
      };
      const review = await callCopilotCli(input);
      assertEquals(prompts.length > 1, true);
      assertStringIncludes(prompts.at(-1)!, "+last-change");
      assertEquals(review.verdict, "revise");
      assertEquals(review.score, 6);
      assertEquals(review.needsRepair, true);
      await assertRejects(() => callCopilotCli({ ...input, diffBase: "invalid-ref" }));
      await assertRejects(() => callCopilotCli({ ...input, diffBase: "HEAD" }));
    } finally {
      copilotDeps.exec = original;
    }
  }));

Deno.test("final repair uses failure evidence even when a test name contains unavailable", () =>
  repository(async (workingDir) => {
    const check = (command: string) =>
      runGates({
        workingDir,
        workItem: "retry",
        diffBase: "main",
        gates: [{ ...test, command }],
      });
    const failed = await check("echo '--- FAIL: TestUnavailableService'; exit 1");
    assertEquals(failed.repairable, true);
    assertEquals(failed.receipts[1].diagnostics?.failureKind, "code");
    for (const hint of ["permission denied", "timed out"]) {
      const mixed = await check(`echo '--- FAIL: TestService'; echo '${hint}' >&2; exit 1`);
      assertEquals(mixed.repairable, true);
      assertEquals(mixed.receipts[1].diagnostics?.failureKind, "code");
      assertEquals((await check(`echo '${hint}'; exit 1`)).repairable, false);
    }
    const runner = await check(
      "echo '--- FAIL: TestService'; echo 'no space left on device'; exit 1",
    );
    assertEquals(runner.repairable, false);
    assertEquals(runner.receipts[1].diagnostics?.failureKind, "infrastructure");
    for (const command of ["true", "exit 1", "echo '--- FAIL: TestService'; exit 124"]) {
      const result = await check(command);
      assertEquals(result.repairable, false);
      assertEquals(result.passed, false);
    }
  }));

Deno.test("full suite survives focused gates, repeated declarations and optional inputs", () => {
  const gates = [{ ...test, required: true }, {
    ...test,
    id: "extra",
    command: "focus",
    required: false,
  }];
  requireFullTest(gates, "all");
  requireFullTest(gates, "all");
  requireFullTest(gates, "focus");
  const repeated = [{ ...test, command: "all --repeat 2", required: true }];
  requireFullTest(repeated, "all", "--repeat");
  assertEquals(repeated.length, 1);
  for (
    const suffix of [" --repeat 0", " --repeat 2 || true", " --group logic", " --working-tree"]
  ) {
    const partial = [{ ...test, command: "all" + suffix, required: true }];
    requireFullTest(partial, "all", "--repeat");
    assertEquals(partial.length, 2);
  }
  assertEquals(gates.map((g) => [g.command, g.required]), [[test.command, true], ["focus", true], [
    "all",
    true,
  ]]);
});

Deno.test("only trusted exact edits with unchanged dependencies narrow model selection", async () => {
  const rule = {
    path: "Shared.swift",
    before: "func probe() { a() }",
    after: "func probe() { b() }",
    dependencies: ["API/"],
    unaffected: ["flow"],
  };
  const model = {
    id: "flow",
    module: "Flow",
    paths: [rule.path, "Writer.swift"],
    configs: ["Flow"],
    mutations: [{ config: "Fault", invariant: "Safe" }],
  };
  const { impactRules } =
    Registry.parse({ targets: [{ repositories: ["example"], impactRules: [rule] }] }).targets[0];
  const read = (): Promise<[string, string]> => Promise.resolve([rule.before, rule.after]);
  assertEquals(await affectedModel(model, [rule.path], impactRules, read), false);
  for (const file of ["Writer.swift", "API/Client.swift", "docs/formal/flow/Flow.cfg"]) {
    assertEquals(await affectedModel(model, [rule.path, file], impactRules, read), true);
  }
  assertEquals(
    await affectedModel({ ...model, id: "another" }, [rule.path], impactRules, read),
    true,
  );
  assertEquals(await affectedModel(model, [rule.path], undefined, read), true);
  assertEquals(
    await affectedModel(model, [rule.path], impactRules, () => Promise.reject(Error())),
    true,
  );
  for (
    const [before, after] of [[rule.before, rule.after + " more"], [
      rule.before.repeat(2),
      rule.after + rule.before,
    ], ["x", "y"]]
  ) {
    assertEquals(
      await affectedModel(model, [rule.path], impactRules, () => Promise.resolve([before, after])),
      true,
    );
  }
});

Deno.test("profile enforces a complete receipt only on the final clean head", () =>
  repository(async (workingDir, git) => {
    const kitSkillsDir = await Deno.makeTempDir();
    try {
      const fullTest = 'test "$FACTORY_HEAD" = "$(git rev-parse HEAD)" && ' + test.command;
      await Deno.writeTextFile(
        kitSkillsDir + "/verification-registry.json",
        JSON.stringify({ targets: [{ repositories: ["app"], fullTest }] }),
      );
      const input = {
        workItem: "profile",
        workingDir,
        diffBase: "main",
        kitSkillsDir,
        sourcePath: "/source/app",
        gates: [test],
      };
      const fast = await runGates({ ...input, phase: "pre-review" });
      assertEquals(fast.receipts.map((g) => g.id), ["diff-hygiene"]);
      const final = await runGates(input);
      assertEquals(final.passed, true);
      assertEquals(final.commitSha, await git("rev-parse", "HEAD"));
      assertEquals(final.receipts.map((g) => g.id), ["diff-hygiene", "suite", "full-suite"]);
      const direct = await runGates({ ...input, gates: [{ ...test, command: fullTest }] });
      assertEquals(direct.receipts.map((g) => g.id), ["diff-hygiene", "suite"]);
    } finally {
      await Deno.remove(kitSkillsDir, { recursive: true });
    }
  }));

Deno.test("trusted analysis gates run before council, report the finding and recheck the repair", () =>
  repository(async (workingDir, git) => {
    const kitSkillsDir = await Deno.makeTempDir();
    try {
      await Deno.mkdir(kitSkillsDir + "/learn-repo");
      await Deno.mkdir(kitSkillsDir + "/analysis");
      await Deno.copyFile(
        new URL("../../skills/learn-repo/analysis.py", import.meta.url),
        kitSkillsDir + "/learn-repo/analysis.py",
      );
      await Deno.writeTextFile(
        kitSkillsDir + "/verification-registry.json",
        JSON.stringify({ targets: [{ repositories: ["app"], staticAnalysis: "example" }] }),
      );
      const profile = (mode: string, names = {}) =>
        Deno.writeTextFile(
          kitSkillsDir + "/analysis/example.json",
          JSON.stringify({
            version: 1,
            ...names,
            scopes: [{ root: ".", checks: { "swift-policy": mode } }],
          }),
        );
      // Even an advisory check stops the delivery until the profile states what to look for.
      await profile("advise");
      await Deno.writeTextFile(workingDir + "/Screen.swift", "let service = Network.shared\n");
      await git("add", ".");
      await git("commit", "-qm", "bad access");
      const input = {
        workItem: "example",
        workingDir,
        kitSkillsDir,
        sourcePath: "/src/app",
        diffBase: "main",
        gates: [test],
      };
      const unnamed = await runGates({ ...input, phase: "pre-review" });
      assertEquals(unnamed.passed, false);
      assertStringIncludes(unnamed.failedGates[0].reason, 'swift-policy needs "sharedApi"');
      await profile("block", { sharedApi: [] });
      assertEquals((await runGates({ ...input, phase: "pre-review" })).passed, true);
      await profile("block", { sharedApi: [{ filePrefix: "Screen", access: "Network.shared" }] });
      const first = await runGates({ ...input, phase: "pre-review" });
      assertEquals(first.passed, false);
      assertStringIncludes(first.failedGates[0].reason, "shared-api");
      await Deno.writeTextFile(workingDir + "/Screen.swift", "let service = network\n");
      await git("commit", "-qam", "inject client");
      const final = await runGates(input);
      assertEquals(final.passed, true);
      assertEquals(final.receipts.map((r) => r.id), ["diff-hygiene", "factory-static", "suite"]);
      await assertRejects(
        () => runGates({ ...input, gates: [{ ...test, id: "factory-static" }] }),
        Error,
        "Reserved",
      );
    } finally {
      await Deno.remove(kitSkillsDir, { recursive: true });
    }
  }));

import { xmlCount } from "./_lib/test_counts.ts";
import { runCommand } from "./_lib/process.ts";
import { callApiReview, isCapacityError } from "./_lib/gemini_client.ts";

Deno.test("test parsers count actual passes and fail closed on failed and malformed results", async () => {
  for (
    const summary of [
      "Tests: 1 skipped, 3 passed, 1 todo, 5 total",
      " Tests  3 passed | 2 skipped (5)",
      "===== 3 passed, 1 skipped in 0.04s =====",
      "4 tests completed, 1 skipped",
      "4 examples, 0 failures, 1 pending",
      "✔ Test run with 3 tests in 1 suite passed after 1.1 seconds.",
    ]
  ) assertEquals(testCount(summary), 3, summary);
  for (
    const failure of [
      "Tests  3 passed | 1 failed",
      "4 tests completed, 1 failed",
      "4 examples, 1 failure",
      "1 failed, 2 passed in 0.01s",
    ]
  ) assertEquals(testCount(failure), null);
  for (
    const xml of [
      "<testsuite><testcase/><testcase><skipped/></testcase></testsuite>",
      '<assemblies><assembly><test result="Pass"/></assembly></assemblies>',
      '<test-run><test-case result="Passed"/></test-run>',
    ]
  ) assertEquals(await xmlCount(xml), 1);
  assertEquals(
    await xmlCount("<testsuite><testcase/><testcase><failure/></testcase></testsuite>"),
    null,
  );
  assertEquals(await xmlCount("<testsuite><testcase/>"), null);
});

Deno.test("oversized stdin and process group deadline", async () => {
  const dir = Deno.cwd();
  const payload = "a".repeat(190000);
  const out = await runCommand("sh", ["-c", "cat"], dir, { stdin: payload });
  assertEquals(out.stdout.length, payload.length);
  const timeout = await runCommand("sh", ["-c", "sleep 10 & wait"], dir, { timeoutSeconds: 0.1 });
  assertEquals(timeout.code, 124);
});

Deno.test(
  "gate timeout gives a nested runner time to clean up without accepting its late success",
  {
    ignore: windows, // Windows ends the whole command at once.
  },
  async () => {
    const result = await runCommand(
      "sh",
      [
        "-c",
        `python3 -c '
import time,signal,sys
def cleanup(*_):
    time.sleep(.15)
    print("released", flush=True)
    sys.exit(0)
signal.signal(signal.SIGTERM,cleanup)
time.sleep(15)
' & wait`,
      ],
      Deno.cwd(),
      { timeoutSeconds: 1 },
    );
    assertEquals(result.code, 124);
    assertStringIncludes(new TextDecoder().decode(result.stdout), "released");
  },
);

Deno.test("controller-owned matrix probes early then runs exactly two full suites per device", () =>
  repository(async (workingDir) => {
    const skills = await Deno.makeTempDir();
    const input = {
      workItem: "ios",
      sourcePath: "/app",
      workingDir,
      diffBase: "main",
      gates: [test],
      kitSkillsDir: skills,
      testMatrix: "duo",
    };
    const legs = [{ id: "duo", command: test.command + " # duo" }, {
      id: "iphone",
      command: test.command,
    }];
    const write = () =>
      Deno.writeTextFile(
        skills + "/verification-registry.json",
        JSON.stringify({
          targets: [{
            repositories: ["app"],
            fullTest: test.command,
            testMatrices: {
              duo: {
                probe: { id: "keyboard", command: test.command + " # focus" },
                repeat: 2,
                legs,
              },
            },
          }],
        }),
      );
    try {
      await write();
      const fast = await runGates({ ...input, phase: "pre-review" });
      assertEquals(fast.receipts.map((r) => r.id), ["diff-hygiene", "matrix-probe"]);
      const final = await runGates(input);
      assertEquals(final.passed, true);
      assertEquals(final.receipts.map((r) => r.id), [
        "diff-hygiene",
        "matrix-duo-1",
        "matrix-iphone-1",
        "matrix-duo-2",
        "matrix-iphone-2",
      ]);
      legs[0].command = "exit 1";
      await write();
      const failed = await runGates(input);
      assertEquals(failed.passed, false);
      assertEquals(failed.receipts.length, 2);
      legs.pop();
      await write();
      await assertRejects(() => runGates(input), Error, "exact full suite");
    } finally {
      await Deno.remove(skills, { recursive: true });
    }
  }));

Deno.test("false-positive paths avoid TLC while real delayed replies block before council", () =>
  repository(async (workingDir, git) => {
    await Deno.mkdir(workingDir + "/schema");
    for (const name of ["AuthorCard.tsx", "tokens.json", "tokenizer.ts", "schema/user.graphql"]) {
      await Deno.writeTextFile(workingDir + "/" + name, "logOutButton(); startBackgroundJob()");
    }
    await git("add", ".");
    await git("commit", "-qm", "visual");
    const input = {
      workItem: "app",
      workingDir,
      diffBase: "main",
      gates: [test],
      phase: "pre-review" as const,
    };
    assertEquals((await runGates(input)).riskLevel, "none");
    await Deno.writeTextFile(workingDir + "/tokenizer.ts", "handleLateReply()");
    await git("commit", "-qam", "race");
    const blocked = await runGates(input);
    assertEquals(blocked.riskLevel, "required");
    assertEquals(blocked.configurationBlocked, true);
    assertEquals(blocked.passed, false);
    assertEquals(blocked.failedGates[0].id, "required-tla");
  }));

Deno.test("xs eligibility follows actual risk on pre-review, repair and final verification", () =>
  repository(async (workingDir, git) => {
    const input = {
      workItem: "scope",
      workingDir,
      complexity: "xs" as const,
      diffBase: "main",
      phase: "pre-review" as const,
      gates: [test],
    };
    const routine = await runGates(input);
    assertEquals([routine.securityExpected, routine.engineeringExpected], [false, false]);
    const protectedInput = { ...input, requireTla: true, gates: [test, formal] };
    const sensitive = await runGates(protectedInput);
    assertEquals([sensitive.securityExpected, sensitive.engineeringExpected], [true, true]);
    await assertRejects(
      () => runGates({ ...protectedInput, securityEnabled: false }),
      Error,
      "Protected changes",
    );
    await assertRejects(
      () => runGates({ ...protectedInput, engineeringEnabled: false }),
      Error,
      "Protected changes",
    );
    const repaired = await runGates({ ...input, phase: "final", priorProtectedReview: true });
    assertEquals([repaired.securityExpected, repaired.engineeringExpected], [true, true]);
    await Deno.mkdir(workingDir + "/auth");
    await Deno.writeTextFile(workingDir + "/auth/view.ts", "render()");
    await git("add", ".");
    await git("commit", "-qm", "auth");
    const promoted = await runGates(input);
    assertEquals([promoted.securityExpected, promoted.engineeringExpected], [true, true]);
  }));

Deno.test("controller exception is scoped to the work item and exact commit and cannot waive ordering", () =>
  repository((workingDir, git) =>
    repository(async (repoDir, control) => {
      await Deno.mkdir(workingDir + "/auth");
      await Deno.writeTextFile(workingDir + "/auth/icon.ts", "render()");
      await git("add", ".");
      await git("commit", "-qm", "icon");
      const input = {
        workItem: "icon",
        workingDir,
        diffBase: "main",
        gates: [test],
        phase: "pre-review" as const,
      };
      await Deno.mkdir(repoDir + "/skills/setup-factory", { recursive: true });
      await Deno.copyFile(
        "skills/setup-factory/betterleaks.py",
        repoDir + "/skills/setup-factory/betterleaks.py",
      );
      await Deno.mkdir(repoDir + "/skills/formal-model", { recursive: true });
      await Deno.copyFile(
        "skills/formal-model/budget.py",
        repoDir + "/skills/formal-model/budget.py",
      );
      const ctx = { repoDir };
      assertEquals((await runGates(input, ctx)).passed, false);
      const commitSha = await git("rev-parse", "HEAD");
      const dir = repoDir + "/factory/formal-exceptions";
      await Deno.mkdir(dir, { recursive: true });
      await Deno.writeTextFile(
        dir + "/" + commitSha + ".json",
        JSON.stringify({
          workItem: "icon",
          commitSha,
          owner: "owner",
          reason: "Icon rendering only",
        }),
      );
      await control("add", "factory");
      await control("commit", "-qm", "approval");
      const dismissed = await runGates({ ...input, complexity: "xs" }, ctx);
      assertEquals(dismissed.passed, true);
      assertEquals([dismissed.securityExpected, dismissed.engineeringExpected], [true, true]);
      assertEquals((await runGates({ ...input, requireTla: true }, ctx)).passed, false);
      await assertRejects(() => runGates({ ...input, workItem: "other" }, ctx));
      await git("commit", "-qm", "new", "--allow-empty");
      assertEquals((await runGates(input, ctx)).passed, false);
    })
  ));

Deno.test("ambiguous key plumbing accepts an owner exception but an explicit retry does not", () =>
  repository((workingDir, git) =>
    repository(async (repoDir, control) => {
      const dir = repoDir + "/factory/formal-exceptions";
      await Deno.mkdir(dir, { recursive: true });
      await Deno.mkdir(repoDir + "/skills/setup-factory", { recursive: true });
      await Deno.copyFile(
        "skills/setup-factory/betterleaks.py",
        repoDir + "/skills/setup-factory/betterleaks.py",
      );
      await Deno.mkdir(repoDir + "/skills/formal-model", { recursive: true });
      await Deno.copyFile(
        "skills/formal-model/budget.py",
        repoDir + "/skills/formal-model/budget.py",
      );
      const input = {
        workItem: "key",
        workingDir,
        diffBase: "main",
        gates: [test],
        phase: "pre-review" as const,
      };
      for (const retry of [false, true]) {
        await Deno.writeTextFile(
          workingDir + "/api.ts",
          retry ? "retryRequest(idempotencyKey)" : 'headers["Idempotency-Key"] = idempotencyKey',
        );
        await git("add", ".");
        await git("commit", "-qm", "change");
        const commitSha = (await git("rev-parse", "HEAD")).trim();
        const before = await runGates(input, { repoDir });
        assertEquals(before.riskLevel, retry ? "required" : "potential");
        assertEquals(before.passed, false);
        await Deno.writeTextFile(
          dir + "/" + commitSha + ".json",
          JSON.stringify({
            workItem: "key",
            commitSha,
            owner: "owner",
            reason: "Forwarding a client header only",
          }),
        );
        await control("add", "factory");
        await control("commit", "-qm", "decision");
        const after = await runGates(input, { repoDir });
        assertEquals(after.passed, !retry);
        assertEquals(!!after.exception, !retry);
      }
    })
  ));

Deno.test("review includes generated source, retries once, and reports uncovered binary", () =>
  repository(async (workingDir, git) => {
    assertEquals(isCapacityError("credit card test at line 429"), false);
    assertEquals(isCapacityError("HTTP 429 Too Many Requests"), true);
    await Deno.writeTextFile(workingDir + "/payment_generated_rules.ts", "charge()");
    await Deno.writeFile(workingDir + "/raw.bin", new Uint8Array([0, 1]));
    await git("add", ".");
    await git("commit", "-qm", "new");
    let count = 0;
    const before = geminiDeps.fetch;
    try {
      geminiDeps.fetch = (_u, init) => {
        assertStringIncludes(String(init?.body), "charge()");
        return Promise.resolve(
          Response.json({
            candidates: [{
              finishReason: "STOP",
              content: {
                parts: [{ text: ++count === 1 ? "Verdict: approve\nextra" : "Verdict: approve" }],
              },
            }],
          }),
        );
      };
      const result = await callApiReview(
        { workingDir, diffBase: "main", prompt: "Review" },
        "fake",
        "test",
      );
      assertEquals(count, 2);
      assertEquals(result.excludedFiles, ["raw.bin"]);
      assertEquals(result.reviewedFiles.includes("payment_generated_rules.ts"), true);
      assertEquals(result.reviewIncomplete, true);
    } finally {
      geminiDeps.fetch = before;
    }
  }));

import { failureEvidence } from "./_lib/test_counts.ts";
import { recordProof } from "./_lib/delivery_head.ts";
Deno.test("parameterised Swift failure identifies the suite without storing assertion contents", () => {
  for (const argument of ["", " [private data]", " [private: [data], 2]"]) {
    const evidence = failureEvidence(
      `FAILED ContainerTests/NavigationTests/routes(_:)${argument}: Expectation failed: private data`,
      "",
      65,
    );
    assertEquals(evidence.tests, ["ContainerTests/NavigationTests/routes"]);
    assertStringIncludes(
      evidence.summary,
      "Reproduce in ContainerTests/NavigationTests first",
    );
    assertEquals(evidence.failureKind, "code");
    assertEquals(JSON.stringify(evidence).includes("private"), false);
  }
});

Deno.test("Swamp receipt detects a changed proof even if work item and head still match", () =>
  repository(async (cwd, git) => {
    const store = await Deno.makeTempDir();
    try {
      const budgetId = crypto.randomUUID(), commitSha = await git("rev-parse", "HEAD");
      const receipt = {
        budgetId,
        commitSha,
        tests: 1,
        passed: true,
        outcomeExempt: false,
        workItem: "a",
        at: "now",
      };
      const digest = await recordProof(cwd, receipt, store);
      await requireProof(cwd, "a", budgetId, commitSha, store, digest);
      await recordProof(cwd, { ...receipt, tests: 200 }, store);
      await assertRejects(
        () => requireProof(cwd, "a", budgetId, commitSha, store, digest),
        Error,
        "Swamp gate receipt",
      );
    } finally {
      await Deno.remove(store, { recursive: true });
    }
  }));

Deno.test("design approval identifies the exact run, bytes and owner decisions", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const input = {
      workItem: "ticket",
      runId: crypto.randomUUID(),
      ownerDecisions: "Only manual retries",
      markdown: "Keep the button.\n\nNeeds from you: none.\n",
      path: dir + "/note.md",
      ticketGroups: [],
      requireDdd: false,
    };
    const method = model.methods.save_design_note;
    const saved = (await method.execute(input, evidenceContext)).dataHandles[0] as {
      digest: string;
      path: string;
    };
    assertEquals(saved.digest, await designDigest(input));
    const binding = {
      ...input,
      ...saved,
      savedDigest: saved.digest,
      decision: "approve",
      note: "Agreed",
    };
    await model.methods.approve_design.execute(binding, evidenceContext);
    for (
      const change of [{ decision: "revise" }, { workItem: "other" }, {
        runId: crypto.randomUUID(),
      }, { ownerDecisions: "Always retry" }]
    ) {
      await assertRejects(() =>
        model.methods.approve_design.execute({ ...binding, ...change }, evidenceContext)
      );
    }
    await Deno.writeTextFile(dir + "/build-notes.md", "Implementation details");
    assertEquals(await verifyDesign(binding), input.markdown);
    await Deno.chmod(saved.path, 0o600);
    await Deno.writeTextFile(saved.path, input.markdown + "Build notes");
    await assertRejects(() => verifyDesign(binding));
    await assertRejects(() => method.execute(input, evidenceContext));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("only unreadable successful reviews retry", async () => {
  const method = model.methods.check_review_format;
  const valid = {
    workItem: "case",
    dddSucceeded: true,
    securitySucceeded: true,
    dddText: "Verdict: revise",
    securityText: "Verdict: approve",
  };
  const malformed = "Verdict: approve with nits";
  const flags = async (args: typeof valid) =>
    (await method.execute(args, evidenceContext)).dataHandles[0];
  assertEquals(await flags(valid), { retryDdd: false, retrySecurity: false });
  assertEquals(await flags({ ...valid, securityText: malformed }), {
    retryDdd: false,
    retrySecurity: true,
  });
  assertEquals(
    await flags({ ...valid, dddText: malformed, securitySucceeded: false, securityText: "" }),
    { retryDdd: true, retrySecurity: false },
  );
  // The next step asks again, then moves on.
  assertEquals(await flags({ ...valid, securityText: "I can't.\nVerdict: not reviewed" }), {
    retryDdd: false,
    retrySecurity: false,
  });
});

Deno.test("only one unquoted final line can say that a review was not done", () => {
  for (
    const [text, declined] of [
      ["I can't do this.\nVerdict: not reviewed", true],
      ["**Verdict: Not reviewed.**", true],
      ["I can't do this.\nVerdict: revise", false],
      ["Verdict: revise\nVerdict: not reviewed", false],
      ["Verdict: not reviewed\nVerdict: approve", false],
      ["Verdict: not reviewed\nOne more finding", false],
      ["> Verdict: not reviewed", false],
      ["```\nVerdict: not reviewed\n```", false],
      ["I have not reviewed it", false],
      ["Verdict: not reviewed in full, approve", false],
      ["", false],
    ] as const
  ) assertEquals(reviewDeclined(text), declined, text);
});

Deno.test("detached council, mandatory seat receipts and verified-SHA push survive a moving branch", () =>
  repository(async (workingDir, git) => {
    const controller = await Deno.makeTempDir();
    try {
      const commitSha = await git("rev-parse", "HEAD");
      const args = {
        workItem: "case",
        workingDir,
        commitSha,
        runId: crypto.randomUUID(),
        diffBase: "main",
      };
      const policy = { securityExpected: true, engineeringExpected: true, outcomeExpected: true };
      const snap = await prepareReview(args, controller);
      const rows = recordSeats(snap, policy, approvals(commitSha, args.runId), false);
      await finishReview(snap, controller);
      await assertRejects(() => Deno.stat(snap.snapshotDir));
      const check = (list: unknown) =>
        councilMatches(JSON.stringify(list), { ...args, builder: "anthropic" }, policy);
      assertEquals(await check(rows), true);
      for (const row of rows) {
        assertEquals(await check(rows.filter((r) => r !== row)), false);
        for (
          const change of [{ runId: crypto.randomUUID() }, { nonce: crypto.randomUUID() }, {
            approved: false,
          }, { commitSha: "f".repeat(40) }]
        ) {
          assertEquals(await check(rows.map((r) => r === row ? { ...r, ...change } : r)), false);
        }
      }
      const snapshot = await prepareReview(args, controller);
      await git("commit", "--allow-empty", "-qm", "branch moved");
      await assertRejects(() => prepareReview(args, controller));
      assertEquals(await git("-C", snapshot.snapshotDir, "rev-parse", "HEAD"), commitSha);
      await assertRejects(() => finishReview(snapshot, controller));
      const destination = controller + "/origin.git";
      await git("init", "--bare", destination);
      await git("remote", "add", "origin", destination);
      const command = publicationCommand("origin", "case", commitSha)!;
      await git(...command.split(" ").slice(1));
      assertEquals(
        await git("--git-dir=" + destination, "rev-parse", "refs/heads/factory/case"),
        commitSha,
      );
      assertEquals(publicationCommand("-f", "case", commitSha), undefined);
      await git("branch", "-f", "main", "HEAD");
      assertEquals(await check(rows), false);
    } finally {
      await Deno.remove(controller, { recursive: true });
    }
  }));

Deno.test("same installed budget helper keeps standalone and controller receipts separate", () =>
  repository(async (workingDir) => {
    const root = await realPath(await Deno.makeTempDir());
    try {
      await Deno.writeTextFile(root + "/.swamp.yaml", "{}");
      const skills = root + "/.claude/skills";
      await Deno.mkdir(skills + "/formal-model", { recursive: true });
      await Deno.mkdir(skills + "/setup-factory", { recursive: true });
      await Deno.copyFile(
        "skills/setup-factory/betterleaks.py",
        skills + "/setup-factory/betterleaks.py",
      );
      const script = skills + "/formal-model/budget.py";
      await Deno.copyFile("skills/formal-model/budget.py", script);
      const id = crypto.randomUUID();
      const args = {
        workItem: "budget",
        workingDir,
        formalBudgetScript: script,
        kitSkillsDir: skills,
        formalBudgetId: id,
        diffBase: "main",
        gates: [test, formal],
      };
      const ledger = "/factory-formal-" + id + ".json";
      const separate = root + "/.swamp/factory-evidence" + ledger;
      const standalone = workingDir + "/.git" + ledger;
      assertEquals((await runGates(args)).passed, true);
      const initial = await Deno.readTextFile(standalone);
      await assertRejects(() => Deno.stat(separate), Deno.errors.NotFound);
      assertEquals((await runGates(args, { repoDir: root })).passed, true);
      assertEquals(JSON.parse(await Deno.readTextFile(separate)).attempts, 2);
      assertEquals(await Deno.readTextFile(standalone), initial);
      await assertRejects(
        () => runGates({ ...args, kitSkillsDir: workingDir }, { repoDir: root }),
        Error,
        "Untrusted",
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  }));

Deno.test("size promotion counts files, inserted lines and removed lines independently of TLA+", () =>
  repository(async (workingDir, git) => {
    const run = () =>
      runGates({
        workingDir,
        diffBase: "main",
        workItem: "large",
        complexity: "xs",
        phase: "pre-review",
        gates: [test],
      });
    for (let n = 0; n < 6; n++) {
      await Deno.writeTextFile(workingDir + "/change" + n + ".txt", "value\n");
    }
    await git("add", ".");
    await git("commit", "-qm", "many files");
    const files = await run();
    assertEquals([files.securityExpected, files.engineeringExpected, files.requireTla], [
      true,
      true,
      false,
    ]);
    await git("rm", ...Array.from({ length: 6 }, (_, i) => "change" + i + ".txt"));
    await Deno.writeTextFile(workingDir + "/file.txt", "value\n".repeat(4000));
    await git("commit", "-qam", "large file");
    const lines = await run();
    assertEquals([
      lines.changedLines,
      lines.changedFileCount,
      lines.effectiveComplexity,
      lines.protectedReview,
    ], [4000, 1, "medium", true]);
    await git("branch", "large");
    await Deno.writeTextFile(workingDir + "/file.txt", "small\n");
    await git("commit", "-qam", "remove lines");
    const removed = await runGates({
      workingDir,
      diffBase: "large",
      workItem: "removed",
      complexity: "xs",
      phase: "pre-review",
      gates: [test],
    });
    assertEquals(removed.protectedReview, true);
  }));
Deno.test("early checks execute typecheck, build and selected quick tests but defer the full suite", () =>
  repository(async (workingDir) => {
    const result = await runGates({
      workingDir,
      diffBase: "main",
      workItem: "cheap",
      phase: "pre-review",
      gates: [
        { id: "types", kind: "typecheck", command: "true" },
        { id: "build", kind: "build", command: "true" },
        { ...test, id: "quick", preReview: true },
        test,
      ],
    });
    assertEquals(result.receipts.map((r) => r.id), ["diff-hygiene", "types", "build", "quick"]);
    assertEquals(result.passed, true);
  }));
Deno.test("changing runner configuration needs independent controller approval", () =>
  repository((workingDir, git) =>
    repository(async (repoDir) => {
      const paths = [
        "vitest.config.ts",
        "jest.config.cjs",
        "pyproject.toml",
        "tsconfig.spec.json",
        "eslint.config.mjs",
        ".eslintrc.json",
        "pytest.ini",
        "conftest.py",
      ];
      await Deno.mkdir(repoDir + "/skills/setup-factory", { recursive: true });
      await Deno.copyFile(
        "skills/setup-factory/betterleaks.py",
        repoDir + "/skills/setup-factory/betterleaks.py",
      );
      await Deno.mkdir(repoDir + "/skills/formal-model", { recursive: true });
      await Deno.copyFile(
        "skills/formal-model/budget.py",
        repoDir + "/skills/formal-model/budget.py",
      );
      for (const path of paths) await Deno.writeTextFile(workingDir + "/" + path, "{}\n");
      await git("add", ".");
      await git("commit", "-qm", "config");
      const e = await assertRejects(() =>
        runGates({
          workingDir,
          diffBase: "main",
          workItem: "configs",
          phase: "pre-review",
          gates: [test],
        }, { repoDir })
      );
      for (const path of paths) assertStringIncludes(String(e), path);
    })
  ));

Deno.test("a denied final process-group cleanup preserves the completed child status", {
  ignore: windows,
}, async () => {
  const { supervisor } = await import("./_lib/process.ts");
  const python = `import os,signal
def deny_cleanup(pid,sig):
    assert sig == signal.SIGKILL
    print('cleanup attempted', flush=True)
    raise PermissionError('reaped process group')
os.killpg = deny_cleanup
` + supervisor;
  for (const status of [0, 19]) {
    const result = await new Deno.Command("python3", {
      args: ["-I", "-c", python, "10", "sh", "-c", "exit " + status],
    }).output();
    assertEquals(new TextDecoder().decode(result.stdout).trim(), "cleanup attempted");
    assertEquals(result.code, status, new TextDecoder().decode(result.stderr));
  }
});

Deno.test("dependency locks retain raw metrics and secret checks without increasing review size", () =>
  repository(async (workingDir, git) => {
    const names = [
      "yarn.lock",
      "package-lock.json",
      "pnpm-lock.yaml",
      "Cargo.lock",
      "go.sum",
      "Package.resolved",
      "packages.lock.json",
      "deno.lock",
      "uv.lock",
      "gradle.lockfile",
    ];
    const run = (diffBase = "main") =>
      runGates({ workingDir, diffBase, workItem: "lock", phase: "pre-review", complexity: "xs" });
    for (const file of names) {
      await Deno.writeTextFile(workingDir + "/" + file, "version\n".repeat(180));
    }
    await git("add", ".");
    await git("commit", "-qm", "lock churn");
    const added = await run();
    assertEquals([
      added.effectiveComplexity,
      added.securityExpected,
      added.changedFileCount,
      added.changedLines,
    ], ["xs", false, names.length + 1, names.length * 180 + 1]);
    await git("branch", "locks");
    await git("rm", ...names);
    await git("commit", "-qm", "remove locks");
    const removed = await run("locks");
    assertEquals([removed.effectiveComplexity, removed.changedLines], ["xs", names.length * 180]);
    await Deno.writeTextFile(workingDir + "/yarn.lock", "sk_live_" + "x".repeat(24));
    await git("add", ".");
    await git("commit", "-qm", "fixture");
    await assertRejects(() => run(), Error, "Possible credential");
    await git("rm", "yarn.lock");
    await git("commit", "--amend", "--allow-empty", "-qm", "clean fixture");
    await Deno.writeTextFile(workingDir + "/custom.lock", "logic\n".repeat(200));
    await git("add", ".");
    await git("commit", "-qm", "custom file");
    assertEquals((await run()).protectedReview, true);
  }));
Deno.test("only inherited secret deletions pass, additions in earlier outgoing commits are retained", () =>
  repository(async (workingDir, git) => {
    const { outgoingText } = await import("./_lib/secret_scan.ts");
    const range = async (base: string) =>
      outgoingText(
        await git(
          "log",
          "--format=%x00%B%x00",
          "--patch",
          "--no-renames",
          "--unified=0",
          base + "..HEAD",
        ),
      );
    const fixture = "sk_live_" + "a".repeat(20);
    await Deno.writeTextFile(workingDir + "/file.txt", fixture + "\n");
    await git("commit", "-qam", "intermediate");
    await git("branch", "inherited");
    await Deno.writeTextFile(workingDir + "/file.txt", "clean\n");
    await git("commit", "-qam", "removal");
    assertEquals((await range("inherited")).includes(fixture), false);
    assertEquals((await range("main")).includes(fixture), true);
    await git("commit", "--allow-empty", "-qm", "-" + fixture);
    assertEquals((await range("inherited")).includes(fixture), true);
  }));

Deno.test("impact probes batch exact paths and directories before review without replacing final evidence", async () => {
  await repository(async (cwd, git) => {
    const dir = await Deno.makeTempDir();
    try {
      const target = {
        repositories: ["mobile"],
        fullTest: test.command,
        earlyChecks: [
          {
            id: "shell",
            category: "hosted",
            command: 'printf \'FACTORY_TESTS {"passed":2,"failed":0}\\n\' && true',
            rules: [{ paths: ["file.txt"], suites: ["Keyboard", "Header"] }, {
              paths: ["src/"],
              suites: ["Header"],
            }, { paths: ["file", "sr/"], suites: ["Wrong"] }],
          },
          {
            id: "journeys",
            category: "journey",
            kind: "custom",
            command: "true",
            rules: [{ paths: ["src/"], suites: ["Session"] }],
          },
        ],
      };
      const write = () =>
        Deno.writeTextFile(
          dir + "/verification-registry.json",
          JSON.stringify({ targets: [target] }),
        );
      await write();
      const args = {
        workingDir: cwd,
        workItem: "mobile",
        sourcePath: "/project/mobile",
        diffBase: "main",
        kitSkillsDir: dir,
      };
      const run = () => runGates({ ...args, phase: "pre-review" });
      const first = await run();
      assertEquals(first.passed, true);
      assertEquals(first.receipts.map((r) => r.id), ["diff-hygiene", "impact-shell"]);
      assertEquals(first.receipts[1].selection?.suites, ["Header", "Keyboard"]);
      assertEquals(first.totalTestsRun, 2);
      await Deno.mkdir(cwd + "/src");
      await Deno.writeTextFile(cwd + "/src/other.txt", "changed");
      await git("add", ".");
      await git("commit", "-qm", "repair");
      const repair = await run();
      assertEquals(repair.receipts.map((r) => r.id), [
        "diff-hygiene",
        "impact-shell",
        "impact-journeys",
      ]);
      assertEquals(repair.receipts[1].selection?.suites, ["Header", "Keyboard"]);
      assertEquals(repair.receipts[2].selection?.category, "journey");
      const final = await runGates(args);
      assertEquals(final.receipts.map((r) => r.id), ["diff-hygiene", "full-suite"]);
      assertEquals(final.totalTestsRun, 3);
      target.earlyChecks[0].command = "false";
      await write();
      const red = await run();
      assertEquals(red.passed, false);
      assertEquals(red.receipts.at(-1)?.id, "impact-shell");
      assertEquals((await runGates(args)).passed, true);
      target.earlyChecks[0].rules[0].suites.push("unsafe; echo oops");
      assertEquals(Registry.safeParse({ targets: [target] }).success, false);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});

Deno.test("Gradle selects affected classes in one invocation with one filter per class", () => {
  const [target] = Registry.parse({
    targets: [{
      repositories: ["android"],
      earlyChecks: [
        {
          id: "ui",
          category: "snapshot",
          kind: "custom",
          command: "./gradlew test",
          suiteFlag: "--tests",
          rules: [{ paths: ["app/"], suites: ["app.TabTest"] }, {
            paths: ["app/Bar.kt"],
            suites: ["app.IconTest", "app.TabTest"],
          }],
        },
      ],
    }],
  }).targets;
  const [probe] = earlyChecks(target, ["app/Bar.kt", "app/Foo.kt"]);
  assertEquals(probe.gate.command, "./gradlew test --tests app.IconTest --tests app.TabTest");
  assertEquals(earlyChecks(target, ["app2/Bar.kt"]), []);
});

Deno.test("generated design shares one correction for group coverage and decision format", async () => {
  const method = model.methods.check_design_format;
  const ticketGroups = ["Overdue notice", "Fine total", "Old loans"];
  const check = async (markdown: string) => {
    const output = await method.execute(
      { workItem: "example", markdown, ticketGroups },
      evidenceContext,
    );
    return model.resources.designFormat.schema.parse(output.dataHandles[0]);
  };
  const original = "Old loans: keep their due dates.\nNeeds from you: Approve the migration.";
  const good =
    '\nFactory decisions: [{"category":"other","recommendation":"Review changes","reason":"Migration"}]';
  const coverage = await check(original + good);
  assertEquals(coverage.retry, true);
  assertEquals(coverage.appendOnly, true);
  assertEquals(coverage.missingGroups, ["Overdue notice", "Fine total"]);
  const both = await check(original + "\nFactory decisions: [bad]");
  assertEquals(both.retry, true);
  assertEquals(both.appendOnly, false);
  assertEquals(both.missingGroups, coverage.missingGroups);
  assertStringIncludes(both.instructions, "JSON array");
  assertStringIncludes(both.instructions, "Fine total");
  const complete = original +
    "\nOverdue notice: test one email per loan.\nFine total: test the weekly charge.";
  assertEquals((await check(complete + good)).retry, false);
  await assertRejects(
    () => check(original + good.replace("other", "weaken-verification")),
    Error,
    "prohibited",
  );
});

Deno.test("review evidence attaches the declared screenshot versions and still blocks other binaries", () =>
  repository(async (workingDir, git) => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const next =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
    await Deno.writeFile(workingDir + "/old.png", Uint8Array.fromBase64(png));
    await git("add", ".");
    await git("commit", "-qm", "original");
    const diffBase = await git("rev-parse", "HEAD");
    for (const name of ["old.png", "new.png"]) {
      await Deno.writeFile(workingDir + "/" + name, Uint8Array.fromBase64(next));
    }
    await git("add", ".");
    await git("commit", "-qm", "update");
    const input = { workingDir, diffBase, prompt: "Review", screenshots: ["old.png", "new.png"] };
    const before = geminiDeps.fetch;
    let parts: { text?: string; inlineData?: { mimeType: string; data: string } }[] = [];
    try {
      geminiDeps.fetch = (_u, init) => {
        parts = JSON.parse(String(init?.body)).contents[0].parts;
        return Promise.resolve(
          Response.json({
            candidates: [{
              finishReason: "STOP",
              content: { parts: [{ text: "Verdict: approve" }] },
            }],
          }),
        );
      };
      const reviewed = await callApiReview(input, "fake", "test");
      assertEquals(parts.flatMap((p) => p.inlineData ? [p.inlineData.data] : []), [
        next,
        png,
        next,
      ]);
      assertEquals(reviewed.reviewIncomplete, false);
      assertEquals(reviewed.excludedFiles, []);
      assertEquals(reviewed.reviewedScreenshots, ["new.png", "old.png"]);
      assertStringIncludes(parts[0].text!, '"path":"old.png","side":"before"');
      assertStringIncludes(parts[0].text!, '"path":"old.png","side":"after"');
      assertEquals(JSON.stringify(reviewed).includes(png), false);
      const blocked = await callApiReview({ ...input, screenshots: ["old.png"] }, "fake", "test");
      assertEquals(blocked.excludedFiles, ["new.png"]);
      assertEquals(blocked.reviewIncomplete, true);
      assertEquals(blocked.revisionRequested, false);
      await Deno.symlink("old.png", workingDir + "/link.png", { type: "file" });
      await Deno.writeFile(workingDir + "/bad.png", new Uint8Array([0, 1]));
      await Deno.writeFile(workingDir + "/data.bin", new Uint8Array([0, 2]));
      await git("add", ".");
      await git("commit", "-qm", "uncovered");
      const other = await callApiReview(
        { ...input, screenshots: [...input.screenshots, "bad.png", "link.png", "data.bin"] },
        "fake",
        "test",
      );
      assertEquals(other.excludedFiles, ["bad.png", "data.bin", "link.png"]);
      assertEquals(other.reviewIncomplete, true);
    } finally {
      geminiDeps.fetch = before;
    }
  }));

Deno.test("review evidence includes factory gate results, never credits stale or missing checks", () =>
  repository(async (workingDir, git) => {
    const controller = await Deno.makeTempDir();
    const commitSha = await git("rev-parse", "HEAD"), runId = crypto.randomUUID();
    const common = { commitSha, exitCode: 0 };
    const gateEvidence: NonNullable<Parameters<typeof prepareReview>[0]["gateEvidence"]> = {
      formalBudgetId: runId,
      commitSha,
      phase: "final",
      expectedGates: ["unit", "build", "uat", "selection", "old", "absent"],
      receipts: [
        { ...common, id: "unit", kind: "test", command: "deno test", testCount: 442 },
        { ...common, id: "build", kind: "build", command: "make build" },
        { ...common, id: "uat", kind: "test", command: "make uat", testCount: 171 },
        {
          ...common,
          id: "selection",
          kind: "tla",
          command: "./check.sh",
          criticalInvariants: ["SelectionPreserved"],
          mutations: [{
            id: "lose-selection",
            invariant: "SelectionPreserved",
            observed: "SelectionPreserved",
            exitCode: 12,
            durationMs: 4,
          }],
        },
        {
          ...common,
          id: "old",
          kind: "test",
          command: "stale tests",
          commitSha: "a".repeat(40),
          testCount: 888,
        },
      ],
    };
    const input = {
      workingDir,
      commitSha,
      runId,
      workItem: "case",
      diffBase: "main",
      gateEvidence,
    };
    try {
      const snapshot = await prepareReview(input, controller);
      await finishReview(snapshot, controller);
      for (
        const text of [
          "Factory-recorded",
          commitSha,
          "deno test",
          '"testCount":442',
          "make build",
          "exitCode",
          "make uat",
          '"testCount":171',
          "SelectionPreserved",
          "lose-selection",
          "old",
          "mismatch",
          "absent",
          "missing",
        ]
      ) assertStringIncludes(snapshot.reviewContext, text);
      assertEquals(snapshot.reviewContext.includes('"testCount":888'), false);
      const wrong = await prepareReview({ ...input, runId: crypto.randomUUID() }, controller);
      await finishReview(wrong, controller);
      assertStringIncludes(wrong.reviewContext, "run mismatch");
      assertEquals(wrong.reviewContext.includes('"testCount":'), false);
      const missing = await prepareReview({ ...input, gateEvidence: undefined }, controller);
      await finishReview(missing, controller);
      assertStringIncludes(missing.reviewContext, "report missing");
    } finally {
      await Deno.remove(controller, { recursive: true });
    }
  }));

Deno.test("review evidence retains a real revision alongside incomplete coverage and cleans up CLI attachments", () =>
  repository(async (workingDir, git) => {
    const bytes = Uint8Array.fromBase64(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    );
    await Deno.writeFile(workingDir + "/screen.png", bytes);
    await Deno.writeFile(workingDir + "/unknown.bin", new Uint8Array([0, 2]));
    await git("add", ".");
    await git("commit", "-qm", "screens");
    const original = reviewCliDeps.run, paths: string[] = [];
    const input = {
      workingDir,
      diffBase: "main",
      screenshots: ["screen.png"],
      prompt: "Review",
      workItem: "case",
      systemInstruction: "Review",
    };
    try {
      reviewCliDeps.run = async (binary, args, _cwd, stdin) => {
        assertEquals(binary, "codex");
        assertStringIncludes(stdin!, "screen.png");
        const path = args[args.indexOf("--image") + 1];
        assertEquals(await Deno.readFile(path), bytes);
        paths.push(path);
        const text = paths.length === 1 ? "no verdict" : "Fix the focus state.\nVerdict: revise";
        return {
          code: 0,
          success: true,
          stderr: "",
          stdout: [
            JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }),
            JSON.stringify({ type: "turn.completed" }),
          ].join("\n"),
        };
      };
      const method = model.methods.gemini_review;
      const result = (await method.execute(method.arguments.parse(input), evidenceContext))
        .dataHandles[0] as {
          reviewIncomplete: boolean;
          needsRepair: boolean;
          excludedFiles: string[];
        };
      assertEquals(result.reviewIncomplete, true);
      assertEquals(result.needsRepair, true);
      assertEquals(result.excludedFiles, ["unknown.bin"]);
      assertEquals(paths.length, 2);
      for (const path of paths) await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
      reviewCliDeps.run = (binary) => {
        assertEquals(binary, "agy");
        return Promise.resolve({
          code: 0,
          success: true,
          stderr: "",
          stdout: JSON.stringify({ status: "SUCCESS", response: "Verdict: approve" }),
        });
      };
      // Gemini's tool takes text only. It never reviews a change with declared screenshots.
      const undeclared = await callAgyCli({ ...input, screenshots: [] });
      assertEquals(undeclared.reviewIncomplete, true);
      assertEquals(undeclared.excludedFiles, ["screen.png", "unknown.bin"]);
      assertEquals(undeclared.revisionRequested, false);
    } finally {
      reviewCliDeps.run = original;
    }
  }));

Deno.test("PR drafts cannot leave the private controller directory", async () => {
  const root = await Deno.makeTempDir();
  try {
    for (const name of ["formal-model/budget.py", "setup-factory/betterleaks.py"]) {
      const rel = "skills/" + name;
      await Deno.mkdir(root + "/" + rel.split("/").slice(0, -1).join("/"), { recursive: true });
      await Deno.copyFile(rel, root + "/" + rel);
    }
    const ctx = { repoDir: root, writeResource: () => Promise.resolve({}) };
    const write = (workItem: string) =>
      model.methods.save_pr_writeup.execute({
        workItem,
        machineChecks: { commitSha: "a".repeat(40), passed: true, totalTestsRun: 1 },
        jsonText: JSON.stringify({
          title: "T",
          problem: "P",
          change: "C",
          verification: { commitSha: "aaaaaaa", passed: true, testCount: 1, reviewRounds: null },
        }),
      }, ctx);
    await assertRejects(() => write("../other"));
    const dir = root + "/.swamp/factory-pr";
    await Deno.mkdir(dir, { recursive: true });
    const other = root + "/other";
    await Deno.writeTextFile(other, "keep");
    await Deno.symlink(other, dir + "/test-pr.md");
    await assertRejects(() => write("test"), Error, "redirected PR file");
    await Deno.remove(dir, { recursive: true });
    await Deno.symlink(root, dir);
    await assertRejects(() => write("test"), Error, "redirected PR directory");
    assertEquals(await Deno.readTextFile(other), "keep");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("outgoing history cannot hide a deleted or superseded binary from the final review", () =>
  repository(async (cwd, git) => {
    const { checkBinaryHistory } = await import("./_lib/secret_scan.ts");
    const base = await git("rev-parse", "main");
    const check = async () => checkBinaryHistory(cwd, base, await git("rev-parse", "HEAD"));
    const file = cwd + "/sample picture.png";
    await Deno.writeFile(file, new Uint8Array([0, 1]));
    await git("add", ".");
    await git("commit", "-qm", "first");
    await check();
    await Deno.writeFile(file, new Uint8Array([0, 2]));
    await git("commit", "-qam", "second");
    await assertRejects(check, Error, "Unreviewed binary");
    await Deno.remove(file);
    await git("commit", "-qam", "third");
    await assertRejects(check, Error, "Unreviewed binary");
  }));

Deno.test("an inherited credential in a removed line blocks outbound review", () =>
  repository(async (workingDir, git) => {
    await Deno.writeTextFile(workingDir + "/file.txt", "sk_live_" + "a".repeat(24) + "\n");
    await git("commit", "-qam", "old");
    const diffBase = await git("rev-parse", "HEAD");
    await Deno.writeTextFile(workingDir + "/file.txt", "safe\n");
    await git("commit", "-qam", "delete");
    const controller = await Deno.makeTempDir();
    try {
      const args = {
        workingDir,
        diffBase,
        workItem: "sample",
        runId: crypto.randomUUID(),
        commitSha: await git("rev-parse", "HEAD"),
      };
      await assertRejects(
        () => prepareReview(args, controller),
        Error,
        "credential in council review",
      );
    } finally {
      await Deno.remove(controller, { recursive: true });
    }
    await assertRejects(
      () => callAgyCli({ workingDir, diffBase, prompt: "Review", binary: "never-start" }),
      Error,
      "credential",
    );
  }));

Deno.test("a made-up password blocks outbound review only when the change adds it", () =>
  repository(async (workingDir, git) => {
    const file = workingDir + "/login_test.go";
    const line = (value: string) =>
      "body: `" + JSON.stringify({ email: "admin@example.com", ["pass" + "word"]: value }) + "`,\n";
    const old = line("wrong-" + "password"), kept = line("other-" + "password");
    const commit = async (text: string) => {
      await Deno.writeTextFile(file, text);
      await git("add", "login_test.go");
      await git("commit", "-qm", "change");
      return await git("rev-parse", "HEAD");
    };
    const diffBase = await commit(old + "one\n" + kept);
    const controller = await Deno.makeTempDir();
    const run = reviewCliDeps.run, exec = copilotDeps.exec;
    let sent: string[] = [];
    const reply = { success: true, code: 0, stdout: "Verdict: approve", stderr: "" };
    reviewCliDeps.run = (binary) => {
      sent.push(binary);
      return Promise.resolve({
        ...reply,
        stdout: JSON.stringify({ status: "SUCCESS", response: reply.stdout }),
      });
    };
    copilotDeps.exec = (binary) => {
      sent.push(binary);
      return Promise.resolve(reply);
    };
    const attempts = (commitSha: string) => {
      const input = { workingDir, diffBase, prompt: "Review" };
      const review = { workingDir, diffBase, workItem: "sample", commitSha };
      return [
        () => prepareReview({ ...review, runId: crypto.randomUUID() }, controller),
        () => callAgyCli(input),
        () => callCopilotCli({ ...input, model: "test", requireVerdict: true }),
      ];
    };
    try {
      for (const attempt of attempts(await commit("two\n" + kept))) await attempt();
      assertEquals(sent, ["agy", "copilot"]);
      sent = [];
      const added = old + "one\n" + kept + line("new-" + "password");
      const moved = "one\n" + kept + old;
      for (const text of [added, moved]) {
        for (const attempt of attempts(await commit(text))) {
          await assertRejects(attempt, Error, "possible credential");
        }
      }
      assertEquals(sent, []);
    } finally {
      reviewCliDeps.run = run;
      copilotDeps.exec = exec;
      await Deno.remove(controller, { recursive: true });
    }
  }));

Deno.test("removing a WHERE on a separate line triggers destructive approval", () =>
  repository(async (workingDir, git) => {
    await Deno.writeTextFile(workingDir + "/file.txt", "DELETE FROM widgets\nWHERE id = $1;\n");
    await git("commit", "-qam", "old");
    const diffBase = await git("rev-parse", "HEAD");
    await Deno.writeTextFile(workingDir + "/file.txt", "DELETE FROM widgets\n");
    await git("commit", "-qam", "remove filter");
    const result = await runGates({ workingDir, diffBase, workItem: "case", gates: [test] });
    assertEquals(result.destructivePaths, ["file.txt"]);
  }));

Deno.test("only destructive SQL that the change adds or edits needs approval", () =>
  repository(async (workingDir, git) => {
    // One file for each case, so a single run covers them all.
    const check = async (cases: Record<string, [string, string]>) => {
      for (const side of [0, 1]) {
        for (const [name, texts] of Object.entries(cases)) {
          await Deno.writeTextFile(workingDir + "/" + name + ".ts", texts[side]);
        }
        await git("add", "-A");
        await git("commit", "-qm", "step");
      }
      return await runGates({ workingDir, diffBase: "HEAD~1", workItem: "case", gates: [test] });
    };
    const clean = "const stale = `\n  DELETE FROM widgets\n  WHERE seen < $1`;\n";
    const gap = "\nconst other = 1;\n\n";
    const purge = (age: string, guard = "") =>
      `function purge() {\n${guard}  const age = ${age};\n\n  if (age) {\n    run("DELETE FROM widgets WHERE seen < ?", age);\n  }\n\n  done();\n}\n\n`;
    const inner = purge("day").replace("function ", "").replace(/^(?=.)/gm, "  ");
    const unchanged: Record<string, [string, string]> = {
      "an edit elsewhere": [clean + gap + "a();\n", clean + gap + "b();\n"],
      "lines added above": [clean + gap, "import x;\n" + gap + clean + gap],
      "lines removed above": ["old();\n" + gap + clean, gap + clean],
      "another function edited": [
        purge("day") + "function b() {\n  one();\n}\n",
        purge("day") + "function b() {\n  two();\n}\n",
      ],
      "another method edited": [
        "class Store {\n" + inner + "  b() {\n    one();\n  }\n}\n",
        "class Store {\n" + inner + "  b() {\n    two();\n  }\n}\n",
      ],
      "an old statement removed": [clean + gap + "run(`DROP TABLE gadgets`);\n", clean + gap],
    };
    const kept = await check(unchanged);
    assertEquals(kept.destructivePaths, []);
    // The files still hold destructive SQL, so the builder may not be the only reviewer.
    assertEquals([kept.protectedReview, kept.outsideReview], [true, true]);
    const raw = "DELETE FROM widgets\n\nWHERE seen < 9;\n";
    const changed: Record<string, [string, string]> = {
      "a new statement": [gap, gap + clean],
      "a copy of an old statement": [clean + gap, clean + gap + clean],
      "a different table": [clean, clean.replace("widgets", "gadgets")],
      "a wider condition": [clean, clean.replace("seen < $1", "seen < $1 OR true")],
      "a removed condition": [clean, clean.replace("\n  WHERE seen < $1", "")],
      "a condition removed after a blank line": [raw + gap, "DELETE FROM widgets\n\n" + gap],
      "a condition removed at the end": [raw, "DELETE FROM widgets\n"],
      "a condition commented out": [clean, clean.replace("WHERE", "-- WHERE")],
      "a query edited above a blank line": [
        "WITH old AS (SELECT 1)\n\nDELETE FROM widgets USING old;\n",
        "WITH old AS (SELECT 2)\n\nDELETE FROM widgets USING old;\n",
      ],
      "a value changed earlier in its function": [purge("month"), purge("0")],
      "a guard removed earlier in its function": [purge("day", "  check();\n\n"), purge("day")],
      "an edit later in its function": [purge("day"), purge("day").replace("done", "retry")],
      "an annotation above its function": ["@dry\n" + purge("day"), "@live\n" + purge("day")],
      "a value changed in its method": [
        "class Store {\n" + inner + "}\n",
        "class Store {\n" + inner.replace("day", "0") + "}\n",
      ],
      "a guard removed beside it": ["if (dry) return;\n" + clean, clean],
      "a guard removed from a second copy": [
        clean + gap + "if (dry) return;\n" + clean,
        clean + gap + clean,
      ],
      "a statement moved": [clean + gap + "a();\nb();\n\n", gap + "a();\nb();\n\n" + clean],
      "a bounded delete widened": [
        "DELETE FROM widgets\nWHERE id = $1;\n",
        "DELETE FROM widgets\nWHERE id > $1;\n",
      ],
      "a comment opened": [
        "/*\nSELECT 1;\n\nDROP TABLE widgets;\n\nSELECT 2;\n*/\n",
        "SELECT 1;\n\nDROP TABLE widgets;\n\nSELECT 2;\n",
      ],
      "a different database": [
        'psql --dbname=test -c "DROP TABLE widgets"\n',
        'psql --dbname=live -c "DROP TABLE widgets"\n',
      ],
    };
    const names = Object.keys(changed).map((name) => name + ".ts");
    assertEquals((await check(changed)).destructivePaths, names.sort());
    await git("mv", "a new statement.ts", "renamed.ts");
    await git("commit", "-qm", "rename");
    const renamed = await runGates({
      workingDir,
      diffBase: "HEAD~1",
      workItem: "case",
      gates: [test],
    });
    assertEquals(renamed.destructivePaths, ["renamed.ts"]);
  }));

Deno.test("PR updates replace only marked evidence, and reject ambiguous markers", async () => {
  const { refreshEvidence } = await import("./_lib/publication.ts");
  const block = "<!-- factory-verification:start -->current<!-- factory-verification:end -->";
  const prior = "owner\n" + block.replace("current", "old") + "\nnotes";
  assertEquals(refreshEvidence(prior, block), "owner\n" + block + "\nnotes");
  assertThrows(() => refreshEvidence(prior + block, block));
});

Deno.test("conflicting JSON cannot approve a review", async () => {
  const { extractReviewVerdict } = await import("./_lib/gemini_client.ts");
  assertThrows(() => extractReviewVerdict('{"verdict":"revise","verdict":"approve"}'));
  assertThrows(() => extractReviewVerdict('{"verdict":"revise","verdi\\u0063t":"approve"}'));
});

Deno.test("manual publication requires one matching fetch and push destination", () =>
  repository(async (cwd, git) => {
    const { publicationRepository } = await import("./_lib/delivery_head.ts");
    await git("remote", "add", "example", "https://github.com/example/sample.git");
    assertEquals(await publicationRepository(cwd, "example"), "example/sample");
    const { manualDestination } = await import("./_lib/publication.ts");
    await Deno.writeTextFile(
      cwd + "/factory-kit.yaml",
      JSON.stringify({
        schemaVersion: 2,
        delivery: { lanes: {} },
        targets: [{
          repoPath: cwd,
          sourceRemote: "example",
          repositoryUrl: "https://github.com/example/sample",
        }],
      }),
    );
    const expected = await manualDestination(cwd, { sourcePath: cwd, sourceRemote: "example" });
    assertEquals(expected, "example/sample");
    const target = {
      repoPath: cwd,
      sourceRemote: "example",
      repositoryUrl: "https://github.com/example/sample",
    };
    for (const schemaVersion of [1, 2]) {
      await Deno.writeTextFile(
        cwd + "/factory-kit.yaml",
        JSON.stringify({
          schemaVersion,
          delivery: {},
          targets: [{
            ...target,
            sourceRemote: "example ",
            repoPath: cwd + " ",
            baseBranch: "main ",
            repositoryUrl: target.repositoryUrl + " ",
          }, { ...target, repositoryUrl: undefined }],
        }),
      );
      assertEquals(
        await manualDestination(cwd, { sourcePath: cwd, sourceRemote: "example" }),
        expected,
      );
    }
    await Deno.writeTextFile(
      cwd + "/factory-kit.yaml",
      JSON.stringify({
        schemaVersion: 2,
        targets: [target, { ...target, repositoryUrl: "https://github.com/example/other" }],
      }),
    );
    await assertRejects(() => manualDestination(cwd, { sourcePath: cwd, sourceRemote: "example" }));
    await git("remote", "set-url", "example", "https://github.com/example/elsewhere.git");
    await assertRejects(() => publicationRepository(cwd, "example", expected));
    await git("remote", "set-url", "example", "https://github.com/example/sample.git");
    await git("remote", "set-url", "--push", "example", "https://github.com/example/different.git");
    await assertRejects(() => publicationRepository(cwd, "example"));
    await git(
      "remote",
      "set-url",
      "--add",
      "--push",
      "example",
      "https://github.com/example/sample.git",
    );
    await assertRejects(() => publicationRepository(cwd, "example"));
  }));
