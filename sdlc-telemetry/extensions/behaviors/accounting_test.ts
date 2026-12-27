import { replayEstimates } from "../../dashboard/accounting.ts";
import { assertEquals } from "@std/assert";
import { costIndex, type Row, supervisorReader } from "./_lib/accounting.ts";
import { Catalogue } from "./_lib/price_reader.ts";
const at = "2026-12-01T00:00:00.000Z";
const run = { run_id: crypto.randomUUID(), started_at: at, work_item: "ab-1" };
const other = { ...run, run_id: crypto.randomUUID() };
const catalogue = Catalogue.parse({
  schemaVersion: 1,
  unit: "USD per million tokens",
  revision: crypto.randomUUID(),
  firstSync: at,
  lastSync: at,
  entries: {
    "anthropic/claude-test": {
      provider: "anthropic",
      model: "claude-test",
      confirmedAt: at,
      listed: true,
      versions: [{
        source: "genai-prices",
        rates: { input: 5, output: 10, cacheRead: 1, cacheWrite: 6, cacheWrite1h: 8 },
        observedAt: at,
      }],
    },
  },
});
Deno.test("ticket and rollout count each attempt once, preserve zero, and do not move estimates into spend", () => {
  const r: Row = {
    ...run,
    call_id: "review",
    provider: "anthropic",
    role: "review",
    model: "claude-test",
    phase: "automated",
    input_tokens: 1000000,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    num_turns: 1,
    attempt: 1,
    cost_usd: null,
  };
  const repeated = [{ ...r, id: 1 }, { ...r, id: 2, input_tokens: 2000000 }];
  const projection = costIndex([run], repeated, catalogue);
  assertEquals([...replayEstimates(projection.byRun.get(run.run_id)!).entries()], [[1, 5], [
    2,
    10,
  ]]);
  assertEquals(projection.runCosts.get(run.run_id)?.workflowUsd, 15);
  const rows = [r, { ...r, ...other, cost_usd: 0 }, { ...r, call_id: "lead", cost_usd: 3 }, {
    ...r,
    call_id: "incomplete",
    output_tokens: null,
  }, {
    ...r,
    call_id: "supervisor",
    role: "supervisor",
    input_tokens: 0,
    cache_write_tokens: 1000000,
    hour_writes: 500000,
  }];
  const a = costIndex([run, other], rows, catalogue);
  const t = a.tickets.get("ab-1")!;
  assertEquals(t.runs, 2);
  assertEquals(t.reportedUsd, 3);
  assertEquals(t.supervisorUsd, 7);
  assertEquals(t.workflowUsd, 8);
  assertEquals(t.unpriced, 1);
  assertEquals(t.covered, 4);
  assertEquals(t.estimated, 2);
  assertEquals(a.rollout(["ab-1", "ab-1"]).equivalentUsd, 15);
  assertEquals(a.runCosts.get(other.run_id)?.equivalentUsd, 0);
  assertEquals(r.cost_usd, null);
  const b = costIndex([run, other], rows);
  assertEquals(b.tickets.get("ab-1")?.equivalentUsd, 3);
  assertEquals(b.tickets.get("ab-1")?.unpriced, 3);
});
Deno.test("supervisor attribution needs one matching controller run and deduplicates streamed requests", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir()), cwd = "/tmp/controller";
  const dir = root + "/.claude/projects/-tmp-controller";
  const session = crypto.randomUUID();
  const file = dir + "/" + session + ".jsonl";
  const read = supervisorReader();
  const load = () => read(dir, cwd, [run, other]);
  function line(key: string, cmd: string, n = 1, extra = {}) {
    return JSON.stringify({
      sessionId: session,
      cwd,
      type: "assistant",
      requestId: key,
      timestamp: at,
      ...extra,
      message: {
        model: "claude-test",
        content: [{ type: "tool_use", name: "Bash", input: { command: cmd } }],
        usage: {
          input_tokens: 4,
          output_tokens: n,
          cache_read_input_tokens: 3,
          cache_creation_input_tokens: 2,
          cache_creation: { ephemeral_1h_input_tokens: 1 },
        },
      },
    }) + "\n";
  }
  try {
    await Deno.mkdir(dir, { recursive: true });
    const cmd = "swamp workflow history get " + run.run_id;
    await Deno.writeTextFile(
      file,
      line("request", cmd) + line("request", "", 8) + line("multi", cmd + "; " + other.run_id) +
        line("worktree", cmd, 1, { cwd: cwd + "/work" }) + line("conflict", cmd + " AB-2") +
        line("agent", cmd, 1, { isSidechain: true }) + line("quoted", "echo " + cmd) +
        line("before", cmd, 1, { timestamp: "2025-01-01" }),
    );
    const a = await load();
    assertEquals(a.rows.length, 1);
    assertEquals(a.rows[0].output_tokens, 8);
    assertEquals(a.rows[0].hour_writes, 1);
    assertEquals(JSON.stringify(a).includes(session), false);
    assertEquals((await read(dir, cwd, [run], new Set([session]))).rows.length, 0);
    const next = line("new", "deno task coordinate review " + other.run_id);
    await Deno.writeTextFile(file, next.slice(0, -3), { append: true });
    assertEquals((await load()).rows.length, 1);
    await Deno.writeTextFile(file, next.slice(-3), { append: true });
    const both = await Promise.all([load(), load()]);
    assertEquals(both.map((b) => b.rows.length), [2, 2]);
    assertEquals((await read(undefined, cwd, [run])).status, "disabled");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
Deno.test("repeated work item IDs across projects need the owning run", () => {
  const index = costIndex([{ ...run, project: "a" }, { ...other, project: "b" }], []);
  assertEquals(index.key(run.work_item), "");
  assertEquals(index.tickets.size, 2);
  assertEquals(index.tickets.get(index.key(run.work_item, run.run_id))?.runs, 1);
});
