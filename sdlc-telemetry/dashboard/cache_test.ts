import { assert, assertEquals } from "@std/assert";
import { cacheReader, measure, sessions, summary, turns } from "./cache.ts";
import { Catalogue } from "../extensions/behaviors/_lib/price_reader.ts";
const model = "claude-opus-example", stamp = "2026-12-01T00:00:00Z", start = Date.parse(stamp);
const cwd = "/trees/api/ticket", id = "11111111-1111-4111-8111-111111111111";
const src = {
  id,
  cwd,
  ticket: "ticket",
  start,
  end: start + 7200000,
  stage: "converge-implement",
  trial: false,
  after: "After approval",
};
const catalogue = Catalogue.parse({
  schemaVersion: 1,
  revision: id,
  unit: "USD per million tokens",
  firstSync: stamp,
  lastSync: stamp,
  entries: {
    ["anthropic/" + model]: {
      provider: "anthropic",
      model,
      confirmedAt: stamp,
      listed: true,
      versions: [{
        source: "genai-prices",
        observedAt: stamp,
        rates: { input: 4, output: 20, cacheRead: .2, cacheWrite: 5, cacheWrite1h: 8 },
      }],
    },
  },
});
const one = { model, reads: 8000, short: 2000, hour: 0, input: 6, time: start, tool: "iOS" };
const next = { ...one, reads: 1000, short: 30000, time: start + 300000 };
Deno.test("cache rebuild estimates bound the loss to the missing prefix and compare writes to reads", () => {
  const s = summary();
  measure(s, src, [one, next], false, "2026-12", catalogue);
  assertEquals(s.events.length, 1);
  assertEquals(s.events[0].tokens, 9000);
  assertEquals(s.events[0].tool, "iOS");
  assertEquals(s.groups[0].writeUsd, .045);
  assertEquals(s.groups[0].extraUsd, .0432);
  assertEquals(s.cold, { approvals: 1, retries: 0, writes: 2000 });
  const pilot = summary();
  measure(
    pilot,
    { ...src, trial: true },
    [{ ...one, hour: 2000, short: 0 }, { ...next, time: start + 3600000, short: 0, hour: 30000 }],
    true,
    "2026-12",
    catalogue,
  );
  assertEquals(pilot.groups[0].writeUsd, .072);
  assertEquals(pilot.cold.approvals, 0);
  assertEquals(pilot.groups[0].name, "Helpers on pilot tickets");
});
Deno.test("early writes, new sessions, mixed TTL, hits, model switches and out-of-month requests are excluded", () => {
  for (
    const rows of [
      [one],
      [one, { ...next, time: next.time - 1 }],
      [{ ...one, hour: 1000 }, next],
      [{ ...one, hour: 2000, short: 0 }, next],
      [one, { ...next, model: "claude-other" }],
      [one, { ...next, reads: 9000 }],
      [one, { ...next, short: 1000 }],
    ]
  ) {
    const s = summary();
    measure(s, src, rows, true, "2026-12");
    assertEquals(s.events, []);
  }
  const unknown = summary();
  measure(unknown, src, [one, next], true, "2026-12");
  assertEquals(unknown.events[0].extraUsd, null);
  const prev = summary();
  measure(prev, src, [one, next], false, "2026-11");
  assertEquals(prev.events, []);
});
function line(key: string, dir = cwd) {
  return JSON.stringify({
    cwd: dir,
    type: "assistant",
    timestamp: stamp,
    requestId: key,
    message: {
      model,
      content: [{
        type: "tool_use",
        name: "Bash",
        input: { command: "python3 tlc.py sensitive-data" },
      }],
      usage: {
        input_tokens: 1,
        cache_creation_input_tokens: 2000,
        cache_read_input_tokens: 0,
        cache_creation: { ephemeral_5m_input_tokens: 2000, ephemeral_1h_input_tokens: 0 },
      },
    },
  });
}
Deno.test("deduplicates streamed records, filters by exact working directory and drops all command text", () => {
  const r = turns(["bad", line("a"), line("a"), line("b", "/elsewhere")].join("\n"), cwd);
  assertEquals(r.length, 1);
  assertEquals(r[0].tool, "TLC");
  assert(!JSON.stringify(r).includes("sensitive-data"));
});
Deno.test("requires linked receipts, an approved root, exact worktree, safe session ID and real files", async () => {
  const runs = [{
    runId: id,
    startedAt: stamp,
    status: "succeeded",
    inputs: { worktreeRoot: "/trees/api", workItem: "ticket" },
  }];
  const receipt = {
    model: "factory-impl-ticket",
    step: "converge-implement",
    name: "run-ticket",
    version: 1,
    run: id,
    createdAt: stamp,
    content: { workingDir: cwd, sessionId: id, usage: { model } },
  };
  assertEquals(sessions([receipt], runs, []), []);
  assertEquals(sessions([receipt], runs, ["/tree"]), []);
  assertEquals(sessions([{ ...receipt, run: "other" }], runs, ["/trees"]), []);
  assertEquals(
    sessions([{ ...receipt, content: { ...receipt.content, sessionId: "../other" } }], runs, [
      "/trees",
    ]),
    [],
  );
  const sources = sessions([receipt, receipt], runs, ["/trees"]);
  assertEquals(sources.length, 1);
  const root = await Deno.makeTempDir();
  try {
    const dir = root + "/-trees-api-ticket";
    await Deno.mkdir(dir + "/" + id + "/subagents", { recursive: true });
    await Deno.writeTextFile(dir + "/" + id + ".jsonl", line("main"));
    await Deno.writeTextFile(dir + "/" + id + "/subagents/agent-test.jsonl", line("helper"));
    const read = cacheReader(), first = await read(sources, root, "2026-12");
    assertEquals(first.read, 1);
    assertEquals(first.groups.length, 2);
    assert(!JSON.stringify(first).includes(cwd));
    await Deno.rename(dir, root + "/other");
    await Deno.symlink(root + "/other", dir);
    assertEquals((await read(sources, root, "2026-12")).read, 0);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
