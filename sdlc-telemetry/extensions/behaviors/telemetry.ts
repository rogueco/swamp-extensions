import { z } from "npm:zod@4.3.6";
import { FinalizeRunInput, rollupRunTelemetry, StageTelemetry } from "./_lib/schema.ts";
import { dispatchTelemetry, type ExportScope, secureEndpoint } from "./_lib/sink.ts";
import { getRunReplay, queryDashboardSummary, saveRunToSqlite } from "./_lib/sqlite_store.ts";

import { isAbsolute, resolve } from "node:path";
/** Resolve storage against the controller selected by Swamp, including --repo-dir. */
export function databasePath(ctx: Pick<SwampCtx, "globalArgs" | "repoDir">) {
  const file = ctx.globalArgs.sqlitePath ?? ".swamp/sdlc-telemetry.sqlite";
  if (!file || file === ":memory:" || isAbsolute(file)) return file;
  if (!ctx.repoDir || !isAbsolute(ctx.repoDir)) {
    throw Error("Relative sqlitePath requires an absolute Swamp repoDir");
  }
  return resolve(ctx.repoDir, file);
}
type SwampCtx = {
  repoDir?: string;
  globalArgs: {
    sqlitePath?: string;
    endpointUrl?: string;
    apiKey?: string;
    format?: "generic";
    exportScope?: ExportScope;
  };
  writeResource: (spec: string, name: string, value: unknown) => Promise<unknown>;
};

const StageRecordResource = StageTelemetry.extend({
  runId: z.string().min(1),
});

const RunTelemetryResource = z.object({
  runId: z.string(),
  path: z.record(z.string(), z.unknown()),
  status: z.string(),
  totals: z.record(z.string(), z.unknown()),
  stages: z.array(z.record(z.string(), z.unknown())),
  byModel: z.array(z.record(z.string(), z.unknown())),
  byRoleRoi: z.array(z.record(z.string(), z.unknown())),
  interventions: z.array(z.record(z.string(), z.unknown())),
  sink: z.object({
    dispatched: z.boolean(),
    mode: z.enum(["local-only", "sent", "error"]),
    httpStatus: z.number().int().optional(),
    error: z.string().optional(),
  }),
  authority: z.literal("observation-only"),
});

/** Records factory stage evidence, run summaries and optional consent-based exports. */
export const model = {
  type: "@rogueco/sdlc-telemetry/collector",
  version: "2026.12.29.1",
  globalArguments: z.object({
    /** Local SQLite 3 path for queryable analytics and replay. Defaults to .swamp/sdlc-telemetry.sqlite. */
    sqlitePath: z.string().default(".swamp/sdlc-telemetry.sqlite"),
    /** Optional destination URL supplied from a Swamp vault; omit for local-only mode. */
    endpointUrl: z.string().refine(secureEndpoint, "Expected HTTPS without user info or fragment")
      .optional().meta({ sensitive: true }),
    /** Optional bearer token supplied from a Swamp vault. */
    apiKey: z.string().optional().meta({ sensitive: true }),
    /** Full includes ticket identifiers, links and owner text. */
    exportScope: z.enum(["metrics", "full"]).default("metrics"),
    /** Payload shape. Transform it at the receiving endpoint if a service needs another one. */
    format: z.literal("generic").default("generic"),
  }),
  resources: {
    stageRecord: {
      description: "Telemetry for one SDLC stage (timings, agents, cost, owner interventions)",
      schema: StageRecordResource,
      lifetime: "infinite",
      garbageCollection: "1y",
    },
    runTelemetry: {
      description: "Rolled-up per-stage, per-model, and per-role ROI telemetry for one run",
      schema: RunTelemetryResource,
      lifetime: "infinite",
      garbageCollection: "1y",
    },
    dashboardSummary: {
      description:
        "Aggregate SQLite telemetry summary (ROI, median cost, tokens, min-score friction)",
      schema: z.record(z.string(), z.unknown()),
      lifetime: "1d",
      garbageCollection: "7d",
    },
    runReplay: {
      description: "Chronological event replay timeline for a single run",
      schema: z.record(z.string(), z.unknown()),
      lifetime: "1d",
      garbageCollection: "7d",
    },
  },
  methods: {
    record_stage: {
      description: "Record telemetry for a single SDLC stage locally in Swamp data",
      arguments: StageRecordResource,
      execute: async (args: z.infer<typeof StageRecordResource>, ctx: SwampCtx) => {
        const parsed = StageRecordResource.parse(args);
        return {
          dataHandles: [
            await ctx.writeResource(
              "stageRecord",
              `stage-${parsed.runId}-${parsed.stage}-r${parsed.round}`,
              parsed,
            ),
          ],
        };
      },
    },
    finalize_run: {
      description:
        "Roll up per-stage timings, owner interventions, and agent ROI, store in local SQLite 3, and optionally ship to a vault-configured endpoint",
      arguments: FinalizeRunInput,
      execute: async (args: z.infer<typeof FinalizeRunInput>, ctx: SwampCtx) => {
        const dbPath = databasePath(ctx);
        const rolled = dbPath ? saveRunToSqlite(dbPath, args) : rollupRunTelemetry(args);
        const sink = await dispatchTelemetry({
          endpointUrl: ctx.globalArgs.endpointUrl,
          apiKey: ctx.globalArgs.apiKey,
          exportScope: ctx.globalArgs.exportScope,
          run: rolled,
        });
        const value = {
          ...rolled,
          sink,
          authority: "observation-only" as const,
        };
        return {
          dataHandles: [
            await ctx.writeResource("runTelemetry", `run-${rolled.runId}`, value),
          ],
        };
      },
    },
    query_summary: {
      description:
        "Query local SQLite 3 for median cost, total tokens, agent ROI, and min-score friction",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, ctx: SwampCtx) => {
        const dbPath = databasePath(ctx);
        const summary = queryDashboardSummary(dbPath);
        return {
          dataHandles: [
            await ctx.writeResource("dashboardSummary", "summary-latest", summary),
          ],
        };
      },
    },
    get_replay: {
      description: "Load the chronological replay timeline for a single run from SQLite 3",
      arguments: z.object({ runId: z.string().min(1) }),
      execute: async (args: { runId: string }, ctx: SwampCtx) => {
        const dbPath = databasePath(ctx);
        const replay = getRunReplay(dbPath, args.runId);
        if (!replay) throw new Error(`No telemetry run found for runId "${args.runId}"`);
        return {
          dataHandles: [
            await ctx.writeResource("runReplay", `replay-${args.runId}`, replay),
          ],
        };
      },
    },
  },
};
