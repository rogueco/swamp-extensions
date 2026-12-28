import { formalReport, type Observation, recordFormal } from "./formal.ts";
import { DatabaseSync } from "node:sqlite";
import type { z } from "npm:zod@4.3.6";
import { FinalizeRunInput, rollupRunTelemetry } from "./schema.ts";

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  project TEXT NOT NULL,
  work_item TEXT NOT NULL,
  issue_key TEXT,
  mode TEXT NOT NULL,
  lane TEXT NOT NULL,
  complexity TEXT NOT NULL,
  driver TEXT NOT NULL,
  use_council INTEGER NOT NULL,
  require_tla INTEGER NOT NULL,
  status TEXT NOT NULL,
  delivery_state TEXT,
  active_agent_ms INTEGER NOT NULL,
  owner_wait_ms INTEGER NOT NULL,
  intervention_count INTEGER NOT NULL,
  agent_call_count INTEGER NOT NULL,
  known_cost_usd REAL NOT NULL,
  unknown_cost_calls INTEGER NOT NULL,
  total_input_tokens INTEGER NOT NULL,
  total_output_tokens INTEGER NOT NULL,
  pr_url TEXT,
  branch TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  raw_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage_metrics (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  round INTEGER NOT NULL,
  wall_ms INTEGER NOT NULL,
  active_agent_ms INTEGER NOT NULL,
  owner_wait_ms INTEGER NOT NULL,
  intervention_count INTEGER NOT NULL,
  agent_call_count INTEGER NOT NULL,
  known_cost_usd REAL NOT NULL,
  unknown_cost_calls INTEGER NOT NULL,
  high_critical_caught INTEGER NOT NULL,
  tests_pruned INTEGER NOT NULL,
  checks_run INTEGER,
  checks_passed INTEGER
);

CREATE TABLE IF NOT EXISTS agent_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  call_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  round INTEGER NOT NULL,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  effort TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  cost_usd REAL,
  critical_caught INTEGER NOT NULL DEFAULT 0,
  high_caught INTEGER NOT NULL DEFAULT 0,
  medium_caught INTEGER NOT NULL DEFAULT 0,
  low_caught INTEGER NOT NULL DEFAULT 0,
  tests_pruned INTEGER NOT NULL DEFAULT 0,
  usage_details TEXT,
  num_turns INTEGER,
  phase TEXT NOT NULL DEFAULT 'automated',
  score_given REAL,
  verdict TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS interventions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  kind TEXT NOT NULL,
  prompt_summary TEXT NOT NULL,
  resolution_summary TEXT,
  wait_ms INTEGER NOT NULL,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS replay_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  at TEXT NOT NULL,
  stage TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_stage_metrics_run ON stage_metrics(run_id);
CREATE INDEX IF NOT EXISTS idx_agent_calls_role ON agent_calls(role);
CREATE INDEX IF NOT EXISTS idx_agent_calls_run ON agent_calls(run_id);
CREATE INDEX IF NOT EXISTS idx_replay_events_run ON replay_events(run_id, seq);

CREATE TABLE IF NOT EXISTS rollouts (
  name TEXT PRIMARY KEY,
  description TEXT,
  manifest_path TEXT,
  max_active_leads INTEGER NOT NULL DEFAULT 4,
  max_batch_usd REAL NOT NULL DEFAULT 150,
  max_stack_depth INTEGER NOT NULL DEFAULT 2,
  paused INTEGER NOT NULL DEFAULT 0,
  manifest_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rollout_archives (
  rollout_name TEXT NOT NULL REFERENCES rollouts(name),
  archived_at TEXT NOT NULL,
  note TEXT NOT NULL,
  restored_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_current_archive ON rollout_archives(rollout_name)
  WHERE restored_at IS NULL;

CREATE TABLE IF NOT EXISTS rollout_nodes (
  rollout_name TEXT NOT NULL REFERENCES rollouts(name) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  title TEXT NOT NULL,
  node_type TEXT NOT NULL,
  target TEXT,
  wave INTEGER NOT NULL DEFAULT 0,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  locks_json TEXT NOT NULL DEFAULT '[]',
  stack_on TEXT,
  unlock_on TEXT NOT NULL DEFAULT 'merged',
  complexity TEXT,
  lane TEXT,
  driver TEXT,
  require_tla INTEGER NOT NULL DEFAULT 0,
  ticket_ref TEXT,
  screenshots_json TEXT NOT NULL DEFAULT '[]',
  checklist_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'queued',
  workflow_run_id TEXT,
  work_item TEXT,
  branch TEXT,
  pr_url TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  gate_note TEXT,
  error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (rollout_name, node_id)
);

CREATE TABLE IF NOT EXISTS rollout_attempts (
  rollout_name TEXT NOT NULL, node_id TEXT NOT NULL, reservation_id TEXT UNIQUE NOT NULL,
  PRIMARY KEY (rollout_name,node_id),
  FOREIGN KEY(rollout_name,node_id) REFERENCES rollout_nodes(rollout_name,node_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_rollout_nodes_wave ON rollout_nodes(rollout_name, wave);
`;

export function openTelemetryDb(dbPath: string): DatabaseSync {
  // Create privately before SQLite creates its journal. Preserve existing permissions.
  if (dbPath && dbPath !== ":memory:") {
    try {
      Deno.openSync(dbPath, { write: true, createNew: true, mode: 0o600 }).close();
    } catch (err) {
      if (!(err instanceof Deno.errors.AlreadyExists)) throw err;
    }
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA busy_timeout=5000");
  db.exec(SCHEMA_SQL);
  if (!db.prepare("PRAGMA table_info(stage_metrics)").all().some((c) => c.name === "checks_run")) {
    db.exec("ALTER TABLE stage_metrics ADD COLUMN checks_run INTEGER");
  }
  const runCols = db.prepare("PRAGMA table_info(runs)").all() as Array<{ name: string }>;
  if (!runCols.some((c) => c.name === "delivery_state")) {
    db.exec("ALTER TABLE runs ADD COLUMN delivery_state TEXT");
  }
  const cols = db.prepare("PRAGMA table_info(agent_calls)").all() as Array<{ name: string }>;
  if (!cols.some((c) => c.name === "stage_instance")) {
    db.exec("ALTER TABLE agent_calls ADD COLUMN stage_instance INTEGER");
  }
  if (!cols.some((c) => c.name === "usage_details")) {
    db.exec("ALTER TABLE agent_calls ADD COLUMN usage_details TEXT");
  }
  if (!cols.some((c) => c.name === "num_turns")) {
    db.exec("ALTER TABLE agent_calls ADD COLUMN num_turns INTEGER");
  }
  if (!cols.some((c) => c.name === "phase")) {
    db.exec("ALTER TABLE agent_calls ADD COLUMN phase TEXT NOT NULL DEFAULT 'automated'");
  }
  return db;
}

/**
 * Persists a finalized run, all stage metrics, agent calls, owner interventions,
 * and an ordered `replay_events` stream into SQLite 3 (idempotent per run_id).
 */
export function saveRunToSqlite(
  dbPath: string,
  rawInput: z.input<typeof FinalizeRunInput>,
  observations: Observation[] = [],
) {
  const input = FinalizeRunInput.parse(rawInput);
  const rolled = rollupRunTelemetry(input);
  const db = openTelemetryDb(dbPath);

  const totalInputTokens = rolled.byModel.reduce((a, m) => a + m.inputTokens, 0);
  const totalOutputTokens = rolled.byModel.reduce((a, m) => a + m.outputTokens, 0);

  try {
    db.exec("BEGIN");
    // Delete previous rows for this run_id so re-finalizing is cleanly idempotent.
    db.prepare("DELETE FROM runs WHERE run_id = ?").run(rolled.runId);

    db.prepare(`
      INSERT INTO runs (
        run_id, project, work_item, issue_key, mode, lane, complexity, driver,
        use_council, require_tla, status, delivery_state, active_agent_ms, owner_wait_ms,
        intervention_count, agent_call_count, known_cost_usd, unknown_cost_calls,
        total_input_tokens, total_output_tokens, pr_url, branch, started_at,
        finished_at, raw_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      rolled.runId,
      rolled.path.project,
      rolled.path.workItem,
      rolled.path.issueKey ?? null,
      rolled.path.mode,
      rolled.path.lane,
      rolled.path.complexity,
      rolled.path.driver,
      rolled.path.useCouncil ? 1 : 0,
      rolled.path.requireTla ? 1 : 0,
      rolled.status,
      input.deliveryState ?? null,
      rolled.totals.activeAgentMs,
      rolled.totals.ownerWaitMs,
      rolled.totals.interventionCount,
      rolled.totals.agentCallCount,
      rolled.totals.knownCostUsd,
      rolled.totals.unknownCostCalls,
      totalInputTokens,
      totalOutputTokens,
      rolled.pullRequestUrl,
      rolled.branch,
      rolled.startedAt,
      rolled.finishedAt,
      JSON.stringify(rolled),
    );

    const insertStage = db.prepare(`
      INSERT INTO stage_metrics (
        run_id, stage, round, wall_ms, active_agent_ms, owner_wait_ms,
        intervention_count, agent_call_count, known_cost_usd, unknown_cost_calls,
        high_critical_caught, tests_pruned, checks_run,checks_passed
      ) VALUES (?,?,  ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const stageIds: (number | bigint)[] = [];
    for (const s of rolled.stages) {
      const inserted = insertStage.run(
        rolled.runId,
        s.stage,
        s.round,
        s.wallMs,
        s.activeAgentMs,
        s.ownerWaitMs,
        s.interventionCount,
        s.agentCallCount,
        s.knownCostUsd,
        s.unknownCostCalls,
        s.highCriticalCaught,
        s.testsPruned,
        s.checksRun,
        s.checksPassed === null ? null : s.checksPassed ? 1 : 0,
      );
      stageIds.push(inserted.lastInsertRowid);
    }

    const insertCall = db.prepare(`
      INSERT INTO agent_calls (
        run_id, call_id, stage, round, stage_instance, role, provider, model, effort,
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
        cost_usd, critical_caught, high_caught, medium_caught, low_caught,
        tests_pruned, num_turns, phase, score_given, verdict, started_at, finished_at, usage_details
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertIntervention = db.prepare(`
      INSERT INTO interventions (
        run_id, stage, kind, prompt_summary, resolution_summary, wait_ms, at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    const events: Array<{ at: string; stage: string; eventType: string; payload: unknown }> = [];

    for (const [stageIndex, st] of input.stages.entries()) {
      events.push({
        at: st.startedAt,
        stage: st.stage,
        eventType: "stage.start",
        payload: { round: st.round },
      });

      for (const c of st.agentCalls) {
        insertCall.run(
          rolled.runId,
          c.callId,
          st.stage,
          st.round,
          stageIds[stageIndex],
          c.role,
          c.provider,
          c.model,
          c.effort,
          c.inputTokens,
          c.outputTokens,
          c.cacheReadTokens,
          c.cacheWriteTokens,
          c.costUsd,
          c.findingsRaised?.critical ?? 0,
          c.findingsRaised?.high ?? 0,
          c.findingsRaised?.medium ?? 0,
          c.findingsRaised?.low ?? 0,
          c.testsPruned ?? 0,
          c.numTurns ?? null,
          c.phase ?? "automated",
          c.scoreGiven ?? null,
          c.verdict ?? null,
          c.startedAt,
          c.finishedAt,
          c.usageDetails ? JSON.stringify(c.usageDetails) : null,
        );
        events.push({
          at: c.startedAt,
          stage: st.stage,
          eventType: "agent.call",
          payload: {
            callId: c.callId,
            role: c.role,
            provider: c.provider,
            model: c.model,
            effort: c.effort,
            costUsd: c.costUsd,
            scoreGiven: c.scoreGiven ?? null,
            verdict: c.verdict ?? null,
            findingsRaised: c.findingsRaised ?? null,
            testsPruned: c.testsPruned ?? 0,
          },
        });
      }

      for (const iv of st.interventions) {
        insertIntervention.run(
          rolled.runId,
          st.stage,
          iv.kind,
          iv.promptSummary,
          iv.resolutionSummary ?? null,
          iv.waitMs,
          iv.at,
        );
        events.push({
          at: iv.at,
          stage: st.stage,
          eventType: "owner.intervention",
          payload: iv,
        });
      }

      events.push({
        at: st.finishedAt,
        stage: st.stage,
        eventType: "stage.end",
        payload: { round: st.round, checksRun: st.checksRun, checksPassed: st.checksPassed },
      });
    }

    events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const insertEvent = db.prepare(`
      INSERT INTO replay_events (run_id, seq, at, stage, event_type, payload_json)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    events.forEach((ev, idx) => {
      insertEvent.run(
        rolled.runId,
        idx + 1,
        ev.at,
        ev.stage,
        ev.eventType,
        JSON.stringify(ev.payload),
      );
    });

    recordFormal(db, rolled.runId, observations);
    db.exec("COMMIT");
    return rolled;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  } finally {
    db.close();
  }
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

export interface CostSplit {
  tokenCostUsd: number;
  cacheReadCostUsd: number;
  cacheWriteCostUsd: number;
}

/**
 * Splits a call's exact reported `cost_usd` into uncached token cost (in + out),
 * cache read cost, and cache write cost using standard relative token weights
 * (input: 1.0x, output: 5.0x, cache_read: 0.1x, cache_write: 1.25x), reconciled
 * proportionally so the three parts always sum to the exact reported cost.
 */
export function splitTokenAndCacheCost(call: {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  cost_usd?: number | null;
}): CostSplit {
  const cost = Number(call.cost_usd ?? 0);
  if (!Number.isFinite(cost) || cost <= 0) {
    return { tokenCostUsd: 0, cacheReadCostUsd: 0, cacheWriteCostUsd: 0 };
  }
  const wToken = Number(call.input_tokens ?? 0) * 1.0 + Number(call.output_tokens ?? 0) * 5.0;
  const wRead = Number(call.cache_read_tokens ?? 0) * 0.1;
  const wWrite = Number(call.cache_write_tokens ?? 0) * 1.25;
  const totalW = wToken + wRead + wWrite;
  if (totalW <= 0) {
    return { tokenCostUsd: cost, cacheReadCostUsd: 0, cacheWriteCostUsd: 0 };
  }
  const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
  return {
    tokenCostUsd: round6(cost * (wToken / totalW)),
    cacheReadCostUsd: round6(cost * (wRead / totalW)),
    cacheWriteCostUsd: round6(cost * (wWrite / totalW)),
  };
}

/**
 * Queries aggregate analytics for the local dashboard:
 * - Totals, median cost, total tokens, total owner wait
 * - Role ROI (which agent catches the most High/Critical bugs & prunes low-value tests)
 * - Min-score friction (how often a council call had 0 C/H findings yet scored < 8)
 * - Breakdown by lane / complexity / driver
 * - Recent runs list
 */
export function queryDashboardSummary(dbPath: string) {
  const db = openTelemetryDb(dbPath);
  try {
    const runs = db.prepare(`
      SELECT run_id, project, work_item, issue_key, mode, lane, complexity, driver,
             status, delivery_state, active_agent_ms, owner_wait_ms, intervention_count, known_cost_usd,
             unknown_cost_calls, total_input_tokens, total_output_tokens, pr_url, started_at
      FROM runs
      ORDER BY started_at DESC,run_id
    `).all() as Array<Record<string, unknown>>;

    // Compute median across all runs with known spend > 0 (don't drop runs
    // just because a subscription-backed CLI call like Gemini `agy` has cost_usd = null).
    const costs = runs
      .map((r) => Number(r.known_cost_usd))
      .filter((c) => Number.isFinite(c) && c > 0);

    const totalInputTokens = runs.reduce((a, r) => a + Number(r.total_input_tokens), 0);
    const totalOutputTokens = runs.reduce((a, r) => a + Number(r.total_output_tokens), 0);
    const totalOwnerWaitMs = runs.reduce((a, r) => a + Number(r.owner_wait_ms), 0);
    const totalKnownCostUsd = Math.round(
      runs.reduce((a, r) => a + Number(r.known_cost_usd), 0) * 1_000_000,
    ) / 1_000_000;

    // Aggregate per-run and overall token vs. cache cost breakdown from agent_calls.
    const allCalls = db.prepare(`
      SELECT run_id, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd
      FROM agent_calls
    `).all() as Array<{
      run_id: string;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      cache_write_tokens: number | null;
      cost_usd: number | null;
    }>;

    const perRunSplit = new Map<
      string,
      {
        tokenCostUsd: number;
        cacheReadCostUsd: number;
        cacheWriteCostUsd: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
      }
    >();
    let totalTokenCostUsd = 0;
    let totalCacheReadCostUsd = 0;
    let totalCacheWriteCostUsd = 0;
    let totalCacheReadTokens = 0;
    let totalCacheWriteTokens = 0;

    for (const c of allCalls) {
      const sp = splitTokenAndCacheCost(c);
      const cr = Number(c.cache_read_tokens ?? 0);
      const cw = Number(c.cache_write_tokens ?? 0);
      totalTokenCostUsd += sp.tokenCostUsd;
      totalCacheReadCostUsd += sp.cacheReadCostUsd;
      totalCacheWriteCostUsd += sp.cacheWriteCostUsd;
      totalCacheReadTokens += cr;
      totalCacheWriteTokens += cw;

      const cur = perRunSplit.get(c.run_id) ?? {
        tokenCostUsd: 0,
        cacheReadCostUsd: 0,
        cacheWriteCostUsd: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      };
      cur.tokenCostUsd += sp.tokenCostUsd;
      cur.cacheReadCostUsd += sp.cacheReadCostUsd;
      cur.cacheWriteCostUsd += sp.cacheWriteCostUsd;
      cur.cacheReadTokens += cr;
      cur.cacheWriteTokens += cw;
      perRunSplit.set(c.run_id, cur);
    }

    const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
    const enrichedRuns: Array<Record<string, unknown>> = runs.map((r) => {
      const sp = perRunSplit.get(String(r.run_id));
      return {
        ...r,
        token_cost_usd: round6(sp?.tokenCostUsd ?? 0),
        cache_read_cost_usd: round6(sp?.cacheReadCostUsd ?? 0),
        cache_write_cost_usd: round6(sp?.cacheWriteCostUsd ?? 0),
        total_cache_read_tokens: sp?.cacheReadTokens ?? 0,
        total_cache_write_tokens: sp?.cacheWriteTokens ?? 0,
      };
    });

    const roleRoi = db.prepare(`
      SELECT role,
             COUNT(*) AS calls,
             ROUND(COALESCE(SUM(cost_usd), 0), 4) AS known_cost_usd,
             SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unknown_cost_calls,
             SUM(critical_caught + high_caught) AS high_critical_caught,
             SUM(medium_caught) AS medium_caught,
             SUM(tests_pruned) AS tests_pruned,
             ROUND(AVG(num_turns), 1) AS avg_turns,
             ROUND(AVG(COALESCE(cache_read_tokens, 0)) / 1000000.0, 2) AS avg_cache_read_m,
             ROUND(AVG(score_given), 2) AS avg_score
      FROM agent_calls
      GROUP BY role
      ORDER BY high_critical_caught DESC, tests_pruned DESC, known_cost_usd DESC
    `).all();

    // Min-score friction: council reviews with 0 C/H findings that still scored < 8.
    const minScoreFriction = db.prepare(`
      SELECT COUNT(*) AS count
      FROM agent_calls
      WHERE stage = 'council'
        AND (critical_caught + high_caught) = 0
        AND score_given IS NOT NULL
        AND score_given < 8
    `).get() as { count: number };

    const byPath = db.prepare(`
      SELECT mode, lane, complexity, driver,
             COUNT(*) AS runs,
             ROUND(AVG(known_cost_usd), 4) AS avg_cost_usd,
             ROUND(AVG(active_agent_ms) / 1000.0, 1) AS avg_agent_sec,
             ROUND(AVG(owner_wait_ms) / 1000.0, 1) AS avg_owner_wait_sec,
             ROUND(AVG(intervention_count), 2) AS avg_interventions
      FROM runs
      GROUP BY mode, lane, complexity, driver
      ORDER BY runs DESC
    `).all();

    // Factory Evals: Repair ROI (High-Value vs. Polish-Only), First-Pass Approval %,
    // Cache-Read Trend (early vs. recent runs), and Failure count.
    const failedCheckRuns = new Set<string>();
    const failedStages = db.prepare(
      "SELECT DISTINCT run_id FROM stage_metrics WHERE checks_passed = 0",
    ).all() as Array<{ run_id: string }>;
    for (const fs of failedStages) failedCheckRuns.add(fs.run_id);

    const detailedCalls = db.prepare(`
      SELECT run_id, role, stage, round, started_at,finished_at,usage_details,cost_usd, critical_caught, high_caught, score_given, verdict
      FROM agent_calls
      ORDER BY started_at ASC, id ASC
    `).all() as Array<{
      started_at: string;
      finished_at: string;
      usage_details: string | null;
      run_id: string;
      role: string;
      stage: string;
      round: number;
      cost_usd: number | null;
      critical_caught: number;
      high_caught: number;
      score_given: number | null;
      verdict: string | null;
    }>;

    const callsByRun = new Map<string, typeof detailedCalls>();
    for (const c of detailedCalls) {
      const list = callsByRun.get(c.run_id) ?? [];
      list.push(c);
      callsByRun.set(c.run_id, list);
    }

    let evaluatedRuns = 0;
    let firstPassApproved = 0;
    let hvRuns = 0;
    let hvCalls = 0;
    let hvCost = 0;
    const scoreSpreads: number[] = [];
    const hvTickets: string[] = [];
    let polishRuns = 0;
    let polishCalls = 0;
    let polishCost = 0;
    const polishTickets: string[] = [];

    for (const r of enrichedRuns) {
      const rid = String(r.run_id);
      const label = String(r.issue_key || r.work_item);
      const rCalls = callsByRun.get(rid) ?? [];
      const reviews = rCalls.filter((c) =>
        c.stage === "council" || c.stage === "verify" || c.role.startsWith("council:") ||
        c.role === "outcome-verifier"
      );
      const repairs = rCalls.filter((c) => c.role.startsWith("implementer:repair"));

      if (reviews.length > 0) {
        evaluatedRuns++;
        const totalCh = reviews.reduce(
          (a, c) => a + (c.critical_caught ?? 0) + (c.high_caught ?? 0),
          0,
        );
        const scores = reviews.map((c) => c.score_given).filter((s): s is number => s !== null);
        const minScore = scores.length > 0 ? Math.min(...scores) : null;
        const maxScore = scores.length > 0 ? Math.max(...scores) : null;
        const hadRevise = reviews.some((c) => c.verdict === "revise" || c.verdict === "fail");

        if (
          r.status === "done" && reviews.every((c) =>
            c.round === 1 && c.score_given !== null && c.score_given >= 8 &&
            (c.verdict === "approve" || c.verdict === "pass")
          ) && totalCh === 0 && !hadRevise &&
          repairs.length === 0
        ) {
          firstPassApproved++;
        }

        if (repairs.length > 0) {
          const repCost = repairs.reduce((a, c) =>
            a + Number(c.cost_usd ?? 0), 0);
          const isHighValue = failedCheckRuns.has(rid) || repairs.some((c) =>
            c.role === "implementer:repair-mechanical"
          ) || totalCh > 0 || hadRevise || (minScore !== null && minScore < 8);
          if (isHighValue) {
            hvRuns++;
            hvCalls += repairs.length;
            hvCost += repCost;
            hvTickets.push(label);
            if (minScore !== null && maxScore !== null && scores.length > 1) {
              scoreSpreads.push(maxScore - minScore);
            }
          } else {
            // Unknown review evidence cannot establish a cosmetic-only repair.
            if (
              r.status !== "done" ||
              (r.delivery_state && !["verified", "pr-ready"].includes(String(r.delivery_state)))
            ) continue;
            const initial = reviews.filter((c) => c.round === 1);
            const firstRepair = Math.min(...repairs.map((c) => Date.parse(c.started_at)));
            if (
              !initial.length || !initial.every((c) => Date.parse(c.finished_at) <= firstRepair) ||
              !reviews.every((c) => {
                if (c.usage_details) {
                  try {
                    const code = JSON.parse(c.usage_details)?.exitCode;
                    if (code != null && code !== 0) return false;
                  } catch {
                    return false;
                  }
                }
                return c.round > 0 && c.score_given !== null && c.score_given >= 8 &&
                  (c.verdict === "approve" || c.verdict === "pass");
              })
            ) continue;
            polishRuns++;
            polishCalls += repairs.length;
            polishCost += repCost;
            polishTickets.push(label);
          }
        }
      }
    }

    // Cache-read trend: chronological first half vs. second half of priced runs.
    const chronoPriced = [...enrichedRuns]
      .reverse()
      .filter((r) => Number(r.known_cost_usd) > 0);
    const half = Math.floor(chronoPriced.length / 2);
    const avgCrPct = (slice: typeof chronoPriced) => {
      if (slice.length === 0) return null;
      const sum = slice.reduce(
        (a, r) => a + (Number(r.cache_read_cost_usd) / Number(r.known_cost_usd)) * 100,
        0,
      );
      return Math.round((sum / slice.length) * 10) / 10;
    };
    const earlyCrPct = half > 0 ? avgCrPct(chronoPriced.slice(0, half)) : null;
    const recentCrPct = half > 0 ? avgCrPct(chronoPriced.slice(half)) : null;

    const failedRuns = enrichedRuns
      .filter((r) => String(r.status) === "failed")
      .map((r) => ({
        runId: String(r.run_id),
        issueKey: String(r.issue_key || r.work_item),
        workItem: String(r.work_item),
        costUsd: round6(Number(r.known_cost_usd ?? 0)),
      }));

    const roleTrend = (whereSql: string) => {
      const rows = db.prepare(`
        SELECT a.cache_read_tokens, a.num_turns
        FROM agent_calls a
        JOIN runs r ON r.run_id = a.run_id
        WHERE a.provider = 'anthropic' AND (${whereSql})
        ORDER BY r.started_at ASC, a.started_at ASC
      `).all() as Array<{ cache_read_tokens: number | null; num_turns: number | null }>;
      if (rows.length < 2) {
        const cr = rows.length
          ? Math.round((Number(rows[0].cache_read_tokens ?? 0) / 1e6) * 100) / 100
          : null;
        const t = rows.length && rows[0].num_turns != null ? Number(rows[0].num_turns) : null;
        return {
          count: rows.length,
          earlyAvgCrM: null,
          recentAvgCrM: cr,
          earlyAvgTurns: null,
          recentAvgTurns: t,
        };
      }
      const split = rows.length >= 6 ? rows.length - 3 : Math.floor(rows.length / 2);
      const avgCr = (s: typeof rows) =>
        Math.round(
          (s.reduce((a, x) => a + Number(x.cache_read_tokens ?? 0), 0) / s.length / 1e6) * 100,
        ) / 100;
      const avgTurns = (s: typeof rows) => {
        const withT = s.filter((x) => x.num_turns != null && Number(x.num_turns) > 0);
        return withT.length
          ? Math.round((withT.reduce((a, x) => a + Number(x.num_turns), 0) / withT.length) * 10) /
            10
          : null;
      };
      const early = rows.slice(0, split);
      const recent = rows.slice(split);
      return {
        count: rows.length,
        earlyAvgCrM: avgCr(early),
        recentAvgCrM: avgCr(recent),
        earlyAvgTurns: avgTurns(early),
        recentAvgTurns: avgTurns(recent),
      };
    };

    const smallRunsChrono = chronoPriced.filter((r) => String(r.complexity) === "small");
    const smallSplit = smallRunsChrono.length >= 4
      ? smallRunsChrono.length - 2
      : Math.floor(smallRunsChrono.length / 2);
    const avgField = (slice: typeof smallRunsChrono, fn: (r: Record<string, unknown>) => number) =>
      slice.length
        ? Math.round((slice.reduce((a, r) => a + fn(r), 0) / slice.length) * 100) / 100
        : null;

    const turnEfficiency = {
      lead: { ...roleTrend("a.role = 'lead'"), targetTurns: 15 },
      implementer: { ...roleTrend("a.role LIKE 'implementer:%'"), targetTurns: 20 },
      smallTickets: {
        count: smallRunsChrono.length,
        earlyAvgCostUsd: smallSplit > 0
          ? avgField(smallRunsChrono.slice(0, smallSplit), (r) => Number(r.known_cost_usd ?? 0))
          : null,
        recentAvgCostUsd: smallSplit > 0
          ? avgField(smallRunsChrono.slice(smallSplit), (r) => Number(r.known_cost_usd ?? 0))
          : avgField(smallRunsChrono, (r) => Number(r.known_cost_usd ?? 0)),
        earlyAvgCrM: smallSplit > 0
          ? avgField(
            smallRunsChrono.slice(0, smallSplit),
            (r) => Number(r.total_cache_read_tokens ?? 0) / 1e6,
          )
          : null,
        recentAvgCrM: smallSplit > 0
          ? avgField(
            smallRunsChrono.slice(smallSplit),
            (r) => Number(r.total_cache_read_tokens ?? 0) / 1e6,
          )
          : avgField(smallRunsChrono, (r) => Number(r.total_cache_read_tokens ?? 0) / 1e6),
      },
    };

    const phaseRows = db.prepare(`
      SELECT run_id, phase, COUNT(*) AS calls, ROUND(COALESCE(SUM(cost_usd), 0), 4) AS cost_usd
      FROM agent_calls
      GROUP BY run_id, phase
    `).all() as Array<{ run_id: string; phase: string; calls: number; cost_usd: number }>;

    const postWfByRun = new Map<string, { calls: number; costUsd: number }>();
    let automatedCostUsd = 0;
    let postWorkflowCostUsd = 0;
    let postWorkflowCalls = 0;
    for (const pr of phaseRows) {
      if (pr.phase === "post-workflow") {
        postWorkflowCostUsd += Number(pr.cost_usd ?? 0);
        postWorkflowCalls += Number(pr.calls ?? 0);
        postWfByRun.set(pr.run_id, {
          calls: Number(pr.calls ?? 0),
          costUsd: Number(pr.cost_usd ?? 0),
        });
      } else {
        automatedCostUsd += Number(pr.cost_usd ?? 0);
      }
    }

    const finalReviewByRun = new Map<string, string>();
    const reviewCountByRun = new Map<string, number>();
    const revOrder = db.prepare(`
      SELECT run_id, verdict FROM agent_calls
      WHERE stage IN ('council', 'verify') AND verdict IS NOT NULL
      ORDER BY started_at ASC, id ASC
    `).all() as Array<{ run_id: string; verdict: string }>;
    for (const rv of revOrder) {
      finalReviewByRun.set(rv.run_id, rv.verdict);
      reviewCountByRun.set(rv.run_id, (reviewCountByRun.get(rv.run_id) ?? 0) + 1);
    }

    const isAutonomousRun = (r: Record<string, unknown>): boolean => {
      const rid = String(r.run_id);
      if (String(r.status) !== "done") return false;
      if ((postWfByRun.get(rid)?.calls ?? 0) > 0) return false;
      if (failedCheckRuns.has(rid)) return false;
      const ds = r.delivery_state ? String(r.delivery_state) : null;
      // Require explicit authoritative pr-ready evidence; historical runs
      // without delivery_state are counted separately as legacyUnverifiedRuns.
      return ds === "pr-ready";
    };

    const finishedRuns = enrichedRuns.filter((r) =>
      String(r.status) !== "running" && r.lane !== "design-only"
    );
    const legacyUnverifiedRuns = finishedRuns.filter((r) => !r.delivery_state).length;
    const verifiedSchemaRuns = finishedRuns.filter((r) => Boolean(r.delivery_state));
    let autonomousRuns = 0;
    const latestFinishedByTicket = new Map<string, Record<string, unknown>>();
    for (const r of verifiedSchemaRuns) {
      if (isAutonomousRun(r)) autonomousRuns++;
      const ticketKey = JSON.stringify([r.project, r.work_item]);
      if (!latestFinishedByTicket.has(ticketKey)) {
        latestFinishedByTicket.set(ticketKey, r);
      }
    }
    let autonomousTickets = 0;
    for (const latest of latestFinishedByTicket.values()) {
      if (isAutonomousRun(latest)) autonomousTickets++;
    }
    const uniqueTickets = latestFinishedByTicket.size;

    const autonomousCompletion = {
      autonomousRuns,
      evaluatedRuns: verifiedSchemaRuns.length,
      legacyUnverifiedRuns,
      ratePct: verifiedSchemaRuns.length > 0
        ? Math.round((autonomousRuns / verifiedSchemaRuns.length) * 100)
        : 0,
      autonomousTickets,
      uniqueTickets,
      ticketRatePct: uniqueTickets > 0 ? Math.round((autonomousTickets / uniqueTickets) * 100) : 0,
      automatedCostUsd: round6(automatedCostUsd),
      postWorkflowCostUsd: round6(postWorkflowCostUsd),
      postWorkflowCalls,
    };

    const evals = {
      autonomousCompletion,
      firstPassApproval: {
        approvedRuns: firstPassApproved,
        evaluatedRuns,
        ratePct: evaluatedRuns > 0 ? Math.round((firstPassApproved / evaluatedRuns) * 100) : 0,
      },
      highValueRepairs: {
        runs: hvRuns,
        calls: hvCalls,
        costUsd: round6(hvCost),
        avgScoreSpread: scoreSpreads.length > 0
          ? Math.round((scoreSpreads.reduce((a, b) => a + b, 0) / scoreSpreads.length) * 10) / 10
          : null,
        tickets: hvTickets,
      },
      polishOnlyRepairs: {
        runs: polishRuns,
        calls: polishCalls,
        costUsd: round6(polishCost),
        tickets: polishTickets,
      },
      cacheReadTrend: {
        earlyPct: earlyCrPct,
        recentPct: recentCrPct,
        deltaPct: earlyCrPct !== null && recentCrPct !== null
          ? Math.round((recentCrPct - earlyCrPct) * 10) / 10
          : null,
      },
      turnEfficiency,
      failedRuns,
    };

    return {
      totals: {
        runCount: runs.length,
        medianCostUsd: median(costs),
        totalKnownCostUsd,
        totalTokenCostUsd: round6(totalTokenCostUsd),
        totalCacheReadCostUsd: round6(totalCacheReadCostUsd),
        totalCacheWriteCostUsd: round6(totalCacheWriteCostUsd),
        totalInputTokens,
        totalOutputTokens,
        totalCacheReadTokens,
        totalCacheWriteTokens,
        totalOwnerWaitMs,
        minScoreFrictionCount: Number(minScoreFriction?.count ?? 0),
      },
      formal: formalReport(db),
      evals,
      roleRoi,
      byPath,
      runs: enrichedRuns.slice(0, 100),
    };
  } finally {
    db.close();
  }
}

export function getRunReplay(dbPath: string, runId: string) {
  const db = openTelemetryDb(dbPath);
  try {
    const run = db.prepare("SELECT * FROM runs WHERE run_id = ?").get(runId) as
      | Record<string, unknown>
      | undefined;
    if (!run) return null;

    const stages = db.prepare(
      "SELECT * FROM stage_metrics WHERE run_id = ? ORDER BY id ASC",
    ).all(runId);

    const agentCalls = (db.prepare(
      "SELECT * FROM agent_calls WHERE run_id = ? ORDER BY started_at ASC, id ASC",
    ).all(runId) as Array<Record<string, unknown>>).map((c) => {
      const sp = splitTokenAndCacheCost(
        c as {
          input_tokens?: number | null;
          output_tokens?: number | null;
          cache_read_tokens?: number | null;
          cache_write_tokens?: number | null;
          cost_usd?: number | null;
        },
      );
      return {
        ...c,
        token_cost_usd: sp.tokenCostUsd,
        cache_read_cost_usd: sp.cacheReadCostUsd,
        cache_write_cost_usd: sp.cacheWriteCostUsd,
      };
    });

    const round6 = (n: number) => Math.round(n * 1_000_000) / 1_000_000;
    const costBreakdown = {
      tokenCostUsd: round6(agentCalls.reduce((a, c) => a + Number(c.token_cost_usd ?? 0), 0)),
      cacheReadCostUsd: round6(
        agentCalls.reduce((a, c) => a + Number(c.cache_read_cost_usd ?? 0), 0),
      ),
      cacheWriteCostUsd: round6(
        agentCalls.reduce((a, c) => a + Number(c.cache_write_cost_usd ?? 0), 0),
      ),
      cacheReadTokens: agentCalls.reduce(
        (a, c) => a + Number((c as Record<string, unknown>).cache_read_tokens ?? 0),
        0,
      ),
      cacheWriteTokens: agentCalls.reduce(
        (a, c) => a + Number((c as Record<string, unknown>).cache_write_tokens ?? 0),
        0,
      ),
    };

    const interventions = db.prepare(
      "SELECT * FROM interventions WHERE run_id = ? ORDER BY at ASC, id ASC",
    ).all(runId);

    const events = db.prepare(
      "SELECT seq, at, stage, event_type, payload_json FROM replay_events WHERE run_id = ? ORDER BY seq ASC",
    ).all(runId) as Array<{
      seq: number;
      at: string;
      stage: string;
      event_type: string;
      payload_json: string;
    }>;

    return {
      run,
      formal: formalReport(db, runId),
      costBreakdown,
      stages,
      agentCalls,
      interventions,
      events: events.map((e) => ({
        seq: e.seq,
        at: e.at,
        stage: e.stage,
        eventType: e.event_type,
        payload: JSON.parse(e.payload_json),
      })),
    };
  } finally {
    db.close();
  }
}

export interface RolloutNodeView {
  id: string;
  title: string;
  type: "ticket" | "gate";
  target: string | null;
  wave: number;
  dependsOn: string[];
  locks: string[];
  stackOn: string | null;
  unlockOn: string;
  complexity: string | null;
  lane: string | null;
  driver: string | null;
  requireTla: boolean;
  ticketRef: string | null;
  screenshots: string[];
  checklist: string[];
  status: string;
  workflowRunId: string | null;
  workItem: string | null;
  branch: string | null;
  prUrl: string | null;
  costUsd: number;
  gateNote: string | null;
  error: string | null;
  updatedAt: string;
}

export function listRollouts(dbPath: string, archived = false) {
  const db = openTelemetryDb(dbPath);
  try {
    const rollouts = db.prepare(`
      SELECT name, description, manifest_path, max_active_leads, max_batch_usd,
             max_stack_depth, paused, created_at, updated_at,h.archived_at
      FROM rollouts r LEFT JOIN rollout_archives h ON h.rollout_name=r.name AND h.restored_at IS NULL
      WHERE (h.archived_at IS NOT NULL)=?
      ORDER BY updated_at DESC
    `).all(+archived) as Array<{
      archived_at: string | null;
      name: string;
      description: string | null;
      manifest_path: string | null;
      max_active_leads: number;
      max_batch_usd: number;
      max_stack_depth: number;
      paused: number;
      created_at: string;
      updated_at: string;
    }>;

    return rollouts.map((r) => {
      const stats = db.prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status IN ('merged', 'gate-passed') THEN 1 ELSE 0 END) AS done,
          SUM(CASE WHEN status IN ('running', 'awaiting-design') THEN 1 ELSE 0 END) AS active_leads,
          SUM(CASE WHEN status IN ('awaiting-design', 'gate-waiting') THEN 1 ELSE 0 END) AS waiting_decisions,
          COALESCE(SUM(cost_usd), 0) AS total_spent_usd
        FROM rollout_nodes
        WHERE rollout_name = ?
      `).get(r.name) as {
        total: number;
        done: number;
        active_leads: number;
        waiting_decisions: number;
        total_spent_usd: number;
      };
      return {
        name: r.name,
        description: r.description,
        manifestPath: r.manifest_path,
        maxActiveLeads: r.max_active_leads,
        maxBatchUsd: r.max_batch_usd,
        maxStackDepth: r.max_stack_depth,
        paused: r.paused === 1,
        totalNodes: Number(stats.total ?? 0),
        doneNodes: Number(stats.done ?? 0),
        archivedAt: r.archived_at,
        activeLeads: archived ? 0 : Number(stats.active_leads ?? 0),
        waitingDecisions: archived ? 0 : Number(stats.waiting_decisions ?? 0),
        totalSpentUsd: Math.round(Number(stats.total_spent_usd ?? 0) * 10000) / 10000,
        updatedAt: r.updated_at,
      };
    });
  } finally {
    db.close();
  }
}

export function getRolloutDetail(dbPath: string, name: string) {
  const db = openTelemetryDb(dbPath);
  try {
    const r = db.prepare(`
      SELECT name, description, manifest_path, max_active_leads, max_batch_usd,
             max_stack_depth, paused, created_at, updated_at,h.archived_at
      FROM rollouts r LEFT JOIN rollout_archives h ON h.rollout_name=r.name AND h.restored_at IS NULL
      WHERE name = ?
    `).get(name) as
      | {
        archived_at: string | null;
        name: string;
        description: string | null;
        manifest_path: string | null;
        max_active_leads: number;
        max_batch_usd: number;
        max_stack_depth: number;
        paused: number;
        created_at: string;
        updated_at: string;
      }
      | undefined;
    if (!r) return null;

    const rows = db.prepare(`
      SELECT * FROM rollout_nodes
      WHERE rollout_name = ?
      ORDER BY wave ASC, rowid ASC
    `).all(name) as Array<Record<string, unknown>>;

    const nodes: RolloutNodeView[] = rows.map((row) => ({
      id: String(row.node_id),
      title: String(row.title),
      type: row.node_type === "gate" ? "gate" : "ticket",
      target: row.target ? String(row.target) : null,
      wave: Number(row.wave ?? 0),
      dependsOn: JSON.parse(String(row.depends_on_json ?? "[]")),
      locks: JSON.parse(String(row.locks_json ?? "[]")),
      stackOn: row.stack_on ? String(row.stack_on) : null,
      unlockOn: String(row.unlock_on ?? "merged"),
      complexity: row.complexity ? String(row.complexity) : null,
      lane: row.lane ? String(row.lane) : null,
      driver: row.driver ? String(row.driver) : null,
      requireTla: Number(row.require_tla ?? 0) === 1,
      ticketRef: row.ticket_ref ? String(row.ticket_ref) : null,
      screenshots: JSON.parse(String(row.screenshots_json ?? "[]")),
      checklist: JSON.parse(String(row.checklist_json ?? "[]")),
      status: String(row.status),
      workflowRunId: row.workflow_run_id ? String(row.workflow_run_id) : null,
      workItem: row.work_item ? String(row.work_item) : null,
      branch: row.branch ? String(row.branch) : null,
      prUrl: row.pr_url ? String(row.pr_url) : null,
      costUsd: Number(row.cost_usd ?? 0),
      gateNote: row.gate_note ? String(row.gate_note) : null,
      error: row.error ? String(row.error) : null,
      updatedAt: String(row.updated_at),
    }));

    const heldLocks: Record<string, string> = {};
    let activeLeads = 0;
    let totalSpentUsd = 0;
    for (const n of nodes) {
      totalSpentUsd += n.costUsd;
      if (n.type === "ticket" && (n.status === "running" || n.status === "awaiting-design")) {
        activeLeads++;
      }
      if (
        n.type === "ticket" &&
        (n.status === "running" || n.status === "awaiting-design" || n.status === "pr-ready")
      ) {
        for (const lock of n.locks) {
          if (!heldLocks[lock]) heldLocks[lock] = n.id;
        }
      }
    }

    const waveMap = new Map<number, RolloutNodeView[]>();
    for (const n of nodes) {
      if (!waveMap.has(n.wave)) waveMap.set(n.wave, []);
      waveMap.get(n.wave)!.push(n);
    }
    const waves = [...waveMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([wave, waveNodes]) => ({ wave, nodes: waveNodes }));

    return {
      name: r.name,
      description: r.description,
      manifestPath: r.manifest_path,
      maxActiveLeads: r.max_active_leads,
      maxBatchUsd: r.max_batch_usd,
      maxStackDepth: r.max_stack_depth,
      paused: r.paused === 1,
      archivedAt: r.archived_at,
      activeLeads: r.archived_at ? 0 : activeLeads,
      totalSpentUsd: Math.round(totalSpentUsd * 10000) / 10000,
      heldLocks: r.archived_at ? {} : heldLocks,
      waves,
      nodes,
      updatedAt: r.updated_at,
    };
  } finally {
    db.close();
  }
}

/** A history import may finish a uniquely bound active attempt. Only the launcher can claim one. */
export function reconcileAttempt(
  db: DatabaseSync,
  run: string,
  work: string,
  state: string,
  delivery?: string | null,
  reservation?: string,
) {
  const next = ["canceled", "cancelled", "failed"].includes(state)
    ? "failed"
    : delivery === "changes-required" || delivery === "review-incomplete"
    ? "blocked"
    : delivery === "pr-ready"
    ? "pr-ready"
    : "running";
  // Compare and bind in one statement. A restart replaces its reservation atomically.
  return db.prepare(`WITH candidates AS (
  SELECT n.rowid id FROM rollout_nodes n LEFT JOIN rollout_attempts a USING(rollout_name,node_id)
  WHERE (workflow_run_id=? OR (workflow_run_id IS NULL AND a.reservation_id=?))
    AND NOT EXISTS (SELECT 1 FROM rollout_archives h WHERE h.rollout_name=n.rollout_name AND h.restored_at IS NULL)
  ) UPDATE rollout_nodes SET status=?,workflow_run_id=?,updated_at=?,
  cost_usd=max(cost_usd,(SELECT round(coalesce(sum(known_cost_usd),0),4) FROM runs
  WHERE project=(SELECT project FROM runs WHERE run_id=?) AND work_item=?))
  WHERE status IN ('running','awaiting-design') AND node_type='ticket' AND work_item=?
  AND rowid=(SELECT min(id) FROM candidates HAVING count(*)=1)`)
    .run(run, reservation || null, next, run, new Date().toISOString(), run, work, work).changes;
}
