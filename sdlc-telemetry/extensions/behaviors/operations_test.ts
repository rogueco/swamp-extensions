import { assertEquals } from "@std/assert";
import { assess, report, saveBudget, silenceMs, watchdog } from "./_lib/operations.ts";
import { fromGates } from "./_lib/formal.ts";
import { openTelemetryDb, saveRunToSqlite } from "./_lib/sqlite_store.ts";

const min = 60_000;
Deno.test("quiet activity, terminal status and simultaneous gaps are distinct", () => {
  assertEquals(assess(0, [], 5 * min, true).state, "quiet");
  assertEquals(assess(0, [], 10 * min, true).state, "silent");
  assertEquals(assess(0, [], 90 * min, false).gaps, []);
  assertEquals(assess(0, [{ time: min, state: "completed" }], 90 * min, true).gaps, []);
  assertEquals(assess(0, [{ time: min, state: "failed" }], 90 * min, true).state, "failed");
  assertEquals(
    assess(
      0,
      [{ time: 4 * min, state: "activity" }, { time: 8 * min, state: "activity" }],
      11 * min,
      true,
    ).state,
    "active",
  );
  assertEquals(
    silenceMs([{ run: "a", gaps: [[1, 7], [5, 12]] }, { run: "a", gaps: [[2, 10]] }, {
      run: "b",
      gaps: [[1, 4]],
    }]),
    14,
  );
});

Deno.test("scoped background watch reports stalls, resumes, records explicit failure and ignores waits", () => {
  const tmp = Deno.realPathSync(Deno.makeTempDirSync());
  const db = openTelemetryDb(":memory:");
  try {
    const run = crypto.randomUUID(), session = crypto.randomUUID();
    const dir = tmp + "/.swamp/workflow-runs/4a7c9e21-8b3d-4f6a-9c12-7e5f8a2d1b90";
    const cwd = tmp + "/trees/ticket";
    const opts = { repo: tmp, root: tmp + "/trees", projects: tmp + "/sessions" };
    const project = opts.projects + "/" + cwd.replace(/[^a-zA-Z0-9]/g, "-");
    const child = project + "/" + session + "/subagents";
    for (const folder of [dir, cwd, child]) Deno.mkdirSync(folder, { recursive: true });
    const status = (value: string) =>
      Deno.writeTextFileSync(
        dir + "/.runs-index.json",
        JSON.stringify({
          id: run,
          entry: {
            status: value,
            workflowName: "factory-deliver",
            inputs: { workItem: "ticket", worktreeRoot: opts.root },
          },
        }) + "\n",
        { append: true },
      );
    status("running");
    const time = (n: number) => new Date(n * min).toISOString();
    Deno.writeTextFileSync(
      dir + "/workflow-run-" + run + ".yaml",
      '  - stepName: converge-implement\n    status: running\n    startedAt: "' + time(0) + '"\n',
    );
    const parent = project + "/" + session + ".jsonl";
    const helper = "a123456";
    const parentEvent = (status: string, n: number) =>
      Deno.writeTextFileSync(
        parent,
        JSON.stringify({
          timestamp: time(n),
          cwd,
          toolUseResult: { status, agentId: helper, content: "sensitive" },
        }) + "\n",
        { append: true },
      );
    parentEvent("async_launched", 1);
    const scan = watchdog();
    assertEquals(scan(db, opts, 12 * min).live[0].state, "silent");
    Deno.writeTextFileSync(
      child + "/agent-" + helper + ".jsonl",
      JSON.stringify({
        timestamp: time(13),
        type: "user",
        message: { content: [{ is_error: true }] },
      }),
    );
    assertEquals(scan(db, opts, 14 * min).live[0].state, "active");
    parentEvent("failed", 15);
    const live = scan(db, opts, 16 * min);
    assertEquals(live.live[0].state, "failed");
    assertEquals(report(db, live).silenceMs, 12 * min);
    assertEquals(JSON.stringify(report(db, live)).includes("sensitive"), false);
    assertEquals(JSON.stringify(report(db, live)).includes(session), false);
    assertEquals(
      JSON.stringify(db.prepare("SELECT * FROM helper_watch").all()).includes(session),
      false,
    );
    assertEquals(scan(db, { ...opts, root: opts.projects }, 16 * min).live.length, 0);
    status("waiting");
    const wait = scan(db, opts, 50 * min);
    assertEquals(wait.live.length, 0);
    assertEquals(report(db, wait).failures, 1);
    assertEquals(report(db, wait).silenceMs, 12 * min);
    const id = crypto.randomUUID(), revision = "123456789abcdef0";
    const name = "factory-deliver-r" + revision;
    Deno.mkdirSync(tmp + "/factory/revisions", { recursive: true });
    Deno.writeTextFileSync(
      tmp + "/factory/revisions/" + revision + ".json",
      JSON.stringify({ workflow: name, id }),
    );
    status("running");
    Deno.writeTextFileSync(
      dir + "/.runs-index.json",
      Deno.readTextFileSync(dir + "/.runs-index.json").replaceAll("factory-deliver", name),
    );
    Deno.renameSync(dir, tmp + "/.swamp/workflow-runs/" + id);
    assertEquals(watchdog()(db, opts, 16 * min).live[0].state, "failed");
  } finally {
    db.close();
    Deno.removeSync(tmp, { recursive: true });
  }
});

Deno.test("budget receipts survive resync, timeouts remain incomplete and never count as catches", () => {
  const file = Deno.makeTempFileSync();
  const at = new Date().toISOString();
  const input = {
    runId: "r",
    path: { project: "demo", workItem: "ticket", driver: "test" },
    status: "done" as const,
    startedAt: at,
    stages: [{ stage: "build" as const, startedAt: at, finishedAt: at }],
  };
  const db = openTelemetryDb(file);
  try {
    const watch = watchdog()(db);
    assertEquals(report(db, watch).budgets, []);
    const formalBudget = {
      limitMs: 9000,
      usedMs: 9001,
      exhausted: true,
      running: false as const,
      attempts: 2,
      timeouts: 1,
    };
    saveBudget(db, "r", { formalBudget });
    saveBudget(db, "other", { formalBudget });
    saveRunToSqlite(file, input);
    saveRunToSqlite(file, input);
    assertEquals(report(db, watch).budgets, [{ ticket: "ticket", run: "r", ...formalBudget }]);
    const commitSha = "a".repeat(40);
    const [{ event }] = fromGates({
      commitSha,
      receipts: [{
        id: "gate",
        kind: "tla",
        exitCode: 0,
        criticalInvariants: ["A"],
        commitSha,
        mutations: [{ id: "m", observed: "A", invariant: "A", exitCode: 124 }],
      }],
    }, at);
    assertEquals(event.kind === "gate" && event.result, "incomplete");
    assertEquals(event.kind === "gate" && event.caught, 0);
  } finally {
    db.close();
    Deno.removeSync(file);
  }
});

import {
  confirmedHead,
  deliveries,
  finalChecks,
  followUp,
  parseMerges,
  ReceiptIndex,
  saveDelivery,
} from "./_lib/reconcile.ts";

Deno.test("versioned receipts stay on the right retry and unlinked evidence is not attributed", () => {
  const base = {
    model: "impl",
    name: "gemini-ticket-review",
    createdAt: "2026-12-17T11:00:00Z",
    content: { state: "implemented" },
  };
  const index = new ReceiptIndex([
    { ...base, run: "one", version: 1 },
    { ...base, run: "two", version: 2 },
    { ...base, run: "one", version: 3, content: { state: "verified" } },
    { ...base, name: "run-late", version: 1 },
    { ...base, name: "gemini-ticket-docs-review", version: 1 },
  ]);
  const ids = new Set<string>();
  assertEquals(finalChecks(index.latest("impl", base.name, "one")), undefined);
  assertEquals(
    finalChecks({
      ...base,
      version: 1,
      content: { totalTestsRun: 42, passed: true, failedGates: [], commitSha: "a".repeat(40) },
    })?.checksRun,
    42,
  );
  assertEquals(index.calls("impl", "two", 0, "gemini-ticket-", ids).length, 1);
  assertEquals(index.calls("impl", "one", 0, "gemini-ticket-", ids).length, 2);
  assertEquals(index.latest("impl", base.name, "one")?.content, { state: "verified" });
  assertEquals(index.latest("impl", base.name, "missing"), undefined);
  assertEquals(index.calls("impl", "two", 0, "run-", ids).length, 0);
  assertEquals(index.calls("impl", "one", 0, "run-", ids).length, 0);
});

Deno.test("a later local merge cannot turn a failed gate into a pass", () => {
  const file = Deno.makeTempFileSync(), at = "2026-12-17T11:00:00Z";
  const db = openTelemetryDb(file);
  try {
    const sha = "a".repeat(40);
    const [merge] = parseMerges(
      sha + "\t1797500000\tMerge pull request #21 from Org/factory/demo-102",
    );
    assertEquals(merge.ticket, "demo-102");
    assertEquals(
      parseMerges(sha + "\t1797500000\tMerge pull request #22 from Org/fix/demo-102"),
      [],
    );
    const input = {
      runId: "run1",
      path: { project: "demo", workItem: "demo-102", driver: "test" },
      status: "done" as const,
      deliveryState: "implemented" as const,
      startedAt: at,
      finishedAt: at,
      stages: [{ stage: "build" as const, startedAt: at, finishedAt: at }],
    };
    saveRunToSqlite(file, input);
    saveDelivery(db, "run1", {
      commitSha: "b".repeat(40),
      passed: false,
      failedGates: [{ id: "suite", reason: "TestLost" }],
    });
    saveDelivery(db, "run1", undefined, merge);
    saveRunToSqlite(file, input);
    const rows = deliveries(db);
    assertEquals(rows.length, 1);
    assertEquals(rows[0].merged?.pr, 21);
    assertEquals(rows[0].passed, 0);
    assertEquals(rows[0].state, "implemented");
  } finally {
    db.close();
    Deno.removeSync(file);
  }
});

Deno.test("PR evidence compares the second parent, never the merge commit or branch alone", () => {
  const sha = "a".repeat(40), merge = "b".repeat(40);
  const [m] = parseMerges(
    merge + "\t1797500000\t" + merge + " " + sha +
      "\tMerge pull request #42 from Org/factory/demo-103",
  );
  assertEquals(m.head, sha);
  const record = { verifiedSha: sha, prHeadSha: sha, prNumber: 42, prReady: true };
  const gate = { passed: true, commitSha: sha, failedGates: [] };
  assertEquals(confirmedHead(record, gate, m), true);
  assertEquals(confirmedHead(record, { ...gate, passed: false }, m), false);
  assertEquals(confirmedHead(record, gate, { ...m, head: merge }), false);
  assertEquals(confirmedHead({ prReady: true }, gate), false);
  assertEquals(confirmedHead(record, gate, { ...m, pr: 43 }), false);
});
Deno.test("follow-up uses calls and known costs of the same last ten finished delivery runs", () => {
  const db = openTelemetryDb(":memory:");
  try {
    assertEquals(followUp(db).costPct, null);
    db.exec(
      "CREATE TEMP TABLE runs (run_id TEXT,work_item TEXT,status TEXT,delivery_state TEXT,finished_at INTEGER); CREATE TEMP TABLE agent_calls (id INTEGER PRIMARY KEY,run_id TEXT,phase TEXT,cost_usd REAL)",
    );
    for (let i = 0; i < 12; i++) {
      db.prepare("INSERT INTO runs VALUES(?,?,'done','verified',?)").run(String(i), "x" + i, i);
    }
    db.exec(
      "INSERT INTO runs VALUES('12','open','running','verified',12);INSERT INTO agent_calls VALUES(1,'1','post-workflow',100),(2,'2','automated',3),(3,'3','post-workflow',1),(4,'3','post-workflow',NULL),(5,'12','post-workflow',200)",
    );
    const r = followUp(db);
    assertEquals([
      r.runs,
      r.affected,
      r.calls,
      r.post,
      r.callsPct,
      r.costPct,
      r.unpriced,
      r.postUnpriced,
    ], [10, 1, 3, 2, 66.7, 25, 1, 1]);
  } finally {
    db.close();
  }
});

import { adoptionStudy, saveStudy } from "./_lib/reconcile.ts";
Deno.test("adoption window excludes older versions, counts failed effort and deduplicates PRs", () => {
  const db = openTelemetryDb(":memory:");
  try {
    db.exec(
      "CREATE TEMP TABLE runs(run_id TEXT,work_item TEXT,status TEXT,delivery_state TEXT,finished_at INTEGER,lane TEXT DEFAULT 'guided'); CREATE TEMP TABLE agent_calls(id INTEGER PRIMARY KEY,run_id TEXT,phase TEXT,cost_usd REAL)",
    );
    assertEquals(adoptionStudy(db).knownCostPerPR, null);
    for (let i = 0; i < 12; i++) {
      const id = String(i);
      db.prepare("INSERT INTO runs VALUES(?,?,'done',?,?,'guided')").run(
        id,
        id,
        i < 3 ? "pr-ready" : "implemented",
        i,
      );
      saveStudy(db, id, { deliveryVersion: i ? "verified-pr-v2" : "legacy" }, {
        repository: "x/y",
        prNumber: 22,
      }, i < 3);
      db.prepare("INSERT INTO agent_calls VALUES(?,?,?,?)").run(
        i,
        id,
        i === 3 ? "post-workflow" : "automated",
        i === 4 ? null : i,
      );
    }
    const result = adoptionStudy(db);
    assertEquals([
      result.runs,
      result.verified,
      result.knownCostPerPR,
      result.post,
      result.unpriced,
    ], [10, 1, 51, 1, 1]);
  } finally {
    db.close();
  }
});

Deno.test("the adoption study counts tagged terminal work before any outcome was saved", () => {
  const db = openTelemetryDb(":memory:");
  try {
    db.exec(
      "CREATE TEMP TABLE runs(run_id TEXT,work_item TEXT,status TEXT,delivery_state TEXT,finished_at INTEGER,lane TEXT DEFAULT 'guided'); CREATE TEMP TABLE agent_calls(id INTEGER PRIMARY KEY,run_id TEXT,phase TEXT,cost_usd REAL)",
    );
    const add = (status: string, cost: number, ready = false) => {
      db.prepare(
        "INSERT INTO runs(run_id,work_item,status,delivery_state,finished_at) VALUES(?,?,?,?,?)",
      ).run(
        status,
        status,
        status,
        ready ? "pr-ready" : null,
        cost,
      );
      db.prepare("INSERT INTO agent_calls(run_id,phase,cost_usd) VALUES(?,'automated',?)").run(
        status,
        cost,
      );
      saveStudy(
        db,
        status,
        { deliveryVersion: "verified-pr-v2" },
        ready ? { repository: "x/y", prNumber: 1 } : undefined,
        ready,
      );
    };
    db.exec(
      "INSERT INTO runs VALUES('design','design','done',NULL,1,'design-only'); INSERT INTO agent_calls(run_id,phase,cost_usd) VALUES('design','automated',90)",
    );
    saveStudy(db, "design", { deliveryVersion: "verified-pr-v2" }, undefined, false);
    add("done", 10, true);
    add("failed", 90);
    const result = adoptionStudy(db);
    assertEquals([result.runs, result.verified, result.knownCostPerPR], [2, 1, 100]);
    add("cancelled", 5);
    add("running", 150);
    assertEquals(adoptionStudy(db).knownCostPerPR, 105);
    assertEquals(followUp(db).runs, 1);
  } finally {
    db.close();
  }
});

Deno.test("outcome reconciliation follows the latest matching worker or controller receipt", () => {
  const base = {
    name: "outcome-state-ticket",
    model: "kit",
    run: "run",
    version: 1,
    content: { state: "verified" },
    createdAt: "2026-01-01T00:00:00Z",
  };
  const worker = {
    ...base,
    model: "kit-ticket",
    content: { state: "changes-required" },
    createdAt: "2026-01-01T00:00:01Z",
  };
  const records = new ReceiptIndex([base, worker, {
    ...base,
    run: "other",
    createdAt: "2026-01-01T00:00:02Z",
  }]);
  assertEquals(records.outcome("kit", "ticket", "run")?.content, worker.content);
  assertEquals(records.outcome("kit", "ticket", "other")?.content, base.content);
});

import { mergeForReceipt } from "./_lib/reconcile.ts";
Deno.test("failed retries do not consume the merge of a prior PR", () => {
  const merge = {
    ticket: "abc",
    pr: 42,
    sha: "a".repeat(40),
    head: "b".repeat(40),
    at: "2026-01-01T00:00:00Z",
  };
  assertEquals(mergeForReceipt([merge], "abc", 1, { state: "changes-required" }), undefined);
  assertEquals(mergeForReceipt([merge], "abc", 1, { prNumber: 41 }), undefined);
  assertEquals(mergeForReceipt([merge], "abc", 0, { prNumber: 42 }), merge);
});

import {
  confirmedHead as isConfirmed,
  implementationRole,
  recordedMerges,
} from "./_lib/reconcile.ts";
Deno.test("sync retains contradictory merge evidence for retries when the checkout is offline", () => {
  const db = openTelemetryDb(":memory:");
  try {
    const receipt = { passed: true, failedGates: [], commitSha: "a".repeat(40) };
    const evidence = {
      verifiedSha: receipt.commitSha,
      prHeadSha: receipt.commitSha,
      prReady: true,
      prNumber: 42,
    };
    const merge = {
      ticket: "abc",
      pr: 42,
      sha: "c".repeat(40),
      head: "b".repeat(40),
      at: "2026-01-01T00:00:00Z",
    };
    saveDelivery(db, "displayed", receipt, merge);
    saveDelivery(db, "other", receipt, undefined, merge);
    for (const run of ["displayed", "other"]) {
      saveDelivery(db, run, receipt);
      assertEquals(isConfirmed(evidence, receipt, recordedMerges(db).get(run)), false);
    }
    assertEquals(
      implementationRole(1, "automated", "repair-final"),
      "implementer:repair-mechanical",
    );
    assertEquals(
      implementationRole(1, "automated", "repair-mechanical"),
      "implementer:repair-mechanical",
    );
  } finally {
    db.close();
  }
});
