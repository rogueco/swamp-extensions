import { join } from "node:path";
import { z } from "npm:zod@4.3.6";

const seconds = z.number().finite().nonnegative();
const timing = z.object({
  version: z.literal(1),
  ended: z.number().int().positive(),
  head: z.string().regex(/^[a-f0-9]{40}$/),
  group: z.enum(["full", "hosted", "logic", "focused"]),
  working: z.boolean(),
  build: seconds.nullable(),
  elapsed: seconds.positive(),
  devices: z.number().int().min(1).max(3),
  iteration: z.number().int().positive(),
  counts: z.object({
    total: z.number().int().positive(),
    passed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    skipped: z.number().int().nonnegative(),
  }),
  tests: z.record(z.string().min(1).max(512), seconds),
});
type Sample = z.infer<typeof timing>;

function suites(run?: Sample) {
  const totals = new Map<string, number>();
  for (const [test, seconds] of Object.entries(run?.tests ?? {})) {
    const name = test.split("/").slice(0, -1).join("/") || "Other";
    totals.set(name, (totals.get(name) ?? 0) + seconds);
  }
  return totals;
}

export async function iosTimings(dir: string, month: string) {
  const files: string[] = [];
  try {
    for await (const entry of Deno.readDir(dir)) {
      if (!entry.isFile || !/^\d{13}-[0-9a-f]{32}\.json$/.test(entry.name)) continue;
      if (new Date(+entry.name.slice(0, 13)).toISOString().slice(0, 7) === month) {
        files.push(entry.name);
      }
    }
  } catch {
    return null;
  }
  const recent = [];
  const full: Sample[] = [];
  let ignored = 0;
  for (const file of files.sort().reverse().slice(0, 100)) {
    try {
      const path = join(dir, file);
      if ((await Deno.lstat(path)).size > 1_500_000) throw Error();
      const sample = timing.parse(JSON.parse(await Deno.readTextFile(path)));
      const { tests, ...row } = sample;
      const { total, passed, failed, skipped } = row.counts;
      if (
        row.ended !== Number(file.slice(0, 13)) || Object.keys(tests).length !== total ||
        total !== passed + failed + skipped
      ) throw Error();
      if (recent.length < 10) recent.push(row);
      if (row.group === "full" && total === passed && full.length < 10) full.push(sample);
    } catch {
      ignored++;
    }
  }
  const [last, prior] = full;
  const old = suites(prior);
  const slow = Object.entries(last?.tests ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([name, seconds]) => ({ name, seconds, previous: prior?.tests[name] ?? null }));
  const groups = [...suites(last)].sort((a, b) => b[1] - a[1]).slice(0, 8)
    .map(([name, seconds]) => ({ name, seconds, previous: old.get(name) ?? null }));
  return {
    recent,
    slow,
    groups,
    ignored,
    trend: full.map((r) => ({
      ended: r.ended,
      elapsed: r.elapsed,
      head: r.head.slice(0, 8),
      working: r.working,
    })),
  };
}
