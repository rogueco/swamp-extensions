import { z } from "npm:zod@4.3.6";
import type { DatabaseSync } from "node:sqlite";

// Intentionally retained across Swamp resyncs, which delete and recreate run rows.
// Only observations joined to a current run are visible.
const FORMAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS formal_evidence (
  run_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  event_json TEXT NOT NULL,
  PRIMARY KEY(run_id, source_id)
);
`;

const label = z.string().trim().min(1).max(160);
const identifier = z.string().regex(/^[\w.-]{1,120}$/);
const diagnostic = z.object({
  id: identifier,
  kind: z.enum(["bug", "incomplete", "model-error"]),
  model: label,
  component: label,
  invariant: label,
  summary: z.string().trim().min(1).max(420),
  evidence: z.string().trim().min(1).max(300),
  fix: z.string().regex(/^[a-f0-9]{7,40}$/).optional(),
  round: z.number().int().positive().optional(),
});
const stage = z.enum([
  "Design",
  "Build",
  "Verification",
  "Review",
  "Repair",
  "Final checks",
  "Follow-up",
]);
export type Stage = z.infer<typeof stage>;
const event = z.discriminatedUnion("kind", [
  diagnostic.extend({ stage }),
  z.object({
    id: label,
    stage,
    model: label,
    kind: z.literal("gate"),
    result: z.enum(["passed", "failed", "incomplete"]),
    attempted: z.number().int().nonnegative(),
    caught: z.number().int().nonnegative(),
    evidence: label,
  }),
]);
export type FormalEvent = z.infer<typeof event>;
export type Observation = { source: string; at: string; event: FormalEvent };

export function fromAgent(output: string, where: Stage, source: string, at: string): Observation[] {
  const rows: Observation[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith("TLC_FINDING ")) continue;
    let raw;
    try {
      raw = JSON.parse(line.slice(12));
    } catch {
      continue;
    }
    const parsed = diagnostic.safeParse(raw);
    if (parsed.success) {
      rows.push({
        source: source + ":" + parsed.data.id,
        at,
        event: { ...parsed.data, stage: where },
      });
    }
  }
  return rows;
}

const gates = z.object({
  commitSha: z.string().regex(/^[a-f0-9]{7,40}$/),
  requireTla: z.boolean().optional(),
  failedGates: z.array(z.object({ id: label })).default([]),
  receipts: z.array(z.unknown()),
});
const check = z.object({
  kind: z.literal("tla"),
  id: label,
  exitCode: z.number().int().nullable(),
  commitSha: z.string(),
  criticalInvariants: z.array(label).optional(),
  mutations: z.array(
    z.object({
      id: label,
      invariant: label,
      observed: label.nullable(),
      temporal: z.literal(true).optional(),
      exitCode: z.number().int(),
    }),
  ).default([]),
});

// Require the mapped name and the matching safety or temporal exit code.
// A failed intact check alone cannot distinguish a real defect from a model/tool failure.
export function fromGates(raw: unknown, at: string): Observation[] {
  const data = gates.safeParse(raw);
  if (!data.success) return [];
  const { commitSha, failedGates, receipts } = data.data;
  const rows: Observation[] = [];
  for (const value of receipts) {
    const parsed = check.safeParse(value);
    if (!parsed.success) continue;
    const g = parsed.data;
    if (g.commitSha !== commitSha) continue;
    const caught = g.mutations.filter((m) =>
      m.exitCode === (m.temporal ? 13 : 12) && m.invariant === m.observed &&
      g.criticalInvariants?.includes(m.invariant)
    ).length;
    const timeouts = g.mutations.filter((m) =>
      m.exitCode === 124
    ).length;
    // A separate, conclusive failure takes precedence over partial coverage.
    const result = caught + timeouts < g.mutations.length
      ? "failed"
      : g.exitCode === null || g.exitCode === 124 || (g.exitCode === 0 && timeouts > 0)
      ? "incomplete"
      : g.exitCode !== 0 || failedGates.some((f) => f.id === g.id)
      ? "failed"
      : "passed";
    rows.push({
      source: "gate:" + g.id,
      at,
      event: {
        kind: "gate",
        id: g.id,
        model: g.id,
        stage: "Final checks",
        evidence: commitSha,
        result,
        attempted: g.mutations.length,
        caught,
      },
    });
  }
  return rows;
}

export function recordFormal(db: DatabaseSync, runId: string, rows: Observation[]) {
  if (!rows.length) return;
  db.exec(FORMAL_SCHEMA);
  const stmt = db.prepare(
    "INSERT OR REPLACE INTO formal_evidence(run_id,source_id,observed_at,event_json) VALUES(?,?,?,?)",
  );
  for (const row of rows) {
    const parsed = event.parse(row.event);
    stmt.run(runId, row.source, new Date(row.at).toISOString(), JSON.stringify(parsed));
  }
}

type FormalRow = {
  runId: string;
  project: string;
  ticket: string;
  workItem: string;
  at: string;
  event: FormalEvent;
};
export function formalReport(db: DatabaseSync, runId?: string) {
  const hasTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='formal_evidence'",
  ).get();
  const rows = !hasTable ? [] : db.prepare(
    `SELECT r.run_id,r.project,coalesce(nullif(r.issue_key,''),r.work_item) ticket,r.work_item,
      f.observed_at, f.event_json
    FROM formal_evidence f JOIN runs r ON r.run_id=f.run_id
    WHERE (? IS NULL OR r.run_id=?) ORDER BY f.observed_at, f.source_id`,
  ).all(runId ?? null, runId ?? null) as Array<Record<string, string>>;
  const seen = new Map<string, FormalRow>();
  for (const row of rows) {
    const e = event.parse(JSON.parse(row.event_json));
    // A retry or a second broken invariant for the same root cause is not another bug.
    const key = JSON.stringify([
      row.project,
      row.ticket,
      e.kind,
      e.kind === "bug" ? null : row.run_id,
      e.id,
    ]);
    const prev = seen.get(key);
    if (prev) {
      if (prev.event.kind === "bug" && e.kind === "bug" && e.fix) prev.event.fix = e.fix;
      continue;
    }
    seen.set(key, {
      runId: row.run_id,
      project: row.project,
      ticket: row.ticket,
      workItem: row.work_item,
      at: row.observed_at,
      event: e,
    });
  }
  const events = [...seen.values()].reverse();
  const bugs = events.filter((r) => r.event.kind === "bug");
  const byStage = Object.fromEntries(
    stage.options.map((name) => [name, bugs.filter((b) => b.event.stage === name).length]),
  );
  return {
    events,
    byStage,
    bugs: bugs.length,
    fixed: bugs.filter((b) => b.event.kind === "bug" && b.event.fix).length,
    incomplete: events.filter((r) =>
      r.event.kind === "incomplete" ||
      (r.event.kind === "gate" && r.event.result === "incomplete")
    ).length,
    attempted: events.reduce((n, r) => n + (r.event.kind === "gate" ? r.event.attempted : 0), 0),
    caught: events.reduce((n, r) => n + (r.event.kind === "gate" ? r.event.caught : 0), 0),
  };
}

export function requiredForRun(
  input: { orderingRisk?: boolean; touchesDatabase?: boolean; sensitive?: boolean },
  orch: unknown,
  final: unknown,
  runId: string,
) {
  function flag(raw: unknown) {
    const result = z.object({
      tags: z.object({ workflowRunId: z.literal(runId) }),
      content: z.object({ requireTla: z.boolean() }),
    }).safeParse(raw);
    return result.success ? result.data.content.requireTla : undefined;
  }
  return flag(final) ?? flag(orch) ??
    Boolean(input.orderingRisk || input.touchesDatabase || input.sensitive);
}
