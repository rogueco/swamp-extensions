import { join } from "node:path";
import { z } from "npm:zod@4.3.6";

const count = z.number().int().nonnegative();
const mode = z.enum(["observe", "advise", "block"]);
const name = z.string().min(1).max(180);
const record = z.object({
  version: z.literal(1),
  project: name,
  head: z.string().regex(/^[a-f0-9]{40}$/),
  phase: z.enum(["pre-review", "final", "baseline"]),
  ticket: z.string().max(100),
  ended: count,
  checks: z.array(z.object({
    root: name,
    tool: name,
    mode,
    files: count,
    durationMs: count,
    blocked: count,
    status: z.enum(["skipped", "complete", "unavailable", "blocked"]),
    rules: z.array(z.object({ rule: name, mode, count })).max(500),
  })).max(200),
});
type Row = z.infer<typeof record>;

export async function staticAnalysis(dir: string) {
  const files: string[] = [];
  try {
    for await (const e of Deno.readDir(dir)) {
      if (e.isFile && /^\d{13}-[a-f0-9]{32}\.json$/.test(e.name)) files.push(e.name);
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  let ignored = 0;
  const baseline = new Map<string, Row>();
  const attempts = new Map<string, Row>();
  for (const f of files.sort().reverse().slice(0, 500)) {
    try {
      const path = join(dir, f);
      const stat = await Deno.lstat(path);
      if (!stat.isFile || stat.size > 500000) throw Error();
      const r = record.parse(JSON.parse(await Deno.readTextFile(path)));
      if (+f.slice(0, 13) !== r.ended) throw Error();
      if (r.phase === "baseline") {
        if (!baseline.has(r.project)) baseline.set(r.project, r);
        continue;
      }
      const key = JSON.stringify([r.project, r.ticket, r.head, r.phase]);
      if (!attempts.has(key)) attempts.set(key, r);
    } catch {
      ignored++;
    }
  }
  const runs = [...attempts.values()];
  const reviews = runs.filter((r) =>
    r.phase === "pre-review" && r.checks.some((c) => c.status !== "skipped")
  );
  const rules = new Map<
    string,
    { project: string; tool: string; rule: string; hits: number; tickets: Set<string> }
  >();
  for (const run of reviews) {
    for (const check of run.checks) {
      for (const finding of check.rules) {
        const key = JSON.stringify([run.project, check.tool, finding.rule]);
        const row = rules.get(key) ??
          {
            project: run.project,
            tool: check.tool,
            rule: finding.rule,
            hits: 0,
            tickets: new Set<string>(),
          };
        if (run.ticket) row.tickets.add(run.ticket);
        row.hits += finding.count;
        rules.set(key, row);
      }
    }
  }
  let dispositions = null;
  try {
    const path = join(dir, "reviews.json");
    const stat = await Deno.lstat(path);
    if (!stat.isFile || stat.size > 200000) throw Error();
    const decisions = z.record(name, z.enum(["confirmed", "false-positive"])).parse(
      JSON.parse(await Deno.readTextFile(path)),
    );
    const values = Object.values(decisions);
    if (values.length) {
      dispositions = {
        reviewed: values.length,
        falsePositives: values.filter((v) => v === "false-positive").length,
      };
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) ignored++;
  }
  return {
    baseline: [...baseline.values()],
    recent: runs.slice(0, 15),
    ignored,
    dispositions,
    reviewed: reviews.length,
    blocked: reviews.filter((r) => r.checks.some((c) => c.status === "blocked")).length,
    unavailable: runs.filter((r) => r.checks.some((c) => c.status === "unavailable")).length,
    recurring: [...rules.values()].map((r) => ({ ...r, tickets: r.tickets.size })).sort((a, b) =>
      b.tickets - a.tickets || b.hits - a.hits
    ).slice(0, 15),
  };
}
