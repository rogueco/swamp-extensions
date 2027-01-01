import { resolve } from "../extensions/behaviors/_lib/platform.ts";
import { parse } from "jsr:@std/yaml@1.0.5";
import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { deliveryInputs } from "./factory.ts";
import { model } from "../extensions/behaviors/factory_kit.ts";

const read = (file: string) => Deno.readTextFileSync(file);
const ticket = {
  workItem: "case-1",
  goal: "Deliver",
  ticketBrief: "Example",
  criteria: ["Domain: delivered"],
};

// Only a controller with a lifecycle reporter has these. They run in every mode and never block.
const reportSteps = ["report-begin", "report-finish"];

Deno.test("launcher binds local gates, blocks ticket command injection and unsupported controls", async () => {
  const example = parse(read("profile.example.yaml")) as Record<string, unknown>;
  const inputs = await deliveryInputs("/controller", example, "api", ticket);
  assertEquals(inputs.sourcePath, resolve("/example-api"));
  const second = await deliveryInputs("/another", example, "api", ticket);
  assertEquals(second.sourcePath, inputs.sourcePath);
  assertEquals(second.worktreeRoot === inputs.worktreeRoot, false);
  assertEquals(
    (await deliveryInputs("/controller", example, "api", ticket)).worktreeRoot,
    inputs.worktreeRoot,
  );
  assertEquals(
    (await deliveryInputs("/controller", { ...example, delivery: {} }, "api", ticket)).lane,
    "guided",
  );
  assertEquals(inputs.gates[1].kind, "test");
  assertEquals(inputs.lane, "guided");
  assertEquals(inputs.maxBudgetUsd, 15);
  assertEquals(inputs.longHelperTrial, false);
  const pilot = { ...example, delivery: { longHelperCacheTrial: ["case-1"] } };
  assertEquals((await deliveryInputs("/controller", pilot, "api", ticket)).longHelperTrial, true);
  assertEquals(
    (await deliveryInputs("/controller", pilot, "api", { ...ticket, workItem: "other" }))
      .longHelperTrial,
    false,
  );
  assertEquals(
    (await deliveryInputs(
      "/controller",
      { ...pilot, delivery: { ...pilot.delivery, auth: "apiKey" } },
      "api",
      ticket,
    )).longHelperTrial,
    false,
  );
  await assertRejects(() =>
    deliveryInputs("/controller", example, "api", { ...ticket, longHelperTrial: true })
  );
  const missingSecurity = {
    ...example,
    delivery: { driver: "opus", availableProviders: ["anthropic", "google"] },
  };
  const xs = { ...ticket, complexity: "xs" };
  await deliveryInputs("/controller", missingSecurity, "api", xs);
  for (
    const risk of [{ sensitive: true }, { touchesDatabase: true }, { orderingRisk: true }, {
      goal: "Handle late replies",
    }]
  ) {
    await assertRejects(
      () => deliveryInputs("/controller", missingSecurity, "api", { ...xs, ...risk }),
      Error,
      "Missing provider openai",
    );
  }
  await assertRejects(() =>
    deliveryInputs("/controller", example, "api", { ...ticket, gates: [] })
  );
  await assertRejects(() =>
    deliveryInputs("/controller", example, "api", { ...ticket, lane: "shaped" })
  );
  await assertRejects(() =>
    deliveryInputs("/controller", { ...example, delivery: { hardBudgetUsd: 1 } }, "api", ticket)
  );
  await assertRejects(() =>
    deliveryInputs("/controller", { ...example, delivery: { driver: "neon" } }, "api", ticket)
  );
});

Deno.test("driver selection follows actual implementation and design lanes", async () => {
  const method = model.methods.resolve_orchestration;
  const run = async (driver: string, lane: string, hasDesign = false) => {
    const args = method.arguments.parse({
      driver,
      lane,
      hasDesign,
      workItem: "a",
      complexity: "xs",
      geminiEnabled: true,
    });
    const result = await method.execute(args, {
      writeResource: (_s, _n, value) => Promise.resolve(value),
    });
    return result.dataHandles[0] as {
      runner: string;
      requireDesignNote: boolean;
      dddRunner: string;
    };
  };
  assertEquals((await run("opus", "design-gate")).requireDesignNote, true);
  const shaped = await run("astra", "shaped", true);
  assertEquals(shaped.requireDesignNote, true);
  assertEquals(shaped.runner, "codex");
  assertEquals(shaped.dddRunner, "codex");
  assertEquals((await run("opus", "direct")).runner, "claude");
  await assertRejects(() => run("opus", "shaped"));
  await assertRejects(() => run("neon", "direct"));
});

Deno.test("published workflow links the approval, mechanical, security and PR evidence gates", () => {
  type Step = {
    name: string;
    task: {
      inputs: Record<string, string>;
      globalArgs?: { provider: string };
      expr?: string;
      methodName: string;
      type?: string;
    };
    dependsOn: { step: string }[];
    guard: string;
    allowFailure?: boolean;
  };
  const wf = parse(read("workflows/workflow-factory-deliver.yaml")) as {
    jobs: { name: string; steps: Step[]; dependsOn?: { job: string }[] }[];
  };
  const steps = new Map(wf.jobs.flatMap((j) => j.steps.map((s) => [s.name, s] as const)));
  const step = (id: string) => steps.get(id)!;
  for (const name of reportSteps) {
    const report = steps.get(name);
    if (report) assertEquals([report.guard, report.allowFailure], [undefined, true]);
  }
  const waits = Array.from(steps.values()).filter((s) => s.task.type === "wait_for_signal");
  assertEquals(waits.length, 6);
  for (const wait of waits) assertStringIncludes(wait.guard, 'inputs.lane == "full-delivery"');
  const phases = ["converge-implement", "converge-verify-tests"].map((id) => step(id).task.inputs);
  const prefixes = phases.map((p) => p.prompt.split("Stage assignment")[0]);
  assertEquals(prefixes[0], prefixes[1]);
  for (const p of phases) {
    assertStringIncludes(p.additionalDirs, "inputs.longHelperTrial");
    assertStringIncludes(p.prompt, "factory-long-analysis");
    assertStringIncludes(p.prompt, "Stage assignment");
    assertStringIncludes(p.prompt, "require-approved-design");
    assertStringIncludes(p.prompt, "Escalation: required");
  }
  const resolve = step("resolve-orchestration").task.inputs;
  assertEquals(resolve.riskCriteria, "${{ inputs.criteria }}");
  assertEquals(resolve.ticketBrief, "${{ inputs.ticketBrief }}");
  for (const s of steps.values()) {
    const prompt = s.task.inputs?.prompt;
    if (typeof prompt === "string" && prompt.includes("inputs.ticketBrief")) {
      assertStringIncludes(prompt, "attributes.criteriaSupplement");
    }
  }
  assertEquals(
    step("check-design-format").task.inputs.ticketGroups,
    step("save-design-note").task.inputs.ticketGroups,
  );
  assertStringIncludes(step("correct-design-format").guard, 'inputs.designNoteMarkdown != ""');
  const lifecycle = read("formal/delivery-lifecycle/DeliveryLifecycle.tla");
  for (
    const inv of [
      "VerifiedPRHead",
      "ReviewStartsOnPinnedHead",
      "ApprovalMatchesDesign",
      "UnattendedFullDelivery",
      "RevisionRequiresOwner",
      "AllSeatsOnVerifiedHead",
      "PushUsesVerifiedHead",
      "SecurityResolved",
      "ProtectedXSReviewed",
      "MechanicalBeforeCouncil",
      "NoReviewSkipped",
      "OutsideReviewRespected",
      "BuilderReviewsLast",
      "ChangeRequestStands",
      "AddedChecksApproved",
    ]
  ) assertStringIncludes(lifecycle, inv + " ==");
  assertEquals(
    step("converge-implement").dependsOn.some((d) => d.step === "require-approved-design"),
    true,
  );
  for (
    const writer of [
      "converge-implement",
      "converge-verify-tests",
      "repair-mechanical",
      "repair-implement",
      "repair-final",
    ]
  ) {
    const gate = step("check-scope-" + writer);
    assertEquals(gate.task.methodName, "check_escalation");
    assertEquals(gate.task.inputs.report, '${{ steps["' + writer + '"].outputs.output }}');
    assertEquals(gate.dependsOn[0].step, writer);
    for (const status of ["none", "required"]) {
      assertStringIncludes(step(writer).task.inputs.prompt, "Escalation: " + status);
    }
  }
  // The owner's decision on added faults comes after the repair and before any check uses them.
  const chain = ["check-scope-model-list", "model-list-approval", "approve-model-list"];
  assertEquals(chain.map((name) => step(name).dependsOn[0].step), [
    "check-scope-repair-implement",
    ...chain.slice(0, 2),
  ]);
  assertStringIncludes(step("model-list-approval").guard, 'inputs.lane == "full-delivery"');
  assertStringIncludes(step("repair-implement").task.inputs.prompt, "asks the owner");
  for (const pin of ["pin-review", "pin-final-review"]) {
    assertStringIncludes(step(pin).task.inputs.formalPlan, "attributes.formalPlan");
  }
  assertStringIncludes(step("repair-mechanical").guard, "configurationBlocked");
  assertEquals(
    wf.jobs.find((j) => j.name === "council-and-outcome")!.dependsOn![0].job,
    "mechanical-checks",
  );
  assertStringIncludes(step("converge-implement").task.globalArgs!.provider, "inputs.driver");
  for (const s of steps.values()) {
    if (
      ![
        "validate-ticket",
        "resolve-orchestration",
        "lead-design",
        "check-design-format",
        "correct-design-format",
        "save-design-note",
        "design-approval",
        ...reportSteps,
      ].includes(s.name)
    ) {
      assertStringIncludes(s.guard, 'inputs.lane == "design-only"');
    }
    assertEquals(JSON.stringify(s.task.globalArgs ?? {}).includes("data.latest"), false);
  }
  assertStringIncludes(step("require-approved-design").task.inputs.digest, "design-approval");
  assertEquals(step("require-approved-design").task.methodName, "approve_design");
  for (const gate of ["pre-review-gates", "recheck-mechanical", "verify-machine-gates"]) {
    assertStringIncludes(step(gate).task.inputs.formalBudgetId, "attributes.formalBudgetId");
  }
  assertEquals(step("repair-implement").guard.includes("reviewIncomplete"), false);
  for (const prefix of ["", "final-"]) {
    const pin = "pin-" + prefix + "review";
    assertStringIncludes(step(pin).task.inputs.gateEvidence, prefix ? '"gates-"' : '"pre-gates-"');
    assertStringIncludes(step(pin).task.inputs.screenshots, "inputs.screenshots");
    for (const role of ["security", "engineering"]) {
      const expected = role + "Expected";
      assertStringIncludes(step(pin).task.inputs[expected], "attributes." + expected);
      assertStringIncludes(step(prefix + "council-" + role).guard, pin);
      assertStringIncludes(step(prefix + "council-" + role).guard, expected);
      assertStringIncludes(step(prefix + "check-council-gate").task.inputs[role], pin);
      assertStringIncludes(step(prefix + "check-council-gate").task.inputs[role], expected);
      for (const final of ["finalize-delivery", "confirm-pr-head"]) {
        assertStringIncludes(step(final).task.inputs[expected], "attributes." + expected);
      }
    }
    for (const seat of ["ddd", "security", "engineering", "gemini-outcome"]) {
      const input = step(prefix + "council-" + seat).task.inputs;
      assertStringIncludes(input.prompt, pin + '"].outputs.reviewContext');
      if (seat === "ddd" || seat === "security") {
        assertStringIncludes(input.prompt, pin + '"].outputs.imageContext');
      } else {
        assertStringIncludes(input.screenshots, "inputs.screenshots");
        const order = seat === "engineering" ? "engineering" : "outcome";
        assertStringIncludes(input.reviewers, pin + '"].outputs.reviewers.' + order);
      }
      assertStringIncludes(input.workingDir, pin);
      assertStringIncludes(input.workingDir, "snapshotDir");
      assertStringIncludes(input.diffBase ?? input.prompt, "baseSha");
    }
    const outcome = step(prefix + "council-gemini-outcome");
    assertEquals(outcome.dependsOn.map((d) => d.step), [pin]);
    assertEquals(
      /combinedFindings|council-ddd|DDD summary/.test(outcome.task.inputs.prompt),
      false,
    );
    // Every round of every reviewer's findings would crowd the code out of agy's input.
    if (steps.has(prefix + "council-engineering") && prefix) {
      const engineering = step(prefix + "council-engineering").task.inputs.prompt;
      assertStringIncludes(engineering, "attributes.engineeringFindings");
      assertEquals(engineering.includes("combinedFindings"), false);
    }
    for (const role of ["ddd", "security"]) {
      const original = prefix + "council-" + role;
      const retry = step(original + "-retry");
      assertEquals(retry.task, step(original).task);
      assertStringIncludes(retry.guard, prefix + "check-review-format");
      assertEquals(steps.has(original + "-retry-retry"), false);
      // A failed reviewer moves on to a stand-in instead of ending the run.
      assertEquals([step(original).allowFailure, retry.allowFailure], [true, true]);
      const verdict = step(original + "-verdict");
      assertEquals([verdict.allowFailure, verdict.task.methodName], [false, "require_review"]);
      assertEquals([verdict.task.inputs.seat, verdict.task.inputs.reviewerStep], [role, original]);
      assertStringIncludes(verdict.task.inputs.snapshot, pin);
      assertStringIncludes(verdict.task.inputs.firstReply, original + '"].outputs');
      assertStringIncludes(verdict.task.inputs.retryReply, original + '-retry"].outputs');
      assertStringIncludes(step(original).task.inputs.prompt, "Verdict: not reviewed");
      if (prefix) {
        const earlier = verdict.task.inputs.previousFindings;
        assertStringIncludes(earlier, `attributes.${role}Findings`);
      }
      assertStringIncludes(
        step(prefix + "check-council-gate").task.inputs[role],
        original + '-verdict"].outputs',
      );
    }
    assertStringIncludes(step(pin).task.inputs.reviewers, "attributes.reviewers");
    assertStringIncludes(step(pin).task.inputs.builder, "implementer.provider");
    assertStringIncludes(step(pin).task.inputs.outsideReview, prefix ? '"gates-"' : '"pre-gates-"');
    assertStringIncludes(step(prefix + "check-council-gate").task.inputs.snapshot, pin);
  }
  assertStringIncludes(step("finalize-delivery").task.inputs.councilReceipts, "council-gate");
  assertStringIncludes(step("confirm-pr-head").task.inputs.councilReceipts, "finalize-delivery");
  assertEquals(step("draft-pr-json").dependsOn[0].step, "final-check-council-gate");
  assertEquals(step("confirm-pr-head").dependsOn[0].step, "await-publication");
  assertStringIncludes(step("confirm-pr-head").task.inputs.verifiedSha, "finalize-delivery");
  assertStringIncludes(step("require-pr-evidence").task.expr!, "prReady");
  assertEquals(step("require-pr-evidence").task.expr!.includes("data.latest"), false);
  for (const name of ["design-approval", "revised-design-approval", "await-publication"]) {
    assertEquals("key" in step(name).task, false);
  }
  for (const s of steps.values()) {
    if (
      ![
        "validate-ticket",
        "resolve-orchestration",
        "lead-design",
        "check-design-format",
        "correct-design-format",
        "save-design-note",
        "design-approval",
        ...reportSteps,
      ].includes(s.name)
    ) {
      assertStringIncludes(s.guard, 'inputs.lane == "design-only"');
    }
    if (["verify-machine-gates", "verify-repair"].includes(s.name)) {
      assertStringIncludes(s.task.inputs.priorOutsideReview, "attributes.outsideReview");
    }
    if (s.task.methodName === "run_verify_gates") {
      assertStringIncludes(s.task.inputs.fullDelivery, "full-delivery");
      assertStringIncludes(s.task.inputs.testMatrix, "inputs.testMatrix");
    }
  }
  assertStringIncludes(read("manifest.yaml"), model.version);
});
