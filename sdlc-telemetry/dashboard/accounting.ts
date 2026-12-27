import { type DatabaseSync } from "node:sqlite";
import {
  costIndex,
  type Row,
  type RunRef,
  supervisorReader,
} from "../extensions/behaviors/_lib/accounting.ts";
import { Catalogue } from "../extensions/behaviors/_lib/price_reader.ts";

// Projection only. Do not modify telemetry, billing, or dispatch budget inputs.
export function readCosts(repo: string, prices: string) {
  const reader = supervisorReader();
  let exclude = new Set<string>();
  const excludeSessions = (ids: string[]) => {
    exclude = new Set(ids);
  };
  async function load(db: DatabaseSync) {
    let catalogue: Catalogue | undefined, pricingError = false;
    try {
      catalogue = Catalogue.parse(JSON.parse(await Deno.readTextFile(prices)));
    } catch (e) {
      pricingError = !(e instanceof Deno.errors.NotFound);
    }
    let dir: string | undefined;
    try {
      const config = JSON.parse(await Deno.readTextFile(repo + "/.swamp/factory-costs.json"));
      if (typeof config.claudeProject === "string") dir = config.claudeProject;
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) dir = "invalid";
    }
    const runs = db.prepare(
      "SELECT run_id,project,work_item,started_at,finished_at,row_number() OVER (PARTITION BY project,work_item ORDER BY started_at,run_id) attempt FROM runs",
    ).all() as unknown as RunRef[];
    const activity = await reader(dir, repo, runs, exclude);
    return { runs, activity, catalogue, pricingError };
  }
  async function projection(db: DatabaseSync) {
    const { runs, activity, catalogue, pricingError } = await load(db);
    const rows = db.prepare("SELECT a.*,r.work_item FROM agent_calls a JOIN runs r USING(run_id)")
      .all() as unknown as Row[];
    const index = costIndex(runs, [...rows, ...activity.rows], catalogue);
    return {
      ...index,
      meta: { supervision: activity.status, pricingError, priceDate: catalogue?.lastSync ?? null },
    };
  }
  return { load, projection, excludeSessions };
}

// A provider may reuse a call ID for multiple stages in a single delivery.
export function replayEstimates(calls: Row[]) {
  const quotes = new Map<number, number>();
  for (const c of calls) {
    const id = Reflect.get(c, "id");
    if (typeof id === "number" && c.supplement) quotes.set(id, c.supplement.usd);
  }
  return quotes;
}
