import { assertEquals } from "@std/assert";
import { openTelemetryDb, saveRunToSqlite } from "./_lib/sqlite_store.ts";
import { decisionHistory, decisions, deliveryModes, saveDecisions } from "./_lib/modes.ts";
const start = "2026-01-01T00:00:00Z", end = "2026-01-01T00:02:00Z";
const content = {
  mode: "full-delivery",
  runId: crypto.randomUUID(),
  digest: "b".repeat(64),
  authority: "factory",
  needsApproval: false,
  decisions: [{}, {}],
};
const row = {
  model: "controller",
  name: "note",
  version: 1,
  run: "run",
  createdAt: start,
  content,
};
Deno.test("only bound responses count as owner intervention, including explicit overturns", () => {
  assertEquals(decisions(row, { ...row, run: "different" })?.automatic, 0);
  const plan = { ...row, content: { ...content, authority: "owner", needsApproval: true } };
  const response = { ...row, createdAt: end, content: { ...content, decision: "revise" } };
  assertEquals(decisions(plan, undefined, response), {
    mode: "full-delivery",
    automatic: 0,
    escalated: 1,
    overturned: 1,
    requested: true,
    wait: 120000,
  });
  assertEquals(
    decisions(plan, undefined, {
      ...response,
      content: { ...response.content, digest: "c".repeat(64) },
    })?.overturned,
    null,
  );
});
Deno.test("delivery metrics separate modes and retain unknowns on legacy runs", () => {
  const path = Deno.makeTempFileSync();
  try {
    for (const lane of ["design-only", "full-delivery", "direct", "delegated"] as const) {
      saveRunToSqlite(path, {
        runId: lane,
        path: { project: "project", workItem: "ticket", lane, driver: "opus" },
        status: "done",
        startedAt: start,
        finishedAt: end,
        deliveryState: "pr-ready",
        stages: [{ stage: "design", startedAt: start, finishedAt: end, agentCalls: [] }],
      });
    }
    const db = openTelemetryDb(path);
    try {
      for (let n = 0; n < 2; n++) saveDecisions(db, "full-delivery", decisions(row, row));
      const modes = deliveryModes(db);
      assertEquals(modes.length, 2);
      const full = modes.find((r) => r.route === "full-delivery")!;
      assertEquals(full.autonomous, 1);
      assertEquals(full.automatic, 2);
      assertEquals(full.overturned, null);
      const legacy = modes.find((r) => r.route === "delegated")!;
      assertEquals(legacy.runs, 2);
      assertEquals(legacy.automatic, null);
    } finally {
      db.close();
    }
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("dashboard Sync requires one final verdict and never infers consent from an exit code", async () => {
  const { reviewVerdict } = await import("../../dashboard/factories.ts");
  assertEquals(reviewVerdict('{"verdict":"fail","verdict":"approve"}'), undefined);
  for (
    const raw of [
      "",
      "No decision",
      "Verdict: approve\nVerdict: revise",
      "Verdict: approve\ncontinued",
      "> Verdict: approve",
    ]
  ) assertEquals(reviewVerdict(raw), undefined);
  assertEquals(reviewVerdict("Verdict: fail"), "revise");
  assertEquals(reviewVerdict("**Verdict:** approve (Score: 9/10)"), "approve");
  assertEquals(reviewVerdict("Verdict: approve", "fail"), "revise");
  assertEquals(reviewVerdict('{"verdict":"pass"}'), "approve");
});

Deno.test("a revised plan retains both waits and its earlier overturn without duplicating responses", () => {
  const first = {
    ...row,
    content: { ...content, authority: "owner", mode: "guided", needsApproval: true },
  };
  const second = {
    ...first,
    createdAt: end,
    content: { ...first.content, digest: "a".repeat(64) },
  };
  const revise = { ...first, createdAt: end, content: { ...first.content, decision: "revise" } };
  const accept = {
    ...second,
    createdAt: "2026-01-01T00:03:00Z",
    content: { ...second.content, decision: "approve" },
  };
  const result = decisionHistory([first, second], accept, [revise, revise, accept]);
  assertEquals(result?.overturned, 1);
  assertEquals(result?.wait, 180000);
});
