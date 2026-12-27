import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { resolve, sep } from "node:path";
import { z } from "npm:zod@4.3.6";

const minute = 60000;
const stageNames: Record<string, string> = {
  "lead-design": "Design",
  "converge-implement": "Build",
  "converge-verify-tests": "Verification",
  "repair-implement": "Repair",
};
type Signal = { time: number; state: "activity" | "completed" | "failed" | "stopped" };
type Gap = [number, number];
type Helper = {
  id: string;
  run: string;
  ticket: string;
  stage: string;
  last: number;
  state: string;
  gaps: Gap[];
};
type Watch = {
  checked: number;
  watching: boolean;
  partial: boolean;
  live: Helper[];
  stages: number;
  uncovered: number;
};
export type Options = { repo: string; root: string; projects: string };

export function assess(start: number, events: Signal[], end: number, active: boolean) {
  let last = start, state = "activity";
  const gaps: Gap[] = [];
  for (const e of events.sort((a, b) => a.time - b.time)) {
    if (e.time < last || e.time > end) continue;
    if (state === "activity" && e.time - last >= 10 * minute) gaps.push([last, e.time]);
    last = e.time;
    state = e.state;
  }
  if (state === "activity") {
    if (!active) state = "ended";
    else if (end - last >= 10 * minute) {
      state = "silent";
      gaps.push([last, end]);
    } else if (end - last >= 5 * minute) state = "quiet";
    else state = "active";
  }
  return { last, state, gaps };
}

export function silenceMs(rows: Pick<Helper, "run" | "gaps">[]) {
  const groups = new Map<string, Gap[]>();
  for (const r of rows) groups.set(r.run, [...(groups.get(r.run) ?? []), ...r.gaps]);
  let total = 0;
  for (const gaps of groups.values()) {
    let end = 0;
    for (const [a, b] of gaps.sort((x, y) => x[0] - y[0])) {
      total += Math.max(0, b - Math.max(end, a));
      end = Math.max(end, b);
    }
  }
  return total;
}

const budget = z.object({
  limitMs: z.number().int().positive(),
  usedMs: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  timeouts: z.number().int().nonnegative(),
  exhausted: z.boolean(),
  running: z.literal(false),
});
function init(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS helper_watch(id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS formal_budgets(run_id TEXT PRIMARY KEY, receipt TEXT NOT NULL);`);
}
export function saveBudget(db: DatabaseSync, id: string, raw: unknown) {
  const parsed = z.object({ formalBudget: budget }).safeParse(raw);
  if (!parsed.success) return;
  init(db);
  db.prepare("INSERT OR REPLACE INTO formal_budgets VALUES(?,?)").run(
    id,
    JSON.stringify(parsed.data.formalBudget),
  );
}

function opaqueId(id: string) {
  return id.includes("/") ? createHash("sha256").update("helper:" + id).digest("hex") : id;
}
export function report(db: DatabaseSync, watch: Watch) {
  init(db);
  const budgets = db.prepare(
    `SELECT r.work_item ticket, b.run_id run, b.receipt FROM formal_budgets b
 JOIN runs r ON r.run_id=b.run_id ORDER BY r.started_at DESC`,
  ).all().map((r) => ({
    ticket: r.ticket,
    run: r.run,
    ...budget.parse(JSON.parse(String(r.receipt))),
  }));
  const history = db.prepare("SELECT snapshot FROM helper_watch").all().map((r) =>
    JSON.parse(String(r.snapshot)) as Helper
  );
  const rows = new Map(history.map((h) => [opaqueId(h.id), { ...h, id: opaqueId(h.id) }]));
  for (const h of watch.live) rows.set(h.id, h);
  const helpers = [...rows.values()];
  const incidents = helpers.filter((h) =>
    h.gaps.length || h.state === "failed" || h.state === "stopped"
  ).sort((a, b) => b.last - a.last);
  const recent = db.prepare(
    `SELECT count(*) runs, sum(active_agent_ms) agentMs,sum(owner_wait_ms) ownerMs,
 sum(intervention_count) interventions FROM (SELECT * FROM runs WHERE finished_at IS NOT NULL ORDER BY started_at DESC LIMIT 30)`,
  ).get();
  return {
    ...watch,
    recent,
    budgets,
    incidents: incidents.slice(0, 30),
    affected: new Set(incidents.map((h) => h.run)).size,
    silenceMs: silenceMs(helpers),
    failures: helpers.filter((h) => h.state === "failed").length,
  };
}

// Discard text, tool inputs, paths and outputs immediately. Cache only extracted events.
type Meta = Signal & { helper?: string; launch?: boolean };
const cache = new Map<string, { stamp: string; rows: Meta[] }>();
function metadata(file: string, cwd: string, parent: boolean): Meta[] {
  const st = Deno.lstatSync(file);
  if (!st.isFile || st.size > 24 * 1024 * 1024) throw Error("unavailable activity");
  const stamp = st.size + "-" + st.mtime?.getTime();
  const cached = cache.get(file);
  if (cached?.stamp === stamp) return cached.rows;
  const rows: Meta[] = [];
  for (const line of Deno.readTextFileSync(file).split("\n")) {
    if (!line) continue;
    let x;
    try {
      x = JSON.parse(line);
    } catch {
      continue;
    }
    const time = Date.parse(x?.timestamp);
    if (!Number.isFinite(time)) continue;
    if (parent) {
      if (typeof x.cwd !== "string" || resolve(x.cwd) !== cwd) continue;
      const r = x.toolUseResult ?? x.attachment;
      const helper = r?.agentId ?? r?.taskId;
      if (typeof helper !== "string" || !/^a[\da-f]{5,32}$/.test(helper)) continue;
      if (r.status === "async_launched") {
        rows.push({ time, helper, launch: true, state: "activity" });
      } else if (["failed", "completed", "stopped"].includes(r.status)) {
        rows.push({ time, helper, state: r.status });
      }
    } else if (["assistant", "user", "progress"].includes(x.type)) {
      rows.push({
        time,
        state: x.isApiErrorMessage === true
          ? "failed"
          : x.type === "assistant" && x.message?.stop_reason === "end_turn"
          ? "completed"
          : "activity",
      });
    }
  }
  if (cache.size >= 80) cache.delete(cache.keys().next().value!);
  cache.set(file, { stamp, rows });
  return rows;
}
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const workflow = "4a7c9e21-8b3d-4f6a-9c12-7e5f8a2d1b90";
const entry = z.object({
  status: z.string(),
  workflowName: z.string().regex(/^(?:@rogueco\/)?factory-deliver(?:-r[a-f0-9]{16})?$/),
  completedAt: z.string().nullable().optional(),
  inputs: z.object({
    workItem: z.string().regex(/^[\w-][\w.-]*$/),
    worktreeRoot: z.string().startsWith("/"),
  }),
});
function readIndex(dir: string) {
  const runs = new Map<string, z.infer<typeof entry>>();
  for (const line of Deno.readTextFileSync(dir + "/.runs-index.json").split("\n")) {
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!uuid.test(row?.id)) continue;
    const data = entry.safeParse(row.entry);
    if (data.success) runs.set(row.id, data.data);
    else runs.delete(row.id);
  }
  return runs;
}

export function watchdog() {
  const done = new Set<string>();
  let alerts = new Set<string>();
  return (db: DatabaseSync, opts?: Options, now = Date.now()): Watch => {
    const watch: Watch = {
      checked: now,
      watching: !!opts,
      partial: false,
      live: [],
      stages: 0,
      uncovered: 0,
    };
    if (!opts) return watch;
    init(db);
    const save = db.prepare(
      "INSERT INTO helper_watch VALUES(?,?) ON CONFLICT(id) DO UPDATE SET snapshot=excluded.snapshot WHERE snapshot<>excluded.snapshot",
    );
    const ids = new Set([workflow]);
    try {
      const root = opts.repo + "/factory/revisions";
      for (const f of Deno.readDirSync(root)) {
        if (!f.isFile || !/^([0-9a-f]{16})\.json$/.test(f.name)) continue;
        const meta = JSON.parse(Deno.readTextFileSync(root + "/" + f.name));
        if (uuid.test(meta.id) && meta.workflow === "factory-deliver-r" + f.name.slice(0, 16)) {
          ids.add(meta.id);
        }
      }
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) watch.partial = true;
    }
    for (const id of ids) {
      const dir = opts.repo + "/.swamp/workflow-runs/" + id;
      try {
        const base = Deno.realPathSync(opts.root) + sep;
        const projects = Deno.realPathSync(opts.projects) + sep;
        for (const [run, row] of readIndex(dir)) {
          const active = row.status === "running";
          if (
            done.has(run) ||
            (!active && (!row.completedAt || Date.parse(row.completedAt) < now - 86400000))
          ) continue;
          const ticket = row.inputs.workItem;
          try {
            const yaml = Deno.readTextFileSync(dir + "/workflow-run-" + run + ".yaml");
            const stages = yaml.matchAll(
              /^ {2}- stepName: ([\w-]+)\r?\n {4}status: (\w+)\r?\n {4}startedAt: ["']?([^"'\s]+)["']?(?:\r?\n {4}completedAt: ["']?([^"'\s]+))?/gm,
            );
            for (const [, name, status, started, finished] of stages) {
              if (!Object.hasOwn(stageNames, name)) continue;
              const live = active && status === "running";
              const start = Date.parse(started);
              const end = live ? now : Date.parse(finished ?? row.completedAt ?? "");
              if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
              if (live) watch.stages++;
              let found = false;
              try {
                const cwd = Deno.realPathSync(resolve(row.inputs.worktreeRoot, ticket));
                if (!cwd.startsWith(base)) throw Error("outside factory worktrees");
                const folder = projects + cwd.replace(/[^a-zA-Z0-9]/g, "-");
                if (Deno.realPathSync(folder) !== folder) throw Error("unexpected project");
                for (const f of Deno.readDirSync(folder)) {
                  const session = f.name.replace(/\.jsonl$/, "");
                  if (!f.isFile || !f.name.endsWith(".jsonl") || !uuid.test(session)) continue;
                  const path = folder + "/" + f.name;
                  if ((Deno.statSync(path).mtime?.getTime() ?? now) < start) continue;
                  const events = metadata(path, cwd, true);
                  for (const launch of events) {
                    if (!launch.launch || launch.time < start || launch.time > end) continue;
                    const helper = launch.helper!;
                    const file = folder + "/" + session + "/subagents/agent-" + helper + ".jsonl";
                    const signals = events.filter((e) => !e.launch && e.helper === helper);
                    try {
                      if (Deno.realPathSync(file) !== file) throw Error("unexpected helper");
                      signals.push(...metadata(file, cwd, false));
                    } catch (e) {
                      if (!(e instanceof Deno.errors.NotFound)) throw e;
                    }
                    found = true;
                    const h = {
                      id: opaqueId(run + "/" + session + "/" + helper),
                      run,
                      ticket,
                      stage: stageNames[name],
                      ...assess(launch.time, signals, end, live),
                    };
                    if (live) watch.live.push(h);
                    // Persist only completed gaps and explicit failures. An active gap is recomputed.
                    const saved = {
                      ...h,
                      gaps: h.state === "silent" ? h.gaps.slice(0, -1) : h.gaps,
                    };
                    if (saved.gaps.length || ["failed", "stopped"].includes(h.state)) {
                      save.run(h.id, JSON.stringify(saved));
                    }
                  }
                }
              } catch (e) {
                if (live && !(e instanceof Deno.errors.NotFound)) watch.partial = true;
              }
              if (live && !found) watch.uncovered++;
            }
            if (!active) done.add(run);
          } catch {
            watch.partial = true;
          }
        }
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) watch.partial = true;
      }
    }
    const next = new Set<string>();
    for (const h of watch.live) {
      if (!["quiet", "silent", "failed", "stopped"].includes(h.state)) continue;
      const key = h.id + h.state;
      next.add(key);
      if (!alerts.has(key)) {
        console.warn(
          "[helper watch]",
          h.ticket,
          h.stage,
          h.id.slice(-6),
          h.state,
          new Date(h.last).toISOString(),
        );
      }
    }
    alerts = next;
    return watch;
  };
}
