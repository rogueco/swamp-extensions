// Offline cost projection for a run summary. Read only the explicitly configured
// catalogue and controller session directory. Return numeric summaries only.
import { Catalogue } from "./price_reader.ts";
import { costIndex, costs, type Row, type RunRef, supervisorReader } from "./accounting.ts";

const input: {
  calls: Row[];
  runs: RunRef[];
  current: string;
  catalogue?: string;
  claudeProject?: string;
  excluded: string[];
} = await new Response(Deno.stdin.readable).json();
let catalogue: Catalogue | undefined;
if (input.catalogue) {
  try {
    catalogue = Catalogue.parse(JSON.parse(await Deno.readTextFile(input.catalogue)));
  } catch { /* Retain reported values. Coverage identifies missing prices. */ }
}
const activity = await supervisorReader()(
  input.claudeProject,
  Deno.cwd(),
  input.runs,
  new Set(input.excluded),
);
const index = costIndex(input.runs, [...input.calls, ...activity.rows], catalogue);
const current = index.byRun.get(input.current) ?? [];
const byModel = new Map<string, Row[]>();
for (const r of current) {
  if (r.role === "supervisor") continue;
  if (!byModel.has(r.model)) byModel.set(r.model, []);
  byModel.get(r.model)!.push(r);
}
console.log(JSON.stringify({
  status: activity.status,
  catalogue: catalogue?.lastSync ?? null,
  run: index.runCosts.get(input.current),
  ticket: index.tickets.get(input.runs[0].work_item),
  models: Object.fromEntries([...byModel].map(([k, v]) => [k, costs(v)])),
}));
