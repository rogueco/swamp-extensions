import { resolve } from "node:path";
import { z } from "npm:zod@4.3.6";
import {
  canonical,
  Catalogue,
  estimate,
  key,
  lookup,
  resolveEntry,
  Target,
  Usage,
} from "./_lib/pricing.ts";
import { accept, load, newest, status, sync } from "./_lib/store.ts";

type Context = {
  repoDir: string;
  signal?: AbortSignal;
  logger?: { warning: (message: string) => void; error: (message: string) => void };
  readResource?: (name: string) => Promise<Record<string, unknown> | null>;
  globalArgs: { directory?: string };
  writeResource: (spec: string, name: string, value: unknown) => Promise<unknown>;
};
const Global = z.object({ directory: z.string().min(1).default(".swamp/llm-pricing") });
const DateArg = z.string().datetime().optional();
const Query = Target.extend({ asOf: DateArg });
const Request = Query.extend(Usage.shape);
const Comparison = Usage.extend({ asOf: DateArg, targets: z.array(Target).min(1).max(25) });
const Review = Target.extend({ id: z.string().uuid() });
const Refresh = z.object({
  force: z.boolean().default(false),
  confirmedDelistings: z.array(z.string()).default([]),
});
const directory = (ctx: Context) =>
  resolve(ctx.repoDir, Global.parse(ctx.globalArgs ?? {}).directory);
async function result(ctx: Context, name: string, value: unknown) {
  return { dataHandles: [await ctx.writeResource(name, name, value)] };
}
const Mirror = z.object({
  revision: z.string().uuid(),
  lastSync: z.string().datetime(),
  catalogueJson: z.string(),
});
const Status = z.object({
  available: z.boolean(),
  revision: z.string().nullable(),
  firstSync: z.string().nullable(),
  lastSync: z.string().nullable(),
  stale: z.boolean(),
  fallbackError: z.string().nullable(),
  models: z.number(),
  unlisted: z.number(),
  pending: z.array(Target.extend({ id: z.string() })),
});
const Meta = z.object({
  revision: z.string(),
  lastSync: z.string(),
  stale: z.boolean(),
  unit: z.string(),
});
const Cost = Target.extend({
  estimatedCostUsd: z.number().nullable(),
  coverage: z.enum(["qualified", "complete", "unavailable"]),
}).passthrough();
const report = (description: string, schema: z.ZodType) => ({
  description,
  schema,
  lifetime: "infinite",
  garbageCollection: "30d",
});
async function mirror(ctx: Context) {
  const stored = await ctx.readResource?.("price-catalogue");
  if (!stored) return;
  const record = Mirror.parse(stored);
  const c = Catalogue.parse(JSON.parse(record.catalogueJson));
  if (c.revision !== record.revision || c.lastSync !== record.lastSync) {
    throw Error("Catalogue resource metadata mismatch");
  }
  return c;
}
async function current(ctx: Context) {
  const local = await load(directory(ctx));
  const remote = await mirror(ctx);
  if (!local) return remote;
  if (!remote) return local;
  return newest(local, remote);
}
async function read(ctx: Context) {
  const c = await current(ctx);
  if (!c) throw Error("No catalogue. Run sync first.");
  return c;
}
async function write(
  ctx: Context,
  method: "sync" | "accept",
  args: z.input<typeof Refresh> | z.input<typeof Review>,
) {
  try {
    const seed = await mirror(ctx);
    const dir = directory(ctx);
    const options = Refresh.parse(args);
    const summary = method === "sync"
      ? await sync(dir, options.force, undefined, options.confirmedDelistings, ctx.signal, seed)
      : await accept(dir, Review.parse(args), Review.parse(args).id, seed);
    if (summary.fallbackError) ctx.logger?.warning(summary.fallbackError);
    if (!summary.updated && summary.revision === seed?.revision) return { dataHandles: [] };
    const snapshot = await load(dir);
    if (!snapshot || snapshot.revision !== summary.revision) {
      throw Error("Snapshot changed during sync, retry to reconcile");
    }
    const handle = await ctx.writeResource("catalogue", "price-catalogue", {
      revision: snapshot.revision,
      lastSync: snapshot.lastSync,
      catalogueJson: JSON.stringify(snapshot),
    });
    return { dataHandles: [await ctx.writeResource(method, method, summary), handle] };
  } catch (err) {
    ctx.logger?.error("Pricing " + method + " failed: " + String(err));
    throw err;
  }
}
function describe(c: Catalogue) {
  return { revision: c.revision, lastSync: c.lastSync, stale: status(c).stale, unit: c.unit };
}
/** Refresh public text pricing and query versioned USD estimates without sending usage to providers. */
export const behavior = {
  type: "@rogueco/llm-pricing",
  version: "2026.12.29.1",
  globalArguments: Global,
  resources: {
    catalogue: report("Portable versioned price catalogue", Mirror),
    sync: report("Refresh summary", Status.extend({ updated: z.boolean() })),
    status: report("Current counts and pending changes", Status),
    lookup: report(
      "Latest or historic rate",
      Meta.extend({ match: Target.passthrough().nullable() }),
    ),
    history: report(
      "Revisions and pending proposal",
      Meta.extend({ entry: Target.passthrough().nullable() }),
    ),
    accept: report("Reviewed revision", Status.extend({ updated: z.boolean() })),
    estimate: report("Estimated USD costs", Meta.extend(Cost.shape).passthrough()),
    compare: report("Fixed-workload estimates", Meta.extend({ estimates: z.array(Cost) })),
  },
  methods: {
    sync: {
      description:
        "Refresh public price feeds if the snapshot is at least 24 hours old. Force bypasses the age check.",
      arguments: Refresh,
      execute: (args: z.input<typeof Refresh>, ctx: Context) => write(ctx, "sync", args),
    },
    status: {
      description:
        "Check freshness, coverage and pending price changes without contacting providers.",
      arguments: z.object({}),
      execute: async (_: unknown, ctx: Context) =>
        result(ctx, "status", status(await current(ctx) ?? null)),
    },
    lookup: {
      description: "Look up a provider and model at a recorded UTC time or the latest rate.",
      arguments: Query,
      execute: async (args: z.input<typeof Query>, ctx: Context) => {
        const q = Query.parse(args), c = await read(ctx);
        return result(ctx, "lookup", { ...describe(c), match: lookup(c, q, q.asOf) });
      },
    },
    history: {
      description: "Show accepted price revisions and any held proposal for a model.",
      arguments: Target,
      execute: async (args: Target, ctx: Context) => {
        const c = await read(ctx);
        return result(ctx, "history", {
          ...describe(c),
          entry: c.entries[key(canonical(Target.parse(args)))] ??
            resolveEntry(c, Target.parse(args)) ?? null,
        });
      },
    },
    accept: {
      description: "Accept only the reviewed proposal with this exact pending ID.",
      arguments: Review,
      execute: (args: z.input<typeof Review>, ctx: Context) => {
        const q = Review.parse(args);
        return write(ctx, "accept", q);
      },
    },
    estimate: {
      description:
        "Estimate USD for uncached input, output and optional disjoint cache and extra reasoning counts.",
      arguments: Request,
      execute: async (args: z.input<typeof Request>, ctx: Context) => {
        const q = Request.parse(args), c = await read(ctx);
        return result(ctx, "estimate", { ...describe(c), ...estimate(c, q, q, q.asOf) });
      },
    },
    compare: {
      description: "Reprice a fixed token workload for up to 25 targets using one snapshot.",
      arguments: Comparison,
      execute: async (args: z.input<typeof Comparison>, ctx: Context) => {
        const q = Comparison.parse(args), c = await read(ctx);
        return result(ctx, "compare", {
          ...describe(c),
          estimates: q.targets.map((t) => estimate(c, t, q, q.asOf)),
        });
      },
    },
  },
};
