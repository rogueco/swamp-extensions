import type { rollupRunTelemetry } from "./schema.ts";

export type RolledUpRun = ReturnType<typeof rollupRunTelemetry>;

export type SinkFormat = "generic" | "hub-compat";

export const sinkDeps = {
  fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  timeoutMs: 10_000,
};

export type ExportScope = "metrics" | "full";

export function secureEndpoint(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

export function formatSinkPayload(
  run: RolledUpRun,
  format: SinkFormat,
  scope: ExportScope = "metrics",
): Record<string, unknown> {
  if (scope !== "full") {
    if (format !== "generic") throw new Error("Hub export requires full consent");
    const {
      activeAgentMs,
      ownerWaitMs,
      interventionCount,
      agentCallCount,
      knownCostUsd,
      unknownCostCalls,
    } = run.totals;
    return {
      schemaVersion: 1,
      kind: "sdlc.run.metrics",
      status: run.status,
      totals: {
        activeAgentMs,
        ownerWaitMs,
        interventionCount,
        agentCallCount,
        knownCostUsd,
        unknownCostCalls,
      },
    };
  }
  if (format === "generic") {
    return {
      schemaVersion: 1,
      kind: "sdlc.run.telemetry",
      ...run,
    };
  }

  // Tracker/hub-compatible envelope with per-stage & ROI summary attached.
  return {
    runId: run.runId,
    issueKey: run.path.issueKey ?? run.path.workItem.toUpperCase(),
    status: run.status === "escalated" ? "failed" : run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt ?? undefined,
    pullRequestUrl: run.pullRequestUrl ?? undefined,
    branch: run.branch ?? undefined,
    byModel: run.byModel.map((m) => ({
      model: m.model,
      provider: m.provider,
      inputTokens: m.inputTokens,
      outputTokens: m.outputTokens,
      cacheReadTokens: m.cacheReadTokens,
      cacheWriteTokens: m.cacheWriteTokens,
    })),
    telemetry: {
      path: run.path,
      totals: run.totals,
      stages: run.stages,
      byRoleRoi: run.byRoleRoi,
      interventions: run.interventions,
    },
  };
}

/**
 * Sends a rolled-up telemetry record to a vault-configured HTTP endpoint.
 * If `endpointUrl` is empty/undefined, stays 100% local and makes no network call.
 */
export async function dispatchTelemetry(options: {
  endpointUrl?: string;
  apiKey?: string;
  format?: SinkFormat;
  exportScope?: ExportScope;
  run: RolledUpRun;
}): Promise<{
  dispatched: boolean;
  mode: "local-only" | "sent" | "error";
  httpStatus?: number;
  error?: string;
}> {
  const url = options.endpointUrl?.trim();
  if (!url) {
    return { dispatched: false, mode: "local-only" };
  }

  if (!secureEndpoint(url)) return { dispatched: false, mode: "error", error: "invalid-endpoint" };
  if (options.format === "hub-compat" && options.exportScope !== "full") {
    return { dispatched: false, mode: "error", error: "full-consent-required" };
  }
  const payload = formatSinkPayload(options.run, options.format ?? "generic", options.exportScope);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), sinkDeps.timeoutMs);

  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
    };
    if (options.apiKey?.trim()) {
      headers.authorization = `Bearer ${options.apiKey.trim()}`;
    }

    const res = await sinkDeps.fetch(url, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    await res.body?.cancel().catch(() => {});
    if (res.ok) {
      return { dispatched: true, mode: "sent", httpStatus: res.status };
    }
    return {
      dispatched: false,
      mode: "error",
      httpStatus: res.status,
      error: "http-error",
    };
  } catch {
    return {
      dispatched: false,
      mode: "error",
      error: controller.signal.aborted ? "timeout" : "transport-error",
    };
  } finally {
    clearTimeout(timer);
  }
}
