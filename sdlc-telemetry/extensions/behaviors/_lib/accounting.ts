// Shared by SDLC Telemetry and Factory Kit's offline run summary. No billing or budget writes.
import { z } from "npm:zod@4.3.6";
import { type Catalogue, estimate } from "./price_reader.ts";
const Count = z.number().int().nonnegative();
export const ModelUsage = z.object({
  inputTokens: Count.nullable().optional(),
  outputTokens: Count.nullable().optional(),
  cacheReadTokens: Count.nullable().optional(),
  cacheWriteTokens: Count.nullable().optional(),
  reasoningOutputTokens: Count.nullable().optional(),
  numTurns: Count.nullable().optional(),
  costUsd: z.number().nonnegative().nullable().optional(),
});
export const UsageDetails = z.object({
  reasoningOutputTokens: Count.nullable().optional(),
  byModel: z.record(z.string(), ModelUsage).optional(),
  exitCode: z.number().int().optional(),
});

export type Row = {
  hour_writes?: number;
  started_at: string;
  supplement?: { usd: number; qualified: boolean; baseline: boolean; source: string };
  run_id: string;
  call_id: string;
  work_item: string;
  model: string;
  provider: string;
  role: string;
  phase: string;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  num_turns: number | null;
  cost_usd: number | null;
  attempt: number;
  usage_details?: string | null;
};

function details(row: Row) {
  if (!row.usage_details) return {};
  try {
    return UsageDetails.parse(JSON.parse(row.usage_details));
  } catch {
    return {};
  }
}

// Model rows count participation. Spend and usage are split only when the
// provider breakdown reconciles with the parent receipt, never by token ratio.
function splitModels(row: Row): Row[] {
  const entries = Object.entries(details(row).byModel ?? {});
  if (entries.length < 2) return [row];
  const parts = entries.map(([model, u]) => ({
    ...row,
    model,
    input_tokens: u.inputTokens ?? null,
    output_tokens: u.outputTokens ?? null,
    cache_read_tokens: u.cacheReadTokens ?? null,
    cache_write_tokens: u.cacheWriteTokens ?? null,
    num_turns: u.numTurns ?? null,
    cost_usd: u.costUsd ?? null,
    usage_details: JSON.stringify({ reasoningOutputTokens: u.reasoningOutputTokens }),
  }));
  for (
    const key of [
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "cache_write_tokens",
      "cost_usd",
      "num_turns",
    ] as const
  ) {
    const total = row[key];
    if (total == null) continue;
    if (parts.every((p) => p[key] == null) && key === "num_turns") continue;
    if (
      parts.some((p) => p[key] == null) ||
      Math.abs(parts.reduce((n, p) => n + (p[key] ?? 0), 0) - total) > 0.00001
    ) {
      return [{ ...row, model: "multiple models (unsplit)" }];
    }
  }
  return parts;
}

// Only fill a missing price. No estimates are persisted as spend or passed to budget gates.
function supplement(c: Catalogue, row: Row): Row["supplement"] {
  if (row.cost_usd != null || row.input_tokens == null || row.output_tokens == null) return;
  if (!Number.isFinite(Date.parse(row.started_at))) return;
  const provider = row.model.startsWith("gpt-")
    ? "openai"
    : row.model.startsWith("gemini-")
    ? "google"
    : row.model.startsWith("claude-")
    ? "anthropic"
    : row.provider;
  const result = estimate(
    c,
    { provider, model: row.model },
    {
      inputTokens: row.input_tokens,
      outputTokens: row.output_tokens,
      cacheReadTokens: row.cache_read_tokens,
      cacheWriteTokens: row.cache_write_tokens,
      ...(row.hour_writes == null ? {} : {
        cacheWriteTokens: (row.cache_write_tokens ?? 0) - row.hour_writes,
        cacheWrite1hTokens: row.hour_writes,
      }),
      ...(row.role === "supervisor"
        ? {
          contextTokens: row.input_tokens + (row.cache_read_tokens ?? 0) +
            (row.cache_write_tokens ?? 0),
        }
        : {}),
    },
    new Date(row.started_at).toISOString(),
    true,
  );
  if (result.estimatedCostUsd == null) return;
  return {
    usd: result.estimatedCostUsd,
    qualified: result.coverage === "qualified",
    baseline: Date.parse(row.started_at) < Date.parse(c.firstSync),
    source: result.source,
  };
}

export function pricedParts(row: Row, c?: Catalogue) {
  delete row.supplement;
  const parts = splitModels(row);
  if (!c || row.cost_usd != null) return parts;
  const quotes = parts.map((p) => supplement(c, p));
  if (!quotes.every((q) => q != null)) return parts;
  parts.forEach((p, i) => p.supplement = quotes[i]);
  row.supplement = {
    usd: quotes.reduce((s, q) => s + q.usd, 0),
    baseline: quotes.some((q) => q.baseline),
    qualified: quotes.some((q) => q.qualified),
    source: [...new Set(quotes.map((q) => q.source))].join(" + "),
  };
  return parts;
}

export function summarize(calls: Row[]) {
  function measure(values: Array<number | null | undefined>) {
    const known = values.filter((n): n is number => n != null);
    return [known.length ? known.reduce((a, b) => a + b, 0) : null, known.length] as const;
  }
  const [additionalUsd, estimated] = measure(calls.map((r) => r.supplement?.usd));
  const [usd, priced] = measure(calls.map((r) => r.cost_usd));
  const covered = priced + estimated;
  const equivalentUsd = covered ? (usd ?? 0) + (additionalUsd ?? 0) : null;
  const [turns, counted] = measure(calls.map((r) => r.num_turns));
  const [input, received] = measure(calls.map((r) => r.input_tokens));
  const [output, generated] = measure(calls.map((r) => r.output_tokens));
  const [cacheRead, readCount] = measure(calls.map((r) => r.cache_read_tokens));
  const [cacheWrite, writeCount] = measure(calls.map((r) => r.cache_write_tokens));
  const metadata = calls.map(details);
  const [reasoning, reasoned] = measure(metadata.map((r) => r.reasoningOutputTokens));
  const failedWithoutUsage =
    calls.filter((r, i) =>
      metadata[i].exitCode && r.input_tokens == null && r.output_tokens == null
    ).length;
  let metered = 0, reads = 0, denominator = 0;
  for (const c of calls) {
    if (c.cache_read_tokens == null || c.input_tokens == null || c.cache_write_tokens == null) {
      continue;
    }
    reads += c.cache_read_tokens;
    denominator += c.input_tokens + c.cache_read_tokens + c.cache_write_tokens;
    metered++;
  }
  return {
    calls: calls.length,
    additionalUsd,
    estimated,
    equivalentUsd,
    covered,
    qualified: calls.filter((c) => c.supplement?.qualified).length,
    retrospective: calls.filter((c) => c.supplement?.baseline).length,
    usd,
    priced,
    turns,
    counted,
    input,
    received,
    output,
    generated,
    cacheRead,
    readCount,
    cacheWrite,
    writeCount,
    reasoning,
    reasoned,
    failedWithoutUsage,
    metered,
    cacheShare: denominator ? reads / denominator : null,
  };
}

export type RunRef = {
  project?: string;
  run_id: string;
  work_item: string;
  started_at: string;
  finished_at?: string | null;
  attempt?: number;
};
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;

// A request can be streamed as multiple assistant records. Keep the latest
// counters and union the references. Never retain message or command text.
type Meter = {
  at: string;
  model: string;
  input: number;
  output: number;
  reads: number;
  writes: number;
  hour?: number;
  ids: Set<string>;
  tickets: Set<string>;
  recognized: boolean;
};
type Meters = Map<string, Meter>;
function meter(records: Meters, line: string, cwd: string, session: string) {
  if (!line.includes('"assistant"')) return;
  let x;
  try {
    x = JSON.parse(line);
  } catch {
    return;
  }
  if (
    x?.type !== "assistant" || x.sessionId !== session || x.isSidechain || x.isApiErrorMessage ||
    typeof x.cwd !== "string" ||
    (x.cwd !== cwd && !(Deno.build.os === "darwin" && x.cwd.toLowerCase() === cwd.toLowerCase()))
  ) return;
  const m = x.message, u = m?.usage, key = x.requestId || m?.id;
  if (
    typeof key !== "string" || !key || !/^claude-[\w.-]+$/.test(m?.model) ||
    !Number.isFinite(Date.parse(x.timestamp)) || !u
  ) return;
  const {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: reads,
    cache_creation_input_tokens: writes,
  } = u;
  if (![input, output, reads, writes].every(count)) return;
  const hour = u.cache_creation?.ephemeral_1h_input_tokens;
  if (hour != null && (!count(hour) || hour > writes)) return;
  const old = records.get(key);
  const r: Meter = {
    at: old?.at ?? x.timestamp,
    model: m.model,
    input,
    output,
    reads,
    writes,
    hour: hour ?? undefined,
    ids: old?.ids ?? new Set(),
    tickets: old?.tickets ?? new Set(),
    recognized: old?.recognized ?? false,
  };
  if (Array.isArray(m.content)) {
    for (const block of m.content) {
      if (block?.type !== "tool_use") continue;
      const cmd = block.input?.command;
      if (block.name !== "Bash" || typeof cmd !== "string") continue;
      for (const id of cmd.match(/\b[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\b/ig) ?? []) {
        r.ids.add(id.toLowerCase());
      }
      for (
        const ticket of cmd.replace(/\b[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\b/ig, "").match(
          /\b[a-z][a-z0-9]{1,15}-\d+\b/ig,
        ) ?? []
      ) r.tickets.add(ticket.toLowerCase());
      if (
        /(?:^|[;&|\n(])\s*(?:swamp\s+(?:data\s+query|workflow\s+(?:history\s+get|resume|signal|wait|status))|deno\s+task\s+coordinate\s+(?:review|resume|decide))\b/
          .test(cmd)
      ) r.recognized = true;
    }
  }
  records.set(key, r);
}

export function supervisorReader() {
  // Only top-level controller sessions. Agent worktrees, subagents, broad
  // time-window guesses and commands referring to several runs are excluded.
  const cache = new Map<string, { at: number; size: number; offset: number; records: Meters }>();
  async function scan(
    dir: string | undefined,
    cwd: string,
    runs: RunRef[],
    excluded = new Set<string>(),
  ) {
    const rows: Row[] = [];
    if (!dir) return { rows, status: "disabled" };
    const refs = new Map(runs.map((r) => [r.run_id, r]));
    const seen = new Set<string>();
    let partial = false;
    try {
      if (
        !dir.startsWith("/") ||
        dir.split("/").pop()?.toLowerCase() !== cwd.replace(/[^a-z0-9]/ig, "-").toLowerCase() ||
        !dir.includes("/.claude/projects/") || await Deno.realPath(dir) !== dir
      ) throw Error();
      for await (const e of Deno.readDir(dir)) {
        const session = e.name.replace(/\.jsonl$/, "");
        if (
          !e.isFile || !e.name.endsWith(".jsonl") || !uuid.test(session) || excluded.has(session)
        ) continue;
        const path = dir + "/" + e.name;
        try {
          const info = await Deno.lstat(path);
          if (!info.isFile || info.isSymlink) continue;
          const at = info.mtime?.getTime() ?? 0;
          let file = cache.get(session);
          if (!file || file.size > info.size || (file.at !== at && file.size === info.size)) {
            file = { at, size: -1, offset: 0, records: new Map() };
          }
          if (file.size !== info.size) {
            const handle = await Deno.open(path, { read: true });
            try {
              await handle.seek(file.offset, Deno.SeekMode.Start);
              const buf = new Uint8Array(256 * 1024);
              const dec = new TextDecoder();
              let pending = "", skip = false, n, lastComplete = file.offset;
              while ((n = await handle.read(buf)) != null) {
                let start = 0;
                for (let j = 0; j < n; j++) {
                  if (buf[j] === 10) {
                    if (!skip) {
                      meter(
                        file.records,
                        pending + dec.decode(buf.subarray(start, j)),
                        cwd,
                        session,
                      );
                    }
                    file.offset += j - start + 1;
                    lastComplete = file.offset;
                    start = j + 1;
                    pending = "";
                    skip = false;
                  }
                }
                if (start < n) {
                  pending += dec.decode(buf.subarray(start, n), { stream: true });
                  if (pending.length > 2_000_000) {
                    skip = true;
                    pending = "";
                    partial = true;
                  }
                  file.offset += n - start;
                }
              }
              file.offset = lastComplete;
              file.size = info.size;
              file.at = at;
              cache.set(session, file);
            } finally {
              handle.close();
            }
          }
          for (const [key, m] of file.records) {
            if (!m.recognized || m.ids.size !== 1 || seen.has(key)) continue;
            const run = refs.get([...m.ids][0]);
            if (
              !run || Date.parse(m.at) < Date.parse(run.started_at) ||
              [...m.tickets].some((k) => k !== run.work_item.toLowerCase())
            ) continue;
            seen.add(key);
            rows.push({
              run_id: run.run_id,
              work_item: run.work_item,
              role: "supervisor",
              provider: "anthropic",
              model: m.model,
              call_id: "supervisor-" + rows.length,
              started_at: new Date(m.at).toISOString(),
              phase: run.finished_at && Date.parse(m.at) > Date.parse(run.finished_at)
                ? "post-workflow"
                : "supervision",
              input_tokens: m.input,
              output_tokens: m.output,
              cache_read_tokens: m.reads,
              cache_write_tokens: m.writes,
              hour_writes: m.hour,
              cost_usd: null,
              num_turns: 1,
              attempt: run.attempt ?? 1,
            });
          }
        } catch {
          partial = true;
        }
      }
    } catch {
      partial = true;
    }
    return { rows, status: partial ? "partial" : "linked-only" };
  }
  // Serialise incremental reads across simultaneous requests to the same controller.
  let pending = Promise.resolve();
  return (...args: Parameters<typeof scan>) => {
    const next = pending.then(() => scan(...args));
    pending = next.then(() => {}, () => {});
    return next;
  };
}

export function costs(rows: Row[]) {
  const t = summarize(rows);
  const supervisors = rows.filter((r) => r.role === "supervisor");
  const workflow = summarize(rows.filter((r) => r.role !== "supervisor"));
  return {
    calls: t.calls,
    reportedUsd: t.usd,
    estimatedUsd: t.additionalUsd,
    equivalentUsd: t.equivalentUsd,
    priced: t.priced,
    estimated: t.estimated,
    qualified: t.qualified,
    unpriced: t.calls - t.covered,
    covered: t.covered,
    supervisorTurns: supervisors.length,
    supervisorUsd: summarize(supervisors).equivalentUsd,
    workflowUsd: workflow.equivalentUsd,
  };
}
export function costIndex(runs: RunRef[], calls: Row[], catalogue?: Catalogue) {
  const byRun = new Map<string, Row[]>(), byTicket = new Map<string, Row[]>();
  const counts = new Map<string, number>();
  const projects = new Map<string, Set<string>>();
  const refs = new Map(runs.map((r) => [r.run_id, r]));
  for (const r of runs) {
    const set = projects.get(r.work_item) ?? new Set<string>();
    set.add(r.project ?? "");
    projects.set(r.work_item, set);
  }
  function key(work: string, id?: string) {
    if ((projects.get(work)?.size ?? 0) < 2) return work;
    const ref = id ? refs.get(id) : undefined;
    return ref?.work_item === work ? JSON.stringify([ref.project ?? "", work]) : "";
  }
  for (const run of runs) {
    const ticket = key(run.work_item, run.run_id);
    byRun.set(run.run_id, []);
    byTicket.set(ticket, []);
    counts.set(ticket, (counts.get(ticket) ?? 0) + 1);
  }
  for (const r of calls) {
    if (!byRun.has(r.run_id)) continue;
    pricedParts(r, catalogue);
    byRun.get(r.run_id)!.push(r);
    byTicket.get(key(r.work_item, r.run_id))?.push(r);
  }
  const runCosts = new Map([...byRun].map(([id, rows]) => [id, costs(rows)]));
  const tickets = new Map(
    [...byTicket].map(([id, rows]) => [id, { ...costs(rows), runs: counts.get(id)! }]),
  );
  return {
    key,
    runCosts,
    tickets,
    byRun,
    rollout: (items: string[]) => costs([...new Set(items)].flatMap((k) => byTicket.get(k) ?? [])),
  };
}
