import { type Catalogue, staleAfterMs } from "./price_reader.ts";
import { pricedParts, type Row, summarize } from "./accounting.ts";
import { callUsage } from "./schema.ts";
import { type BatchRow, reviewId } from "./reconcile.ts";
import type { DatabaseSync } from "node:sqlite";
import { z } from "npm:zod@4.3.6";

const money = z.number().nonnegative().finite();
const monthKey = z.string().regex(/^\d{4}-(0[1-9]|1[012])$/);
const billing = z.object({
  months: z.record(
    monthKey,
    z.object({
      asOf: z.string().datetime(),
      apiUsd: money.optional(),
      budgetUsd: money.optional(),
      batchSavingsUsd: money.optional(),
    }),
  ).default({}),
  calls: z.array(z.object({
    runId: z.string().min(1),
    callId: z.string().min(1),
    source: z.enum(["subscription", "api", "overage"]),
  })).default([]),
});

// Preserve standalone reviews without creating synthetic delivery runs. The same
// versioned identity is used by ReceiptIndex when a workflow later claims one.
export function saveUnlinked(db: DatabaseSync, receipts: BatchRow[], claimed: Set<string>) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS unlinked_reviews(call_id TEXT PRIMARY KEY, started_at TEXT, usage TEXT)",
  );
  const insert = db.prepare("INSERT OR REPLACE INTO unlinked_reviews VALUES(?,?,?)");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const r of receipts) {
      if (!r.name.startsWith("gemini-") || !r.content) continue;
      const id = reviewId(r);
      if (claimed.has(id)) continue;
      const c = r.content as Record<string, unknown>;
      if (typeof c.role !== "string" || typeof c.model !== "string") continue;
      const start = Date.parse(r.createdAt) - Number(c.durationMs ?? 0);
      if (!Number.isFinite(start)) continue;
      insert.run(
        id,
        new Date(start).toISOString(),
        JSON.stringify({ role: c.role, ...callUsage(c) }),
      );
    }
    db.exec("DELETE FROM unlinked_reviews WHERE call_id IN (SELECT call_id FROM agent_calls)");
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function standalone(db: DatabaseSync) {
  if (
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='unlinked_reviews'").get()
  ) return [];
  return db.prepare(
    "SELECT * FROM unlinked_reviews WHERE call_id NOT IN (SELECT call_id FROM agent_calls)",
  ).all().map((record) => {
    const c = JSON.parse(String(record.usage)) as ReturnType<typeof callUsage> & { role: string };
    return {
      started_at: String(record.started_at),
      run_id: "",
      call_id: String(record.call_id),
      work_item: "",
      attempt: 0,
      role: c.role,
      phase: "unlinked",
      provider: c.provider,
      model: c.model,
      input_tokens: c.inputTokens,
      output_tokens: c.outputTokens,
      num_turns: c.numTurns,
      cache_read_tokens: c.cacheReadTokens,
      cache_write_tokens: c.cacheWriteTokens,
      cost_usd: c.costUsd,
      usage_details: JSON.stringify(c.usageDetails),
    };
  });
}

function groups(rows: Row[], label: (r: Row) => string) {
  const map = new Map<string, Row[]>();
  for (const row of rows) {
    const key = label(row);
    if (!map.has(key)) map.set(key, []);
    map.get(key)!.push(row);
  }
  return [...map].map(([name, items]) => ({ name, ...summarize(items) }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
}

function family(row: Row) {
  // Some historical fallback calls carry the original provider alongside the fallback model.
  const provider = row.model.startsWith("gpt-")
    ? "OpenAI"
    : row.model.startsWith("claude-")
    ? "Anthropic"
    : row.model.startsWith("gemini-")
    ? "Google"
    : row.provider;
  return row.model === "unknown" && provider === "unknown"
    ? "Unreported model"
    : provider + " · " + row.model;
}

export function efficiency(
  db: DatabaseSync,
  month: string,
  auth: ReadonlyMap<string, string>,
  ledger?: unknown,
  catalogue?: Catalogue,
  supervisors: Row[] = [],
) {
  monthKey.parse(month);
  const parsed = billing.safeParse(ledger);
  const keys = new Map<string, "subscription" | "api" | "overage">();
  let invalid = ledger !== undefined && !parsed.success;
  for (const c of parsed.data?.calls ?? []) {
    const key = JSON.stringify([c.runId, c.callId]);
    if (keys.has(key)) invalid = true;
    keys.set(key, c.source);
  }
  if (invalid) keys.clear();
  const statement = invalid ? null : parsed.data?.months[month] ?? null;
  const months = db.prepare("SELECT DISTINCT substr(started_at,1,7) m FROM agent_calls").all()
    .map((r) => String(r.m)).filter((m) => monthKey.safeParse(m).success);
  const extra = standalone(db);
  const choices = [
    ...new Set([
      ...months,
      ...extra.map((r) => r.started_at.slice(0, 7)),
      ...Object.keys(parsed.data?.months ?? {}),
      month,
      new Date().toISOString().slice(0, 7),
    ]),
  ].sort().reverse();
  const rows = db.prepare(`WITH attempts AS (
    SELECT run_id, work_item, row_number() OVER (PARTITION BY project,work_item ORDER BY started_at,run_id) attempt FROM runs
  ) SELECT a.*, r.work_item, r.attempt FROM agent_calls a JOIN attempts r USING(run_id)
    WHERE substr(a.started_at,1,7)=?`).all(month) as unknown as Row[];
  const unlinked = extra.filter((r) => r.started_at.startsWith(month));
  rows.push(
    ...unlinked,
    ...supervisors.filter((r) => r.started_at.startsWith(month)).map((r) => ({ ...r })),
  );
  const project = new Map(
    db.prepare("SELECT run_id,project FROM runs").all().map(
      (r) => [String(r.run_id), String(r.project)],
    ),
  );
  const label = (r: Row) =>
    r.work_item && project.has(r.run_id)
      ? project.get(r.run_id) + " / " + r.work_item
      : r.work_item;
  const merged = new Set<string>();
  if (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delivery_evidence'").get()
  ) {
    for (
      const r of db.prepare(
        `SELECT project,work_item,merged FROM delivery_evidence JOIN runs USING(run_id)
      WHERE merged IS NOT NULL`,
      ).all()
    ) {
      try {
        const m = JSON.parse(String(r.merged));
        if (m?.sha && m.ticket === r.work_item) merged.add(r.project + " / " + m.ticket);
      } catch { /* Invalid merge evidence cannot establish delivery. */ }
    }
  }
  const sources = { subscription: 0, api: 0, overage: 0, unknown: 0 };
  const modes = { cli: 0, apiKey: 0, unknown: 0 };
  for (const r of rows) sources[keys.get(JSON.stringify([r.run_id, r.call_id])) ?? "unknown"]++;
  for (const id of new Set(rows.map((r) => r.run_id).filter(Boolean))) {
    const mode = auth.get(id);
    modes[mode === "apiKey" || mode === "cli" ? mode : "unknown"]++;
  }
  const cohort = rows.filter((r) => merged.has(label(r)));
  const mergedTickets = new Set(cohort.map(label)).size;
  const modelRows = rows.flatMap((r) => pricedParts(r, catalogue));
  const delivery = summarize(cohort);
  const breakdown = [
    ...(rows.some((r) => r.role === "supervisor")
      ? [{
        name: "Linked supervisor turns",
        ...summarize(rows.filter((r) => r.role === "supervisor")),
      }]
      : []),
    { name: "Repeat attempts", ...summarize(rows.filter((r) => r.attempt > 1)) },
    { name: "Repair calls", ...summarize(rows.filter((r) => r.role.includes("repair"))) },
    { name: "After workflow", ...summarize(rows.filter((r) => r.phase === "post-workflow")) },
  ];
  return {
    month,
    choices,
    sources,
    modes,
    invalid,
    statement,
    remaining: statement?.apiUsd != null && statement.budgetUsd != null
      ? statement.budgetUsd - statement.apiUsd
      : null,
    total: summarize(rows),
    unlinked: summarize(unlinked),
    models: groups(modelRows, family),
    pricing: catalogue
      ? {
        firstSync: catalogue.firstSync,
        lastSync: catalogue.lastSync,
        revision: catalogue.revision,
        stale: Date.now() - Date.parse(catalogue.lastSync) > staleAfterMs,
        models: Object.values(catalogue.entries).filter((e) => e.listed).length,
        pending: Object.values(catalogue.entries).filter((e) => e.pending).length,
        sources: [...new Set(modelRows.flatMap((r) => r.supplement ? [r.supplement.source] : []))],
      }
      : null,
    tickets: groups(rows.filter((r) => r.work_item), label).sort((a, b) =>
      (b.equivalentUsd ?? -1) - (a.equivalentUsd ?? -1)
    ),
    roles: groups(rows, (r) => r.role),
    mergedTickets,
    delivery,
    perTicket: delivery.usd != null && mergedTickets ? delivery.usd / mergedTickets : null,
    breakdown,
  };
}
