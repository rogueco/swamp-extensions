import { assertEquals } from "@std/assert";
import { rollupRunTelemetry } from "./_lib/schema.ts";
import { dispatchTelemetry, formatSinkPayload, sinkDeps } from "./_lib/sink.ts";
import { getRunReplay, queryDashboardSummary, saveRunToSqlite } from "./_lib/sqlite_store.ts";

const SAMPLE_RUN = {
  runId: "run-proj42-1",
  path: {
    project: "example-api",
    workItem: "proj-42",
    issueKey: "PROJ-42",
    mode: "deliver" as const,
    lane: "design-gate" as const,
    complexity: "large" as const,
    driver: "opus",
    useCouncil: true,
    requireTla: true,
    degradationNotices: [],
  },
  status: "done" as const,
  startedAt: "2026-12-11T17:00:00Z",
  finishedAt: "2026-12-11T17:18:00Z",
  pullRequestUrl: "https://github.com/example-org/example-api/pull/245",
  branch: "factory/proj-42",
  stages: [
    {
      stage: "design" as const,
      round: 1,
      startedAt: "2026-12-11T17:00:00Z",
      finishedAt: "2026-12-11T17:05:00Z",
      ownerWaitMs: 120_000,
      interventions: [
        {
          at: "2026-12-11T17:03:00Z",
          kind: "approval" as const,
          promptSummary: "Approve the sample search filters",
          resolutionSummary: "Approved all 3 defaults",
          waitMs: 120_000,
        },
      ],
      agentCalls: [
        {
          callId: "c1",
          role: "lead",
          provider: "anthropic" as const,
          model: "opus-5.5",
          effort: "xhigh" as const,
          startedAt: "2026-12-11T17:00:00Z",
          finishedAt: "2026-12-11T17:02:00Z",
          inputTokens: 12_000,
          outputTokens: 3_000,
          costUsd: 0.42,
        },
      ],
    },
    {
      stage: "council" as const,
      round: 1,
      startedAt: "2026-12-11T17:10:00Z",
      finishedAt: "2026-12-11T17:12:00Z",
      agentCalls: [
        // Parallel council seats overlap in time -> unioned activeAgentMs should be 90s, not 150s
        {
          callId: "c2",
          role: "council:security-adversary",
          provider: "openai" as const,
          model: "gpt-6.2-sol",
          effort: "high" as const,
          startedAt: "2026-12-11T17:10:00Z",
          finishedAt: "2026-12-11T17:11:00Z",
          inputTokens: 18_000,
          outputTokens: 1_800,
          costUsd: 0.35,
          findingsRaised: { critical: 0, high: 1, medium: 0, low: 0 },
          scoreGiven: 6,
          verdict: "revise" as const,
        },
        {
          callId: "c3",
          role: "council:engineering-lead",
          provider: "google" as const,
          model: "gemini-4-neon",
          effort: "high" as const,
          startedAt: "2026-12-11T17:10:30Z",
          finishedAt: "2026-12-11T17:11:30Z",
          inputTokens: 18_000,
          outputTokens: 1_200,
          costUsd: null, // Unpriced -> stays unknown, never zeroed
          testsPruned: 4,
          scoreGiven: 8,
          verdict: "approve" as const,
        },
      ],
    },
  ],
};

Deno.test("rollupRunTelemetry unions parallel intervals, preserves unknown costs, and computes role ROI", () => {
  const rolled = rollupRunTelemetry(SAMPLE_RUN);

  assertEquals(rolled.totals.knownCostUsd, 0.77);
  assertEquals(rolled.totals.unknownCostCalls, 1);
  assertEquals(rolled.totals.interventionCount, 1);
  assertEquals(rolled.totals.ownerWaitMs, 120_000);
  // 120s (design) + 90s (unioned parallel council) = 210,000ms
  assertEquals(rolled.totals.activeAgentMs, 210_000);

  const councilStage = rolled.stages[1];
  assertEquals(councilStage.activeAgentMs, 90_000);
  assertEquals(councilStage.highCriticalCaught, 1);
  assertEquals(councilStage.testsPruned, 4);

  assertEquals(rolled.byModel.length, 3);
  const secRole = rolled.byRoleRoi.find((r) => r.role === "council:security-adversary");
  assertEquals(secRole?.highCriticalCaught, 1);
  const engRole = rolled.byRoleRoi.find((r) => r.role === "council:engineering-lead");
  assertEquals(engRole?.testsPruned, 4);
  assertEquals(engRole?.unknownCostCalls, 1);
});

Deno.test("dispatchTelemetry stays local when no endpointUrl is set and posts with Bearer auth when configured", async () => {
  const rolled = rollupRunTelemetry(SAMPLE_RUN);

  const localRes = await dispatchTelemetry({ run: rolled });
  assertEquals(localRes, { dispatched: false, mode: "local-only" });

  let capturedUrl = "";
  let capturedAuth = "";
  let capturedBody: Record<string, unknown> = {};
  const origFetch = sinkDeps.fetch;
  try {
    sinkDeps.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedAuth = (init?.headers as Record<string, string>)?.authorization ?? "";
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    }) as typeof fetch;

    const sent = await dispatchTelemetry({
      endpointUrl: "https://telemetry.example.com/ingest",
      apiKey: "vault-secret-token",
      exportScope: "full",
      run: rolled,
    });
    assertEquals(sent, { dispatched: true, mode: "sent", httpStatus: 200 });
    assertEquals(capturedUrl, "https://telemetry.example.com/ingest");
    assertEquals(capturedAuth, "Bearer vault-secret-token");
    assertEquals(capturedBody, {
      schemaVersion: 1,
      kind: "sdlc.run.telemetry",
      ...JSON.parse(JSON.stringify(rolled)),
    });
  } finally {
    sinkDeps.fetch = origFetch;
  }

  assertEquals(formatSinkPayload(rolled).kind, "sdlc.run.metrics");
});

Deno.test("SQLite store persists runs, computes role ROI and min-score friction, and supports chronological replay", async () => {
  const tmpDir = await Deno.makeTempDir();
  const dbPath = `${tmpDir}/telemetry.sqlite`;
  try {
    saveRunToSqlite(dbPath, {
      ...SAMPLE_RUN,
      stages: [
        ...SAMPLE_RUN.stages,
        {
          stage: "council",
          round: 2,
          startedAt: "2026-12-11T17:13:00Z",
          finishedAt: "2026-12-11T17:14:00Z",
          ownerWaitMs: 0,
          interventions: [],
          checksRun: 0,
          checksPassed: null,
          agentCalls: [
            // 0 C/H findings but score 7 -> counts as min-score friction!
            {
              callId: "c4",
              role: "council:ddd-architect",
              provider: "anthropic",
              model: "opus-5.5",
              effort: "xhigh",
              startedAt: "2026-12-11T17:13:05Z",
              finishedAt: "2026-12-11T17:13:50Z",
              inputTokens: 10_000,
              outputTokens: 800,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.25,
              findingsRaised: { critical: 0, high: 0, medium: 1, low: 0 },
              scoreGiven: 7,
              verdict: "revise",
            },
          ],
        },
      ],
    });

    const summary = queryDashboardSummary(dbPath);
    assertEquals(summary.totals.runCount, 1);
    assertEquals(summary.totals.minScoreFrictionCount, 1);
    assertEquals(summary.totals.totalInputTokens, 58_000);
    assertEquals(summary.roleRoi.length, 4);

    const replay = getRunReplay(dbPath, "run-proj42-1");
    assertEquals(replay !== null, true);
    assertEquals(replay!.events.length > 0, true);
    assertEquals(replay!.events[0].seq, 1);
    const review = (replay!.agentCalls as Array<Record<string, unknown>>).find((c) =>
      c.role === "council:security-adversary"
    );
    assertEquals(review?.high_caught, 1);
    const mode = Deno.statSync(dbPath).mode;
    if (mode !== null) assertEquals(mode & 0o077, 0);
    assertEquals(replay!.events.some((e) => e.eventType === "owner.intervention"), true);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("autonomousCompletion requires affirmative PR-ready evidence and separates ticket vs execution rate", async () => {
  const tmpDir = await Deno.makeTempDir();
  const dbPath = `${tmpDir}/kpi.sqlite`;
  try {
    // 1. Synthetic done run with failed checks & 0 reviewers must NOT count as autonomous.
    saveRunToSqlite(dbPath, {
      runId: "synthetic-no-review",
      path: {
        project: "demo",
        workItem: "t-1",
        mode: "deliver",
        lane: "direct",
        complexity: "small",
        driver: "opus",
      },
      status: "done",
      startedAt: "2026-12-16T10:00:00Z",
      finishedAt: "2026-12-16T10:05:00Z",
      stages: [
        {
          stage: "build",
          round: 1,
          startedAt: "2026-12-16T10:00:00Z",
          finishedAt: "2026-12-16T10:05:00Z",
          checksRun: 5,
          checksPassed: false,
          agentCalls: [],
        },
      ],
    });
    const s1 = queryDashboardSummary(dbPath);
    assertEquals(s1.evals.autonomousCompletion.ratePct, 0);
    assertEquals(s1.evals.autonomousCompletion.ticketRatePct, 0);
    assertEquals(s1.evals.autonomousCompletion.legacyUnverifiedRuns, 1);

    // 2. Verified-schema attempt that ended in changes-required must NOT count.
    saveRunToSqlite(dbPath, {
      runId: "attempt-changes-req",
      path: {
        project: "demo",
        workItem: "t-1",
        mode: "deliver",
        lane: "design-gate",
        complexity: "small",
        driver: "opus",
      },
      status: "done",
      deliveryState: "changes-required",
      startedAt: "2026-12-16T10:30:00Z",
      finishedAt: "2026-12-16T10:40:00Z",
      stages: [
        {
          stage: "verify",
          round: 1,
          startedAt: "2026-12-16T10:35:00Z",
          finishedAt: "2026-12-16T10:40:00Z",
          checksRun: 12,
          checksPassed: true,
          agentCalls: [],
        },
      ],
    });

    // 3. Later retry of the same ticket t-1 reaches authoritative pr-ready cleanly.
    saveRunToSqlite(dbPath, {
      runId: "retry-pr-ready",
      path: {
        project: "demo",
        workItem: "t-1",
        mode: "deliver",
        lane: "design-gate",
        complexity: "small",
        driver: "opus",
      },
      status: "done",
      deliveryState: "pr-ready",
      startedAt: "2026-12-16T11:00:00Z",
      finishedAt: "2026-12-16T11:10:00Z",
      stages: [
        {
          stage: "verify",
          round: 1,
          startedAt: "2026-12-16T11:05:00Z",
          finishedAt: "2026-12-16T11:10:00Z",
          checksRun: 12,
          checksPassed: true,
          agentCalls: [
            {
              callId: "g1",
              role: "outcome-verifier",
              provider: "google",
              model: "gemini-4-neon",
              effort: "medium",
              startedAt: "2026-12-16T11:05:00Z",
              finishedAt: "2026-12-16T11:10:00Z",
              costUsd: null,
              verdict: "approve",
              scoreGiven: 9,
            },
          ],
        },
      ],
    });
    const s2 = queryDashboardSummary(dbPath);
    // 1 of 2 executions = 50% execution rate, 1 of 1 unique ticket = 100% ticket delivery rate.
    assertEquals(s2.evals.autonomousCompletion.ratePct, 50);
    assertEquals(s2.evals.autonomousCompletion.ticketRatePct, 100);
    assertEquals(s2.evals.autonomousCompletion.autonomousTickets, 1);
    assertEquals(s2.evals.autonomousCompletion.uniqueTickets, 1);
  } finally {
    await Deno.remove(tmpDir, { recursive: true });
  }
});

Deno.test("export requires HTTPS, independent consent for identifiers and clean failure receipts", async () => {
  const { model } = await import("./telemetry.ts");
  const schema = model.globalArguments;
  for (const key of ["endpointUrl", "apiKey"] as const) {
    assertEquals(schema.shape[key].meta()?.sensitive, true);
  }
  const orig = sinkDeps.fetch;
  const calls: string[] = [];
  const run = rollupRunTelemetry(SAMPLE_RUN);
  const url = "https://telemetry.example.com/path";
  let receipt = "";
  try {
    sinkDeps.fetch = (_url, init) => {
      calls.push(String(init?.body));
      return Promise.resolve(new Response("private-marker", { status: 422 }));
    };
    for (
      const endpointUrl of [
        "http://example.com",
        "https://user@example.com",
        "https://example.com/#private",
      ]
    ) {
      assertEquals(schema.safeParse({ endpointUrl }).success, false);
      assertEquals((await dispatchTelemetry({ run, endpointUrl })).mode, "error");
    }
    assertEquals(schema.parse({}).format, "generic");
    assertEquals(schema.parse({}).exportScope, "metrics");
    assertEquals(schema.safeParse({ endpointUrl: url, format: "other" }).success, false);
    assertEquals(calls.length, 0);
    const method = model.methods.finalize_run;
    await method.execute(method.arguments.parse(SAMPLE_RUN), {
      globalArgs: { sqlitePath: "", endpointUrl: url },
      writeResource: (_spec, _name, value) => {
        receipt = JSON.stringify(value);
        return Promise.resolve("result");
      },
    });
    assertEquals(receipt.includes("private-marker"), false);
    assertEquals(receipt.includes("http-error"), true);
    assertEquals(JSON.parse(calls[0]), {
      schemaVersion: 1,
      kind: "sdlc.run.metrics",
      status: run.status,
      totals: run.totals,
    });
    // Identifiers and owner text leave only with the explicit full scope.
    for (const scope of [undefined, "metrics", "full"] as const) {
      await dispatchTelemetry({ run, endpointUrl: url, exportScope: scope });
      const body = calls.at(-1)!;
      for (const text of [run.interventions[0].promptSummary, run.runId, run.path.workItem]) {
        assertEquals(body.includes(text), scope === "full");
      }
    }
    sinkDeps.fetch = () => Promise.reject(Error("private-marker"));
    assertEquals((await dispatchTelemetry({ run, endpointUrl: url })).error, "transport-error");
  } finally {
    sinkDeps.fetch = orig;
  }
});
import { databasePath } from "./telemetry.ts";
import {
  getRolloutDetail,
  listRollouts,
  openTelemetryDb,
  reconcileAttempt,
} from "./_lib/sqlite_store.ts";
Deno.test("relative SQLite belongs to the controller and lifetime metrics include every run", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const file = databasePath({ repoDir: dir, globalArgs: { sqlitePath: "db" } });
    assertEquals(file, dir + "/db");
    assertEquals(
      databasePath({ repoDir: dir, globalArgs: {} }),
      dir + "/.swamp/sdlc-telemetry.sqlite",
    );
    for (const sqlitePath of ["", ":memory:", file]) {
      assertEquals(databasePath({ globalArgs: { sqlitePath } }), sqlitePath);
    }
    const run = saveRunToSqlite(file, SAMPLE_RUN);
    const db = openTelemetryDb(file);
    try {
      db.exec(
        "INSERT INTO rollouts(name,manifest_json,created_at,updated_at) VALUES('test','{}','','')",
      );
      assertEquals(
        db.prepare("SELECT max_active_leads FROM rollouts WHERE name='test'").get()
          ?.max_active_leads,
        4,
      );
      for (const state of ["blocked", "queued", "merged", "failed", "running"]) {
        db.prepare(
          "INSERT INTO rollout_nodes(rollout_name,node_id,title,node_type,status,workflow_run_id,work_item,updated_at) VALUES('test',?,'test','ticket',?,?,?,'')",
        ).run(state, state, run.runId, run.path.workItem);
      }
      const sync = () =>
        reconcileAttempt(db, run.runId, run.path.workItem, "cancelled", "pr-ready");
      assertEquals(sync(), 0);
      db.exec("UPDATE rollout_nodes SET workflow_run_id='other' WHERE status!='running'");
      assertEquals(sync(), 1);
      db.exec(
        "UPDATE rollout_nodes SET workflow_run_id=NULL,status='running' WHERE node_id='running';INSERT INTO rollout_attempts VALUES ('test','running','next')",
      );
      assertEquals(sync(), 0);
      assertEquals(
        reconcileAttempt(db, "new", run.path.workItem, "cancelled", undefined, "next"),
        1,
      );
      assertEquals(
        db.prepare("SELECT workflow_run_id FROM rollout_nodes WHERE node_id='running'").get()
          ?.workflow_run_id,
        "new",
      );
      assertEquals(sync(), 0);
      assertEquals(
        db.prepare("SELECT status FROM rollout_nodes WHERE node_id='running'").get()?.status,
        "failed",
      );
      assertEquals(
        db.prepare(
          "SELECT count(*) n FROM rollout_nodes WHERE workflow_run_id='other' AND status=node_id",
        ).get()?.n,
        4,
      );
    } finally {
      db.close();
    }
    for (let i = 0; i < 100; i++) saveRunToSqlite(file, { ...SAMPLE_RUN, runId: "test-" + i });
    const summary = queryDashboardSummary(file);
    assertEquals(summary.totals.runCount, 101);
    assertEquals(summary.runs.length, 100);
    assertEquals(
      summary.totals.totalKnownCostUsd,
      Number((101 * run.totals.knownCostUsd).toFixed(6)),
    );
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("review success requires an affirmative verdict and replay retains check counts", () => {
  const path = Deno.makeTempFileSync();
  try {
    for (
      const [verdict, round, scoreGiven] of [
        ["fail", 1, 9],
        ["info", 1, 9],
        ["approve", 1, 8],
        ["pass", 1, 10],
        [undefined, 1, 9],
        ["approve", 2, 9],
        ["approve", undefined, 9],
        ["approve", 1, undefined],
      ] as const
    ) {
      saveRunToSqlite(path, {
        ...SAMPLE_RUN,
        runId: verdict === "pass" ? "pass" : JSON.stringify([verdict, round, scoreGiven]),
        stages: [{
          ...SAMPLE_RUN.stages[0],
          stage: "verify",
          checksRun: 10,
          round,
          agentCalls: [{
            ...SAMPLE_RUN.stages[0].agentCalls[0],
            role: "outcome-verifier",
            verdict,
            scoreGiven,
            findingsRaised: undefined,
          }],
        }],
      });
    }
    assertEquals(queryDashboardSummary(path).evals.firstPassApproval.approvedRuns, 2);
    assertEquals((getRunReplay(path, "pass")!.stages[0] as Record<string, unknown>).checks_run, 10);
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("a parallel review and a machine check share a round without sharing calls", () => {
  const path = Deno.makeTempFileSync();
  try {
    const example = SAMPLE_RUN.stages[0];
    const stages = [0, 1, 2].map((n) => ({
      ...example,
      stage: "verify" as const,
      round: 1,
      agentCalls: n === 2 ? [] : [{ ...example.agentCalls[0], callId: "call-" + n }],
    }));
    saveRunToSqlite(path, { ...SAMPLE_RUN, runId: "parallel", stages });
    const replay = getRunReplay(path, "parallel")!;
    assertEquals(
      replay.stages.map((s) =>
        replay.agentCalls.filter((c) => Reflect.get(c, "stage_instance") === Reflect.get(s, "id"))
          .length
      ),
      [1, 1, 0],
    );
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("a failed or unknown review cannot make a repair polish-only", () => {
  const path = Deno.makeTempFileSync();
  try {
    const sample = SAMPLE_RUN.stages[0], call = sample.agentCalls[0];
    for (const verdict of ["fail", undefined, "approve"] as const) {
      saveRunToSqlite(path, {
        ...SAMPLE_RUN,
        runId: String(verdict),
        stages: [
          {
            ...sample,
            stage: "verify",
            round: verdict === "approve" ? 1 : undefined,
            agentCalls: [{
              ...call,
              role: "outcome-verifier",
              verdict,
              scoreGiven: verdict === "approve" ? 9 : undefined,
              findingsRaised: undefined,
            }],
          },
          {
            ...sample,
            stage: "build",
            agentCalls: [{
              ...call,
              startedAt: "2026-12-11T17:03:00Z",
              finishedAt: "2026-12-11T17:04:00Z",
              role: "implementer:repair-1",
              costUsd: 2,
            }],
          },
        ],
      });
    }
    const ev = queryDashboardSummary(path).evals;
    assertEquals([
      ev.highValueRepairs.runs,
      ev.polishOnlyRepairs.runs,
      ev.polishOnlyRepairs.costUsd,
    ], [1, 1, 2]);
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("mechanical, pre-review and incompletely reviewed repairs are never cosmetic", () => {
  const path = Deno.makeTempFileSync();
  try {
    const sample = SAMPLE_RUN.stages[0], call = sample.agentCalls[0];
    const approved = {
      ...call,
      role: "outcome-verifier",
      scoreGiven: 9,
      verdict: "approve" as const,
      findingsRaised: undefined,
    };
    for (const id of ["mechanical", "early", "failed-check", "incomplete", "missing-review"]) {
      saveRunToSqlite(path, {
        ...SAMPLE_RUN,
        runId: id,
        deliveryState: id === "missing-review" ? "review-incomplete" : undefined,
        stages: [
          {
            ...sample,
            stage: "verify",
            round: 1,
            checksPassed: id !== "failed-check",
            agentCalls: [approved],
          },
          {
            ...sample,
            stage: "build",
            round: 2,
            agentCalls: [{
              ...call,
              role: id === "mechanical" ? "implementer:repair-mechanical" : "implementer:repair-1",
              costUsd: 2,
              startedAt: id === "early" ? call.startedAt : "2026-12-11T17:03:00Z",
              finishedAt: "2026-12-11T17:04:00Z",
            }],
          },
          {
            ...sample,
            stage: "council",
            round: 2,
            agentCalls: [
              id === "incomplete"
                ? { ...approved, scoreGiven: undefined, verdict: undefined }
                : approved,
            ],
          },
        ],
      });
    }
    const ev = queryDashboardSummary(path).evals;
    assertEquals([ev.highValueRepairs.runs, ev.polishOnlyRepairs.runs], [2, 0]);
  } finally {
    Deno.removeSync(path);
  }
});

import {
  adoptionStudy,
  confirmedHead,
  preservePartialEvidence,
  recordedMerges,
  saveStudy,
} from "./_lib/reconcile.ts";
import { openTelemetryDb as openPartial } from "./_lib/sqlite_store.ts";
Deno.test("a partial sync retains cost and permanently records a disproved PR head", () => {
  const path = Deno.makeTempFileSync();
  try {
    const id = "partial", head = "a".repeat(40);
    const outcome = {
      repository: "example/app",
      prNumber: 42,
      prReady: true,
      verifiedSha: head,
      prHeadSha: head,
    };
    const gates = { commitSha: head, failedGates: [], passed: true };
    const merge = {
      ticket: "abc",
      pr: 42,
      sha: "c".repeat(40),
      head: "b".repeat(40),
      at: "2026-01-01T00:00:00Z",
    };
    saveRunToSqlite(path, { ...SAMPLE_RUN, runId: id, deliveryState: "pr-ready" });
    const db = openPartial(path);
    try {
      saveStudy(db, id, { deliveryVersion: "verified-pr-v2" }, outcome, true);
      const before = adoptionStudy(db);
      assertEquals(before.verified, 1);
      preservePartialEvidence(db, id, gates, merge, merge, "verified");
      const after = adoptionStudy(db);
      assertEquals([after.verified, after.cost, after.calls], [0, before.cost, before.calls]);
      assertEquals(db.prepare("SELECT delivery_state FROM runs").get()?.delivery_state, "verified");
      assertEquals(confirmedHead(outcome, gates, recordedMerges(db).get(id)), false);
    } finally {
      db.close();
    }
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("archived plans retain history without taking live updates, locks or decisions", () => {
  const dir = Deno.makeTempDirSync();
  try {
    const file = dir + "/archive.sqlite";
    const db = openTelemetryDb(file);
    try {
      db.exec(`
        INSERT INTO rollouts(name,manifest_json,created_at,updated_at) VALUES ('previous','{}','',''),('current','{}','','');
        INSERT INTO rollout_nodes(rollout_name,node_id,title,node_type,status,workflow_run_id,work_item,updated_at,cost_usd,locks_json)
          SELECT name,'one','example','ticket','awaiting-design','attempt','ex-1','',3,'["api"]' FROM rollouts;
        INSERT INTO rollout_archives(rollout_name,archived_at,note) VALUES('previous','2026-01-01','Private reason');`);
      assertEquals(listRollouts(file).map((r) => r.name), ["current"]);
      const [old] = listRollouts(file, true);
      assertEquals(old.name, "previous");
      assertEquals(old.activeLeads, 0);
      assertEquals(old.waitingDecisions, 0);
      assertEquals(old.totalSpentUsd, 3);
      assertEquals(reconcileAttempt(db, "attempt", "ex-1", "failed"), 1);
      const detail = getRolloutDetail(file, "previous")!;
      assertEquals(detail.archivedAt, "2026-01-01");
      assertEquals(detail.heldLocks, {});
      assertEquals(detail.activeLeads, 0);
      assertEquals(detail.nodes[0].status, "awaiting-design");
      assertEquals(getRolloutDetail(file, "current")?.nodes[0].status, "failed");
      db.exec("UPDATE rollout_archives SET restored_at='2026-01-02'");
      assertEquals(listRollouts(file).length, 2);
      assertEquals(listRollouts(file, true), []);
    } finally {
      db.close();
    }
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
