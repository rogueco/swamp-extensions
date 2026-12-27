import { Catalogue } from "./_lib/price_reader.ts";
import { assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { callUsage } from "./_lib/schema.ts";
import { efficiency, saveUnlinked } from "./_lib/efficiency.ts";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE runs(run_id,work_item,started_at);
    CREATE TABLE delivery_evidence(run_id,merged);
    CREATE TABLE agent_calls(run_id,call_id,started_at,role,model,phase,cost_usd,
      cache_read_tokens,input_tokens,cache_write_tokens,output_tokens,num_turns,provider);
    INSERT INTO runs VALUES ('a','ticket','2026-11-30'),('b','ticket','2026-12-02'),('c','open','2026-12-04');
    INSERT INTO delivery_evidence VALUES ('b','{"sha":"123","ticket":"ticket"}'),('c','invalid');
    INSERT INTO agent_calls VALUES
      ('a','c0','2026-11-30','lead','claude-a','automated',19,100,1,2,6,1,'anthropic'),
      ('a','c1','2026-12-01','lead','claude-a','automated',5,80,10,10,100,8,'anthropic'),
      ('b','c2','2026-12-02','implementer:repair-1','claude-a','automated',2,0,100,0,50,1,'anthropic'),
      ('b','c3','2026-12-03','review','gpt-x','post-workflow',null,null,100,null,null,null,'google'),
      ('c','c4','2026-12-04','lead','claude-a','automated',11,null,null,null,null,null,'anthropic');
    ALTER TABLE runs ADD COLUMN project TEXT DEFAULT 'demo';
    PRAGMA query_only=ON;
  `);
  return db;
}
const month = "2026-12";
Deno.test("Usage stays separate from billing and unknown cache data", () => {
  const db = fixture();
  try {
    const d = efficiency(db, month, new Map([["a", "cli"], ["b", "apiKey"]]));
    assertEquals(d.total.usd, 18);
    assertEquals(d.total.priced, 3);
    assertEquals(d.total.cacheShare, .4);
    assertEquals(d.total.metered, 2);
    assertEquals(d.total.turns, 9);
    assertEquals(d.models[1].name, "OpenAI · gpt-x");
    assertEquals(d.models[1].usd, null);
    assertEquals(d.sources.unknown, 4);
    assertEquals(d.modes, { cli: 1, apiKey: 1, unknown: 1 });
    assertEquals(d.remaining, null);
    assertEquals(d.statement, null);
    assertEquals(d.mergedTickets, 1);
    assertEquals(d.perTicket, 7);
    assertEquals(d.breakdown.map((r) => r.calls), [2, 1, 1]);
  } finally {
    db.close();
  }
});
Deno.test("Only explicit reconciled billing links establish funding, including zero", () => {
  const db = fixture();
  try {
    const link = { runId: "a", callId: "c1", source: "subscription" };
    const statement = {
      asOf: "2026-12-10T01:00:00Z",
      apiUsd: 0,
      budgetUsd: 10,
      batchSavingsUsd: 0,
    };
    const ledger = {
      months: { [month]: statement },
      calls: [link, { ...link, runId: "b", callId: "c2", source: "api" }],
    };
    const d = efficiency(db, month, new Map(), ledger);
    assertEquals(d.remaining, 10);
    assertEquals(d.sources, { subscription: 1, api: 1, overage: 0, unknown: 2 });
    assertEquals(d.statement, statement);
    const duplicate = efficiency(db, month, new Map(), { ...ledger, calls: [link, link] });
    assertEquals(duplicate.invalid, true);
    assertEquals(duplicate.sources.unknown, 4);
    assertEquals(duplicate.statement, null);
    assertEquals(efficiency(db, month, new Map(), null).invalid, true);
  } finally {
    db.close();
  }
});
Deno.test("Empty months never infer a zero invoice or a delivery", () => {
  const db = fixture();
  try {
    const report = efficiency(db, "2027-01", new Map());
    assertEquals(report.total.calls, 0);
    assertEquals(report.perTicket, null);
    assertEquals(report.total.usd, null);
    assertEquals(report.total.cacheShare, null);
    assertThrows(() => efficiency(db, "2026-13", new Map()));
  } finally {
    db.close();
  }
});

Deno.test("unlinked review versions are idempotent, preserve known zeros and stay out of ticket KPIs", () => {
  const db = fixture();
  try {
    db.exec("PRAGMA query_only=OFF");
    const r = {
      model: "factory-kit",
      name: "gemini-review",
      version: 1,
      createdAt: "2026-12-12T12:00:00Z",
      content: {
        role: "review",
        model: "gpt-c",
        provider: "google",
        inputTokens: 4,
        outputTokens: 3,
        costUsd: 0,
        cacheReadTokens: 15,
        numTurns: 1,
        reasoningOutputTokens: 2,
      },
    };
    saveUnlinked(db, [r, r, { ...r, version: 2 }], new Set(["factory-kit/gemini-review@2"]));
    saveUnlinked(db, [r], new Set());
    const d = efficiency(db, month, new Map());
    assertEquals(d.total.calls, 5);
    assertEquals(d.delivery.calls, 3);
    assertEquals(d.unlinked.calls, 1);
    assertEquals(d.unlinked.cacheRead, 15);
    assertEquals(d.unlinked.cacheWrite, null);
    assertEquals(d.unlinked.cacheShare, null);
    assertEquals(d.unlinked.usd, 0);
    assertEquals(d.unlinked.turns, 1);
    assertEquals(d.unlinked.reasoning, 2);
    assertEquals(d.total.cacheShare, .4);
    assertEquals(d.models.find((m) => m.name === "OpenAI · gpt-c")?.input, 4);
    db.exec("UPDATE agent_calls SET call_id='factory-kit/gemini-review@1' WHERE call_id='c2'");
    assertEquals(efficiency(db, month, new Map()).unlinked.calls, 0);
  } finally {
    db.close();
  }
});

Deno.test("multi-model receipts split prices without creating extra calls or turns", () => {
  const db = fixture();
  try {
    db.exec("PRAGMA query_only=OFF; ALTER TABLE agent_calls ADD COLUMN usage_details TEXT");
    const byModel = {
      "claude-a": {
        inputTokens: 5,
        outputTokens: 70,
        cacheReadTokens: 80,
        cacheWriteTokens: 0,
        costUsd: 3,
      },
      "claude-b": {
        inputTokens: 5,
        outputTokens: 30,
        cacheReadTokens: 0,
        cacheWriteTokens: 10,
        costUsd: 2,
      },
    };
    db.prepare("UPDATE agent_calls SET usage_details=? WHERE call_id='c1'").run(
      JSON.stringify({ byModel }),
    );
    const d = efficiency(db, month, new Map());
    assertEquals([d.total.calls, d.total.usd, d.total.turns], [4, 18, 9]);
    const second = d.models.find((m) => m.name === "Anthropic · claude-b")!;
    assertEquals([second.calls, second.usd, second.turns, second.output], [1, 2, null, 30]);
    assertEquals(d.models.reduce((n, m) => n + (m.usd ?? 0), 0), 18);
    db.exec("UPDATE agent_calls SET cost_usd=6 WHERE call_id='c1'");
    assertEquals(efficiency(db, month, new Map()).models.reduce((n, m) => n + (m.usd ?? 0), 0), 19);
    assertEquals(callUsage(undefined, 143).provider, "unknown");
    assertEquals(callUsage({ provider: "google", model: "gpt-1" }).provider, "openai");
  } finally {
    db.close();
  }
});

Deno.test("a local price fills missing cost once and never changes receipts or billing", () => {
  const db = fixture();
  try {
    db.exec(
      "PRAGMA query_only=OFF; UPDATE agent_calls SET output_tokens=50,cache_read_tokens=200 WHERE call_id='c3'; PRAGMA query_only=ON;",
    );
    const first = "2026-12-15T00:00:00.000Z", next = "2026-12-18T00:00:00.000Z";
    const catalogue = Catalogue.parse({
      schemaVersion: 1,
      unit: "USD per million tokens",
      revision: crypto.randomUUID(),
      firstSync: first,
      lastSync: next,
      entries: {
        "openai/gpt-x": {
          provider: "openai",
          model: "gpt-x",
          confirmedAt: next,
          listed: true,
          versions: [
            {
              source: "genai-prices",
              rates: { input: 10, output: 20, cacheRead: 1 },
              observedAt: first,
            },
            {
              source: "genai-prices",
              rates: { input: 15, output: 20, cacheRead: 1 },
              observedAt: next,
            },
          ],
        },
      },
    });
    const d = efficiency(db, month, new Map(), undefined, catalogue);
    assertEquals(d.total.usd, 18);
    assertEquals(d.total.additionalUsd, 0.0022);
    assertEquals(d.total.retrospective, 1);
    assertEquals(d.total.covered, 4);
    assertEquals(d.total.equivalentUsd, 18.0022);
    assertEquals(d.models[1].additionalUsd, 0.0022);
    assertEquals(d.models[1].usd, null);
    assertEquals(d.perTicket, 7);
    assertEquals(d.sources.unknown, 4);
    assertEquals(efficiency(db, month, new Map()).total.covered, 3);
  } finally {
    db.close();
  }
});

Deno.test("the dashboard reader matches the standalone pricing extension when checked out together", async () => {
  const source = new URL(
    "../../../llm-pricing/extensions/behaviors/_lib/pricing.ts",
    import.meta.url,
  );
  let code: string;
  try {
    code = await Deno.readTextFile(source);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return;
    throw e;
  }
  assertEquals(await Deno.readTextFile(new URL("./_lib/price_reader.ts", import.meta.url)), code);
});
