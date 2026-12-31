import { realPath } from "./_lib/platform.ts";
import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert";
import { callAgyCli, parseClaudeReview, reviewCliDeps } from "./_lib/gemini_client.ts";
import {
  allowedReviewers,
  nextInTurn,
  resolveOrchestration,
  type Reviewer,
  type ReviewOrder,
} from "./_lib/orchestration.ts";
import {
  councilMatches,
  outcomeReviewed,
  prepareReview,
  recordSeats,
  requiredSeats,
  type SeatReview,
  standInSection,
} from "./_lib/delivery_integrity.ts";
import { runGates } from "./_lib/gate_runner.ts";
import { model } from "./factory_kit.ts";

const gemini: Reviewer = { provider: "google", model: "gemini-4-neon" };
const astra: Reviewer = { provider: "openai", model: "gpt-6.3-astra" };
const opus: Reviewer = { provider: "anthropic", model: "claude-opus-5-6" };
const order: ReviewOrder = {
  ddd: [opus, astra, gemini],
  security: [astra, gemini, opus],
  engineering: [gemini, astra, opus],
  outcome: [gemini, astra, opus],
};

type Output = Awaited<ReturnType<typeof reviewCliDeps.run>>;
const ok = (stdout: string): Output => ({ success: true, code: 0, stdout, stderr: "" });
const fail = (code: number, stderr: string, stdout = ""): Output => ({
  success: false,
  code,
  stdout,
  stderr,
});
/** Answer in the format each tool really uses. */
const says = {
  agy: (response: string) => ok(JSON.stringify({ status: "SUCCESS", response })),
  codex: (text: string) =>
    ok(
      [
        { type: "item.completed", item: { type: "agent_message", text } },
        { type: "turn.completed", usage: { input_tokens: 5, output_tokens: 1 } },
      ].map((event) => JSON.stringify(event)).join("\n"),
    ),
  claude: (result: string) =>
    ok(JSON.stringify({ result, is_error: false, usage: { input_tokens: 7, output_tokens: 2 } })),
};
const noUsage = fail(1, "429 quota exceeded for private-account");

type Call = { binary: string; args: string[]; cwd: string; prompt: string; fresh: boolean };
type Tool = keyof typeof says;

/** Replace the three tools for one test and list the calls made. */
async function withTools(
  tools: Partial<Record<Tool, (call: Call, turn: number) => Output | Promise<Output>>>,
  use: (calls: Call[]) => Promise<void>,
) {
  const original = reviewCliDeps.run;
  const calls: Call[] = [];
  reviewCliDeps.run = async (binary, args, cwd, stdin, _signal, fresh = false) => {
    const call = { binary, args, cwd, prompt: stdin ?? "", fresh };
    const turn = calls.filter((c) => c.binary === binary).length;
    calls.push(call);
    const tool = tools[binary as Tool];
    if (!tool) throw Error("Unexpected reviewer: " + binary);
    return await tool(call, turn);
  };
  try {
    await use(calls);
  } finally {
    reviewCliDeps.run = original;
  }
}

/** A clean ticket branch, one commit ahead of main. */
async function ticket(
  use: (workingDir: string, git: (...args: string[]) => Promise<string>) => Promise<void>,
  files: Record<string, string | Uint8Array> = { "file.txt": "changed\n" },
) {
  const workingDir = await realPath(await Deno.makeTempDir());
  const git = async (...args: string[]) => {
    const options = ["user.email=t@example.invalid", "user.name=T", "commit.gpgSign=false"];
    const out = await new Deno.Command("git", {
      cwd: workingDir,
      args: [...options.flatMap((option) => ["-c", option]), ...args],
    }).output();
    if (!out.success) throw Error(new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout).trim();
  };
  try {
    await git("init", "-q", "-b", "main");
    await git("commit", "--allow-empty", "-qm", "base");
    await git("switch", "-qc", "candidate");
    for (const [name, content] of Object.entries(files)) {
      await Deno.writeFile(
        workingDir + "/" + name,
        typeof content === "string" ? new TextEncoder().encode(content) : content,
      );
    }
    await git("add", ".");
    await git("commit", "-qm", "candidate");
    await use(workingDir, git);
  } finally {
    await Deno.remove(workingDir, { recursive: true });
  }
}

/** Collect saved records by name. */
function recorder(repoDir?: string) {
  const saved: Record<string, Record<string, unknown>> = {};
  return {
    saved,
    ctx: {
      repoDir,
      writeResource: (_spec: string, name: string, value: unknown) => {
        saved[name] = value as Record<string, unknown>;
        return Promise.resolve({ name });
      },
    },
  };
}

Deno.test("other companies review first and the builder's own model comes last", () => {
  const names = (input: Parameters<typeof resolveOrchestration>[0]) => {
    const { reviewers } = resolveOrchestration(input);
    return Object.values(reviewers).map((seat) => seat.map((r) => r.model));
  };
  const { model: o } = opus, { model: a } = astra, { model: g } = gemini;
  assertEquals(resolveOrchestration({ driver: "opus" }).reviewers, order);
  // Fable leads, but Opus builds.
  assertEquals(names({ driver: "fable" }), [[o, a, g], [a, g, o], [g, a, o], [g, a, o]]);
  assertEquals(names({ driver: "astra" }), [[o, g, a], [a, g, o], [g, o, a], [g, o, a]]);
  assertEquals(names({ driver: "neon" }), [[o, a, g], [a, o, g], [g, a, o], [g, a, o]]);
  assertEquals(names({ driver: "opus", complexity: "xs" }), names({ driver: "opus" }));
  assertEquals(
    names({ driver: "opus", availableProviders: ["anthropic", "google"], complexity: "xs" }),
    [[o, g], [a, g, o], [g, o], [g, o]],
  );
  assertEquals(names({ reviewModel: "gemini-pinned" })[3][0], "gemini-pinned");
});

Deno.test("the builder's model may stand in only when no outside reviewer is needed", () => {
  assertEquals(allowedReviewers(order, "anthropic", false), order);
  assertEquals(allowedReviewers(order, "anthropic", true), {
    ddd: [opus, astra, gemini],
    security: [astra, gemini],
    engineering: [gemini, astra],
    outcome: [gemini, astra],
  });
  const review = (provider: string, ...missing: Reviewer[]) => ({
    provider,
    unavailable: missing.map((r) => ({ ...r, reason: "out of usage" as const })),
  });
  assertEquals(nextInTurn(order.outcome, review("google")), true);
  assertEquals(nextInTurn(order.outcome, review("openai", gemini)), true);
  assertEquals(nextInTurn(order.outcome, review("anthropic", gemini, astra)), true);
  // Nobody can be passed over, and nobody outside the list counts.
  assertEquals(nextInTurn(order.outcome, review("openai")), false);
  assertEquals(nextInTurn(order.outcome, review("anthropic", gemini)), false);
  assertEquals(nextInTurn([gemini], review("openai", gemini)), false);
  assertEquals(nextInTurn([], review("google")), false);
});

Deno.test("every way a reviewer can be unavailable brings in the next one with a fixed reason", () =>
  ticket(async (workingDir) => {
    const claudeError = (result: string) => fail(1, "", JSON.stringify({ is_error: true, result }));
    const cases: Array<[Reviewer, Output, string]> = [
      [gemini, fail(127, "private: agy: command not found"), "not installed"],
      [gemini, fail(124, "private"), "timed out"],
      [gemini, noUsage, "out of usage"],
      [gemini, ok('{"status":"ERROR","error":"quota exceeded private"}'), "out of usage"],
      [
        gemini,
        ok('private warning\n{"status":"ERROR","error":"private"}'),
        "stopped with an error",
      ],
      [gemini, ok("private text, not JSON"), "no usable reply"],
      [gemini, says.agy(""), "no usable reply"],
      [gemini, says.agy("Out of my remit.\nVerdict: not reviewed"), "declined the review"],
      [
        astra,
        says.codex("I looked at nothing.\n**Verdict: Not reviewed.**"),
        "declined the review",
      ],
      [opus, says.claude("Verdict: not reviewed"), "declined the review"],
      [astra, fail(1, "Error: Not logged in. Run `codex login` private"), "signed out"],
      [astra, fail(1, "You've hit your usage limit private"), "out of usage"],
      // Codex also prints the code it has read. Only its own errors give the reason.
      [
        astra,
        fail(
          1,
          "",
          [
            {
              type: "item.completed",
              item: { type: "error", message: "Model metadata not found" },
            },
            {
              type: "item.completed",
              item: {
                aggregated_output: "if (status === 401) throw Error('Not logged in private')",
              },
            },
            { type: "turn.failed", error: { message: "stream disconnected before completion" } },
          ].map((event) => JSON.stringify(event)).join("\n"),
        ),
        "stopped with an error",
      ],
      [
        astra,
        fail(
          1,
          "",
          '{"type":"error","message":"The \'gpt-6.3-astra\' model is not supported when using Codex"}',
        ),
        "model not available",
      ],
      [astra, fail(1, "The 'private' model is not supported here"), "model not available"],
      [astra, ok('{"type":"turn.failed","private":1}'), "no usable reply"],
      [opus, claudeError("Not logged in · Please run /login private"), "signed out"],
      [opus, claudeError("OAuth session expired and could not be refreshed"), "signed out"],
      [opus, claudeError("You've hit your weekly limit · private"), "out of usage"],
      [
        opus,
        claudeError("There's an issue with the selected model (private). It may not exist"),
        "model not available",
      ],
      [opus, ok('{"is_error":true,"result":"Credit balance is too low private"}'), "out of usage"],
      [opus, says.claude(""), "no usable reply"],
      [opus, fail(1, "private"), "stopped with an error"],
    ];
    const tool = { google: "agy", openai: "codex", anthropic: "claude" } as const;
    for (const [first, output, reason] of cases) {
      const next = first === gemini ? astra : gemini;
      await withTools({
        [tool[first.provider]]: () => output,
        [tool[next.provider]]: () => says[tool[next.provider]]("Verdict: approve"),
      }, async (calls) => {
        const result = await callAgyCli({
          workingDir,
          diffBase: "main",
          prompt: "Review",
          reviewers: [first, next],
        });
        assertEquals(calls.map((c) => c.binary), [tool[first.provider], tool[next.provider]]);
        assertEquals([result.provider, result.model], [next.provider, next.model], reason);
        assertEquals(result.unavailable, [{ ...first, reason }] as typeof result.unavailable);
        assertEquals([result.aggregatedVerdict, result.noReviewer], ["approve", false]);
        assertEquals(JSON.stringify(result).includes("private"), false, reason);
        // What a reviewer said before declining stays in the findings, quoted.
        assertEquals(/^Verdict: not reviewed/im.test(result.text), false);
      });
    }
  }));

Deno.test("a change request or an unclear reply never moves the review to someone else", () =>
  ticket(async (workingDir) => {
    const input = { workingDir, diffBase: "main", prompt: "Review", reviewers: order.outcome };
    await withTools({ agy: () => says.agy("Fix it.\nVerdict: revise") }, async (calls) => {
      const result = await callAgyCli(input);
      assertEquals(calls.length, 1);
      assertEquals([result.revisionRequested, result.reviewIncomplete], [true, false]);
    });
    await withTools({ agy: () => says.agy("Looks good to me") }, async (calls) => {
      const result = await callAgyCli(input);
      assertEquals(calls.map((c) => c.binary), ["agy", "agy"]);
      assertStringIncludes(calls[1].prompt, "exactly one verdict line");
      assertEquals([result.revisionRequested, result.reviewIncomplete], [false, true]);
      assertEquals([result.provider, result.unavailable], ["google", []]);
    });
  }));

Deno.test("a reviewer that stops part-way is replaced for the whole change and its request still counts", () =>
  ticket(async (workingDir) => {
    await withTools({
      agy: (_call, turn) =>
        turn ? noUsage : says.agy("Late replies overwrite the choice.\nVerdict: revise"),
      codex: () => says.codex("Verdict: approve"),
    }, async (calls) => {
      const result = await callAgyCli({
        workingDir,
        diffBase: "main",
        prompt: "Review",
        reviewers: order.outcome,
        maxDiffBytes: 200,
      });
      assertEquals(result.chunkCount, 2);
      assertEquals(calls.map((c) => c.binary), ["agy", "agy", "codex", "codex"]);
      assertEquals([result.provider, result.revisionRequested], ["openai", true]);
      assertEquals([result.aggregatedVerdict, result.reviewIncomplete], ["revise", false]);
      assertStringIncludes(result.text, "### Unfinished review by gemini-4-neon");
      assertStringIncludes(result.text, "> Late replies overwrite the choice.");
      assertEquals(Object.keys(result.byModel ?? {}), [gemini.model, astra.model]);
    });
  }, { "a.txt": "a".repeat(80) + "\n", "b.txt": "b".repeat(80) + "\n" }));

Deno.test("a long ticket splits the change so agy receives every part in full", () =>
  ticket(
    async (workingDir) => {
      await withTools({ agy: () => says.agy("Verdict: approve") }, async (calls) => {
        const result = await callAgyCli({
          workingDir,
          diffBase: "main",
          prompt: "Review " + "t".repeat(100_000),
          reviewers: order.engineering,
        });
        // One part of up to 120,000 bytes would not have fitted beside this ticket.
        assertEquals(result.chunkCount > 1, true);
        assertEquals(calls.length, result.chunkCount);
        for (const { prompt } of calls) {
          assertEquals(new TextEncoder().encode(prompt).length <= 185_000, true);
        }
        const sent = calls.map((c) => c.prompt).join("");
        for (const name of ["a", "b", "c"]) {
          assertEquals(sent.split("+" + name.repeat(50) + "\n").length - 1, 1_000);
        }
        assertEquals([result.aggregatedVerdict, result.unavailable], ["approve", []]);
      });
    },
    Object.fromEntries(
      ["a", "b", "c"].map((n) => [n + ".txt", (n.repeat(50) + "\n").repeat(1_000)]),
    ),
  ));

Deno.test("agy is passed over when the ticket leaves no room for the code", () =>
  ticket(async (workingDir) => {
    await withTools({ codex: () => says.codex("Verdict: approve") }, async (calls) => {
      const result = await callAgyCli({
        workingDir,
        diffBase: "main",
        prompt: "Review " + "t".repeat(190_000),
        reviewers: order.engineering,
      });
      assertEquals(calls.map((c) => c.binary), ["codex"]);
      assertEquals(result.unavailable.map((u) => u.reason), ["input too long"]);
      assertEquals([result.provider, result.aggregatedVerdict], ["openai", "approve"]);
    });
  }));

Deno.test("a stand-in from Claude starts a new session that can open only the screenshots", async () => {
  const screen = Uint8Array.fromBase64(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  );
  await ticket(async (workingDir) => {
    const input = { workingDir, diffBase: "main", prompt: "Review", reviewers: order.outcome };
    let folder = "";
    const claude = async (call: Call) => {
      folder = call.cwd;
      const files = [];
      for await (const file of Deno.readDir(folder)) files.push(file.name);
      return says.claude(`Saw ${files.length} files.\nVerdict: approve`);
    };
    await withTools({ codex: () => noUsage, claude }, async (calls) => {
      const result = await callAgyCli({ ...input, screenshots: ["screen.png"] });
      // Gemini's tool takes text only, so it is never asked to judge an image.
      assertEquals(calls.map((c) => c.binary), ["codex", "claude"]);
      assertEquals(result.unavailable.map((u) => u.reason), [
        "cannot open screenshots",
        "out of usage",
      ]);
      assertStringIncludes(result.text, "Saw 1 files.");
      assertEquals([result.reviewIncomplete, result.reviewedScreenshots], [false, ["screen.png"]]);
      const { args, cwd, fresh, prompt } = calls[1];
      assertEquals(args[args.indexOf("--tools") + 1], "Read");
      assertEquals([fresh, cwd === workingDir], [true, false]);
      assertStringIncludes(prompt, folder);
      await assertRejects(() => Deno.stat(folder), Deno.errors.NotFound);
    });
    await withTools({ agy: () => noUsage, codex: () => noUsage, claude }, async (calls) => {
      const result = await callAgyCli(input);
      // An undeclared image still blocks the review, whoever does it.
      assertEquals([result.reviewIncomplete, result.excludedFiles], [true, ["screen.png"]]);
      assertStringIncludes(result.text, "Saw 0 files.");
      assertEquals(calls[2].args, [
        "-p",
        "--output-format",
        "json",
        "--model",
        "claude-opus-5-6",
        "--effort",
        "medium",
        "--no-session-persistence",
        "--safe-mode",
        "--restricted",
        "--strict-mcp-config",
        "--tools",
        "",
      ]);
    });
  }, { "file.txt": "changed\n", "screen.png": screen });
  const usage = { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5 };
  const reply = parseClaudeReview(
    JSON.stringify({ result: "Fine", usage, num_turns: 2, total_cost_usd: 0.5 }),
    opus.model,
  );
  assertEquals([reply.inputTokens, reply.cacheReadTokens, reply.costUsd], [3, 5, 0.5]);
  assertThrows(() => parseClaudeReview("not JSON", opus.model));
});

Deno.test("cancelling a review stops it without asking anyone else", () =>
  ticket(async (workingDir) => {
    const stop = new AbortController();
    const original = reviewCliDeps.run;
    const asked: string[] = [];
    try {
      reviewCliDeps.run = (binary, _args, cwd, stdin, signal) => {
        asked.push(binary);
        setTimeout(() => stop.abort(), 100);
        return original("sh", ["-c", "sleep 30"], cwd, stdin, signal);
      };
      const input = { workingDir, diffBase: "main", prompt: "Review", reviewers: order.outcome };
      await assertRejects(() => callAgyCli(input, stop.signal));
      assertEquals(asked, ["agy"]);
    } finally {
      reviewCliDeps.run = original;
    }
    const missing = await reviewCliDeps.run("no-such-reviewer", [], workingDir);
    assertEquals([missing.success, missing.code], [false, 127]);
  }));

Deno.test("when nobody can review, the step keeps a record and fails with the reasons", () =>
  ticket(async (workingDir) => {
    const method = model.methods.gemini_review;
    const input = method.arguments.parse({
      workItem: "case",
      role: "outcome-verifier",
      workingDir,
      diffBase: "main",
      systemInstruction: "Verify",
      prompt: "Review",
      reviewBudgetId: crypto.randomUUID(),
      reviewers: [gemini, astra],
    });
    const { ctx, saved } = recorder();
    await withTools({
      agy: () => noUsage,
      codex: () => fail(1, "Not logged in as private-account"),
    }, async () => {
      const error = await assertRejects(() => method.execute(input, ctx), Error);
      assertStringIncludes(error.message, "Nobody could do the outcome review");
      assertStringIncludes(
        error.message,
        "gemini-4-neon (out of usage), gpt-6.3-astra (signed out)",
      );
      assertStringIncludes(error.message, "resume this run");
      assertEquals(error.message.includes("private"), false);
    });
    const record = saved["gemini-case-outcome-verifier"];
    assertEquals([record.noReviewer, record.reviewIncomplete, record.verdict], [
      true,
      true,
      "revise",
    ]);
  }));

type Snapshot = Awaited<ReturnType<typeof prepareReview>>;

/** A pinned review of a ticket built by Opus. */
async function pinned(
  use: (snapshot: Snapshot, repoDir: string, workingDir: string) => Promise<void>,
  options: { outsideReview?: boolean; files?: Record<string, string | Uint8Array> } = {},
) {
  const repoDir = await realPath(await Deno.makeTempDir());
  try {
    await ticket(async (workingDir, git) => {
      const snapshot = await prepareReview({
        workItem: "case",
        runId: crypto.randomUUID(),
        workingDir,
        diffBase: "main",
        commitSha: await git("rev-parse", "HEAD"),
        securityExpected: true,
        engineeringExpected: true,
        reviewers: order,
        builder: "anthropic",
        outsideReview: options.outsideReview,
      }, repoDir);
      await use(snapshot, repoDir, workingDir);
    }, options.files);
  } finally {
    await Deno.remove(repoDir, { recursive: true });
  }
}

const requireReview = model.methods.require_review;
const seatInput = (snapshot: Snapshot, extra: Record<string, unknown> = {}) =>
  requireReview.arguments.parse({
    workItem: "case",
    seat: "security",
    reviewerStep: "council-security",
    snapshot,
    firstReply: null,
    retryReply: null,
    kitSkillsDir: Deno.cwd() + "/skills",
    ticket: "Pause notifications by lane.",
    ownerDecisions: "Keep alerts active.",
    ...extra,
  });

Deno.test("the usual reviewer's clear verdict is kept and nobody else is asked", () =>
  pinned(async (snapshot) => {
    await withTools({}, async () => {
      const said = (output: string, exitCode = 0) => ({ exitCode, output, sessionId: "s" });
      const cases = [
        [said("Fix it.\nVerdict: revise"), null, true, "Fix it."],
        [said("Verdict: approve with nits"), said("Checked.\nVerdict: approve"), false, "Checked."],
        // A step resumed after a failure can leave its earlier answer behind.
        [said("Checked.\nVerdict: approve"), said("", 1), false, "Checked."],
      ] as const;
      for (const [firstReply, retryReply, needsRepair, text] of cases) {
        const { ctx, saved } = recorder();
        await requireReview.execute(seatInput(snapshot, { firstReply, retryReply }), ctx);
        assertEquals(Object.keys(saved), ["seat-case-security"]);
        const { text: kept, ...seat } = saved["seat-case-security"];
        assertStringIncludes(kept as string, text);
        assertEquals(seat, {
          ...astra,
          unavailable: [],
          needsRepair,
          reviewIncomplete: false,
          reviewedSha: snapshot.commitSha,
          reviewBudgetId: snapshot.runId,
        });
      }
      const unclear = { firstReply: said("Fine"), retryReply: said("Still fine") };
      await assertRejects(
        () => requireReview.execute(seatInput(snapshot, unclear), recorder().ctx),
        Error,
        "security review gave no explicit verdict. Resume this run from council-security",
      );
      await assertRejects(
        () => requireReview.execute(seatInput(snapshot, { auth: "apiKey" }), recorder().ctx),
        Error,
        "API access has no stand-in",
      );
      await assertRejects(
        () => requireReview.execute(seatInput(snapshot, { workItem: "other" }), recorder().ctx),
        Error,
        "does not match council snapshot",
      );
    });
  }));

Deno.test("a missing design or security review goes to the next available reviewer with full context", () =>
  pinned(async (snapshot) => {
    const { ctx, saved } = recorder();
    await withTools({
      codex: () => noUsage,
      agy: () => says.agy("Tokens leak.\nVerdict: revise"),
    }, async (calls) => {
      await requireReview.execute(
        seatInput(snapshot, {
          firstReply: { exitCode: 0, output: "Looks fine" },
          retryReply: { exitCode: 1, output: "private failure" },
          previousFindings: "Earlier: sessions outlive sign-out.",
        }),
        ctx,
      );
      // The usual reviewer gets a second chance, because short faults often pass.
      assertEquals(calls.map((c) => c.binary), ["codex", "agy"]);
      const { prompt, cwd } = calls[1];
      assertEquals(cwd, snapshot.snapshotDir);
      for (
        const text of [
          "Security & Privacy",
          snapshot.commitSha,
          "+changed",
          "Pause notifications by lane.",
          "Keep alerts active.",
          "Earlier: sessions outlive sign-out.",
        ]
      ) assertStringIncludes(prompt, text);
      assertEquals(prompt.includes("\nname: council-review"), false);
    });
    const seat = saved["seat-case-security"] as unknown as SeatReview;
    assertEquals([seat.provider, seat.needsRepair, seat.reviewIncomplete], ["google", true, false]);
    assertEquals(seat.unavailable, [{ ...astra, reason: "out of usage" }]);
    assertStringIncludes(seat.text, "### Earlier reply without a verdict\n\n> Looks fine");
    assertStringIncludes(seat.text, "Tokens leak.");
    assertEquals(seat.text.includes("private"), false);
    // Usage is recorded once, on the review itself.
    assertEquals(saved["gemini-case-council-security"].model, gemini.model);
  }));

Deno.test("a reviewer that declines is asked once more, then the next one reviews the change", () =>
  pinned(async (snapshot) => {
    const declined = "I can't do this review.\nA log line looks odd.\nVerdict: not reviewed";
    const firstReply = { exitCode: 0, output: declined };
    const { ctx, saved } = recorder();
    await withTools({
      codex: () => says.codex(declined),
      agy: () => says.agy("Checked.\nVerdict: approve"),
    }, async (calls) => {
      await requireReview.execute(seatInput(snapshot, { firstReply }), ctx);
      assertEquals(calls.map((c) => c.binary), ["codex", "agy"]);
    });
    const seat = saved["seat-case-security"] as unknown as SeatReview;
    assertEquals([seat.provider, seat.needsRepair, seat.reviewIncomplete], [
      "google",
      false,
      false,
    ]);
    assertEquals(seat.unavailable, [{ ...astra, reason: "declined the review" }]);
    assertStringIncludes(seat.text, "> A log line looks odd.");

    // The usual reviewer can still change its mind, and its change request then stands.
    const second = recorder();
    await withTools({ codex: () => says.codex("Tokens leak.\nVerdict: revise") }, async (calls) => {
      await requireReview.execute(seatInput(snapshot, { firstReply }), second.ctx);
      assertEquals(calls.map((c) => c.binary), ["codex"]);
    });
    const kept = second.saved["seat-case-security"] as unknown as SeatReview;
    assertEquals([kept.provider, kept.needsRepair, kept.unavailable], ["openai", true, []]);

    // Nobody left means no review, never an approval.
    const none = recorder();
    await withTools(
      { codex: () => says.codex(declined), agy: () => says.agy(declined) },
      async () => {
        const error = await assertRejects(
          () => requireReview.execute(seatInput(snapshot, { firstReply }), none.ctx),
          Error,
          "Nobody could do the security review",
        );
        assertStringIncludes(error.message, astra.model + " (declined the review)");
      },
    );
    assertEquals(Object.keys(none.saved), ["gemini-case-council-security"]);
    assertEquals(none.saved["gemini-case-council-security"].verdict, "revise");
  }));

Deno.test("a reviewer that asked for a change and then declined still blocks the change", async () => {
  const long = "x".repeat(60_000) + "\n";
  await ticket(async (workingDir) => {
    await withTools({
      agy: (_call, turn) =>
        says.agy(turn ? "Verdict: not reviewed" : "Fix the order.\nVerdict: revise"),
      codex: () => says.codex("Verdict: approve"),
    }, async () => {
      const result = await callAgyCli({
        workingDir,
        diffBase: "main",
        prompt: "Review",
        reviewers: [gemini, astra],
        maxDiffBytes: 70_000,
      });
      assertEquals(result.chunkCount > 1, true);
      assertEquals([result.provider, result.aggregatedVerdict], ["openai", "revise"]);
      assertEquals(result.revisionRequested, true);
      assertStringIncludes(result.text, "> Fix the order.");
    });
  }, { "a.txt": long, "b.txt": long });
});

Deno.test("only a change that needs no outside reviewer can fall back to the model that built it", async () => {
  const tools = {
    codex: () => noUsage,
    agy: () => fail(127, ""),
    claude: () => says.claude("Verdict: approve"),
  };
  await pinned(async (snapshot) => {
    const { ctx, saved } = recorder();
    await withTools(tools, async (calls) => {
      await requireReview.execute(seatInput(snapshot), ctx);
      assertEquals(calls.map((c) => c.binary), ["codex", "agy", "claude"]);
    });
    assertEquals(saved["seat-case-security"].provider, "anthropic");
  }, { outsideReview: false });
  for (const outsideReview of [true, undefined]) {
    await pinned(async (snapshot) => {
      const { ctx, saved } = recorder();
      await withTools(tools, async (calls) => {
        const error = await assertRejects(
          () => requireReview.execute(seatInput(snapshot), ctx),
          Error,
          "Nobody could do the security review",
        );
        assertStringIncludes(error.message, "cannot review it");
        assertEquals(calls.map((c) => c.binary), ["codex", "agy"]);
      });
      assertEquals(Object.keys(saved), ["gemini-case-council-security"]);
      // The checkout stays, so a resume can ask again.
      assertEquals((await Deno.stat(snapshot.snapshotDir)).isDirectory, true);
    }, { outsideReview });
  }
  await pinned(async (snapshot) => {
    await withTools({ codex: () => says.codex("Fine by me") }, async () => {
      await assertRejects(
        () => requireReview.execute(seatInput(snapshot), recorder().ctx),
        Error,
        "gave no explicit verdict. Resume this run to ask again",
      );
    });
  });
});

const policy = { securityExpected: true, engineeringExpected: true, outcomeExpected: true };
const usual = { ddd: opus, security: astra, engineering: gemini, outcome: gemini };
const reviews = (snapshot: { commitSha: string; runId: string }) => {
  const seat = (reviewer: Reviewer): SeatReview => ({
    ...reviewer,
    unavailable: [],
    text: "Verdict: approve",
    needsRepair: false,
    reviewIncomplete: false,
    reviewedSha: snapshot.commitSha,
    reviewBudgetId: snapshot.runId,
  });
  return {
    ddd: seat(usual.ddd),
    security: seat(usual.security),
    engineering: seat(usual.engineering),
    outcome: seat(usual.outcome),
  };
};
const out = (...missing: Reviewer[]) =>
  missing.map((r) => ({ ...r, reason: "out of usage" as const }));

Deno.test("the council gate needs every seat, on this commit, from the next reviewer in turn", () =>
  pinned(async (snapshot, repoDir) => {
    const gate = model.methods.check_council_verdicts;
    const good = reviews(snapshot);
    const run = async (change: Partial<Record<keyof typeof good, unknown>>) => {
      const { ctx, saved } = recorder(repoDir);
      const seats = { ...good, ...change };
      await gate.execute(
        gate.arguments.parse({ workItem: "case", snapshot, outcomeExpected: true, ...seats }),
        ctx,
      );
      return saved["council-gate-case"];
    };
    for (const seat of ["security", "engineering", "outcome"] as const) {
      await assertRejects(() => run({ [seat]: null }), Error, "council snapshot: " + seat);
    }
    const bad: Array<[Partial<SeatReview>, string]> = [
      [{ reviewedSha: "f".repeat(40) }, "council snapshot"],
      [{ reviewBudgetId: crypto.randomUUID() }, "council snapshot"],
      [{ ...astra }, "outside the agreed order"],
      [{ ...opus, unavailable: out(gemini) }, "outside the agreed order"],
      [{ ...opus, unavailable: out(gemini, astra) }, "outside the agreed order"],
      [{ text: " " }, "empty review"],
    ];
    for (const [change, message] of bad) {
      await assertRejects(
        () => run({ outcome: { ...good.outcome, ...change } }),
        Error,
        message,
      );
    }
    // Every refusal above leaves the checkout for a resume.
    assertEquals((await Deno.stat(snapshot.snapshotDir)).isDirectory, true);
    const result = await run({
      ddd: { ...good.ddd, needsRepair: true, text: "Fix the order.\nVerdict: revise" },
      outcome: { ...good.outcome, ...astra, unavailable: out(gemini), text: "Met." },
      // Extra fields come with a saved review.
      engineering: { ...good.engineering, durationMs: 4, excludedFiles: [] },
      security: { ...good.security, text: "Tokens are safe.\nVerdict: approve" },
    });
    assertEquals([result.needsRepair, result.reviseSeats], [true, ["council-ddd"]]);
    assertStringIncludes(result.combinedFindings as string, "### Outcome\nMet.");
    assertEquals(result.engineeringFindings, good.engineering.text);
    // A stand-in for these two rechecks its own seat's last findings.
    assertEquals(result.dddFindings, "Fix the order.\nVerdict: revise");
    assertEquals(result.securityFindings, "Tokens are safe.\nVerdict: approve");
    await assertRejects(() => Deno.stat(snapshot.snapshotDir), Deno.errors.NotFound);
    const receipts = JSON.parse(result.receipts as string);
    assertEquals(receipts.length, requiredSeats(policy).length);
    assertEquals(receipts.at(-1).unavailable, out(gemini));
    assertEquals(receipts.some((r: { approved: boolean }) => !r.approved), true);
  }));

Deno.test("publication refuses a protected change whose stand-in was the model that built it", () =>
  pinned(async (snapshot) => {
    const good = reviews(snapshot);
    const receipts = (change: Partial<typeof good> = {}) =>
      JSON.stringify(recordSeats(snapshot, policy, { ...good, ...change }, false));
    const matches = (raw: string, outsideReview?: boolean) =>
      councilMatches(raw, { ...snapshot, builder: "anthropic", outsideReview }, policy);
    const self = (seat: keyof typeof good, ...missing: Reviewer[]) =>
      receipts({ [seat]: { ...good[seat], ...opus, unavailable: out(...missing) } });
    assertEquals(await matches(receipts(), true), true);
    for (const seat of ["security", "engineering", "outcome"] as const) {
      const raw = self(seat, gemini, astra);
      assertEquals([await matches(raw, false), await matches(raw, true)], [true, false], seat);
      // An older proof does not say, so it counts as protected.
      assertEquals(await matches(raw), false, seat);
    }
    // The builder's model is the usual design reviewer, never the first choice for these two.
    assertEquals(await matches(self("engineering"), false), false);
    assertEquals(await matches(self("outcome"), false), false);
    const outsider = receipts({ outcome: { ...good.outcome, ...astra, unavailable: out(gemini) } });
    assertEquals(await matches(outsider, true), true);

    const own = self("outcome", gemini, astra);
    assertEquals(outcomeReviewed(own, "anthropic", "anthropic", false), true);
    assertEquals(outcomeReviewed(own, "anthropic", "anthropic", true), false);
    assertEquals(outcomeReviewed(own, "google", "anthropic", false), false);
    assertEquals(outcomeReviewed(receipts(), "google", "anthropic", true), true);
    assertEquals(outcomeReviewed("[]", "google", "anthropic", true), false);
    assertEquals(outcomeReviewed("not JSON", "google", "anthropic", true), false);

    assertEquals(standInSection(receipts(), "anthropic"), "");
    assertEquals(
      standInSection(own, "anthropic"),
      "## Stand-in reviewers\n\n- **Outcome:** claude-opus-5-6 in a new session. " +
        "The same model built this change. Unavailable: gemini-4-neon (out of usage), " +
        "gpt-6.3-astra (out of usage).",
    );
    const folder = await Deno.makeTempDir();
    try {
      for (const name of ["formal-model/budget.py", "setup-factory/betterleaks.py"]) {
        const rel = "skills/" + name;
        await Deno.mkdir(folder + "/" + rel.split("/").slice(0, -1).join("/"), { recursive: true });
        await Deno.copyFile(rel, folder + "/" + rel);
      }
      const writeup = model.methods.save_pr_writeup;
      const { ctx, saved } = recorder();
      await writeup.execute(
        writeup.arguments.parse({
          workItem: "case",
          jsonText: JSON.stringify({ workItem: "case", title: "T", problem: "P", change: "C" }),
          councilReceipts: outsider,
          machineChecks: { commitSha: snapshot.commitSha, passed: true, totalTestsRun: 3 },
        }),
        { ...ctx, repoDir: folder },
      );
      const body = await Deno.readTextFile(folder + "/.swamp/factory-pr/case-pr.md");
      assertStringIncludes(body, "- **Outcome:** gpt-6.3-astra. Unavailable: gemini-4-neon");
      assertEquals(JSON.stringify(saved).includes("Stand-in reviewers"), true);
    } finally {
      await Deno.remove(folder, { recursive: true });
    }
  }));

Deno.test("risk needs an outside reviewer, while the delivery lane and size alone do not", () =>
  ticket(async (workingDir, git) => {
    const test = {
      id: "suite",
      kind: "test" as const,
      command: `echo 'FACTORY_TESTS {"passed":3,"failed":0}'`,
    };
    const model = {
      id: "model",
      kind: "tla" as const,
      command: "true",
      criticalInvariants: ["Kept"],
      mutations: [{
        id: "lose",
        invariant: "Kept",
        command: "echo 'Error: Invariant Kept is violated.' >&2; exit 12",
      }],
    };
    const outside = async (extra: Partial<Parameters<typeof runGates>[0]> = {}) =>
      (await runGates({
        workingDir,
        diffBase: "main",
        workItem: "case",
        phase: "pre-review",
        complexity: "xs",
        gates: [test],
        ...extra,
      })).outsideReview;
    assertEquals(await outside(), false);
    assertEquals(await outside({ fullDelivery: true }), false);
    assertEquals(await outside({ complexity: "medium" }), false);
    assertEquals(await outside({ requireTla: true, gates: [test, model] }), true);
    // A repair cannot remove the need that the first review found.
    assertEquals(await outside({ priorOutsideReview: true }), true);
    await Deno.mkdir(workingDir + "/auth");
    await Deno.writeTextFile(workingDir + "/auth/view.ts", "render()");
    await git("add", ".");
    await git("commit", "-qm", "auth");
    assertEquals(await outside(), true);
  }));
