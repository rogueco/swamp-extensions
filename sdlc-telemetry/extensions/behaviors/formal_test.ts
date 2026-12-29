import { assertEquals } from "@std/assert";
import { fromAgent, fromGates, requiredForRun } from "./_lib/formal.ts";
import { getRunReplay, queryDashboardSummary, saveRunToSqlite } from "./_lib/sqlite_store.ts";

const at = "2026-12-16T12:00:00Z";
const bug = {
  kind: "bug",
  id: "lost-update",
  model: "Counter",
  component: "Shared counter",
  invariant: "NoLostUpdate",
  summary: "Two writers read the same value and one increment was lost",
  evidence: "README.md#counter",
  round: 1,
};
const marker = (event: unknown) => "TLC_FINDING " + JSON.stringify(event);

Deno.test("only structured, attributed findings count, even for interleaved retries", () => {
  const db = Deno.makeTempFileSync();
  try {
    const input = {
      runId: "one",
      path: { project: "alpha", issueKey: "I-1", workItem: "shell", driver: "test" },
      status: "done" as const,
      startedAt: at,
      stages: [{ stage: "build" as const, startedAt: at, finishedAt: at }],
    };
    const rows = fromAgent(
      [
        "No violation found",
        "12/12 mutations caught",
        "TLC_FINDING nope",
        marker({ ...bug, evidence: "" }),
        marker(bug),
        marker({ ...bug, kind: "incomplete", id: "timeout" }),
      ].join("\n"),
      "Repair",
      "agent1",
      at,
    );
    assertEquals(rows.length, 2);
    saveRunToSqlite(db, input, rows);
    saveRunToSqlite(db, input, rows);
    saveRunToSqlite(db, input);
    const more = fromAgent(
      marker({ ...bug, fix: "abc1234", round: 2 }),
      "Verification",
      "agent2",
      "2026-12-16T13:00:00Z",
    );
    saveRunToSqlite(
      db,
      { ...input, runId: "two", path: { ...input.path, workItem: "retry" } },
      more,
    );
    let report = queryDashboardSummary(db).formal;
    assertEquals([report.bugs, report.fixed, report.incomplete], [1, 1, 1]);
    assertEquals(report.byStage.Repair, 1);
    assertEquals(report.byStage.Verification, 0);
    assertEquals(getRunReplay(db, "one")?.formal.bugs, 1);
    saveRunToSqlite(
      db,
      { ...input, runId: "three", path: { ...input.path, project: "beta" } },
      more,
    );
    report = queryDashboardSummary(db).formal;
    assertEquals(report.bugs, 2);
    assertEquals(report.byStage.Verification, 1);
  } finally {
    Deno.removeSync(db);
  }
});

Deno.test("mutation failures, legacy gates, timeouts and stale SHAs never become real bugs", () => {
  const commitSha = "1112223";
  const base = { kind: "tla", commitSha, id: "spec", exitCode: 0 };
  const mutation = { id: "stale", invariant: "Fresh", observed: "Fresh", exitCode: 12 };
  const gates = fromGates({
    commitSha,
    receipts: [
      {
        ...base,
        criticalInvariants: ["Fresh"],
        mutations: [mutation, { ...mutation, id: "wrong", observed: "Other" }, {
          ...mutation,
          id: "timeout",
          exitCode: 124,
        }],
      },
      { ...base, id: "legacy-mutations" },
      { ...base, id: "timeout", exitCode: 124 },
      { ...base, id: "stale", commitSha: "1112224" },
      { ...base, id: "unconfirmed", exitCode: 12 },
    ],
  }, at);
  assertEquals(
    gates.map((r) =>
      r.event.kind === "gate" && [r.event.result, r.event.attempted, r.event.caught]
    ),
    [
      ["failed", 3, 1],
      ["passed", 0, 0],
      ["incomplete", 0, 0],
      ["failed", 0, 0],
    ],
  );
});

Deno.test("prefer run-bound decisions over complexity, other retries or guessed requirements", () => {
  const envelope = { tags: { workflowRunId: "A" }, content: { requireTla: true } };
  assertEquals(requiredForRun({}, envelope, null, "B"), false);
  assertEquals(requiredForRun({ orderingRisk: true }, null, null, "B"), true);
  assertEquals(requiredForRun({}, envelope, null, "A"), true);
  assertEquals(requiredForRun({}, null, envelope, "A"), true);
});
