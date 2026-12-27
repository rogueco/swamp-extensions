import type { DatabaseSync } from "node:sqlite";
import { z } from "npm:zod@4.3.6";
import type { BatchRow } from "./reconcile.ts";

const binding = z.object({ runId: z.uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/) });
const design = binding.extend({
  mode: z.enum(["guided", "delegated", "full-delivery", "design-only"]),
  authority: z.enum(["owner", "factory", "design-only"]),
  needsApproval: z.boolean(),
  decisions: z.array(z.unknown()),
});
export function decisions(note?: BatchRow, approval?: BatchRow, response?: BatchRow) {
  const parsed = design.safeParse(note?.content);
  if (!parsed.success || !note) return;
  const plan = parsed.data;
  const matches = (row?: BatchRow) => {
    const bound = binding.safeParse(row?.content);
    return row?.run === note.run && bound.success && bound.data.runId === plan.runId &&
      bound.data.digest === plan.digest;
  };
  const accepted = design.safeParse(approval?.content);
  const authorized = matches(approval) && accepted.success &&
    accepted.data.authority === plan.authority && accepted.data.mode === plan.mode;
  const reply = binding.extend({ decision: z.enum(["approve", "revise", "reject"]) }).safeParse(
    response?.content,
  );
  const decision = matches(response) && reply.success ? reply.data.decision : undefined;
  const end = decision ? response : authorized ? approval : undefined;
  return {
    mode: plan.mode,
    automatic: authorized && plan.authority === "factory" && !plan.needsApproval
      ? plan.decisions.length
      : 0,
    escalated: Number(plan.needsApproval && plan.mode !== "guided"),
    requested: plan.needsApproval,
    overturned: decision ? Number(decision !== "approve") : null,
    wait: plan.needsApproval && end
      ? Math.max(0, Date.parse(end.createdAt) - Date.parse(note.createdAt))
      : null,
  };
}
export function decisionHistory(
  notes: BatchRow[],
  approval: BatchRow | undefined,
  responses: BatchRow[],
) {
  const latest = notes.at(-1);
  const summary = decisions(latest, approval);
  if (!summary) return;
  const byDigest = new Map<string, NonNullable<ReturnType<typeof decisions>>>();
  for (const note of notes) {
    const parsed = design.safeParse(note.content);
    if (!parsed.success || note.run !== latest?.run) continue;
    const response = responses.find((r) => decisions(note, undefined, r)?.overturned != null);
    const value = decisions(note, note === latest ? approval : undefined, response);
    if (value && !byDigest.has(parsed.data.digest)) byDigest.set(parsed.data.digest, value);
  }
  const rows = [...byDigest.values()];
  const sum = (key: "wait" | "overturned") =>
    rows.some((r) => r[key] !== null) ? rows.reduce((v, r) => v + (r[key] ?? 0), 0) : null;
  return {
    ...summary,
    requested: rows.some((r) => r.requested),
    wait: sum("wait"),
    overturned: sum("overturned"),
  };
}
function init(db: DatabaseSync) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS delivery_decisions(run_id TEXT PRIMARY KEY, automatic INTEGER, escalated INTEGER, overturned INTEGER, wait_ms INTEGER)",
  );
}
export function saveDecisions(db: DatabaseSync, id: string, value: ReturnType<typeof decisions>) {
  if (!value) return;
  init(db);
  db.prepare("INSERT OR REPLACE INTO delivery_decisions VALUES(?,?,?,?,?)").run(
    id,
    value.automatic,
    value.escalated,
    value.overturned,
    value.wait,
  );
}
export function deliveryModes(db: DatabaseSync) {
  init(db);
  const formal = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='formal_evidence'",
  ).get();
  const source = formal
    ? "SELECT run_id,event_json FROM formal_evidence"
    : "SELECT NULL run_id, NULL event_json WHERE 0";
  return db.prepare(
    `WITH models AS (SELECT run_id,max(json_extract(event_json,'$.kind')='bug') bug FROM (${source}) GROUP BY run_id),
 reviews AS (SELECT run_id,max(verdict='revise') revised FROM agent_calls WHERE stage IN ('verify','council') AND verdict IN ('approve','revise') GROUP BY run_id)
 SELECT CASE WHEN lane IN ('design-gate','shaped') THEN 'guided' WHEN lane='direct' THEN 'delegated' ELSE lane END AS route,
 count(*) runs,count(d.run_id) recorded,
 sum(d.automatic) automatic,sum(d.escalated) escalated,sum(d.overturned) overturned,sum(d.wait_ms) wait,
 sum(r.status IN ('done','failed','cancelled')) finished,
 sum(CASE WHEN r.status='done' AND r.delivery_state='pr-ready' AND d.automatic>0 AND d.escalated=0 AND r.intervention_count=0 THEN 1 ELSE 0 END) autonomous,
 sum(r.agent_call_count) calls,sum(r.agent_call_count-r.unknown_cost_calls) priced,
 sum(r.known_cost_usd) cost,count(m.run_id) modelRuns,sum(m.bug) bugRuns,count(v.run_id) reviewed,sum(v.revised) revised
 FROM runs r LEFT JOIN delivery_decisions d USING(run_id) LEFT JOIN models m USING(run_id) LEFT JOIN reviews v USING(run_id)
 WHERE r.mode='deliver' AND lane!='design-only' GROUP BY route ORDER BY runs DESC`,
  ).all();
}
