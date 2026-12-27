import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { z } from "npm:zod@4.3.6";
import type { BatchRow } from "./reconcile.ts";

const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const label = z.string().regex(/^[\w.-]{1,128}$/);
const result = z.object({
  commitSha: z.string().regex(/^[a-f0-9]{40}$/),
  phase: z.enum(["pre-review", "final"]).optional(),
  failedGates: z.array(z.object({ id: z.string() })).default([]),
  receipts: z.array(z.unknown()),
});
const check = z.object({
  id: label,
  kind: label,
  command: z.string().min(1),
  commitSha: z.string(),
  durationMs: z.number().int().nonnegative(),
  exitCode: z.number().int(),
  skippedReason: z.undefined().optional(),
  testCount: z.number().nullable().optional(),
  selection: z.object({ category: label }).optional(),
  diagnostics: z.object({ failureKind: z.string().optional() }).optional(),
});
type Run = {
  runId: string;
  inputs?: { workItem?: string; kitBehaviorName?: string };
};
export function saveVerification(
  db: DatabaseSync,
  batch: BatchRow[],
  history: Run[],
) {
  const runs = new Map(history.map((r) => [r.runId, r.inputs]));
  db.exec(`CREATE TABLE IF NOT EXISTS verification_checks (
    receipt TEXT PRIMARY KEY, run_id TEXT NOT NULL, ticket TEXT NOT NULL, sha TEXT NOT NULL,
    at TEXT NOT NULL, phase TEXT NOT NULL, gate TEXT NOT NULL, category TEXT NOT NULL,
    fingerprint TEXT NOT NULL, duration_ms INTEGER NOT NULL, result TEXT NOT NULL,
    repeatable INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS verification_date ON verification_checks(at);`);
  const save = db.prepare(
    "INSERT OR IGNORE INTO verification_checks VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  db.exec("BEGIN");
  try {
    for (const row of batch) {
      if (!row.run || !Number.isFinite(Date.parse(row.createdAt))) continue;
      const inputs = runs.get(row.run), item = inputs?.workItem;
      if (!item || !label.safeParse(item).success) continue;
      const base = inputs?.kitBehaviorName ?? "factory-kit-delivery";
      if (row.model !== base && row.model !== base + "-" + item) continue;
      const phase = row.name === "gates-" + item
        ? "final"
        : row.name === "pre-gates-" + item
        ? "pre-review"
        : null;
      if (!phase) continue;
      const parsed = result.safeParse(row.content);
      if (!parsed.success) continue;
      const content = parsed.data;
      if (content.phase && content.phase !== phase) continue;
      for (const raw of content.receipts) {
        const ok = check.safeParse(raw);
        if (!ok.success) continue;
        const g = ok.data;
        if (g.commitSha !== content.commitSha) continue;
        const failed = g.exitCode !== 0 || content.failedGates.some((f) => f.id === g.id) ||
          (g.kind === "test" && !(g.testCount && g.testCount > 0));
        const matrix = g.id.startsWith("matrix-");
        const category = g.selection?.category ??
          (matrix ? "matrix" : g.kind === "test" ? "test" : g.kind);
        const receipt = hash([
          row.run,
          row.model,
          row.name,
          row.version,
          row.createdAt,
          g.id,
        ]).slice(0, 20);
        save.run(
          receipt,
          row.run,
          item,
          g.commitSha,
          new Date(row.createdAt).toISOString(),
          phase,
          g.id,
          category,
          hash([g.kind, g.command]),
          g.durationMs,
          failed
            ? (g.diagnostics?.failureKind === "infrastructure" ? "infra" : "failed")
            : "passed",
          Number(
            !matrix && g.kind !== "tla" && g.kind !== "hygiene" &&
              !/\s--repeat(?:\s|=)/.test(g.command),
          ),
        );
      }
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const ledger = z.record(
  z.string().regex(/^[0-9a-f]{20}$/),
  z.union([z.literal(false), label]),
);
export function verificationReport(
  db: DatabaseSync,
  month: string,
  raw: unknown = {},
) {
  const annotations = ledger.safeParse(raw);
  const groups = new Map<
    string,
    {
      category: string;
      checks: number;
      ms: number;
      failed: number;
      infra: number;
      untriaged: number;
      confirmed: Set<string>;
      repeats: number;
      repeatMs: number;
    }
  >();
  const failures = [];
  if (
    db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='verification_checks'",
    ).get()
  ) {
    const seen = new Set<string>();
    for (
      const r of db.prepare(
        "SELECT * FROM verification_checks WHERE substr(at,1,7)=? ORDER BY at,receipt",
      ).all(month)
    ) {
      const category = String(r.category),
        id = String(r.receipt),
        ms = Number(r.duration_ms);
      const group = groups.get(category) ??
        {
          category,
          checks: 0,
          ms: 0,
          failed: 0,
          infra: 0,
          untriaged: 0,
          confirmed: new Set<string>(),
          repeats: 0,
          repeatMs: 0,
        };
      group.checks++;
      group.ms += ms;
      const key = JSON.stringify([r.run_id, r.sha, r.fingerprint, r.phase]);
      if (r.result === "passed" && r.repeatable && seen.has(key)) {
        group.repeats++;
        group.repeatMs += ms;
      }
      if (r.result === "passed") {
        if (r.repeatable) seen.add(key);
      } else {
        const defect = annotations.data?.[id];
        if (r.result === "infra") group.infra++;
        else {
          group.failed++;
          if (defect === undefined) group.untriaged++;
          else if (defect) group.confirmed.add(defect);
        }
        failures.push({
          id,
          ticket: r.ticket,
          phase: r.phase,
          gate: r.gate,
          head: String(r.sha).slice(0, 8),
          result: r.result === "infra"
            ? "Infrastructure"
            : defect === false
            ? "No defect"
            : defect ?? "Unreviewed",
        });
      }
      groups.set(category, group);
    }
  }
  return {
    invalidLedger: !annotations.success,
    groups: [...groups.values()].map((g) => ({
      ...g,
      confirmed: g.confirmed.size,
    })).sort((a, b) => b.ms - a.ms),
    failures: failures.reverse(),
  };
}
