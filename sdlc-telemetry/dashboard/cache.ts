import { join, resolve, sep } from "node:path";
import { type Catalogue, lookup } from "../extensions/behaviors/_lib/price_reader.ts";
import type { BatchRow } from "../extensions/behaviors/_lib/reconcile.ts";

type Run = {
  runId: string;
  startedAt: string;
  status: string;
  inputs?: { worktreeRoot?: string; workItem?: string; longHelperTrial?: boolean };
};
type Session = {
  id: string;
  cwd: string;
  ticket: string;
  start: number;
  end: number;
  stage: string;
  trial: boolean;
  after: string;
};
type Turn = {
  time: number;
  model: string;
  reads: number;
  short: number;
  hour: number;
  input: number;
  tool: string;
};
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const minute = 60_000;
// Receipts can use a different spelling of the same controller root on macOS.
// Check the actual volume even when a finished worktree has since been removed.
function rootSpelling(root: string) {
  const base = resolve(root);
  try {
    const canonical = Deno.realPathSync(base);
    if (canonical.toLowerCase() === base.toLowerCase()) return canonical;
  } catch { /* An archived root must still match its configured spelling. */ }
  return base;
}

// Only linked Claude receipts in operator-selected worktrees can identify a local session.
export function sessions(rows: BatchRow[], runs: Run[], roots: string[]) {
  const approved = roots.map(rootSpelling);
  const history = new Map(runs.map((r) => [r.runId, r]));
  const prior = new Map<string, string>(), last = new Map<string, string>();
  for (const r of [...runs].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
    const ticket = r.inputs?.workItem;
    if (!ticket) continue;
    if (["cancelled", "canceled", "interrupted", "failed"].includes(last.get(ticket) ?? "")) {
      prior.set(r.runId, "Retry");
    }
    last.set(ticket, r.status);
  }
  const approvals = new Map(
    rows.filter((r) =>
      r.run && r.name.startsWith("design-response-") &&
      (r.content as { decision?: string })?.decision === "approve"
    ).map((r) => [r.run, Date.parse(r.createdAt)]),
  );
  const result = new Map<string, Session>();
  for (const row of rows) {
    const run = row.run && history.get(row.run);
    const data = row.content as {
      workingDir?: string;
      sessionId?: string;
      usage?: { model?: string };
    };
    if (
      !run || !row.name.startsWith("run-") || !row.model.startsWith("factory-") ||
      typeof data?.usage?.model !== "string" || !data.usage.model.startsWith("claude-")
    ) continue;
    const { workItem: ticket, worktreeRoot } = run.inputs ?? {};
    const { workingDir: cwd, sessionId: id } = data;
    if (
      typeof ticket !== "string" || typeof worktreeRoot !== "string" || typeof cwd !== "string" ||
      typeof id !== "string" || !uuid.test(id) ||
      !/^[-a-zA-Z0-9_]+$/.test(ticket) || cwd !== resolve(worktreeRoot, ticket)
    ) continue;
    const root = approved.find((r) =>
      cwd.startsWith(r + sep) || (Deno.build.os === "darwin" &&
        cwd.toLowerCase().startsWith(r.toLowerCase() + sep) &&
        rootSpelling(cwd.slice(0, r.length)) === r)
    );
    if (!root) continue;
    const start = Date.parse(run.startedAt), end = Date.parse(row.createdAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
    const stage = row.step && /^[a-z0-9-]{1,64}$/.test(row.step) ? row.step : "other";
    const after = stage === "converge-implement" && approvals.has(run.runId)
      ? "After approval"
      : prior.get(run.runId) && ["lead-design", "converge-implement"].includes(stage)
      ? "Retry"
      : "";
    result.set(id, {
      id,
      cwd: root + cwd.slice(root.length),
      ticket,
      start,
      end,
      stage,
      trial: run.inputs?.longHelperTrial === true,
      after,
    });
  }
  return [...result.values()];
}

// Do not retain prompts, commands, tool output or transcript identifiers in responses.
export function turns(text: string, cwd: string) {
  const result = new Map<string, Turn>();
  for (const line of text.split("\n")) {
    let x;
    try {
      x = JSON.parse(line);
    } catch {
      continue;
    }
    if (x?.type !== "assistant" || x.cwd !== cwd || x.isApiErrorMessage) continue;
    const m = x.message, u = m?.usage, creation = u?.cache_creation;
    const key = x.requestId || m?.id, time = Date.parse(x.timestamp);
    if (!key || !Number.isFinite(time) || !/^claude-[a-zA-Z0-9._-]+$/.test(m?.model) || !creation) {
      continue;
    }
    const reads = u.cache_read_input_tokens,
      short = creation.ephemeral_5m_input_tokens,
      hour = creation.ephemeral_1h_input_tokens,
      input = u.input_tokens;
    if (
      ![reads, short, hour, input].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      short + hour !== u.cache_creation_input_tokens
    ) continue;
    const prev = result.get(key);
    let tool = prev?.tool ?? "";
    if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (
          block?.type !== "tool_use" || block.name !== "Bash" ||
          typeof block.input?.command !== "string"
        ) continue;
        const cmd = block.input.command;
        if (/\b(xcodebuild|ios_build\.py|simulator\.py)\b/.test(cmd)) tool = "iOS";
        else if (/\b(tlc2\.TLC|tlc\.py|tla2tools\.jar)\b/.test(cmd)) tool = "TLC";
      }
    }
    result.set(key, { time: prev?.time ?? time, model: m.model, reads, short, hour, input, tool });
  }
  return [...result.values()].sort((a, b) => a.time - b.time);
}
type Group = {
  name: string;
  sessions: number;
  turns: number;
  short: number;
  hour: number;
  gaps: number;
  likely: number;
  tokens: number;
  priced: number;
  baseline: number;
  writeUsd: number | null;
  extraUsd: number | null;
};
export function summary() {
  return {
    linked: 0,
    read: 0,
    unavailable: 0,
    groups: [] as Group[],
    cold: { approvals: 0, retries: 0, writes: 0 },
    events: [] as {
      ticket: string;
      stage: string;
      group: string;
      tool: string;
      gapMinutes: number;
      ttlMinutes: number;
      tokens: number;
      extraUsd: number | null;
      time: string;
    }[],
  };
}
type Stats = ReturnType<typeof summary>;
export function measure(
  report: Stats,
  src: Session,
  rows: Turn[],
  helper: boolean,
  month: string,
  catalogue?: Catalogue,
) {
  const name = helper ? (src.trial ? "Helpers on pilot tickets" : "Helpers") : "Main agents";
  let group = report.groups.find((g) => g.name === name);
  if (!group) {
    group = {
      name,
      sessions: 0,
      turns: 0,
      short: 0,
      hour: 0,
      gaps: 0,
      likely: 0,
      tokens: 0,
      priced: 0,
      baseline: 0,
      writeUsd: null,
      extraUsd: null,
    };
    report.groups.push(group);
  }
  let seen = false;
  for (const [i, t] of rows.entries()) {
    const date = new Date(t.time).toISOString();
    if (!date.startsWith(month + "-") || t.time < src.start || t.time > src.end + 5000) continue;
    if (!seen) {
      group.sessions++;
      seen = true;
    }
    group.turns++;
    group.short += t.short;
    group.hour += t.hour;
    const p = rows[i - 1];
    if (!p) {
      if (!helper && src.after && t.short + t.hour > 0) {
        if (src.after === "After approval") report.cold.approvals++;
        else report.cold.retries++;
        report.cold.writes += t.short + t.hour;
      }
      continue;
    }
    if (p.model !== t.model || p.time < src.start) continue;
    const elapsed = t.time - p.time;
    if (elapsed >= 5 * minute) group.gaps++;
    // A mixed or unknown previous lifetime can't establish an expiry window.
    if ((p.short > 0) === (p.hour > 0) || (t.short > 0) === (t.hour > 0)) continue;
    const ttl = p.hour ? 60 : 5;
    const prior = p.reads + p.short + p.hour;
    const lost = prior - t.reads;
    const tokens = Math.min(lost, t.short + t.hour);
    if (elapsed < ttl * minute || tokens < 1024 || tokens < prior / 2) continue;
    group.likely++;
    group.tokens += tokens;
    const match = catalogue &&
      lookup(catalogue, { provider: "anthropic", model: t.model }, date, true);
    const context = t.input + t.reads + t.short + t.hour;
    const rates = match &&
      (match.price.tiers.findLast((x) => context > x.above)?.rates ?? match.price.rates);
    const write = t.hour ? rates?.cacheWrite1h : rates?.cacheWrite;
    let extraUsd = null;
    if (write != null && rates?.cacheRead != null) {
      extraUsd = tokens * (write - rates.cacheRead) / 1e6;
      group.priced++;
      if (match?.baseline) group.baseline++;
      group.writeUsd = (group.writeUsd ?? 0) + tokens * write / 1e6;
      group.extraUsd = (group.extraUsd ?? 0) + extraUsd;
    }
    report.events.push({
      ticket: src.ticket,
      stage: src.stage,
      group: name,
      tool: p.tool || "Other",
      gapMinutes: Math.floor(elapsed / minute),
      ttlMinutes: ttl,
      tokens,
      extraUsd,
      time: date,
    });
  }
  return seen;
}

export function cacheReader() {
  const cache = new Map<string, { stamp: string; data: Turn[] }>();
  async function read(path: string, cwd: string) {
    if (await Deno.realPath(path) !== path) throw Error("Unexpected transcript path");
    const stat = await Deno.lstat(path);
    if (!stat.isFile || stat.size > 24 * 1024 * 1024) throw Error("Unavailable activity");
    const stamp = cwd + "-" + stat.size + "-" + stat.mtime?.getTime();
    const old = cache.get(path);
    if (old?.stamp === stamp) return old.data;
    const data = turns(await Deno.readTextFile(path), cwd);
    if (cache.size >= 1600) cache.delete(cache.keys().next().value!);
    cache.set(path, { stamp, data });
    return data;
  }
  return async (sources: Session[], projects: string, month: string, catalogue?: Catalogue) => {
    const root = await Deno.realPath(projects);
    const report = summary();
    const from = Date.parse(month + "-01T00:00:00Z"), end = new Date(from);
    end.setUTCMonth(end.getUTCMonth() + 1);
    for (const src of sources) {
      if (src.end < from || src.start >= end.getTime()) continue;
      report.linked++;
      const folder = join(root, src.cwd.replace(/[^a-zA-Z0-9]/g, "-"));
      try {
        const parent = await read(join(folder, src.id + ".jsonl"), src.cwd);
        if (measure(report, src, parent, false, month, catalogue)) report.read++;
        else report.unavailable++;
      } catch {
        report.unavailable++;
        continue;
      }
      const children = join(folder, src.id, "subagents");
      try {
        if (await Deno.realPath(children) !== children) throw Error("Unexpected helper path");
        for await (const file of Deno.readDir(children)) {
          if (!file.isFile || !/^agent-[a-zA-Z0-9_-]+\.jsonl$/.test(file.name)) continue;
          try {
            const sub = await read(join(children, file.name), src.cwd);
            measure(report, src, sub, true, month, catalogue);
          } catch {
            report.unavailable++;
          }
        }
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) report.unavailable++;
      }
    }
    report.events.sort((a, b) => b.tokens - a.tokens);
    return report;
  };
}
