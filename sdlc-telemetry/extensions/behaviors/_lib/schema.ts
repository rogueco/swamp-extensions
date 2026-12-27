import { ModelUsage, UsageDetails } from "./accounting.ts";
export { ModelUsage, UsageDetails };
import { z } from "npm:zod@4.3.6";

const Count = z.number().int().nonnegative();

export const Provider = z.enum(["anthropic", "openai", "google", "unknown"]);
export type Provider = z.infer<typeof Provider>;

export function callUsage(raw: unknown, exitCode?: number) {
  const usage = ModelUsage.extend({
    model: z.string().min(1).optional(),
    provider: Provider.optional(),
    byModel: UsageDetails.shape.byModel.catch(undefined),
  }).parse(raw ?? {});
  const model = usage.model ?? "unknown";
  const provider: Provider = model.startsWith("gpt-")
    ? "openai"
    : model.startsWith("gemini-")
    ? "google"
    : model.startsWith("claude-")
    ? "anthropic"
    : usage.provider ?? "unknown";
  return {
    provider,
    model,
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    cacheReadTokens: usage.cacheReadTokens ?? null,
    cacheWriteTokens: usage.cacheWriteTokens ?? null,
    costUsd: usage.costUsd ?? null,
    numTurns: usage.numTurns ?? null,
    usageDetails: {
      reasoningOutputTokens: usage.reasoningOutputTokens,
      byModel: usage.byModel,
      exitCode,
    },
  };
}

export const AgentCallTelemetry = z.object({
  usageDetails: UsageDetails.optional(),
  callId: z.string().min(1),
  role: z.string().min(1), // e.g. lead, plan-ddd, implementer, council:security-adversary, outcome-verifier
  provider: Provider,
  model: z.string().min(1),
  effort: z.enum(["low", "medium", "high", "xhigh"]),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime(),
  inputTokens: Count.nullable().default(null),
  outputTokens: Count.nullable().default(null),
  cacheReadTokens: Count.nullable().default(null),
  cacheWriteTokens: Count.nullable().default(null),
  /** Null when unpriced/unavailable; never zeroed for missing receipts. */
  costUsd: z.number().nonnegative().nullable().default(null),
  /** ROI / value signals for evaluating which agents pay for themselves. */
  findingsRaised: z
    .object({
      critical: Count.default(0),
      high: Count.default(0),
      medium: Count.default(0),
      low: Count.default(0),
    })
    .optional(),
  findingsFixed: Count.optional(),
  testsPruned: Count.optional(),
  numTurns: Count.nullable().optional(),
  phase: z.enum(["automated", "post-workflow"]).default("automated"),
  scoreGiven: z.number().min(1).max(10).optional(),
  verdict: z.enum(["approve", "revise", "pass", "fail", "info"]).optional(),
});
export type AgentCallTelemetry = z.infer<typeof AgentCallTelemetry>;

export const OwnerIntervention = z.object({
  at: z.string().datetime(),
  kind: z.enum(["question", "approval", "revision", "takeover", "other"]),
  promptSummary: z.string().min(1).max(500),
  resolutionSummary: z.string().max(500).optional(),
  waitMs: Count.default(0),
});
export type OwnerIntervention = z.infer<typeof OwnerIntervention>;

export const StageTelemetry = z.object({
  stage: z.enum([
    "preflight",
    "design",
    "build",
    "council",
    "verify",
    "draft-pr",
    "audit",
    "pen-test",
  ]),
  round: z.number().int().nonnegative().default(0),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime(),
  ownerWaitMs: Count.default(0),
  interventions: z.array(OwnerIntervention).default([]),
  agentCalls: z.array(AgentCallTelemetry).default([]),
  checksRun: Count.default(0),
  checksPassed: z.boolean().nullable().default(null),
});
export type StageTelemetry = z.infer<typeof StageTelemetry>;

export const RunPathMetadata = z.object({
  project: z.string().min(1),
  workItem: z.string().min(1),
  issueKey: z.string().optional(),
  mode: z.enum(["deliver", "audit", "pen-test"]).default("deliver"),
  lane: z.enum([
    "shaped",
    "design-gate",
    "direct",
    "guided",
    "delegated",
    "design-only",
    "full-delivery",
  ]).default("design-gate"),
  complexity: z.enum(["xs", "small", "medium", "large"]).default("medium"),
  driver: z.string().min(1),
  useCouncil: z.boolean().default(true),
  requireTla: z.boolean().default(false),
  degradationNotices: z.array(z.string()).default([]),
});
export type RunPathMetadata = z.infer<typeof RunPathMetadata>;

export const FinalizeRunInput = z.object({
  runId: z.string().min(1),
  path: RunPathMetadata,
  status: z.enum(["running", "done", "failed", "escalated", "cancelled"]),
  deliveryState: z
    .enum(["implemented", "review-incomplete", "changes-required", "verified", "pr-ready"])
    .optional(),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  pullRequestUrl: z.string().url().optional(),
  branch: z.string().optional(),
  stages: z.array(StageTelemetry).min(1),
});
export type FinalizeRunInput = z.infer<typeof FinalizeRunInput>;

/** Unions overlapping [startMs, endMs] intervals so parallel agents never double-count wall time. */
export function unionIntervalsMs(intervals: Array<[number, number]>): number {
  const valid = intervals
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0]);
  if (valid.length === 0) return 0;

  let total = 0;
  let [curS, curE] = valid[0];
  for (let i = 1; i < valid.length; i++) {
    const [s, e] = valid[i];
    if (s <= curE) {
      if (e > curE) curE = e;
    } else {
      total += curE - curS;
      curS = s;
      curE = e;
    }
  }
  total += curE - curS;
  return total;
}

function sumNullableCost(calls: AgentCallTelemetry[]): {
  knownCostUsd: number;
  unknownCostCalls: number;
} {
  let knownCostUsd = 0;
  let unknownCostCalls = 0;
  for (const c of calls) {
    if (typeof c.costUsd === "number" && Number.isFinite(c.costUsd)) {
      knownCostUsd += c.costUsd;
    } else {
      unknownCostCalls++;
    }
  }
  return {
    knownCostUsd: Math.round(knownCostUsd * 1_000_000) / 1_000_000,
    unknownCostCalls,
  };
}

/**
 * Computes the complete per-stage, per-model, and per-role ROI rollup for one run.
 * Preserves unknown costs explicitly (never zeroing unpriced receipts) and unions
 * parallel agent intervals.
 */
export function rollupRunTelemetry(raw: z.input<typeof FinalizeRunInput>) {
  const input = FinalizeRunInput.parse(raw);

  const allCalls: AgentCallTelemetry[] = [];
  const allInterventions: Array<{ stage: string; intervention: OwnerIntervention }> = [];

  const stageSummaries = input.stages.map((st) => {
    allCalls.push(...st.agentCalls);
    for (const iv of st.interventions) {
      allInterventions.push({ stage: st.stage, intervention: iv });
    }
    const wallMs = Math.max(0, Date.parse(st.finishedAt) - Date.parse(st.startedAt));
    const activeAgentMs = unionIntervalsMs(
      st.agentCalls.map((c) => [Date.parse(c.startedAt), Date.parse(c.finishedAt)]),
    );
    const cost = sumNullableCost(st.agentCalls);
    const highCriticalCaught = st.agentCalls.reduce(
      (acc, c) => acc + (c.findingsRaised?.critical ?? 0) + (c.findingsRaised?.high ?? 0),
      0,
    );
    const testsPruned = st.agentCalls.reduce((acc, c) => acc + (c.testsPruned ?? 0), 0);

    return {
      stage: st.stage,
      round: st.round,
      wallMs,
      activeAgentMs,
      ownerWaitMs: st.ownerWaitMs,
      interventionCount: st.interventions.length,
      agentCallCount: st.agentCalls.length,
      knownCostUsd: cost.knownCostUsd,
      unknownCostCalls: cost.unknownCostCalls,
      highCriticalCaught,
      testsPruned,
      checksRun: st.checksRun,
      checksPassed: st.checksPassed,
    };
  });

  // Aggregate by (provider, model) — compatible with standard `byModel` envelopes plus Google support.
  const byModelMap = new Map<
    string,
    {
      provider: Provider;
      model: string;
      calls: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheWriteTokens: number;
      knownCostUsd: number;
      unknownCostCalls: number;
    }
  >();

  // Aggregate ROI by agent role so you can see where value actually comes from.
  const byRoleMap = new Map<
    string,
    {
      role: string;
      calls: number;
      knownCostUsd: number;
      unknownCostCalls: number;
      highCriticalCaught: number;
      mediumCaught: number;
      testsPruned: number;
    }
  >();

  for (const c of allCalls) {
    const mKey = `${c.provider}:${c.model}`;
    const m = byModelMap.get(mKey) ?? {
      provider: c.provider,
      model: c.model,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      knownCostUsd: 0,
      unknownCostCalls: 0,
    };
    m.calls++;
    m.inputTokens += c.inputTokens ?? 0;
    m.outputTokens += c.outputTokens ?? 0;
    m.cacheReadTokens += c.cacheReadTokens ?? 0;
    m.cacheWriteTokens += c.cacheWriteTokens ?? 0;
    if (typeof c.costUsd === "number") {
      m.knownCostUsd = Math.round((m.knownCostUsd + c.costUsd) * 1_000_000) / 1_000_000;
    } else {
      m.unknownCostCalls++;
    }
    byModelMap.set(mKey, m);

    const r = byRoleMap.get(c.role) ?? {
      role: c.role,
      calls: 0,
      knownCostUsd: 0,
      unknownCostCalls: 0,
      highCriticalCaught: 0,
      mediumCaught: 0,
      testsPruned: 0,
    };
    r.calls++;
    if (typeof c.costUsd === "number") {
      r.knownCostUsd = Math.round((r.knownCostUsd + c.costUsd) * 1_000_000) / 1_000_000;
    } else {
      r.unknownCostCalls++;
    }
    r.highCriticalCaught += (c.findingsRaised?.critical ?? 0) + (c.findingsRaised?.high ?? 0);
    r.mediumCaught += c.findingsRaised?.medium ?? 0;
    r.testsPruned += c.testsPruned ?? 0;
    byRoleMap.set(c.role, r);
  }

  const totalCost = sumNullableCost(allCalls);
  const totalOwnerWaitMs = input.stages.reduce((acc, s) => acc + s.ownerWaitMs, 0);
  const totalActiveAgentMs = unionIntervalsMs(
    allCalls.map((c) => [Date.parse(c.startedAt), Date.parse(c.finishedAt)]),
  );

  return {
    runId: input.runId,
    path: input.path,
    status: input.status,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt ?? null,
    pullRequestUrl: input.pullRequestUrl ?? null,
    branch: input.branch ?? null,
    totals: {
      activeAgentMs: totalActiveAgentMs,
      ownerWaitMs: totalOwnerWaitMs,
      interventionCount: allInterventions.length,
      agentCallCount: allCalls.length,
      knownCostUsd: totalCost.knownCostUsd,
      unknownCostCalls: totalCost.unknownCostCalls,
    },
    stages: stageSummaries,
    byModel: Array.from(byModelMap.values()),
    byRoleRoi: Array.from(byRoleMap.values()),
    interventions: allInterventions.map(({ stage, intervention }) => ({
      stage,
      ...intervention,
    })),
  };
}
