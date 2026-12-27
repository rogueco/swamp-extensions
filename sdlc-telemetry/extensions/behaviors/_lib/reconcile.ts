import type { DatabaseSync } from "node:sqlite";
import { z } from "npm:zod@4.3.6";

export type BatchRow = {
  name: string;
  model: string;
  createdAt: string;
  version: number;
  run?: string;
  step?: string;
  content: unknown;
};
export type Merge = { ticket: string; pr: number; sha: string; head?: string; at: string };
// Validate every PR receipt against its merge, even on repeated attempts.
// Assigning the merge to one timeline is independent of checking its head.
export function mergeForReceipt(merges: Merge[], ticket: string, start: number, outcome: unknown) {
  const pr = z.object({ prNumber: z.number().int().positive() }).safeParse(outcome);
  return pr.success
    ? merges.find((m) =>
      m.ticket === ticket && m.pr === pr.data.prNumber && Date.parse(m.at) >= start
    )
    : undefined;
}
export function parseMerges(log: string): Merge[] {
  const found: Merge[] = [];
  for (const line of log.split("\n")) {
    const m = line.match(
      /^([0-9a-f]{40})\t(\d+)\t(?:[0-9a-f]{40} (?<head>[0-9a-f]{40})\t)?Merge pull request #(\d+) from [\w.-]+\/factory\/([a-z][a-z0-9-]*)$/,
    );
    if (m) {
      found.push({
        ...(m.groups?.head ? { head: m.groups.head } : {}),
        sha: m[1],
        at: new Date(+m[2] * 1000).toISOString(),
        pr: +m[4],
        ticket: m[5],
      });
    }
  }
  return found;
}

export function reviewId(row: BatchRow) {
  return row.model + "/" + row.name + "@" + row.version;
}

export class ReceiptIndex {
  private byModel = new Map<string, BatchRow[]>();
  constructor(rows: BatchRow[]) {
    for (const row of rows) {
      if (!row.content || !row.name || !row.model || !Number.isFinite(Date.parse(row.createdAt))) {
        continue;
      }
      if (!this.byModel.has(row.model)) this.byModel.set(row.model, []);
      this.byModel.get(row.model)!.push(row);
    }
    for (const group of this.byModel.values()) {
      group.sort((a, b) =>
        Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.version - b.version
      );
    }
  }
  history(model: string, name: string, run: string) {
    return (this.byModel.get(model) ?? []).filter((x) => x.run === run && x.name === name);
  }
  latest(model: string, name: string, run: string) {
    const r = this.byModel.get(model)?.findLast((x) => x.name === name && x.run === run);
    return r ? { ...r, tags: { workflowRunId: r.run, step: r.step } } : undefined;
  }
  outcome(base: string, workItem: string, run: string) {
    const name = "outcome-state-" + workItem;
    const shared = this.latest(base, name, run);
    const worker = this.latest(base + "-" + workItem, name, run);
    if (!shared) return worker;
    if (!worker) return shared;
    return Date.parse(shared.createdAt) > Date.parse(worker.createdAt) ? shared : worker;
  }
  calls(model: string, run: string, _since: number, prefix: string, claimed: Set<string>) {
    return (this.byModel.get(model) ?? []).filter((r) =>
      r.name.startsWith(prefix) &&
      r.run === run
    ).map((r) => {
      const name = prefix === "run-" ? r.name : reviewId(r);
      return { ...r, name, tags: { workflowRunId: r.run, step: r.step } };
    }).filter((r) => {
      if (claimed.has(r.name)) return false;
      claimed.add(r.name);
      return true;
    });
  }
}

function init(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_evidence (
 run_id TEXT PRIMARY KEY, sha TEXT, passed INTEGER, failed TEXT, risks TEXT, merged TEXT);`);
}
const gates = z.object({
  commitSha: z.string().regex(/^[a-f0-9]{7,40}$/),
  passed: z.boolean(),
  failedGates: z.array(z.object({ id: z.string(), reason: z.string().max(500) })),
  riskReasons: z.array(z.string()).optional(),
});
export function finalChecks(row?: BatchRow) {
  const parsed = gates.extend({ totalTestsRun: z.number().int().nonnegative() }).safeParse(
    row?.content,
  );
  if (!row || !parsed.success) return;
  return {
    stage: "verify" as const,
    round: 1,
    startedAt: row.createdAt,
    finishedAt: row.createdAt,
    agentCalls: [],
    checksRun: parsed.data.totalTestsRun,
    checksPassed: parsed.data.passed,
  };
}
export function recordedMerges(db: DatabaseSync) {
  init(db);
  // The timeline shows a merge once. Keep its evidence for every matching attempt
  // so temporary loss of repository access cannot restore a disproved head.
  db.exec(
    "CREATE TABLE IF NOT EXISTS receipt_merges(run_id TEXT PRIMARY KEY, evidence TEXT NOT NULL)",
  );
  const result = new Map<string, Merge>();
  for (
    const row of db.prepare(
      "SELECT run_id,merged AS evidence FROM delivery_evidence WHERE merged IS NOT NULL UNION ALL SELECT run_id,evidence FROM receipt_merges",
    ).all()
  ) {
    result.set(String(row.run_id), JSON.parse(String(row.evidence)));
  }
  return result;
}
export function implementationRole(i: number, phase?: string, step?: string) {
  if (phase === "post-workflow") return "implementer:post-workflow";
  if (step === "repair-mechanical" || step === "repair-final") {
    return "implementer:repair-mechanical";
  }
  return i === 0 ? "implementer:phase1-core" : "implementer:repair-" + i;
}
export function saveDelivery(
  db: DatabaseSync,
  id: string,
  raw: unknown,
  merge?: Merge,
  observed = merge,
) {
  if (observed) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS receipt_merges(run_id TEXT PRIMARY KEY,evidence TEXT NOT NULL)",
    );
    db.prepare("INSERT OR REPLACE INTO receipt_merges VALUES(?,?)").run(
      id,
      JSON.stringify(observed),
    );
  }
  const parsed = gates.safeParse(raw);
  const g = parsed.success ? parsed.data : undefined;
  if (!g && !merge) return;
  init(db);
  db.prepare(`INSERT INTO delivery_evidence VALUES(?,?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET
 sha=coalesce(excluded.sha,sha),passed=coalesce(excluded.passed,passed),
 failed=coalesce(excluded.failed,failed),risks=coalesce(excluded.risks,risks),merged=coalesce(excluded.merged,merged)`)
    .run(
      id,
      g?.commitSha ?? null,
      g ? Number(g.passed) : null,
      g ? g.failedGates.map((f) => f.id + " · " + f.reason).join(" / ").slice(0, 1000) : null,
      g?.riskReasons?.join(", ") ?? null,
      merge ? JSON.stringify(merge) : null,
    );
}

// Incomplete agent history protects existing cost rows, never a disproved PR.
export function preservePartialEvidence(
  db: DatabaseSync,
  id: string,
  receipt: unknown,
  display: Merge | undefined,
  observed: Merge,
  state: string | undefined,
) {
  db.exec("BEGIN IMMEDIATE");
  try {
    saveDelivery(db, id, receipt, display, observed);
    if (state !== "pr-ready") {
      const next = state === "verified" ? "verified" : "implemented";
      db.prepare(
        "UPDATE runs SET delivery_state=?,raw_json=json_set(raw_json,'$.deliveryState',?) WHERE run_id=? AND delivery_state='pr-ready'",
      ).run(next, next, id);
      initStudy(db);
      db.prepare("UPDATE delivery_study SET pr=NULL WHERE run_id=?").run(id);
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
export function deliveries(db: DatabaseSync) {
  init(db);
  const findings = db.prepare("SELECT 1 FROM sqlite_master WHERE name='formal_evidence'").get()
    ? "(SELECT count(*) FROM formal_evidence f WHERE f.run_id=r.run_id AND json_extract(f.event_json,'$.kind')='bug')"
    : "0";
  return db.prepare(
    `SELECT r.run_id id,r.work_item ticket,r.delivery_state state,r.require_tla formal,
  r.started_at started, e.sha,e.passed,e.failed,e.risks,e.merged,
  ${findings} findings
 FROM runs r LEFT JOIN delivery_evidence e ON r.run_id=e.run_id
 WHERE r.delivery_state IS NOT NULL OR e.run_id IS NOT NULL
 ORDER BY r.started_at DESC LIMIT 30`,
  ).all().map((r) => ({
    ...r,
    passed: r.passed,
    state: r.state,
    merged: r.merged ? JSON.parse(String(r.merged)) as Merge : null,
  }));
}

export function confirmedHead(outcome: unknown, receipt: unknown, merge?: Merge) {
  const result = z.object({
    verifiedSha: z.string().regex(/^[a-f0-9]{40}$/),
    prHeadSha: z.string(),
    prNumber: z.number().int().positive(),
    prReady: z.literal(true),
  }).safeParse(outcome);
  const checked = gates.safeParse(receipt);
  return result.success && checked.success && checked.data.passed &&
    result.data.verifiedSha === checked.data.commitSha &&
    result.data.prHeadSha === checked.data.commitSha &&
    (!merge || (merge.head === checked.data.commitSha && merge.pr === result.data.prNumber));
}

// The first ten completed deliveries from the new workflow stay fixed.
// Re-sync can update later call receipts and head mismatches without moving the window.
function initStudy(db: DatabaseSync) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS delivery_study(run_id TEXT PRIMARY KEY, version TEXT NOT NULL, pr TEXT)",
  );
}
const studyVersion = z.object({ deliveryVersion: z.literal("verified-pr-v2") });
export function taggedForStudy(orch: unknown) {
  return studyVersion.safeParse(orch).success;
}
export function saveStudy(
  db: DatabaseSync,
  id: string,
  orch: unknown,
  outcome: unknown,
  ready: boolean,
) {
  const version = studyVersion.safeParse(orch);
  if (!version.success) return;
  const key = z.object({ repository: z.string().min(1), prNumber: z.number().int().positive() })
    .safeParse(outcome);
  initStudy(db);
  db.prepare("INSERT OR REPLACE INTO delivery_study VALUES(?,?,?)").run(
    id,
    version.data.deliveryVersion,
    ready && key.success ? key.data.repository.toLowerCase() + "#" + key.data.prNumber : null,
  );
}
export function adoptionStudy(db: DatabaseSync) {
  initStudy(db);
  const data = followUp(db, true);
  const verified = new Set(data.rows.flatMap((row) => row.pr ? [row.pr] : [])).size;
  return {
    ...data,
    verified,
    knownCostPerPR: verified && data.calls > data.unpriced ? data.cost / verified : null,
  };
}

// Same cohort for every numerator and denominator. A missing price stays unknown.
export function followUp(db: DatabaseSync, study = false) {
  const rows = db.prepare(`WITH recent AS (
     SELECT runs.run_id,work_item, ${
    study ? "CASE WHEN delivery_state='pr-ready' THEN study.pr END" : "NULL"
  } pr FROM runs
     ${
    study
      ? "JOIN delivery_study study ON study.run_id=runs.run_id AND study.version='verified-pr-v2'"
      : ""
  }
     WHERE ${
    study
      ? "runs.lane <> 'design-only' AND status IN ('done','failed','escalated','cancelled')"
      : "status IN ('done','failed','escalated') AND delivery_state IS NOT NULL"
  }
     ORDER BY finished_at ${study ? "ASC" : "DESC"},runs.run_id LIMIT 10
   )
   SELECT r.run_id id, r.work_item ticket,r.pr, count(a.id) calls,
     sum(CASE WHEN a.phase='post-workflow' THEN 1 ELSE 0 END) post,
     count(a.id)-count(a.cost_usd) unpriced,
     coalesce(sum(a.cost_usd),0) cost,
     sum(CASE WHEN a.phase='post-workflow' THEN coalesce(a.cost_usd,0) ELSE 0 END) postCost,
     sum(CASE WHEN a.phase='post-workflow' AND a.cost_usd IS NULL THEN 1 ELSE 0 END) postUnpriced
   FROM recent r LEFT JOIN agent_calls a ON r.run_id=a.run_id GROUP BY r.run_id,r.work_item`).all();
  const sum = (key: string) => rows.reduce((n, row) => n + Number(row[key]), 0);
  const calls = sum("calls"), post = sum("post"), cost = sum("cost"), postCost = sum("postCost");
  const share = (n: number, d: number) => d > 0 ? Math.round(1000 * n / d) / 10 : null;
  return {
    runs: rows.length,
    affected: rows.filter((r) => Number(r.post) > 0).length,
    calls,
    post,
    callsPct: share(post, calls),
    cost,
    postCost,
    costPct: share(postCost, cost),
    unpriced: sum("unpriced"),
    postUnpriced: sum("postUnpriced"),
    rows,
  };
}
