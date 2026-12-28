import { guard, renderHelpers } from "./privacy.ts";
import { readCosts, replayEstimates } from "./accounting.ts";
import { cacheReader, sessions } from "./cache.ts";
import {
  saveVerification,
  verificationReport,
} from "../extensions/behaviors/_lib/verification_cost.ts";
import { kitStatus, referenceVersion } from "./kit_status.ts";
import { diskSpace, resourceMonitor } from "./resources.ts";
import { Catalogue } from "../extensions/behaviors/_lib/price_reader.ts";
import { callUsage } from "../extensions/behaviors/_lib/schema.ts";
import { staticAnalysis } from "../extensions/behaviors/_lib/static_analysis.ts";
import { iosTimings } from "../extensions/behaviors/_lib/ios_timings.ts";
import { efficiency, saveUnlinked } from "../extensions/behaviors/_lib/efficiency.ts";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "node:path";
import {
  adoptionStudy,
  type BatchRow,
  confirmedHead,
  deliveries,
  finalChecks,
  followUp,
  implementationRole,
  type Merge,
  mergeForReceipt,
  parseMerges,
  preservePartialEvidence,
  ReceiptIndex,
  recordedMerges,
  saveDelivery,
  saveStudy,
  taggedForStudy,
} from "../extensions/behaviors/_lib/reconcile.ts";
import {
  decisionHistory,
  deliveryModes,
  saveDecisions,
} from "../extensions/behaviors/_lib/modes.ts";
import { report, saveBudget, watchdog } from "../extensions/behaviors/_lib/operations.ts";
import {
  fromAgent,
  fromGates,
  requiredForRun,
  type Stage,
} from "../extensions/behaviors/_lib/formal.ts";
import {
  getRolloutDetail,
  getRunReplay,
  listRollouts,
  openTelemetryDb,
  queryDashboardSummary,
  reconcileAttempt,
  saveRunToSqlite,
} from "../extensions/behaviors/_lib/sqlite_store.ts";

import {
  activeStages,
  dashboardConfig,
  type Factory,
  reflectStages,
  reviewVerdict,
  routeFactory,
} from "./factories.ts";

const { port, factories, projects: portfolioProjects } = dashboardConfig(Deno.args);
const sessionIndex = Deno.args.indexOf("--session-file");
const password = sessionIndex === -1
  ? undefined
  : await Deno.readTextFile(Deno.args[sessionIndex + 1]);
if (sessionIndex !== -1 && (!password || !/^[a-f0-9]{48}$/.test(password))) {
  throw Error("Invalid dashboard session file");
}
const prefixes = Deno.args.flatMap((arg, index) =>
  arg === "--simulator-prefix" ? [Deno.args[index + 1]] : []
);
if (prefixes.some((p) => !p || !/^[a-z0-9][a-z0-9_-]*-$/i.test(p))) {
  throw Error("Use a non-empty simulator prefix ending in a dash");
}
const readResources = resourceMonitor(
  portfolioProjects.length ? portfolioProjects : factories,
  prefixes,
);
const liveStages = new Map<string, ReturnType<typeof activeStages>>();
function rolloutDetail(path: string, name: string) {
  const detail = getRolloutDetail(path, name);
  const stages = liveStages.get(path);
  if (detail && stages && !detail.archivedAt) reflectStages(detail.nodes, stages);
  return detail;
}
function rolloutList(path: string) {
  const list = listRollouts(path);
  if (liveStages.get(path)?.size) {
    for (const r of list) {
      const detail = rolloutDetail(path, r.name);
      if (detail) {
        r.waitingDecisions = detail.nodes.filter((n) =>
          n.status === "awaiting-design" || n.status === "gate-waiting"
        ).length;
      }
    }
  }
  return list;
}
const escapeLabel = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// Each controller owns its sync queue, receipt index, watcher and CLI working directory.
async function createDashboard(factory: Factory) {
  const { args, dbPath, repoDir, label: factoryLabel } = factory;
  const improvementFlag = args.indexOf("--improvement-report");
  const improvementReport = improvementFlag >= 0
    ? args[improvementFlag + 1]
    : repoDir + "/.swamp/factory-improve/summary.json";
  let cacheSources: ReturnType<typeof sessions> | undefined;
  const readCache = cacheReader();
  const pendingCache = new Map<string, Promise<unknown>>();
  let workflowAuth = new Map<string, string>();
  const seedDemo = args.includes("--seed-demo");

  async function runSwampJson(cmdArgs: string[]): Promise<unknown | null> {
    try {
      const cmd = new Deno.Command("swamp", {
        args: [...cmdArgs, "--no-telemetry"],
        cwd: repoDir,
        stdout: "piped",
        stderr: "piped",
      });
      const out = await cmd.output();
      if (!out.success) return null;
      const text = new TextDecoder().decode(out.stdout).trim();
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  }

  type AgentReceipt = {
    name: string;
    createdAt: string;
    effort?: string;
    exitCode?: number;
    output?: string;
    workflowRunId?: string;
    step?: string;
    phase: "automated" | "post-workflow";
    usage?: {
      model?: string;
      durationMs?: number;
      durationApiMs?: number;
      inputTokens?: number;
      outputTokens?: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      costUsd?: number;
      numTurns?: number;
    };
  };

  function receiptDurationMs(usage?: AgentReceipt["usage"]): number {
    return Math.max(usage?.durationMs ?? 0, usage?.durationApiMs ?? 0);
  }

  function parseReviewMetrics(
    text?: string,
    explicitScore?: number | null,
    explicitVerdict?: string | null,
  ): {
    scoreGiven?: number;
    verdict?: "approve" | "revise" | "pass" | "fail";
    findingsRaised: { critical: number; high: number; medium: number; low: number };
    testsPruned: number;
  } {
    const raw = text ?? "";
    let scoreGiven: number | undefined =
      typeof explicitScore === "number" && Number.isFinite(explicitScore) && explicitScore >= 1 &&
        explicitScore <= 10
        ? explicitScore
        : undefined;
    if (scoreGiven === undefined) {
      const sm = raw.replaceAll("**", "").match(
        /(?:^|[\n(\[])\s*(?:review\s+)?score\s*[:–—-]\s*(\d+(?:\.\d+)?)\s*\/\s*10\b/i,
      );
      if (sm) {
        const n = Number(sm[1]);
        if (n >= 1 && n <= 10) scoreGiven = n;
      }
    }

    const verdict = reviewVerdict(raw, explicitVerdict);

    let critical = 0;
    let high = 0;
    let medium = 0;
    let low = 0;

    // 1. Markdown table rows: | ID | **High** | ... |
    const tableSevs = raw.matchAll(/\|\s*(?:\*\*)?(Critical|High|Medium|Low)(?:\*\*)?\s*\|/gi);
    for (const m of tableSevs) {
      const s = m[1].toLowerCase();
      if (s === "critical") critical++;
      else if (s === "high") high++;
      else if (s === "medium") medium++;
      else if (s === "low") low++;
    }

    // 2. Markdown section headings (e.g. "#### High\n1. ..." or "### Medium\n- ...")
    if (critical + high + medium + low === 0) {
      const lines = raw.split(/\r?\n/);
      let section: "critical" | "high" | "medium" | "low" | null = null;
      for (const line of lines) {
        const h = line.match(/^#{2,5}\s*(?:\*\*)?(Critical|High|Medium|Low)\b/i);
        if (h) {
          section = h[1].toLowerCase() as "critical" | "high" | "medium" | "low";
          continue;
        }
        if (/^#{1,5}\s+/.test(line) || /^---/.test(line)) {
          section = null;
          continue;
        }
        if (section) {
          const item = line.match(/^\s*(?:[-*]|\d+\.)\s+(.+)$/);
          if (
            item && !/^none\.?$/i.test(item[1].trim()) &&
            !/^no\s+(?:critical|high|medium|low)/i.test(item[1].trim())
          ) {
            if (section === "critical") critical++;
            else if (section === "high") high++;
            else if (section === "medium") medium++;
            else if (section === "low") low++;
          }
        }
      }
    }

    let testsPruned = 0;
    const prunedMatches = raw.matchAll(
      /\b(?:pruned|removed|deleted)\s+(\d+)\s+(?:low[- ]value|bloat|redundant)?\s*tests?\b/gi,
    );
    for (const pm of prunedMatches) {
      testsPruned += Number(pm[1]);
    }

    return {
      scoreGiven,
      verdict,
      findingsRaised: { critical, high, medium, low },
      testsPruned,
    };
  }

  function readAllAgentReceipts(
    index: ReceiptIndex,
    modelName: string,
    runId: string,
    sinceMs: number,
    runEndMs: number | null,
    claimedCallIds: Set<string>,
  ): AgentReceipt[] {
    const receipts: AgentReceipt[] = [];
    for (const item of index.calls(modelName, runId, sinceMs, "run-", claimedCallIds)) {
      const data = item as {
        name?: string;
        createdAt?: string;
        tags?: { workflowRunId?: string; step?: string };
        content?: {
          effort?: string;
          exitCode?: number;
          output?: string;
          response?: string;
          usage?: AgentReceipt["usage"];
        };
      } | null;
      if (!data?.content) continue;
      const receiptRunId = data.tags?.workflowRunId;
      if (receiptRunId && receiptRunId !== runId) continue;
      const resolvedName = data.name ?? item.name;
      const createdMs = Date.parse(data.createdAt ?? item.createdAt);
      const isPostWorkflow = runEndMs !== null && createdMs > runEndMs + (receiptRunId ? 5000 : 0);
      receipts.push({
        name: resolvedName,
        createdAt: data.createdAt ?? item.createdAt,
        effort: data.content.effort,
        exitCode: data.content.exitCode,
        output: data.content.output ?? data.content.response,
        workflowRunId: receiptRunId,
        step: data.tags?.step,
        phase: isPostWorkflow ? "post-workflow" : "automated",
        usage: data.content.usage,
      });
    }
    return receipts;
  }

  type ReviewReceipt = ReturnType<typeof callUsage> & {
    name: string;
    createdAt: string;
    role: string;
    durationMs: number;
    phase: "automated" | "post-workflow";
    needsRepair?: boolean;
    verdict?: string;
    score?: number | null;
    text?: string;
  };

  function readGeminiReceipts(
    index: ReceiptIndex,
    modelName: string,
    workItem: string,
    runId: string,
    sinceMs: number,
    runEndMs: number | null,
    claimedCallIds: Set<string>,
  ): ReviewReceipt[] {
    const out: ReviewReceipt[] = [];
    for (
      const item of index.calls(
        modelName,
        runId,
        sinceMs,
        "gemini-" + workItem + "-",
        claimedCallIds,
      )
    ) {
      const data = item as {
        name?: string;
        createdAt?: string;
        tags?: { workflowRunId?: string };
        content?: {
          role?: string;
          model?: string;
          durationMs?: number;
          inputTokens?: number | null;
          outputTokens?: number | null;
          needsRepair?: boolean;
          verdict?: string;
          score?: number | null;
          text?: string;
        };
      } | null;
      if (!data?.content) continue;
      const receiptRunId = data.tags?.workflowRunId;
      if (receiptRunId && receiptRunId !== runId) continue;
      const resolvedName = data.name ?? item.name;
      const createdMs = Date.parse(data.createdAt ?? item.createdAt);
      const isPostWorkflow = runEndMs !== null && createdMs > runEndMs + (receiptRunId ? 5000 : 0);
      out.push({
        name: resolvedName,
        createdAt: data.createdAt ?? item.createdAt,
        role: data.content.role ?? "outcome-verifier",
        ...callUsage(data.content),
        durationMs: data.content.durationMs ?? 0,
        phase: isPostWorkflow ? "post-workflow" : "automated",
        needsRepair: data.content.needsRepair,
        verdict: data.content.verdict,
        score: data.content.score,
        text: data.content.text,
      });
    }
    return out;
  }

  function readDeliveryOutcomeState(
    index: ReceiptIndex,
    modelName: string,
    workItem: string,
    runId: string,
  ):
    | "implemented"
    | "review-incomplete"
    | "changes-required"
    | "verified"
    | "pr-ready"
    | undefined {
    const data = index.outcome(modelName, workItem, runId) as {
      tags?: { workflowRunId?: string };
      content?: { state?: string };
    } | null;
    if (!data?.content?.state) return undefined;
    if (data.tags?.workflowRunId && data.tags.workflowRunId !== runId) return undefined;
    const s = data.content.state;
    if (
      s === "implemented" || s === "review-incomplete" || s === "changes-required" ||
      s === "verified" || s === "pr-ready"
    ) {
      return s;
    }
    return undefined;
  }

  // Only read repositories explicitly supplied by the dashboard operator.
  async function mergedBranches() {
    const map = new Map<string, Merge[]>();
    const flag = args.indexOf("--delivery-repos");
    if (flag < 0) return map;
    for (const dir of (args[flag + 1] ?? "").split(",")) {
      if (!dir.startsWith("/")) continue;
      try {
        const out = await new Deno.Command("git", {
          cwd: dir,
          args: [
            "log",
            "--no-show-signature",
            "--first-parent",
            "--merges",
            "-500",
            "--format=%H%x09%ct%x09%P%x09%s",
            "origin/main",
          ],
          stdout: "piped",
          stderr: "null",
        }).output();
        if (out.success) {
          map.set(
            dir.replace(/\/+$/, "").toLowerCase(),
            parseMerges(new TextDecoder().decode(out.stdout)),
          );
        }
      } catch { /* Local merge evidence is optional. Never fetch. */ }
    }
    return map;
  }

  let syncedVersion = "";
  let syncing: Promise<{ synced: number; skippedDone: number }> | undefined;
  let syncingInBackground = false;
  function syncOnce(
    force = false,
    background = false,
  ): Promise<{ synced: number; skippedDone: number }> {
    if (syncing) {
      if (!background && syncingInBackground) return syncing.then(() => syncOnce(force, false));
      return syncing;
    }
    syncingInBackground = background;
    return syncing = syncFromSwamp(force, background).finally(() => {
      syncing = undefined;
    });
  }

  /**
   * Automatically syncs native Swamp `factory-deliver` runs and their
   * `@swamp/agent-runner` + `gemini_review` receipts into local SQLite.
   */
  async function syncFromSwamp(
    force = false,
    background = false,
  ): Promise<{ synced: number; skippedDone: number }> {
    type History = {
      results?: Array<{
        workflowName: string;
        runId: string;
        status: string;
        startedAt: string;
        completedAt?: string;
        inputs?: {
          workItem?: string;
          reservationId?: string;
          worktreeRoot?: string;
          longHelperTrial?: boolean;
          sourcePath?: string;
          auth?: string;
          kitBehaviorName?: string;
          issueKey?: string;
          project?: string;
          driver?: string;
          lane?:
            | "shaped"
            | "design-gate"
            | "direct"
            | "guided"
            | "delegated"
            | "design-only"
            | "full-delivery";
          complexity?: "xs" | "small" | "medium" | "large";
          orderingRisk?: boolean;
          touchesDatabase?: boolean;
          sensitive?: boolean;
        };
      }>;
    };
    const history = await runSwampJson(["workflow", "history", "list", "--json"]) as History | null;
    if (!history?.results) throw Error("History unavailable");
    const hist = {
      results: history.results.filter((r) =>
        /^(?:@rogueco\/)?factory-deliver(?:-r[a-f0-9]{16})?$/.test(r.workflowName)
      ),
    };
    const pending = hist.results.some((r) => ["waiting", "paused", "suspended"].includes(r.status))
      ? await runSwampJson(["workflow", "waits", "--json"]) as Parameters<typeof activeStages>[1]
      : null;
    const stagesByRun = activeStages(hist.results, pending);
    liveStages.set(dbPath, stagesByRun);

    workflowAuth = new Map(hist.results.map((r) => [r.runId, r.inputs?.auth ?? "unknown"]));
    const names = [
      ...new Set(hist.results.map((r) => r.inputs?.kitBehaviorName ?? "factory-kit-delivery")),
    ];
    const filter = [
      'modelName.startsWith("factory-")',
      ...names.map((n) => "modelName.startsWith(" + JSON.stringify(n) + ")"),
    ].join(" || ");
    const query = "(" + filter +
      ') && (name.startsWith("run-") || name.startsWith("gemini-") || name.startsWith("pre-gates-") || name.startsWith("gates-") || name.startsWith("orch-") || name.startsWith("design-note-") || name.startsWith("approved-design-") || name.startsWith("design-response-") || name.startsWith("outcome-state-")) && version >= 0';
    const receipts: BatchRow[] = [];
    let cursor: string | undefined;
    const cursors = new Set<string>();
    do {
      const batch = await runSwampJson([
        "data",
        "query",
        query,
        "--sort",
        "createdAt:asc",
        "--limit",
        "1000",
        ...(cursor ? ["--cursor", cursor] : []),
        "--select",
        '{"model":modelName,"name":name,"createdAt":createdAt,"version":version,"run":workflowRunId,"step":stepName,"content":content}',
        "--json",
      ]) as { results?: BatchRow[]; limited: boolean; nextCursor?: string } | null;
      if (!batch?.results || (batch.limited && !batch.nextCursor)) {
        throw Error("Incomplete receipt page");
      }
      receipts.push(...batch.results);
      cursor = batch.nextCursor;
      if (cursor && cursors.has(cursor)) throw Error("Repeated receipt page");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    accounting.excludeSessions(receipts.flatMap((r) => {
      const id = (r.content as { sessionId?: unknown })?.sessionId;
      return r.name.startsWith("run-") && typeof id === "string" ? [id] : [];
    }));
    if (root && projects) {
      cacheSources = sessions(receipts, hist.results, [
        root,
        ...(option("--cache-root") ? [option("--cache-root")!] : []),
      ]);
    }
    if (!receipts.length && !hist.results.length) return { synced: 0, skippedDone: 0 };
    if (!receipts.length) throw Error("No receipts returned");
    const index = new ReceiptIndex(receipts);
    const merges = await mergedBranches();
    const version = JSON.stringify([
      hist.results.map((r) => [r.runId, r.status, r.completedAt]),
      receipts.map((r) => [r.model, r.name, r.version, r.createdAt]),
      [...merges],
    ]);
    if (background && !force && version === syncedVersion) {
      return { synced: 0, skippedDone: hist.results.length };
    }
    const claimedCallIds = new Set<string>();
    const seenMerges = new Set<string>();
    const previous = openTelemetryDb(dbPath);
    const counts = new Map(
      previous.prepare("SELECT run_id,agent_call_count FROM runs").all().map(
        (r) => [String(r.run_id), Number(r.agent_call_count)],
      ),
    );
    const knownMerges = recordedMerges(previous);
    previous.close();
    let synced = 0;
    let skippedDone = 0;
    const validRunIds = new Set<string>();

    // Attribute each receipt once, newest attempt first. Reconcile only after all costs are available.
    const outcomes = new Map<string, string | undefined>();
    const reservations = new Map<string, number>();
    for (
      const run of hist.results.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))
    ) {
      const reservation = run.inputs?.reservationId;
      if (reservation) reservations.set(reservation, (reservations.get(reservation) ?? 0) + 1);
      const workItem = run.inputs?.workItem;
      if (!workItem) continue;

      const runStartMs = Date.parse(run.startedAt);
      const runEndMs = run.completedAt ? Date.parse(run.completedAt) : null;
      const leads = readAllAgentReceipts(
        index,
        `factory-lead-${workItem}`,
        run.runId,
        runStartMs,
        runEndMs,
        claimedCallIds,
      );
      const impls = readAllAgentReceipts(
        index,
        `factory-impl-${workItem}`,
        run.runId,
        runStartMs,
        runEndMs,
        claimedCallIds,
      );
      const implVerifies = readAllAgentReceipts(
        index,
        `factory-impl-verify-${workItem}`,
        run.runId,
        runStartMs,
        runEndMs,
        claimedCallIds,
      );
      const councils = readAllAgentReceipts(
        index,
        `factory-council-ddd-${workItem}`,
        run.runId,
        runStartMs,
        runEndMs,
        claimedCallIds,
      );
      const councilSecs = readAllAgentReceipts(
        index,
        `factory-council-sec-${workItem}`,
        run.runId,
        runStartMs,
        runEndMs,
        claimedCallIds,
      );
      const prWriters = readAllAgentReceipts(
        index,
        `factory-pr-writer-${workItem}`,
        run.runId,
        runStartMs,
        runEndMs,
        claimedCallIds,
      );
      // New CLI reviews and verification run on a separate instance per ticket.
      // Older receipts, vault-backed reviews and manual follow-ups may live on the base.
      const base = run.inputs?.kitBehaviorName ?? "factory-kit-delivery";
      const worker = base + "-" + workItem;
      const geminis = readGeminiReceipts(
        index,
        worker,
        workItem,
        run.runId,
        runStartMs,
        runEndMs,
        claimedCallIds,
      );
      geminis.push(
        ...readGeminiReceipts(
          index,
          base,
          workItem,
          run.runId,
          runStartMs,
          runEndMs,
          claimedCallIds,
        ),
      );
      geminis.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      const getEvidence = (model: string, prefix: string) =>
        index.latest(model, prefix + "-" + workItem, run.runId);
      const final = getEvidence(worker, "gates") ?? getEvidence(base, "gates");
      const orch = getEvidence(base, "orch");
      const saved = getEvidence(base, "design-note");
      const record = decisionHistory(
        index.history(base, "design-note-" + workItem, run.runId),
        getEvidence(base, "approved-design"),
        index.history(base, "design-response-" + workItem, run.runId),
      );
      const observations = fromGates(
        final?.content,
        final?.createdAt ?? run.completedAt ?? run.startedAt,
      );
      let deliveryState = readDeliveryOutcomeState(index, base, workItem, run.runId);
      const isActiveRun = run.status === "running" || run.status === "waiting" ||
        run.status === "paused" || run.status === "suspended";
      if (
        !isActiveRun && !taggedForStudy(orch?.content) && !record && !final &&
        !deliveryState && observations.length === 0 &&
        leads.length === 0 && impls.length === 0 && implVerifies.length === 0 &&
        councils.length === 0 && councilSecs.length === 0 && prWriters.length === 0 &&
        geminis.length === 0
      ) continue;

      validRunIds.add(run.runId);
      const repo = run.inputs?.sourcePath?.replace(/\/+$/, "").toLowerCase();
      const evidence = index.outcome(base, workItem, run.runId)?.content;
      const applicable = run.inputs?.lane !== "design-only" && repo && run.status === "succeeded" &&
          deliveryState === "pr-ready"
        ? mergeForReceipt(merges.get(repo) ?? [], workItem, runStartMs, evidence)
        : undefined;
      const merge = applicable && !seenMerges.has(applicable.sha) ? applicable : undefined;
      if (merge) seenMerges.add(merge.sha);
      if (
        deliveryState === "pr-ready" && (run.status !== "succeeded" ||
          !confirmedHead(evidence, final?.content, applicable ?? knownMerges.get(run.runId)))
      ) {
        deliveryState = (final?.content as { passed?: boolean })?.passed
          ? "verified"
          : "implemented";
      }
      if (
        (counts.get(run.runId) ?? 0) >
          leads.length + impls.length + implVerifies.length + councils.length + councilSecs.length +
            prWriters.length + geminis.length
      ) {
        const observed = applicable ?? knownMerges.get(run.runId);
        if (observed) {
          const db = openTelemetryDb(dbPath);
          try {
            preservePartialEvidence(db, run.runId, final?.content, merge, observed, deliveryState);
          } finally {
            db.close();
          }
          outcomes.set(run.runId, deliveryState);
        }
        skippedDone++;
        continue;
      }

      const stages: Parameters<typeof saveRunToSqlite>[1]["stages"] = [];
      const toEffort = (e?: string): "low" | "medium" | "high" | "xhigh" =>
        e === "low" || e === "medium" || e === "high" || e === "xhigh" ? e : "high";

      if (leads.length > 0 || (saved && record)) {
        const firstLead = leads[0];
        const lastLead = leads[leads.length - 1];
        const start = !firstLead ? saved!.createdAt : new Date(
          Date.parse(firstLead.createdAt) - receiptDurationMs(firstLead.usage),
        ).toISOString();
        const end = lastLead?.createdAt ?? saved!.createdAt;
        const firstImpl = impls[0];
        const legacyGated = ["design-gate", "shaped"].includes(run.inputs?.lane ?? "design-gate");
        const ownerWaitMs = record ? record.wait ?? 0 : !legacyGated ? 0 : firstImpl
          ? Math.max(
            0,
            Date.parse(firstImpl.createdAt) - receiptDurationMs(firstImpl.usage) - Date.parse(end),
          )
          : 0;
        stages.push({
          stage: "design",
          round: 1,
          startedAt: start,
          finishedAt: end,
          ownerWaitMs,
          interventions: (record ? !record.requested : !legacyGated) ? [] : [
            {
              at: end,
              kind: "approval",
              promptSummary: `Design-approval gate for ${workItem}`,
              waitMs: ownerWaitMs,
            },
          ],
          agentCalls: leads.map((lead) => ({
            callId: lead.name,
            role: "lead",
            ...callUsage(lead.usage, lead.exitCode),
            effort: toEffort(lead.effort),
            startedAt: new Date(Date.parse(lead.createdAt) - receiptDurationMs(lead.usage))
              .toISOString(),
            finishedAt: lead.createdAt,
            phase: lead.phase,
            verdict: lead.exitCode === 0 ? "pass" as const : "fail" as const,
          })),
        });
      }

      impls.forEach((impl, idx) => {
        const end = impl.createdAt;
        const start = new Date(Date.parse(end) - receiptDurationMs(impl.usage)).toISOString();
        stages.push({
          stage: "build",
          round: idx + 1,
          startedAt: start,
          finishedAt: end,
          agentCalls: [
            {
              callId: impl.name,
              role: implementationRole(idx, impl.phase, impl.step),
              ...callUsage(impl.usage, impl.exitCode),
              effort: toEffort(impl.effort ?? "low"),
              startedAt: start,
              finishedAt: end,
              phase: impl.phase,
              verdict: impl.exitCode === 0 ? "pass" : "fail",
            },
          ],
        });
      });

      implVerifies.forEach((iv, idx) => {
        const end = iv.createdAt;
        const start = new Date(Date.parse(end) - receiptDurationMs(iv.usage)).toISOString();
        stages.push({
          stage: "build",
          round: impls.length + idx + 1,
          startedAt: start,
          finishedAt: end,
          agentCalls: [
            {
              callId: iv.name,
              role: "implementer:phase2-verify",
              ...callUsage(iv.usage, iv.exitCode),
              effort: toEffort(iv.effort ?? "low"),
              startedAt: start,
              finishedAt: end,
              phase: iv.phase,
              verdict: iv.exitCode === 0 ? "pass" : "fail",
            },
          ],
        });
      });

      prWriters.forEach((pw, idx) => {
        const end = pw.createdAt;
        const start = new Date(Date.parse(end) - receiptDurationMs(pw.usage)).toISOString();
        stages.push({
          stage: "draft-pr",
          round: idx + 1,
          startedAt: start,
          finishedAt: end,
          agentCalls: [
            {
              callId: pw.name,
              role: "pr-writer",
              ...callUsage(pw.usage, pw.exitCode),
              effort: toEffort(pw.effort ?? "low"),
              startedAt: start,
              finishedAt: end,
              phase: pw.phase,
              verdict: pw.exitCode === 0 ? "pass" : "fail",
            },
          ],
        });
      });

      councils.forEach((councilDdd, idx) => {
        const end = councilDdd.createdAt;
        const start = new Date(Date.parse(end) - receiptDurationMs(councilDdd.usage)).toISOString();
        const metrics = parseReviewMetrics(councilDdd.output);
        stages.push({
          stage: "council",
          round: idx + 1,
          startedAt: start,
          finishedAt: end,
          agentCalls: [
            {
              callId: councilDdd.name,
              role: "council:ddd-architect",
              ...callUsage(councilDdd.usage, councilDdd.exitCode),
              effort: toEffort(councilDdd.effort ?? "high"),
              startedAt: start,
              finishedAt: end,
              phase: councilDdd.phase,
              findingsRaised: metrics.findingsRaised,
              testsPruned: metrics.testsPruned,
              scoreGiven: metrics.scoreGiven,
              verdict: councilDdd.exitCode === 0 ? metrics.verdict : undefined,
            },
          ],
        });
      });

      councilSecs.forEach((councilSec, idx) => {
        const end = councilSec.createdAt;
        const start = new Date(Date.parse(end) - receiptDurationMs(councilSec.usage)).toISOString();
        const metrics = parseReviewMetrics(councilSec.output);
        stages.push({
          stage: "council",
          round: idx + 1,
          startedAt: start,
          finishedAt: end,
          agentCalls: [
            {
              callId: councilSec.name,
              role: "council:security-adversary",
              ...callUsage(councilSec.usage, councilSec.exitCode),
              effort: toEffort(councilSec.effort ?? "medium"),
              startedAt: start,
              finishedAt: end,
              phase: councilSec.phase,
              findingsRaised: metrics.findingsRaised,
              testsPruned: metrics.testsPruned,
              scoreGiven: metrics.scoreGiven,
              verdict: councilSec.exitCode === 0 ? metrics.verdict : undefined,
            },
          ],
        });
      });

      geminis.forEach((gem, idx) => {
        const end = gem.createdAt;
        const start = new Date(Date.parse(end) - gem.durationMs).toISOString();
        const metrics = parseReviewMetrics(gem.text, gem.score, gem.verdict);
        stages.push({
          stage: "verify",
          round: geminis.slice(0, idx).filter((other) => other.role === gem.role).length + 1,
          startedAt: start,
          finishedAt: end,
          agentCalls: [
            {
              callId: gem.name,
              role: gem.role,
              provider: gem.provider,
              model: gem.model,
              effort: "medium",
              startedAt: start,
              finishedAt: end,
              inputTokens: gem.inputTokens,
              outputTokens: gem.outputTokens,
              costUsd: gem.costUsd,
              numTurns: gem.numTurns,
              cacheReadTokens: gem.cacheReadTokens,
              cacheWriteTokens: gem.cacheWriteTokens,
              usageDetails: gem.usageDetails,
              phase: gem.phase,
              findingsRaised: metrics.findingsRaised,
              testsPruned: metrics.testsPruned,
              scoreGiven: metrics.scoreGiven,
              verdict: metrics.verdict,
            },
          ],
        });
      });

      const checks = finalChecks(final);
      if (checks) stages.push(checks);
      if (stages.length === 0) {
        stages.push({
          stage: run.inputs?.lane === "direct" ? "build" : "design",
          round: 1,
          startedAt: run.startedAt,
          finishedAt: run.completedAt ?? new Date().toISOString(),
          agentCalls: [],
        });
      } else {
        // Sort stages chronologically so Per-Stage Breakdown reflects exact execution order
        // (design -> build phase 1 -> build phase 2 -> council -> verify -> repairs -> draft-pr).
        stages.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
        const roundByStage = new Map<string, number>();
        for (const st of stages) {
          if (st.stage === "council" || st.stage === "verify") continue;
          const nextRound = (roundByStage.get(st.stage) ?? 0) + 1;
          roundByStage.set(st.stage, nextRound);
          st.round = nextRound;
        }
      }

      const mappedStatus = run.status === "succeeded"
        ? "done"
        : run.status === "failed"
        ? "failed"
        : run.status === "cancelled" || run.status === "canceled"
        ? "cancelled"
        : "running";

      const collect = (receipts: AgentReceipt[], stage: Stage) => {
        for (const r of receipts) {
          const actual = r.phase === "post-workflow"
            ? "Follow-up"
            : r.step?.startsWith("repair-")
            ? "Repair"
            : stage;
          observations.push(...fromAgent(r.output ?? "", actual, r.name, r.createdAt));
        }
      };
      collect(leads, "Design");
      collect(impls, "Build");
      collect(implVerifies, "Verification");
      collect(councils, "Review");
      collect(councilSecs, "Review");
      for (const r of geminis) {
        observations.push(
          ...fromAgent(
            r.text ?? "",
            r.phase === "post-workflow" ? "Follow-up" : "Review",
            r.name,
            r.createdAt,
          ),
        );
      }
      saveRunToSqlite(dbPath, {
        runId: run.runId,
        path: {
          project: run.inputs?.project ?? "default",
          workItem,
          issueKey: run.inputs?.issueKey || undefined,
          mode: "deliver",
          lane: run.inputs?.lane ?? "design-gate",
          complexity: run.inputs?.complexity ?? "medium",
          driver: run.inputs?.driver ?? "opus",
          useCouncil: councils.length > 0 || councilSecs.length > 0 ||
            geminis.some((g) => g.role.startsWith("council:")),
          requireTla: requiredForRun(run.inputs ?? {}, orch, final, run.runId),
        },
        status: mappedStatus,
        deliveryState,
        startedAt: run.startedAt,
        finishedAt: run.completedAt,
        branch: `factory/${workItem}`,
        stages,
      }, observations);
      if (record) {
        const db = openTelemetryDb(dbPath);
        try {
          saveDecisions(db, run.runId, record);
        } finally {
          db.close();
        }
      }
      if (final || merge || orch) {
        const db = openTelemetryDb(dbPath);
        try {
          saveBudget(db, run.runId, final?.content);
          saveDelivery(db, run.runId, final?.content, merge, applicable);
          saveStudy(
            db,
            run.runId,
            orch?.content,
            index.outcome(base, workItem, run.runId)?.content,
            deliveryState === "pr-ready",
          );
        } finally {
          db.close();
        }
      }

      outcomes.set(run.runId, deliveryState ?? undefined);
      synced++;
    }

    // A partial history listing is not grounds to discard recorded formal evidence.
    // Only consider known preflight duplicates from this response for cleanup.
    if (!background && validRunIds.size > 0) {
      const listed = new Set((hist?.results ?? []).map((r) => r.runId));
      const db = openTelemetryDb(dbPath);
      try {
        const existing = db.prepare(
          "SELECT run_id FROM runs WHERE agent_call_count = 0 AND status = 'failed'",
        ).all() as Array<{ run_id: string }>;
        for (const row of existing) {
          if (
            listed.has(row.run_id) && !row.run_id.startsWith("demo-") &&
            !validRunIds.has(row.run_id)
          ) {
            db.prepare("DELETE FROM runs WHERE run_id = ?").run(row.run_id);
          }
        }
      } finally {
        db.close();
      }
    }
    const usageDb = openTelemetryDb(dbPath);
    try {
      if (!background) {
        for (const run of hist.results) {
          const work = run.inputs?.workItem, id = run.inputs?.reservationId;
          if (
            !work || run.inputs?.lane === "design-only" || (id && reservations.get(id) !== 1)
          ) continue;
          if (
            !outcomes.has(run.runId) && !["cancelled", "canceled", "failed"].includes(run.status)
          ) continue;
          reconcileAttempt(usageDb, run.runId, work, run.status, outcomes.get(run.runId), id);
        }
      }
      saveVerification(usageDb, receipts, hist.results);
      saveUnlinked(usageDb, receipts, claimedCallIds);
    } finally {
      usageDb.close();
    }
    syncedVersion = version;
    return { synced, skippedDone };
  }

  if (seedDemo) {
    await Deno.mkdir(dbPath.split("/").slice(0, -1).join("/") || ".", { recursive: true });
    saveRunToSqlite(dbPath, {
      runId: "demo-proj-42",
      path: {
        project: "example-api",
        workItem: "proj-42",
        issueKey: "PROJ-42",
        mode: "deliver",
        lane: "design-gate",
        complexity: "large",
        driver: "opus",
        useCouncil: true,
        requireTla: true,
        degradationNotices: [],
      },
      status: "done",
      startedAt: "2026-12-11T16:00:00Z",
      finishedAt: "2026-12-11T16:18:00Z",
      pullRequestUrl: "https://github.com/example-org/example-api/pull/245",
      branch: "factory/proj-42",
      stages: [
        {
          stage: "design",
          round: 1,
          startedAt: "2026-12-11T16:00:00Z",
          finishedAt: "2026-12-11T16:05:00Z",
          ownerWaitMs: 95_000,
          interventions: [
            {
              at: "2026-12-11T16:03:00Z",
              kind: "approval",
              promptSummary: "Approve the sample search filters",
              resolutionSummary: "Approved the sample defaults",
              waitMs: 95_000,
            },
          ],
          agentCalls: [
            {
              callId: "d1",
              role: "lead",
              provider: "anthropic",
              model: "opus-5.5",
              effort: "xhigh",
              startedAt: "2026-12-11T16:00:00Z",
              finishedAt: "2026-12-11T16:01:40Z",
              inputTokens: 14_000,
              outputTokens: 3_200,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.48,
            },
            {
              callId: "d2",
              role: "plan-security",
              provider: "anthropic",
              model: "opus-5.5",
              effort: "medium",
              startedAt: "2026-12-11T16:01:45Z",
              finishedAt: "2026-12-11T16:02:30Z",
              inputTokens: 9_000,
              outputTokens: 950,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.19,
              findingsRaised: { critical: 0, high: 1, medium: 1, low: 0 },
            },
          ],
          checksRun: 1,
          checksPassed: true,
        },
        {
          stage: "council",
          round: 1,
          startedAt: "2026-12-11T16:10:00Z",
          finishedAt: "2026-12-11T16:12:00Z",
          ownerWaitMs: 0,
          interventions: [],
          agentCalls: [
            {
              callId: "c1",
              role: "council:security-adversary",
              provider: "openai",
              model: "gpt-6.2-sol",
              effort: "high",
              startedAt: "2026-12-11T16:10:00Z",
              finishedAt: "2026-12-11T16:11:10Z",
              inputTokens: 21_000,
              outputTokens: 1_900,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.38,
              findingsRaised: { critical: 0, high: 1, medium: 0, low: 0 },
              scoreGiven: 6,
              verdict: "revise",
            },
            {
              callId: "c2",
              role: "council:engineering-lead",
              provider: "google",
              model: "gemini-4-neon",
              effort: "high",
              startedAt: "2026-12-11T16:10:15Z",
              finishedAt: "2026-12-11T16:11:20Z",
              inputTokens: 20_000,
              outputTokens: 1_400,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.22,
              testsPruned: 5,
              scoreGiven: 8,
              verdict: "approve",
            },
          ],
          checksRun: 0,
          checksPassed: null,
        },
        {
          stage: "verify",
          round: 2,
          startedAt: "2026-12-11T16:14:00Z",
          finishedAt: "2026-12-11T16:17:00Z",
          ownerWaitMs: 0,
          interventions: [],
          agentCalls: [
            {
              callId: "v1",
              role: "outcome-verifier",
              provider: "google",
              model: "gemini-4-neon",
              effort: "high",
              startedAt: "2026-12-11T16:15:30Z",
              finishedAt: "2026-12-11T16:16:30Z",
              inputTokens: 16_000,
              outputTokens: 1_100,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.18,
              verdict: "pass",
            },
          ],
          checksRun: 100,
          checksPassed: true,
        },
      ],
    });

    saveRunToSqlite(dbPath, {
      runId: "demo-web-14",
      path: {
        project: "example-web",
        workItem: "web-14",
        issueKey: "WEB-14",
        mode: "deliver",
        lane: "direct",
        complexity: "xs",
        driver: "neon",
        useCouncil: false,
        requireTla: false,
        degradationNotices: [],
      },
      status: "done",
      startedAt: "2026-12-11T16:30:00Z",
      finishedAt: "2026-12-11T16:33:00Z",
      pullRequestUrl: "https://github.com/example-org/example-web/pull/88",
      branch: "factory/web-14",
      stages: [
        {
          stage: "build",
          round: 1,
          startedAt: "2026-12-11T16:30:00Z",
          finishedAt: "2026-12-11T16:32:00Z",
          ownerWaitMs: 0,
          interventions: [],
          agentCalls: [
            {
              callId: "u1",
              role: "implementer",
              provider: "google",
              model: "gemini-4-neon",
              effort: "low",
              startedAt: "2026-12-11T16:30:00Z",
              finishedAt: "2026-12-11T16:31:00Z",
              inputTokens: 5_000,
              outputTokens: 600,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.04,
            },
            {
              callId: "u2",
              role: "ui-a11y-review",
              provider: "google",
              model: "gemini-4-neon",
              effort: "medium",
              startedAt: "2026-12-11T16:31:05Z",
              finishedAt: "2026-12-11T16:31:45Z",
              inputTokens: 6_000,
              outputTokens: 500,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              costUsd: 0.06,
              scoreGiven: 9,
              verdict: "approve",
            },
          ],
          checksRun: 12,
          checksPassed: true,
        },
      ],
    });
  }

  const navigation = [
    ["Delivery", [
      ["runs", "Runs", "dashboard-home", "M4 5h16M4 12h16M4 19h16M7 2v6m10 1v6M9 16v6"],
      ["operations", "Operations", "operations", "M2 12h5l3-9 4 18 3-9h5"],
      [
        "rollout",
        "Rollout",
        "rollout-view",
        "M6 8v8m0-6c0 5 12 0 12 6M3 3h6v5H3zm0 13h6v5H3zm12 0h6v5h-6z",
      ],
      [
        "portfolio",
        "Portfolio",
        "portfolio-view",
        "M3 4h7v7H3zm11 0h7v7h-7zM3 15h7v6H3zm11 0h7v6h-7z",
      ],
    ]],
    ["Analysis", [
      ["performance", "Performance", "performance-view", "M4 3v17h17M8 15v-3m5 3V6m5 9V9"],
      [
        "formal",
        "TLA+ / TLC",
        "formal-summary",
        "M12 2 4 5v6c0 6 8 11 8 11s8-5 8-11V5L12 2zm-4 9 3 3 5-6",
      ],
      [
        "static-analysis",
        "Static analysis",
        "static-view",
        "M7 7l-5 5 5 5m10-10 5 5-5 5M14 4l-4 16",
      ],
      [
        "cost-efficiency",
        "Cost & efficiency",
        "cost-view",
        "M12 2v20m5-15c-2-3-10-3-10 1s10 3 10 8-8 4-10 1",
      ],
      ["improvement", "Improvement", "improvement-view", "M3 18l6-7 4 4 8-10m-7 0h7v7"],
    ]],
    ["System", [
      ["resources", "Machine", "resources", "M3 4h18v13H3zM8 21h8m-4-4v4"],
    ]],
  ] as const;

  const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Factory · Runs</title>
<style>
  :root { --bg:#0b0e14; --panel:#121722; --panel2:#181f2e; --border:#263147; --text:#e6edf7; --muted:#8b9bb4; --accent:#6ee7b7; --blue:#60a5fa; --amber:#fbbf24; }
  * { box-sizing: border-box; margin:0; padding:0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; background: var(--bg); color: var(--text); padding: 24px 32px; line-height: 1.5; }
  h1 { font-size: 18px; margin-bottom: 4px; }
  .sub { color: var(--muted); font-size: 13px; margin-bottom: 20px; }
  .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 14px; margin-bottom: 22px; }
  .kpi { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; }
  .kpi label { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .kpi strong { font-size: 22px; color: var(--accent); display: block; margin-top: 4px; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 18px; margin-bottom: 20px; }
  @media (max-width: 900px) { .grid { grid-template-columns: 1fr; } }
  .card { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 18px; }
  .card h2 { font-size: 13px; text-transform: uppercase; letter-spacing: 0.07em; color: var(--muted); margin-bottom: 12px; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); }
  th { color: var(--muted); font-size: 11px; text-transform: uppercase; }
  tr.clickable { cursor: pointer; }
  tr.clickable:hover { background: var(--panel2); }
  .pill { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: var(--panel2); border: 1px solid var(--border); }
  .replay-list { display: grid; gap: 8px; margin-top: 12px; }
  .ev { background: var(--panel2); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; font-size: 12.5px; }
  .ev-head { display: flex; justify-content: space-between; color: var(--blue); font-weight: 600; margin-bottom: 4px; }
  code { font-family: ui-monospace, Menlo, monospace; font-size: 11.5px; color: #c7d5ec; }
  #sync-button { color:var(--accent); border-color:rgba(110,231,183,.45); }
  #sync-button:hover { background:rgba(110,231,183,.1); }
  #sync-button:disabled { opacity:.65; cursor:wait; }
  #sync-status { align-self:center; font-size:12px; color:var(--muted); }
  #sync-status.error { color:#fda4af; }
  #sync-status:empty { display:none; }
  @media(max-width:900px) { #sync-status { order:1; width:100%; text-align:right; } }
  .back-btn { border: 1px solid var(--border); background: var(--panel); color: var(--text); font-size: 12.5px; font-weight: 600; padding: 7px 14px; border-radius: 8px; cursor: pointer; margin-bottom: 16px; }
  .back-btn:hover { border-color: var(--blue); background: var(--panel2); }
  .detail-header { background: linear-gradient(135deg, rgba(96,165,250,0.1), rgba(110,231,183,0.06)); border: 1px solid var(--border); border-radius: 12px; padding: 18px 20px; margin-bottom: 18px; display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; }
  .detail-header h2 { font-size: 18px; color: var(--text); margin-bottom: 4px; }
  .tab-btn { border: 1px solid var(--border); background: var(--panel); color: var(--muted); font-size: 13px; font-weight: 600; padding: 8px 16px; border-radius: 8px; cursor: pointer; }
  .rollout-toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-bottom: 16px; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 12px 16px; }
  .rollout-toolbar select { background: var(--bg); color: var(--text); border: 1px solid var(--border); border-radius: 8px; padding: 7px 12px; font-size: 13px; font-weight: 600; }
  #rollout-locks {display:flex;align-items:center;flex-wrap:wrap;gap:5px;overflow-wrap:anywhere}
  #rollout-select {max-width:100%}
  #rollout-kpis {grid-template-columns:repeat(3,minmax(0,1fr))}
  @media(min-width:1500px){#rollout-kpis {grid-template-columns:repeat(6,minmax(0,1fr))}}
  @media(max-width:720px){
    #rollout-kpis {grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
    #rollout-kpis .kpi {padding:10px}
    #rollout-kpis strong {font-size:17px;overflow-wrap:anywhere}
    #rollout-kpis .kpi:nth-child(3) {grid-column:span 2}
    #rollout-kpis .kpi:nth-child(6) {grid-column:span 2}
    #rollout-locks {width:100%}
  }
  .waves-board { display: flex; gap: 14px; overflow-x: auto; padding-bottom: 12px; align-items: flex-start; }
  .wave-col { min-width: 260px; max-width: 280px; flex-shrink: 0; background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 12px; }
  .wave-col h3 { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin-bottom: 10px; display: flex; justify-content: space-between; }
  .node-card { background: var(--panel2); border: 1px solid var(--border); border-radius: 10px; padding: 11px 12px; margin-bottom: 10px; font-size: 12.5px; }
  .node-card:last-child { margin-bottom: 0; }
  .node-card.gate { border-color: rgba(251,191,36,0.55); background: rgba(251,191,36,0.06); }
  .node-card.st-running, .node-card.st-awaiting-design { border-color: rgba(96,165,250,0.7); }
  .node-card.st-merged, .node-card.st-gate-passed { border-color: rgba(110,231,183,0.55); }
  .node-card.st-failed, .node-card.st-blocked { border-color: rgba(251,113,133,0.65); }
  .node-head { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 4px; }
  .node-id { font-weight: 700; font-size: 13px; color: var(--text); }
  .node-title { color: #cbd5e1; font-size: 12px; margin-bottom: 8px; line-height: 1.35; }
  .node-meta { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
  .lock-chip { font-size: 10.5px; padding: 2px 6px; border-radius: 5px; background: rgba(251,191,36,0.12); border: 1px solid rgba(251,191,36,0.35); color: var(--amber); }
  .st-badge { font-size: 10.5px; font-weight: 700; padding: 2px 7px; border-radius: 5px; text-transform: uppercase; letter-spacing: 0.04em; }
  .st-badge.st-queued { background: #1e293b; color: var(--muted); }
  .st-badge.st-ready { background: rgba(96,165,250,0.18); color: var(--blue); }
  .st-badge.st-running { background: rgba(96,165,250,0.28); color: #93c5fd; }
  .st-badge.st-awaiting-design, .st-badge.st-gate-waiting { background: rgba(251,191,36,0.22); color: var(--amber); }
  .st-badge.st-pr-ready { background: rgba(167,139,250,0.22); color: #c4b5fd; }
  .st-badge.st-merged, .st-badge.st-gate-passed { background: rgba(110,231,183,0.2); color: var(--accent); }
  .st-badge.st-failed, .st-badge.st-blocked { background: rgba(251,113,133,0.2); color: #fb7185; }
  .decision-box { background: rgba(251,191,36,0.08); border: 1px solid rgba(251,191,36,0.45); border-radius: 12px; padding: 14px 16px; margin-bottom: 16px; }
  .decision-box h3 { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--amber); margin-bottom: 8px; }
  .cost-bar-wrap { background: var(--panel); border: 1px solid var(--border); border-radius: 12px; padding: 14px 16px; margin-bottom: 18px; }
  .cost-bar { display: flex; height: 12px; border-radius: 999px; overflow: hidden; background: var(--panel2); margin: 8px 0 10px; }
  .cost-seg-token { background: #6ee7b7; }
  .cost-seg-read { background: #fbbf24; }
  .cost-seg-write { background: #60a5fa; }
  .cost-legend { display: flex; flex-wrap: wrap; gap: 16px; font-size: 12px; color: var(--muted); }
  .cost-legend strong { color: var(--text); }
  .dot { display: inline-block; width: 9px; height: 9px; border-radius: 50%; margin-right: 5px; vertical-align: middle; }
  .node-card { transition: opacity 150ms ease, transform 150ms ease, box-shadow 150ms ease, border-color 150ms ease; cursor: pointer; }
  .node-card.dag-dim { opacity: 0.22; }
  .node-card.dag-focus { border-color: #22d3ee !important; box-shadow: 0 0 18px rgba(34,211,238,0.35); transform: translateY(-2px); opacity: 1 !important; }
  .node-card.dag-upstream { border-color: #60a5fa !important; box-shadow: 0 0 14px rgba(96,165,250,0.3); opacity: 1 !important; }
  .node-card.dag-downstream { border-color: #6ee7b7 !important; box-shadow: 0 0 14px rgba(110,231,183,0.3); opacity: 1 !important; }
  .node-card.dag-lockpeer { border-color: #fbbf24 !important; box-shadow: 0 0 14px rgba(251,191,36,0.28); opacity: 1 !important; }
  .dag-rel-tag { display: none; font-size: 10px; font-weight: 700; padding: 2px 6px; border-radius: 5px; margin-bottom: 5px; width: fit-content; }
  .node-card.dag-upstream .dag-rel-tag.rel-up { display: inline-block; background: rgba(96,165,250,0.22); color: #93c5fd; }
  .node-card.dag-downstream .dag-rel-tag.rel-down { display: inline-block; background: rgba(110,231,183,0.2); color: #6ee7b7; }
  .node-card.dag-lockpeer .dag-rel-tag.rel-lock { display: inline-block; background: rgba(251,191,36,0.22); color: #fbbf24; }
  .hover-ribbon { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 9px 14px; margin-bottom: 12px; font-size: 12.5px; color: var(--muted); min-height: 38px; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
  .slice-strip { display: grid; grid-template-columns: repeat(auto-fit, minmax(195px, 1fr)); gap: 10px; margin-bottom: 18px; }
  .slice-card { background: var(--panel); border: 1px solid var(--border); border-radius: 10px; padding: 11px 13px; font-size: 12px; }
  .slice-card .slice-role { font-weight: 700; color: var(--text); margin-bottom: 3px; display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .slice-card .slice-meta { color: var(--muted); font-size: 11.5px; margin-bottom: 5px; }
  .th-tip { display: inline-flex; align-items: center; justify-content: space-between; gap: 6px; width: 100%; white-space: nowrap; }
  .info-tip { position: relative; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; width: 15px; height: 15px; border-radius: 50%; border: 1px solid var(--border); background: var(--panel2); color: var(--muted); font-size: 10px; font-weight: 700; font-style: normal; text-transform: none; letter-spacing: 0; margin-left: auto; cursor: help; }
  .info-tip:hover { border-color: var(--blue); color: var(--text); }
  .info-tip .tip-box { visibility: hidden; opacity: 0; pointer-events: none; position: absolute; bottom: calc(100% + 8px); right: 0; width: 240px; background: #0d1320; border: 1px solid var(--blue); color: var(--text); padding: 8px 10px; border-radius: 8px; font-size: 11.5px; font-weight: 400; line-height: 1.4; text-align: left; white-space: normal; box-shadow: 0 10px 28px rgba(0,0,0,0.55); z-index: 60; transition: opacity 120ms ease; }
  .info-tip:hover .tip-box { visibility: visible; opacity: 1; }

  #watch-alerts p { margin-top:8px; padding:9px; color:#fbbf24; border-left:2px solid; background:var(--panel2); }
  #operations table { margin-top:10px; }
  #operations td { width:auto; }
  .ops-preview { display:grid; gap:10px; grid-template-columns:repeat(auto-fit,minmax(210px,1fr)); margin-top:12px; }
  .ops-preview article { padding:14px; background:var(--panel2); border-radius:8px; line-height:1.5; }
  .ops-preview p { margin-top:5px; color:var(--muted); }
  .formal { margin-bottom:20px; font-size:13px; }
  .formal header, .formal nav, .formal .numbers { display:flex; gap:10px; align-items:center; flex-wrap:wrap; }
  .formal header { justify-content:space-between; }
  .formal h2 { margin:0; }
  .formal select,.formal button { background:var(--panel2); border:1px solid var(--border); color:var(--text); border-radius:6px; padding:5px 9px; cursor:pointer; }
  .formal .numbers { gap:12px 28px; margin:12px 0; color:var(--muted); }
  .formal .numbers b { color:var(--text); font-size:19px; margin-right:5px; }
  .formal .numbers span:first-child b,.formal button { color:var(--accent); }
  .formal nav { margin:12px 0; gap:6px; }
  .formal nav button[aria-pressed=true] { border-color:var(--accent); background:#13342e; }
  .formal nav button:disabled { color:var(--muted); cursor:auto; }
  .formal td { vertical-align:top; overflow-wrap:anywhere; }
  .formal small { display:block; font-size:12px; color:var(--muted); }
  .formal summary { color:var(--blue); cursor:pointer; padding-top:10px; }
  .formal .scroll { overflow-x:auto; }
  .formal table { min-width:640px; }
  .formal td:nth-child(3) { width:25%; }
  .formal td:last-child { width:42%; }
  #recent-runs { margin-bottom:20px; scroll-margin-top:16px; color-scheme:dark; font-size:13px; }
  #recent-runs h2 { margin:0 auto 0 0; color:var(--text); font-size:15px; letter-spacing:.035em; }
  #recent-runs button, #recent-runs select, .run-search {
    border-radius:7px; background:var(--panel2); color:var(--text); font:inherit;
    cursor:pointer; padding:6px 10px; border:1px solid var(--border); min-height:32px;
  }
  #recent-runs button:enabled:hover, #recent-runs select:hover { border-color:var(--blue); }
  #recent-runs :is(button,select,input[type=checkbox]):focus-visible, .run-search:focus-within { outline:2px solid var(--blue); outline-offset:2px; }
  #recent-runs button:disabled { cursor:default; opacity:.45; }
  .run-bar, #run-statuses, #run-pages, .run-bar label { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .run-bar { gap:12px; }
  .run-bar + .run-bar { margin:16px 0 12px; }
  .run-bar label { font-size:12px; color:var(--muted); }
  .run-bar .run-search { cursor:text; flex-wrap:nowrap; width:min(100%,308px); background:var(--bg); }
  #run-query { font:inherit; color:var(--text); border:none; outline:none; flex:1; min-width:0; background:transparent; }
  #run-query::placeholder { color:var(--muted); }
  .run-costs { margin-left:auto; cursor:pointer; }
  .run-costs input { accent-color:var(--blue); }
  #recent-runs #run-statuses button { font-size:12px; border-radius:16px; }
  #run-statuses span { color:var(--muted); margin-left:6px; font-variant-numeric:tabular-nums; }
  #recent-runs button:is([aria-pressed=true],[aria-current=page]) {
    border-color:var(--blue); color:var(--blue); background:rgba(96,165,250,.12);
  }
  #recent-runs #run-clear, #recent-runs .run-link { background:none; padding:0; border:0; min-height:0; color:var(--blue); }
  #recent-runs .run-link { font-weight:650; text-align:left; }
  .run-scroll { overflow-x:auto; }
  .run-scroll th { white-space:nowrap; }
  .run-scroll td { font-variant-numeric:tabular-nums; }
  .run-scroll td:nth-child(2) { white-space:nowrap; }
  .run-scroll td:first-child { min-width:155px; max-width:340px; overflow-wrap:anywhere; }
  .run-scroll small { display:block; font-size:11.5px; color:var(--muted); }
  .run-scroll tr:focus-within { background:var(--panel2); }
  .run-scroll .run-num, .run-extra { text-align:right; white-space:nowrap; }
  .run-scroll:not(.expanded) .run-extra { display:none; }
  .run-scroll .run-num { font-weight:600; }
  .run-scroll .run-state { display:inline-flex; align-items:center; gap:7px; text-transform:capitalize; }
  .run-state::before { content:""; width:6px; height:6px; border-radius:50%; background:currentColor; }
  .run-state[data-state="done"] { color:var(--accent); }
  .run-state[data-state="failed"] { color:#fda4af; }
  .run-state[data-state="running"] { color:var(--blue); }
  .run-state[data-state="cancelled"] { color:var(--muted); }
  .run-open { text-align:right; color:var(--blue); font-size:17px; }
  .run-scroll .run-empty { text-align:center; padding:30px; color:var(--muted); }
  .run-footer { padding-top:14px; color:var(--muted); font-size:12px; }
  #run-pages { margin-left:auto; gap:5px; }
  #run-pages button { min-width:32px; }
  @media(max-width:900px){
    .run-scroll:not(.expanded) .run-meta { display:none; }
    #recent-runs { padding:14px; }
    #recent-runs h2 { width:100%; }
    .run-bar .run-search { flex:1; min-width:180px; }
  }
  @media(max-width:620px){
    .run-scroll th, .run-scroll td { padding:8px 5px; font-size:11px; }
    .run-scroll td:first-child { min-width:95px; }
    .run-scroll small { font-size:10.5px; }
    .run-scroll:not(.expanded) :is(.run-num,.run-open) { display:none; }
    #run-pages { margin:0; }
    #recent-runs #run-pages button { min-width:28px; padding:4px 7px; }
    #recent-runs #run-statuses button { padding:4px 8px; }
    .run-costs { margin-left:0; }
  }
  #improvement-view { font-size:14px; }
  #improvement-view p { color:var(--muted); margin:6px 0 12px; font-size:13px; }
  #improvement-view .fi-warning { color:var(--amber); }
  #improvement-view h3 { margin:22px 0 10px; text-transform:capitalize; }
  .fi-strip { display:grid; grid-template-columns:repeat(auto-fit,minmax(min(100%,255px),1fr)); gap:14px; margin:12px 0; }
  .fi-strip .card strong { display:block; font-size:16px; margin-top:8px; }
  .fi-strip .pill, .fi-next, .fi-stat b { color:var(--accent); }
  .fi-stat { display:flex; justify-content:space-between; padding:5px 0; border-bottom:1px solid var(--border); }
  .fi-strip progress { width:100%; height:7px; accent-color:var(--blue); }
  .fi-project summary { cursor:pointer; font-weight:600; }
  #static-view .card {margin:14px 0;min-width:0}
  #static-view small, #static-view p {color:var(--muted);font-size:13px}
  #static-view details {margin:14px 0 6px}
  #static-view summary {cursor:pointer;font-weight:600}
  #static-view .kpis {margin:14px 0}
  #static-view .cost-table {max-width:100%}
  #static-view .cost-table td:first-child {min-width:115px}
  #static-view .cost-table progress {width:75px;accent-color:var(--blue)}
  #cost-view { font-size:14px; font-variant-numeric:tabular-nums; }
  .cost-head { display:flex; gap:10px; justify-content:space-between; align-items:center; flex-wrap:wrap; }
  .cost-head label, #cost-view p, #cost-view small { color:var(--muted); font-size:13px; }
  .cost-head .pill { color:var(--blue); text-transform:capitalize; vertical-align:middle; }
  #cost-view p { margin:6px 0 18px; max-width:85ch; }
  #cost-view small { display:block; margin-top:9px; }
  #cost-month { padding:7px 10px; margin-left:6px; color:var(--text); background:var(--panel2); border:1px solid var(--border); border-radius:7px; }
  #cost-view .kpis { margin-bottom:14px; }
  #cost-view progress { width:100%; height:7px; display:block; margin-top:5px; accent-color:var(--blue); }
  .ios-time { display:grid;grid-template-columns:minmax(210px,auto) minmax(60px,1fr) 75px;align-items:center;gap:10px;margin:8px 0;font-size:13px; }
  .ios-time progress { width:100%;accent-color:var(--accent); }
  #ios-performance h3 { font-size:14px;margin-top:20px; }
  #ios-performance td:first-child { white-space:normal; overflow-wrap:anywhere; min-width:160px; }
  @media(max-width:590px){.ios-time { grid-template-columns:minmax(60px,1fr) 70px; }.ios-time span { grid-column:1/-1; }}
  .cost-pair { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:14px; margin-bottom:14px; }
  .cost-empty { display:block; font-size:18px; margin:18px 0 8px; }
  .cost-section { margin-bottom:14px; }
  .cost-table { overflow-x:auto; }
  .cost-table :is(td,th) { white-space:nowrap; text-align:right; }
  .cost-table :is(td,th):first-child { text-align:left; padding-left:0; }
  #cost-view .cost-table td {vertical-align:top}
  #cost-view .cost-table td small {font-size:11px;line-height:1.4;margin-top:4px;font-weight:400}
  #cost-view .cost-table td small.partial {color:var(--amber)}
  #cost-view .cost-table :is(td,th):first-child {position:sticky;left:0;background:var(--panel,#141b24);white-space:normal;min-width:132px;max-width:240px;overflow-wrap:anywhere}
  #cost-view .cost-table :is(td,th) {padding:10px 7px}
  #cost-view .cost-table th {white-space:normal}
  @media (max-width:700px) {
    #cost-view .usage-grid :is(table,tbody) {display:block;width:100%}
    #cost-view .usage-grid thead {position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}
    #cost-view .usage-grid tr {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));padding:10px 0;border-top:1px solid var(--border)}
    #cost-view .usage-grid td {display:block;border:0;padding:6px 0;text-align:left;white-space:normal}
    #cost-view .usage-grid td:first-child {grid-column:1/-1;position:static;max-width:none;font-weight:600}
    #cost-view .usage-grid td[data-field]::before {content:attr(data-field);display:block;color:var(--muted);font-size:11px;margin-bottom:3px}
    #cost-view .usage-grid td progress {margin-left:0}
  }
  .cost-table td:last-child { color:var(--accent); }
  .cost-table td progress { max-width:85px; margin-left:auto; }
  @media(max-width:720px) { .cost-pair { grid-template-columns:1fr; } }
  #resources { margin-bottom:16px; scroll-margin-top:12px }
  #resources .resource-grid {display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:16px;margin:14px 0 6px}
  #resources .resource-grid strong {display:block;font-size:20px; font-variant-numeric:tabular-nums}
  #resources .resource-grid small { margin-top:3px }
  #resources progress {width:100%;height:6px;accent-color:var(--accent)}
  #resources .attention {color:var(--amber)}
  #resources th,#resources td {width:auto}
  #resources table {min-width:490px}
  #resources h3 {font-size:13px;margin:16px 0 5px}
  #resources summary {font-size:13px}
  #resources .scroll { max-height:250px;overflow:auto }

  :root {color-scheme:dark;--rail:215px;--muted:#9caec6}
  body {padding:0; display:grid; grid-template-columns:var(--rail) minmax(0,1fr)}
  [hidden] {display:none!important}
  a {color:var(--blue)}
  .rail {background:#101520;border-right:1px solid var(--border);height:100dvh;position:sticky;top:0;padding:25px 14px;overflow:auto}
  .brand {display:flex;align-items:center;gap:10px;font-size:19px;font-weight:650;letter-spacing:-.45px;margin:0 10px 30px}
  .factory-switch {display:block;margin:0 3px 20px}
  .rail:has(.factory-switch) .brand {margin-bottom:20px}
  .factory-switch span {display:block;margin:0 0 7px 8px;color:#9caec6;text-transform:uppercase;letter-spacing:.1em;font-size:10.5px;font-weight:600}
  #factory-select {width:100%;background:#17232e;border:1px solid #36535e;border-radius:8px;color:#dcfff4;padding:9px;font:inherit;font-size:14px;font-weight:600;cursor:pointer}
  #factory-select:hover {border-color:var(--accent)}
  #factory-select:focus-visible {outline:2px solid var(--accent);outline-offset:2px}
  #sections h2 {margin:24px 12px 7px;color:#8394ae;text-transform:uppercase;font-size:10.5px;letter-spacing:.12em}
  #sections a {display:flex;align-items:center;gap:11px;padding:10px 12px;margin-bottom:3px;border-radius:7px;color:#b6c3d6;text-decoration:none;font-size:13px;font-weight:500}
  #sections svg,#sync-button svg {width:17px;height:17px;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.7;fill:none}
  #sections a:hover,#run-overview a:hover {background:var(--panel2);color:white}
  #sections a[aria-current] {color:var(--accent);background:#193335}
  #mobile-sections {display:none}
  main {max-width:1650px;width:100%;min-width:0;margin:0 auto;padding:26px clamp(18px,2.5vw,44px)}
  .page-head {display:flex;gap:14px;align-items:center;margin-bottom:22px;flex-wrap:wrap}
  .page-head>div {margin-right:auto}
  #factory-name {font-size:11px;text-transform:uppercase;color:var(--muted);letter-spacing:.12em;font-weight:600}
  #page-name {font-size:26px;font-weight:620;letter-spacing:-.65px;margin:2px 0 0;line-height:1.25;outline:none}
  #sync-button {display:flex;align-items:center;gap:8px;font-weight:550;background:#122725;padding:9px 13px}
  #run-overview {display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border:1px solid var(--border);border-radius:12px;background:var(--panel);margin-bottom:20px;overflow:hidden}
  #run-overview>* {padding:16px 18px;color:var(--muted);font-size:12px;text-decoration:none}
  #run-overview>*+* {border-left:1px solid var(--border)}
  #run-overview strong {display:block;font-size:23px;line-height:1.35;font-weight:600;color:var(--text);margin-top:5px;letter-spacing:-.6px;font-variant-numeric:tabular-nums}
  #run-overview a::after {content:"↗";float:right;color:var(--muted);margin-top:-25px}
  #run-overview div strong {color:var(--accent)}
  #run-overview a:focus-visible {outline-offset:-3px}
  #recent-heading {text-transform:none;letter-spacing:0!important;font-size:17px!important}
  .run-scroll td {padding-top:11px;padding-bottom:11px}
  .run-scroll tr:last-child td {border-bottom:0}
  .run-footer {border-top:1px solid var(--border)}
  .notice,#load-error:not(:empty) {display:block;margin-bottom:15px;border:1px solid #815c24;border-radius:8px;background:#2a2116;color:#ffd88b;padding:10px 14px;font-size:13px;text-decoration:none}
  .notice:hover {text-decoration:underline}
  main:has(#resources:not([hidden])) #space-warning,main:has(#operations:not([hidden])) #helper-warning {display:none}
  .machine-note {color:var(--muted);font-size:13px;margin-top:9px;max-width:90ch}
  #resources .resource-grid {gap:10px;margin:20px 0 12px}
  #resources .resource-grid>div {padding:12px 15px;background:var(--panel2);border-radius:8px}
  #resource-alert {padding:9px 0}
  #resources h3 {margin-top:21px;font-size:14px}
  #resources .scroll {max-height:340px}
  #resources table {min-width:630px}
  #resource-inventory>small {margin-top:15px}
  #performance-view .grid {grid-template-columns:1fr}
  :is(#performance-view,#portfolio-view,#detail-content) .card {min-width:0;overflow:auto}
  :is(#performance-view,#portfolio-view) table {min-width:680px}
  @media(max-width:1060px){
    :root {--rail:190px}
    .rail {padding-inline:9px}
    #run-overview>* {padding:12px}
    #run-overview a::after {display:none}
    .run-scroll:not(.expanded) .run-meta {display:none}
  }
  @media(max-width:900px){
    body {display:block}
    .rail {height:auto;display:flex;align-items:center;justify-content:space-between;padding:12px 16px;border-bottom:1px solid var(--border);border-right:0;z-index:30}
    #sections {display:none}
    #mobile-sections {display:block;min-width:145px;max-width:58%;padding:8px;border:1px solid var(--border);background:var(--panel2);border-radius:7px;color:var(--text);font:inherit;font-size:14px}
    .brand {margin:0;font-size:17px}
    .rail:has(.factory-switch) {gap:10px}
    .rail:has(.factory-switch) .brand,.factory-switch span {display:none}
    .factory-switch {margin:0;min-width:0;flex:1;max-width:240px}
    #factory-select {padding:8px}
    .rail:has(.factory-switch) #mobile-sections {width:50%;min-width:0;max-width:240px}
    main {padding:18px 14px}
    .page-head {margin-bottom:16px}
    #page-name {font-size:22px}
    #sync-button {padding:8px 10px;font-size:12px}
    #run-overview {margin-bottom:14px}
  }
  @media(max-width:650px){
    #run-overview {grid-template-columns:1fr 1fr}
    #run-overview>*:nth-child(3) {border-left:0}
    #run-overview>*:nth-child(n+3) {border-top:1px solid var(--border)}
    #run-overview strong {font-size:19px}
    #run-overview>* {font-size:11px}
    .page-head>div {max-width:calc(100% - 140px);overflow-wrap:anywhere}
    #recent-runs .run-search {min-width:100%}
    #resources .resource-grid {grid-template-columns:1fr 1fr}
    #resources .resource-grid>div {padding:10px;overflow-wrap:anywhere}
    .card {padding:13px}
  }

</style>
</head>
<body>
  <aside class="rail">
    <div class="brand"><svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true"><path fill="#6ee7b7" d="M2 6 14 0l12 6-12 6z"/><path fill="#45bda4" d="m2 11 12 6 12-6v5l-12 6-12-6z"/><path fill="#318e85" d="m2 19 12 6 12-6v3l-12 6-12-6z"/></svg>Factory</div>
    ${
    factories.length > 1
      ? `<label class="factory-switch"><span>Active factory</span>
      <select id="factory-select" aria-label="Active factory">
        ${
        factories.map((f) =>
          `<option value="${f.path}"${f === factory ? " selected" : ""}>${
            escapeLabel(f.label)
          }</option>`
        ).join("")
      }
      </select></label>`
      : ""
  }
    <nav id="sections" aria-label="Dashboard">
      ${
    navigation.map(([group, links]) =>
      `<h2>${group}</h2>${
        links.map(([key, label, view, icon]) =>
          `<a href="#${key}" id="tab-${key}" data-view="${view}"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${icon}"/></svg>${label}</a>`
        ).join("")
      }`
    ).join("")
  }
    </nav>
    <select id="mobile-sections" aria-label="Dashboard section">
      ${
    navigation.map(([group, links]) =>
      `<optgroup label="${group}">${
        links.map(([key, label]) => `<option value="${key}">${label}</option>`).join("")
      }</optgroup>`
    ).join("")
  }
    </select>
  </aside>
  <main>
    <header class="page-head">
      <div><div id="factory-name">${
    escapeLabel(factoryLabel)
  }</div><h1 id="page-name" tabindex="-1">Runs</h1></div>
      <span id="sync-status" role="status"></span>
      <button class="tab-btn" id="sync-button"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 10a8 8 0 0 0-14-4L3 9m0-6v6h6m-5 5a8 8 0 0 0 14 4l3-3m0 6v-6h-6"/></svg>Sync Swamp</button>
    </header>
    <a class="notice" href="#operations" id="helper-warning" hidden></a>
    <a class="notice" href="#resources" id="space-warning" hidden>Less than 10% free on the temporary volume. Check machine storage →</a>
    <div id="load-error" role="status"></div>
  <section hidden id="static-view" aria-label="Static analysis" aria-live="polite"></section>
  <section id="cost-view" hidden aria-label="Cost and efficiency">
    <div class="cost-head">
      <h2>Cost &amp; Efficiency <span id="cost-project" class="pill"></span></h2>
      <label>Month (UTC) <select id="cost-month"></select></label>
    </div>
    <p>Model costs estimate the value of recorded usage. Check API billing separately for charges.</p>
    <div id="cost-body" aria-live="polite">Loading usage…</div>
  </section>
  <section id="improvement-view" hidden aria-label="Factory Improvement"></section>
  <div id="dashboard-home">
    <div id="run-overview" aria-label="All synced runs"></div>
    <section class="card" id="recent-runs" aria-labelledby="recent-heading">
      <div class="run-bar">
        <h2 id="recent-heading">Recent runs</h2>
        <label class="run-search">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
          <input type="search" id="run-query" placeholder="Search tickets, projects or run IDs" aria-label="Search tickets, projects or run IDs">
        </label>
        <select id="run-order" aria-label="Sort runs">
          <option value="latest">Newest first</option>
          <option value="oldest">Oldest first</option>
          <option value="cost">Highest API equivalent</option>
        </select>
      </div>
      <div class="run-bar">
        <div id="run-statuses" role="group" aria-label="Filter by status"></div>
        <button id="run-clear" hidden>Clear filters</button>
        <label class="run-costs"><input type="checkbox" id="run-split"> Cost breakdown</label>
      </div>
      <div class="run-scroll">
        <table aria-labelledby="recent-heading">
          <thead><tr>
            <th>Work item</th><th>Started</th><th>Status</th>
            <th class="run-meta">Project</th><th class="run-meta">Path / driver</th>
            <th class="run-num" title="Includes estimates and linked supervisor turns. An asterisk marks incomplete pricing.">Run API equiv.</th>
            <th class="run-extra">Token $</th><th class="run-extra">Cache read $</th>
            <th class="run-extra">Cache write $</th><th class="run-extra">In/out · Cache</th>
            <th aria-label="Open replay"></th>
          </tr></thead>
          <tbody id="runs-body"></tbody>
        </table>
      </div>
      <div class="run-bar run-footer">
        <span id="run-range" aria-live="polite"></span>
        <label>Rows <select id="run-size" aria-label="Runs per page">
          <option>10</option><option>25</option><option>50</option>
        </select></label>
        <nav aria-label="Recent runs pages" id="run-pages"></nav>
      </div>
    </section>
  </div>
    <section hidden id="resources" class="card formal" aria-label="Disk usage and cleanup">
      <header><h2>Storage &amp; cleanup</h2><small id="resource-time">Checking this Mac…</small></header>
      <p class="machine-note">One inventory shared by all factories on this machine. Age and names are clues only. Check the owning run before removing anything.</p>
      <div id="resource-summary" class="resource-grid"></div>
      <small id="resource-alert" role="status"></small>
      <div id="resource-details">
        <div id="resource-inventory"></div>
      </div>
    </section>
    <section hidden id="operations" class="card formal" aria-label="Operational efficiency">
      <header><h2>Operational efficiency</h2><small id="watch-clock">Checking helper activity…</small></header>
      <div id="watch-alerts" role="status"></div>
      <div class="numbers" id="ops-metrics"></div>
      <small id="ops-recent"></small>
      <h3 style="margin-top:18px">Delivery modes</h3>
      <p id="mode-autonomy"></p>
      <div id="mode-comparison" style="overflow-x:auto"></div>
      <small>Factory choices count approved recommendations. Escalations count designs referred to the owner outside Guided. Revisions and rejections count explicit responses. Wait runs from the saved note to the recorded response, including resume time. Costs cover priced calls only. Review revisions and reported TLC bugs use runs with corresponding evidence. Production defects are untracked. Design Only is excluded.</small>
      <div class="numbers" id="follow-up"></div>
      <small id="follow-up-coverage"></small>
      <h3 style="margin-top:18px">First ten deliveries after the upgrade</h3>
      <div id="adoption-study" class="ops-grid"></div>
      <small id="study-coverage"></small>
      <details id="delivery-history"><summary>Verification and delivery outcomes</summary>
        <small>One row per run with delivery or merge evidence. The gate result belongs to the tested commit. A later merge can include further changes. Local merge records use the matching factory branch on origin/main.</small>
        <div id="delivery-list" class="scroll"></div>
      </details>
      <details id="watch-history"><summary>Helper activity and incidents</summary>
        <small>Quiet after 5 minutes, alert after 10. Gaps of 10 minutes or more count from the last event. Overlaps count once per run. A quiet helper may be running a long command.</small>
        <div id="helper-list" class="scroll"></div>
      </details>
      <details><summary>Formal verification budgets</summary>
        <small>Each delivery shares a limit across wrapped TLC commands, retries and mutations. Figures come from final gate receipts.</small>
        <div id="budget-list" class="scroll"></div>
      </details>
      <details><summary>Preview three proposed controls · off</summary>
        <div class="ops-preview">
        <article><b>Permission refusal</b><p>A helper cannot run the full test suite. The builder would see which check is blocked, preserve completed work and ask for a decision if required. The refusal stays in force.</p></article>
        <article><b>Recovery and resizing</b><p>If a helper exits, the builder would inspect its changes and offer one smaller retry within the remaining budget. A narrower model would need approval and leave the original check incomplete.</p></article>
        <article><b>Shared machine queue</b><p>With one heavy slot, TASK-101 running TLC would queue TASK-102’s opted-in full suite. Ordinary checks, other projects and the simulator would continue untouched. An unrelated heavy job can still compete for memory.</p></article>
        </div>
        <nav><label for="queue-demo">Example with 12 minutes of TLC left</label>
          <select id="queue-demo"><option value="observe">Observe only</option><option value="one">One shared slot</option><option value="two">Two shared slots</option></select>
        </nav>
        <p id="queue-result" aria-live="polite"></p>
        <small>Illustration only. Both tickets opt in. The simulator and all other jobs keep running in every example.</small>
      </details>
    </section>
    <div hidden id="formal-summary" class="card formal"></div>
  <div hidden id="performance-view">
    <div id="kpis" class="kpis"></div>
    <div id="global-cost-bar"></div>
    <div id="factory-evals"></div>
    <div class="grid">
      <div class="card">
        <h2>Review findings by role</h2>
        <table><thead><tr><th>Role</th><th>Calls</th><th>Cost</th><th><span class="th-tip"><span>Avg Turns</span><span class="info-tip">i<span class="tip-box">Average tool-call turns per invocation (cache reads scale quadratically with turns; target ≤ 15 for lead, ≤ 20 for implementer).</span></span></span></th><th><span class="th-tip"><span>Avg CR</span><span class="info-tip">i<span class="tip-box">Average cache-read tokens (in millions) per invocation for this role.</span></span></span></th><th><span class="th-tip"><span>C/H Caught</span><span class="info-tip">i<span class="tip-box">Critical &amp; High severity defects or security/privacy issues caught by this review role. Non-review roles (lead, implementer) stay 0.</span></span></span></th><th><span class="th-tip"><span>Med Caught</span><span class="info-tip">i<span class="tip-box">Medium severity risks or concrete improvements flagged by this review role.</span></span></span></th><th><span class="th-tip"><span>Tests Pruned</span><span class="info-tip">i<span class="tip-box">Low-value, redundant, or bloat tests removed during review.</span></span></span></th><th><span class="th-tip"><span>Avg Score</span><span class="info-tip">i<span class="tip-box">Mean 1–10 review score issued by this role across all reviewed runs (target ≥ 8).</span></span></span></th></tr></thead><tbody id="roi-body"></tbody></table>
      </div>
      <div class="card">
        <h2>Results by delivery path</h2>
        <table><thead><tr><th>Path</th><th>Runs</th><th>Avg Cost</th><th><span class="th-tip"><span>Agent Sec</span><span class="info-tip">i<span class="tip-box">Average active wall-clock agent execution time (parallel calls unioned, excluding human wait time).</span></span></span></th><th><span class="th-tip"><span>Owner Wait</span><span class="info-tip">i<span class="tip-box">Average time spent paused waiting for owner approval at the Design Gate.</span></span></span></th><th><span class="th-tip"><span>Interventions</span><span class="info-tip">i<span class="tip-box">Average number of human touchpoints / approvals per run on this path.</span></span></span></th></tr></thead><tbody id="path-body"></tbody></table>
      </div>
    </div>
  </div>

  <div id="run-detail" hidden>
    <button class="back-btn" id="back-to-runs">← Back to runs</button>
    <div id="detail-content"></div>
  </div>

  <div id="rollout-view" hidden>
    <div class="rollout-toolbar">
      <label style="font-size:12px;color:var(--muted);text-transform:uppercase;">Rollout:</label>
      <select id="rollout-select" aria-label="Rollout"></select>
      <label><input type="checkbox" id="rollout-archived"> Archived plans</label>
      <span id="rollout-locks" style="font-size:12px;color:var(--muted);margin-left:auto;"></span>
    </div>
    <div class="kpis" id="rollout-kpis"></div>
    <div id="rollout-decisions"></div>
    <div id="rollout-hover-ribbon" class="hover-ribbon">Hover any ticket or gate below to highlight its <span style="color:#60a5fa;font-weight:600;">⬆ upstream dependencies</span>, <span style="color:#6ee7b7;font-weight:600;">⬇ downstream tickets waiting on it</span>, and <span style="color:#fbbf24;font-weight:600;">🔒 shared domain locks</span>. Click a ran ticket to inspect its breakdown.</div>
    <div id="rollout-board"></div>
  </div>
  <div id="portfolio-view" hidden>
    <div class="card">
      <h2>Factory Kit installations</h2>
      <small id="kit-baseline"></small>
      <table><thead><tr><th>Project</th><th>Kit version</th><th>Shared files</th><th>Installation settings</th><th>Last kit sync</th></tr></thead><tbody id="kit-status"></tbody></table>
      <small>Checks the managed files against each installation’s lock. Project profiles, verification commands and private data stay local.</small>
    </div>
    <div class="card">
      <h2>All factories</h2>
      <table><thead><tr><th>Project</th><th>Runs</th><th>Model Cost</th><th>Median / Run</th><th>★ Autonomous PR-Ready %</th><th>Waiting Decisions</th><th>Failed Runs</th></tr></thead><tbody id="portfolio-body"></tbody></table>
    </div>
  </div>
  </main>
<script>
${renderHelpers}
document.getElementById("sync-button").addEventListener("click",syncNow);
document.getElementById("back-to-runs").addEventListener("click",closeDetail);
document.getElementById("rollout-archived").addEventListener("change",()=>{currentRollout=null;loadRollouts();});
document.getElementById("rollout-select").addEventListener("change",e=>loadRolloutDetail(e.target.value));
function costLine(a){
 return fmtUsd(a.reportedUsd)+" reported · "+fmtUsd(a.estimatedUsd)+" estimated · "+a.covered+"/"+a.calls+" priced · "+a.unpriced+" unknown";
}
function costCard(rep){
 const a=rep.accounting,t=rep.ticketCost;
 if(!a||!t)return "";
 const row=(name,c)=>'<tr><td>'+name+'</td><td>'+fmtUsd(c.reportedUsd)+'</td><td>'+fmtUsd(c.estimatedUsd)+'</td><td>'+fmtUsd(c.supervisorUsd)+' · '+c.supervisorTurns+' turns</td><td><strong>'+fmtUsd(c.equivalentUsd)+'</strong></td><td>'+c.covered+' / '+c.calls+'</td></tr>';
 return '<section class="card" style="overflow:auto;margin-bottom:18px"><h2>Ticket cost</h2><table><thead><tr><th>Scope</th><th>Reported</th><th>Added estimates</th><th>Of which supervision</th><th>API equivalent</th><th>Priced</th></tr></thead><tbody>'+row("This run",a)+row("Ticket · "+t.runs+" runs",t)+'</tbody></table><p style="color:var(--muted);font-size:12px">'+ t.unpriced+' unpriced · '+t.qualified+' estimates with assumptions · '+(rep.costInfo?.supervision==="linked-only"?"Only directly linked supervisor turns count.":rep.costInfo?.supervision==="partial"?"Some supervisor records were unavailable.":"Supervisor tracking unavailable.")+' '+(!rep.costInfo?.priceDate?"No price catalogue. ":"")+'API equivalents are indicative. See Cost &amp; Efficiency for billing.</p></section>';
}
const fmtUsd = v => v == null ? "—" : "$" + Number(v).toFixed(2);
const fmtTokens = n => n == null ? "—" : (n >= 1e6 ? (n/1e6).toFixed(2)+"M" : n >= 1e3 ? (n/1e3).toFixed(1)+"k" : String(n));
const fmtSec = ms => ms == null ? "—" : Math.round(Number(ms) / 1000) + "s";
const fmtPct = (part, total) => (!total || total <= 0) ? "0%" : Math.round((part / total) * 100) + "%";
const tip = text => '<span class="info-tip">i<span class="tip-box">' + text + '</span></span>';

function renderCostSplitBar(title, tokenUsd, readUsd, writeUsd, readTokens, writeTokens) {
  const total = (tokenUsd || 0) + (readUsd || 0) + (writeUsd || 0);
  if (total <= 0) return "";
  const pToken = (tokenUsd / total) * 100;
  const pRead = (readUsd / total) * 100;
  const pWrite = (writeUsd / total) * 100;
  return '<div class="cost-bar-wrap">' +
    '<div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;">' +
      '<strong style="text-transform:uppercase;letter-spacing:0.06em;color:var(--muted);">' + title + '</strong>' +
      '<span style="color:var(--muted);">Reconciled to exact reported USD (' + fmtUsd(total) + ')</span>' +
    '</div>' +
    '<div class="cost-bar">' +
      '<div class="cost-seg-token" style="width:' + pToken.toFixed(1) + '%" title="Token In/Out"></div>' +
      '<div class="cost-seg-read" style="width:' + pRead.toFixed(1) + '%" title="Cache Reads"></div>' +
      '<div class="cost-seg-write" style="width:' + pWrite.toFixed(1) + '%" title="Cache Writes"></div>' +
    '</div>' +
    '<div class="cost-legend">' +
      '<span><span class="dot" style="background:#6ee7b7"></span>Token Cost (In/Out): <strong>' + fmtUsd(tokenUsd) + '</strong> (' + fmtPct(tokenUsd, total) + ')</span>' +
      '<span><span class="dot" style="background:#fbbf24"></span>Cache Read Cost: <strong>' + fmtUsd(readUsd) + '</strong> (' + fmtPct(readUsd, total) + ' · ' + fmtTokens(readTokens) + ' tok)</span>' +
      '<span><span class="dot" style="background:#60a5fa"></span>Cache Write Cost: <strong>' + fmtUsd(writeUsd) + '</strong> (' + fmtPct(writeUsd, total) + ' · ' + fmtTokens(writeTokens) + ' tok)</span>' +
    '</div>' +
  '</div>';
}

function showFormal(host, report, detail = false) {
  const period = host.querySelector('select')?.value || 'all';
  host.replaceChildren();
  // Review text, evidence and ticket IDs can all contain markup. Keep them as text.
  function add(parent, tag, text, cls) {
    const el = document.createElement(tag);
    if (text != null) el.textContent = text;
    if (cls) el.className = cls;
    parent.append(el);
    return el;
  }
  const header = add(host, 'header');
  add(header, 'h2', 'TLA+ / TLC · Where bugs were caught');
  const select = add(header, 'select');
  select.setAttribute('aria-label','Formal evidence period');
  for (const [key, name] of [['all','All recorded history'],['7','Last 7 days'],['30','Last 30 days']]) {
    add(select, 'option', name).value = key;
  }
  select.value = period;
  select.hidden = detail;
  const body = add(host, 'div');
  function render(filter) {
    body.replaceChildren();
    const since = select.value === 'all' ? 0 : Date.now() - Number(select.value)*86400000;
    const events = report.events.filter(r => Date.parse(r.at) >= since);
    const bugs = events.filter(r => r.event.kind === 'bug');
    const other = events.filter(r => r.event.kind !== 'bug');
    const gates = other.filter(r => r.event.kind === 'gate');
    const attempted = gates.reduce((n,r)=>n+r.event.attempted,0);
    const caught = gates.reduce((n,r)=>n+r.event.caught,0);
    const incomplete = other.filter(r=>r.event.kind==='incomplete' || r.event.result==='incomplete').length;
    if (!events.length) {
      add(body,'small','No formal evidence recorded here. Legacy tickets may have no records.');
      return;
    }
    const stats = add(body,'div',null,'numbers');
    for (const [num,title] of [
      [bugs.length,'unique bugs'],[bugs.filter(r=>r.event.fix).length,'with a fix'],
      [new Set(bugs.map(r=>JSON.stringify([r.project,r.ticket]))).size,'affected tickets'],
      [attempted ? caught+'/'+attempted : '—','mutation catches / attempts'],[incomplete,'incomplete checks']
    ]) {
      const item = add(stats,'span');
      add(item,'b',num);
      item.append(num===1 ? title.replace(/s$/, '') : title);
    }
    add(body,'small','First recorded discovery per ticket and defect. Deliberate faults, model errors and unfinished checks are separate. Older coverage is partial.');
    const nav = add(body,'nav');
    nav.setAttribute('aria-label','Filter bugs by discovery stage');
    for (const name of ['All stages',...Object.keys(report.byStage)]) {
      const count = bugs.filter(r=>name==='All stages'||r.event.stage===name).length;
      const btn = add(nav,'button',name+' · '+count);
      btn.disabled = count===0;
      btn.setAttribute('aria-pressed', String(name===filter));
      btn.onclick = ()=>render(name);
    }
    function rows(container, list, headings) {
      const table = add(add(container,'div',null,'scroll'),'table');
      const head = add(add(table,'thead'),'tr');
      for(const h of headings) add(head,'th',h);
      const tbody = add(table,'tbody');
      for(const r of list) {
        const e = r.event;
        const tr = add(tbody,'tr');
        const first = add(tr,'td');
        if(detail) add(first,'span',r.ticket);
        else {
          const link = add(first,'button',r.ticket);
          link.title = r.project+' · '+r.workItem;
          link.onclick = ()=>openDetail(r.runId);
        }
        add(first,'small',r.at.slice(0,10));
        const stage = add(tr,'td',e.stage);
        if(e.round) add(stage,'small','Round '+e.round);
        const part = add(tr,'td',e.component || e.model);
        if(e.invariant) add(part,'small',e.model+' · '+e.invariant);
        const desc = add(tr,'td',e.summary || ('Gate '+e.result+(e.attempted?' · '+e.caught+'/'+e.attempted+' mutations caught':'')));
        add(desc,'small',(e.kind==='bug' ? (e.fix?'Fixed in '+e.fix+' · ':'Fix unrecorded · ') :
          e.kind==='gate' ? '' : e.kind+' · ')+e.evidence);
      }
    }
    if(bugs.length) rows(body,bugs.filter(r=>filter==='All stages'||r.event.stage===filter),
      ['Ticket / UTC','First caught','Component / invariant','What failed and how we know']);
    else add(body,'small','No product bugs recorded in this period.');
    if(other.length) {
      const details = add(body,'details');
      add(details,'summary','Check results and exceptions ('+other.length+')');
      rows(details,other,['Ticket / UTC','Stage','Model or gate','Evidence']);
    }
  }
  select.onchange = ()=>render('All stages');
  render('All stages');
}

async function load() {
  const raw = await fetch(factoryPath+"api/summary").then(r => r.json());
  const data=htmlData(raw);
  showFormal(document.getElementById('formal-summary'), raw.formal);
  const t = data.totals;
  const overview = document.getElementById("run-overview");
  overview.replaceChildren();
  const delivery = data.evals?.autonomousCompletion;
  const metrics = [
    ["Total runs",t.runCount,"#runs"],
    ["Autonomous PR-ready",delivery?.uniqueTickets && delivery.ticketRatePct!=null ? delivery.ticketRatePct+"%" : "—","#performance"],
    ["Median cost / run",fmtUsd(t.medianCostUsd),"#performance"],
    ["Reported model cost",fmtUsd(t.totalKnownCostUsd),"#cost-efficiency"]
  ];
  for(const [label,value,href] of metrics){
    const el=runNode(overview, href==="#runs"?"div":"a");
    if(el.tagName==="A")el.href=href;
    runNode(el,"span",label);
    runNode(el,"strong",value);
  }
  const splitTotal = (t.totalTokenCostUsd || 0) + (t.totalCacheReadCostUsd || 0) + (t.totalCacheWriteCostUsd || 0);
  document.getElementById("kpis").innerHTML = [
    ["Total Runs", t.runCount],
    ["Median Cost / Run" + tip("Median model estimate for runs with a positive recorded cost. Unpriced calls are excluded."), fmtUsd(t.medianCostUsd)],
    ["Reported Model Cost" + tip("Reported model costs across all synced runs, including estimates for subscription work. Unpriced calls are excluded."), fmtUsd(t.totalKnownCostUsd)],
    ["Token Cost (In/Out)" + tip("Estimated share of spend from uncached input (1x) and output (5x) tokens, allocated across recorded model costs."), fmtUsd(t.totalTokenCostUsd) + " (" + fmtPct(t.totalTokenCostUsd, splitTotal) + ")"],
    ["Cache Read Cost" + tip("Estimated share of spend from prompt cache reads (0.1x per token). Grows quadratically in long single-session loops."), fmtUsd(t.totalCacheReadCostUsd) + " (" + fmtPct(t.totalCacheReadCostUsd, splitTotal) + ")"],
    ["Cache Write Cost" + tip("Estimated share of spend from writing new prompt cache entries (1.25x per token)."), fmtUsd(t.totalCacheWriteCostUsd) + " (" + fmtPct(t.totalCacheWriteCostUsd, splitTotal) + ")"]
  ].map(([l, v]) => '<div class="kpi"><label>' + l + '</label><strong>' + v + '</strong></div>').join("");

  document.getElementById("global-cost-bar").innerHTML = renderCostSplitBar(
    "Estimated model cost · Tokens vs. Prompt Cache",
    t.totalTokenCostUsd,
    t.totalCacheReadCostUsd,
    t.totalCacheWriteCostUsd,
    t.totalCacheReadTokens,
    t.totalCacheWriteTokens
  );

  const ev = data.evals;
  if (ev) {
    const crDelta = ev.cacheReadTrend?.deltaPct;
    const crStr = ev.cacheReadTrend?.earlyPct != null
      ? ev.cacheReadTrend.earlyPct + "% → " + ev.cacheReadTrend.recentPct + "%"
      : "—";
    const crColor = crDelta != null && crDelta < 0 ? "var(--accent)" : "var(--amber)";
    const failNames = (ev.failedRuns || []).map(f => f.issueKey).join(", ") || "None";
    document.getElementById("factory-evals").innerHTML =
      '<div class="card" style="margin-bottom:20px;">' +
        '<h2>Delivery metrics</h2>' +
        '<div class="slice-strip" style="margin-bottom:0;">' +
          (ev.autonomousCompletion ? (
            '<div class="slice-card" style="border-color:rgba(110,231,183,0.45);">' +
              '<div class="slice-role"><span>★ Autonomous Ticket Delivery</span>' + tip("North Star KPI: % of unique tickets with authoritative pr-ready evidence and zero post-workflow recovery. Legacy runs without finalize-delivery are shown separately.") + '</div>' +
              '<div style="font-size:18px;font-weight:700;color:var(--accent);margin:3px 0;">' + (ev.autonomousCompletion.uniqueTickets > 0 ? ev.autonomousCompletion.ticketRatePct + '%' : '—') + ' <span style="font-size:12px;color:var(--muted);">(' + (ev.autonomousCompletion.autonomousTickets ?? 0) + '/' + (ev.autonomousCompletion.uniqueTickets ?? 0) + ' tickets' + (ev.autonomousCompletion.legacyUnverifiedRuns ? ' · ' + ev.autonomousCompletion.legacyUnverifiedRuns + ' legacy' : '') + ')</span></div>' +
              '<div class="slice-meta">Auto: ' + fmtUsd(ev.autonomousCompletion.automatedCostUsd) + ' · Post-WF: ' + fmtUsd(ev.autonomousCompletion.postWorkflowCostUsd) + ' (' + ev.autonomousCompletion.postWorkflowCalls + ' calls)</div>' +
            '</div>'
          ) : '') +
          '<div class="slice-card">' +
            '<div class="slice-role"><span>High-Value Repairs</span>' + tip("Repairs on runs that had Critical/High findings, a revise verdict, or a score below 8/10. High ROI.") + '</div>' +
            '<div style="font-size:18px;font-weight:700;color:var(--accent);margin:3px 0;">' + fmtUsd(ev.highValueRepairs.costUsd) + ' <span style="font-size:12px;color:var(--muted);">(' + ev.highValueRepairs.calls + ' calls · ' + ev.highValueRepairs.runs + ' runs)</span></div>' +
            '<div class="slice-meta">' + (ev.highValueRepairs.avgScoreSpread != null ? 'Avg score spread: ' + ev.highValueRepairs.avgScoreSpread + ' pts · ' : '') + (ev.highValueRepairs.tickets.join(", ") || "None") + '</div>' +
          '</div>' +
          '<div class="slice-card">' +
            '<div class="slice-role"><span>Polish-Only Repairs</span>' + tip("Repairs after explicit first-round approvals scoring at least 8/10, without failures or critical or high findings. Incomplete evidence stays unclassified.") + '</div>' +
            '<div style="font-size:18px;font-weight:700;color:var(--amber);margin:3px 0;">' + fmtUsd(ev.polishOnlyRepairs.costUsd) + ' <span style="font-size:12px;color:var(--muted);">(' + ev.polishOnlyRepairs.calls + ' calls · ' + ev.polishOnlyRepairs.runs + ' runs)</span></div>' +
            '<div class="slice-meta">' + (ev.polishOnlyRepairs.tickets.join(", ") || "None") + '</div>' +
          '</div>' +
          '<div class="slice-card">' +
            '<div class="slice-role"><span>First-Pass Approval</span>' + tip("Share of reviewed runs passing Round 1 with 0 C/H findings, score >= 8, and zero repair rounds.") + '</div>' +
            '<div style="font-size:18px;font-weight:700;color:var(--blue);margin:3px 0;">' + ev.firstPassApproval.ratePct + '% <span style="font-size:12px;color:var(--muted);">(' + ev.firstPassApproval.approvedRuns + ' / ' + ev.firstPassApproval.evaluatedRuns + ')</span></div>' +
            '<div class="slice-meta">Min-score friction events: ' + t.minScoreFrictionCount + '</div>' +
          '</div>' +
          '<div class="slice-card">' +
            '<div class="slice-role"><span>Cache-Read Trend</span>' + tip("Average cache-read share of total ticket cost across the earlier half of runs vs. the recent half.") + '</div>' +
            '<div style="font-size:18px;font-weight:700;color:' + crColor + ';margin:3px 0;">' + crStr + '</div>' +
            '<div class="slice-meta">' + (crDelta != null ? (crDelta > 0 ? '+' : '') + crDelta + ' pp shift · Failed runs: ' + (ev.failedRuns || []).length + ' (' + failNames + ')' : 'Need 2+ priced runs') + '</div>' +
          '</div>' +
          (ev.turnEfficiency ? (() => {
            const te = ev.turnEfficiency;
            const fmtCrShift = (e, r) => (e != null && r != null) ? (e + 'M → ' + r + 'M') : (r != null ? r + 'M' : '—');
            const fmtTurnShift = (e, r, tgt) => (e != null && r != null) ? (e + ' → ' + r + ' turns (target ≤' + tgt + ')') : (r != null ? r + ' turns (target ≤' + tgt + ')' : 'Sync Swamp to backfill turns');
            const leadBetter = te.lead.earlyAvgCrM != null && te.lead.recentAvgCrM != null && te.lead.recentAvgCrM <= te.lead.earlyAvgCrM;
            const implBetter = te.implementer.earlyAvgCrM != null && te.implementer.recentAvgCrM != null && te.implementer.recentAvgCrM <= te.implementer.earlyAvgCrM;
            const sm = te.smallTickets;
            const smBetter = sm.earlyAvgCostUsd != null && sm.recentAvgCostUsd != null && sm.recentAvgCostUsd <= sm.earlyAvgCostUsd;
            return '<div class="slice-card">' +
              '<div class="slice-role"><span>Lead Cache &amp; Turns Eval</span>' + tip("Tracks whether Lead recon-subagent & parallel-read discipline lowered average cache reads (M) and tool turns (earlier calls vs. last 3).") + '</div>' +
              '<div style="font-size:18px;font-weight:700;color:' + (leadBetter ? 'var(--accent)' : 'var(--amber)') + ';margin:3px 0;">' + fmtCrShift(te.lead.earlyAvgCrM, te.lead.recentAvgCrM) + '</div>' +
              '<div class="slice-meta">' + fmtTurnShift(te.lead.earlyAvgTurns, te.lead.recentAvgTurns, te.lead.targetTurns) + '</div>' +
            '</div>' +
            '<div class="slice-card">' +
              '<div class="slice-role"><span>Build Cache &amp; Turns Eval</span>' + tip("Tracks whether batched edits & quiet test logs lowered average implementer cache reads (M) and tool turns (earlier calls vs. last 3).") + '</div>' +
              '<div style="font-size:18px;font-weight:700;color:' + (implBetter ? 'var(--accent)' : 'var(--amber)') + ';margin:3px 0;">' + fmtCrShift(te.implementer.earlyAvgCrM, te.implementer.recentAvgCrM) + '</div>' +
              '<div class="slice-meta">' + fmtTurnShift(te.implementer.earlyAvgTurns, te.implementer.recentAvgTurns, te.implementer.targetTurns) + '</div>' +
            '</div>' +
            '<div class="slice-card">' +
              '<div class="slice-role"><span>Small-Ticket Single-Pass Eval</span>' + tip("Tracks whether skipping Phase 2 on small tickets lowered average cost & cache reads on small complexity runs.") + '</div>' +
              '<div style="font-size:18px;font-weight:700;color:' + (smBetter ? 'var(--accent)' : 'var(--blue)') + ';margin:3px 0;">' + (sm.earlyAvgCostUsd != null && sm.recentAvgCostUsd != null ? fmtUsd(sm.earlyAvgCostUsd) + ' → ' + fmtUsd(sm.recentAvgCostUsd) : fmtUsd(sm.recentAvgCostUsd)) + '</div>' +
              '<div class="slice-meta">CR: ' + fmtCrShift(sm.earlyAvgCrM, sm.recentAvgCrM) + ' (' + sm.count + ' small runs)</div>' +
            '</div>';
          })() : '') +
        '</div>' +
      '</div>';
  }

  document.getElementById("roi-body").innerHTML = data.roleRoi.map(r =>
    '<tr><td><code>' + r.role + '</code></td><td>' + r.calls + '</td><td>' + fmtUsd(r.known_cost_usd) + '</td><td>' + (r.avg_turns ?? "—") + '</td><td>' + (r.avg_cache_read_m != null ? r.avg_cache_read_m + 'M' : "—") + '</td><td>' + r.high_critical_caught + '</td><td>' + (r.medium_caught ?? 0) + '</td><td>' + r.tests_pruned + '</td><td>' + (r.avg_score ?? "—") + '</td></tr>'
  ).join("");

  document.getElementById("path-body").innerHTML = data.byPath.map(p =>
    '<tr><td><span class="pill">' + p.lane + '</span> <span class="pill">' + p.complexity + '</span> <span class="pill">' + p.driver + '</span></td><td>' + p.runs + '</td><td>' + fmtUsd(p.avg_cost_usd) + '</td><td>' + p.avg_agent_sec + 's</td><td>' + p.avg_owner_wait_sec + 's</td><td>' + p.avg_interventions + '</td></tr>'
  ).join("");

  const initial = !recentRows.length && history.state?.recentRun;
  recentRows = raw.runs;
  renderRuns();
  if (initial) openDetail(initial,true);
}

// Page the summary already loaded for this dashboard. No extra queries on filter changes.
const recent = document.getElementById("recent-runs");
const runQuery = recent.querySelector("#run-query");
const runOrder = recent.querySelector("#run-order");
const runSize = recent.querySelector("#run-size");
const runStatuses = recent.querySelector("#run-statuses");
const runPages = recent.querySelector("#run-pages");
const clearRuns = recent.querySelector("#run-clear");
const runDay = new Intl.DateTimeFormat("en-GB",{day:"numeric",month:"short",year:"numeric"});
const runTime = new Intl.DateTimeFormat("en-GB",{hour:"2-digit",minute:"2-digit"});
let recentRows = [], runPage = 1, runStatus = "";
function runNode(parent,tag,label,cls) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (label != null) el.textContent = label;
  parent.append(el);
  return el;
}
function runButton(parent,label,action) {
  const btn = runNode(parent,"button",label);
  btn.onclick = action;
  return btn;
}
function drawRun(body,r) {
  const row = runNode(body,"tr",null,"clickable");
  row.dataset.run = r.run_id;
  const item = runNode(row,"td");
  const title = r.issue_key || r.work_item || r.run_id;
  const open = runButton(item,title,()=>openDetail(r.run_id));
  open.className = "run-link";
  open.title = "Open replay · " + r.run_id;
  open.setAttribute("aria-label","Open replay for "+title+" · "+r.work_item+" · "+r.started_at);
  if (r.issue_key && r.work_item && r.issue_key.toLowerCase() !== r.work_item.toLowerCase()) {
    runNode(item,"small",r.work_item);
  }
  row.onclick = e => {
    if (!e.target.closest("button") && !window.getSelection()?.toString()) open.click();
  };
  const started = new Date(r.started_at);
  const when = runNode(row,"td",isNaN(started) ? "—" : runDay.format(started));
  if (!isNaN(started)) {
    runNode(when,"small",runTime.format(started));
    when.title = started.toLocaleString();
  }
  runNode(runNode(row,"td"),"span",r.status,"run-state").dataset.state = r.status;
  runNode(row,"td",r.project,"run-meta");
  runNode(runNode(row,"td",r.lane+" · "+r.complexity,"run-meta"),"small",r.driver);
  const a=r.accounting;
  const amount=runNode(row,"td",fmtUsd(a?a.equivalentUsd:r.known_cost_usd)+(a?.unpriced?" *":""),"run-num");
  if(a)amount.title=costLine(a);
  for (const [cost,color] of [[r.token_cost_usd,"accent"],[r.cache_read_cost_usd,"amber"],[r.cache_write_cost_usd,"blue"]]) {
    runNode(row,"td",fmtUsd(cost),"run-extra").style.color = "var(--"+color+")";
  }
  runNode(row,"td",fmtTokens(r.total_input_tokens+r.total_output_tokens)+" · "+fmtTokens(r.total_cache_read_tokens),"run-extra");
  runNode(row,"td","→","run-open").setAttribute("aria-hidden","true");
}
function renderRuns() {
  const query = runQuery.value.toLowerCase().trim();
  const found = recentRows.filter(r => [r.issue_key,r.work_item,r.project,r.run_id,r.lane,r.driver]
    .some(v => String(v ?? "").toLowerCase().includes(query)));
  const order = ["running","waiting","failed","done","cancelled"];
  const rank = status=>order.includes(status)?order.indexOf(status):order.length;
  const statuses = [...new Set(recentRows.map(r=>r.status))].sort((a,b)=>rank(a)-rank(b));
  if (!statuses.includes(runStatus)) runStatus = "";
  const focused = document.activeElement;
  runStatuses.replaceChildren();
  for (const state of ["",...statuses]) {
    const count = state ? found.filter(r=>r.status===state).length : found.length;
    const button = runButton(runStatuses,state ? state[0].toUpperCase()+state.slice(1) : "All",()=>{
      runStatus = state;
      resetPage();
    });
    button.dataset.status = state;
    runNode(button,"span",String(count));
    button.setAttribute("aria-pressed",String(state===runStatus));
    if (focused?.dataset?.status === state) button.focus({preventScroll:true});
  }
  clearRuns.hidden = !query && !runStatus;
  const matches = found.filter(r=>!runStatus || r.status===runStatus);
  if (runOrder.value === "cost") matches.sort((a,b)=>(b.accounting?.equivalentUsd??-1)-(a.accounting?.equivalentUsd??-1));
  if (runOrder.value === "oldest") matches.reverse();
  const size = Number(runSize.value);
  const pages = Math.max(1,Math.ceil(matches.length/size));
  runPage = Math.min(runPage,pages);
  const offset = (runPage-1)*size;
  const rows = recent.querySelector("tbody");
  rows.replaceChildren();
  for (const r of matches.slice(offset,offset+size)) drawRun(rows,r);
  if (!matches.length) runNode(runNode(rows,"tr"),"td",
    recentRows.length ? "No matching runs. Try another search or clear the filters." : "No runs recorded yet.","run-empty").colSpan = 11;
  recent.querySelector("#run-range").textContent = (matches.length ?
    (offset+1)+"–"+Math.min(offset+size,matches.length)+" of " : "")+matches.length+
    (matches.length===1 ? " run" : " runs");
  runPages.replaceChildren();
  if (pages===1) return;
  function pageButton(label,page) {
    const button = runButton(runPages,label,()=>{
      runPage = page;
      renderRuns();
      recent.scrollIntoView({block:"start"});
      runPages.querySelector('[aria-current="page"]').focus({preventScroll:true});
    });
    button.disabled = page<1 || page>pages;
    return button;
  }
  pageButton("← Previous",runPage-1);
  for(let n=1;n<=pages;n++) {
    if ((pages>7 || window.innerWidth<620) && n!==1 && n!==pages && Math.abs(n-runPage)>1) {
      if (n===2 || n===runPage+2) runNode(runPages,"span","…");
      continue;
    }
    const button = pageButton(String(n),n);
    button.setAttribute("aria-label","Page "+n);
    if (n===runPage) button.setAttribute("aria-current","page");
  }
  pageButton("Next →",runPage+1);
}
function resetPage() { runPage = 1; renderRuns(); }
runQuery.oninput = resetPage;
runSize.onchange = runOrder.onchange = resetPage;
clearRuns.onclick = ()=>{
  runQuery.value = "";
  runStatus = "";
  resetPage();
  runQuery.focus();
};
recent.querySelector("#run-split").onchange = event=>{
  recent.querySelector(".run-scroll").classList.toggle("expanded",event.target.checked);
};
let returnToRun;


let detailRequest = 0;
async function openDetail(runId, fromHistory=false) {
  const request = ++detailRequest;
  const row = activeTab==="runs" ? [...recent.querySelectorAll("tr[data-run]")].find(r=>r.dataset.run===runId) : null;
  const origin = {runId, y:window.scrollY, offset:row?.getBoundingClientRect().top, focus:document.activeElement};
  const error=document.getElementById("load-error");
  error.textContent="";
  let rep;
  try {
    const response=await fetch(factoryPath+"api/replay?runId="+encodeURIComponent(runId));
    if(!response.ok)throw Error();
    rep=await response.json();
  } catch {
    if(request===detailRequest)error.textContent="Replay unavailable. Sync the dashboard and try again.";
    return;
  }
  if (request !== detailRequest) return;
  returnToRun = origin;
  if (!fromHistory) history.pushState({recentRun:runId},"");
  const rawFormal=rep.formal; rep=htmlData(rep);
  const r = rep.run;
  displayPage("run-detail");

  const callsByStageId = new Map();
  for (const c of (rep.agentCalls || [])) {
    const legacy = c.stage_instance == null ? (rep.stages || []).filter(s => s.stage===c.stage && s.round===c.round) : [];
    const k = c.stage_instance ?? (legacy.length===1 ? legacy[0].id : undefined);
    if(k==null)continue;
    if (!callsByStageId.has(k)) callsByStageId.set(k, []);
    callsByStageId.get(k).push(c);
  }

  const fmtFindings = (ch, med, pruned) => {
    const bits = [];
    if (ch > 0) bits.push('<span style="color:#fb7185;font-weight:600;">' + ch + ' C/H</span>');
    if (med > 0) bits.push('<span style="color:var(--amber);">' + med + ' Med</span>');
    if (pruned > 0) bits.push('<span style="color:var(--accent);">' + pruned + ' pruned</span>');
    return bits.length ? bits.join(" · ") : '<span style="color:var(--muted);">—</span>';
  };

  const stageRows = (rep.stages || []).map(s => {
    const sc = callsByStageId.get(s.id) || [];
    const agentsHtml = sc.length
      ? sc.map(c =>
          '<div><code>' + c.role + '</code> <span style="color:var(--muted);font-size:11px;">' +
          c.provider + '/' + c.model + ' (' + c.effort + ')</span></div>'
        ).join("")
      : '<span style="color:var(--muted);">—</span>';
    const tokCost = sc.reduce((a, c) => a + Number(c.token_cost_usd || 0), 0);
    const crCost = sc.reduce((a, c) => a + Number(c.cache_read_cost_usd || 0), 0);
    const cwCost = sc.reduce((a, c) => a + Number(c.cache_write_cost_usd || 0), 0);
    const priced=sc.filter(c=>c.cost_usd!=null || c.estimateUsd!=null);
    const stageUsd=priced.length?priced.reduce((v,c)=>v+(c.cost_usd??c.estimateUsd),0):null;
    const totalCost = Number(s.known_cost_usd || 0);
    const costSub = totalCost > 0
      ? '<div style="font-size:10.5px;color:var(--muted);white-space:nowrap;">' +
          '<span style="color:var(--accent);">' + fmtUsd(tokCost) + '</span> tok · ' +
          '<span style="color:var(--amber);">' + fmtUsd(crCost) + '</span> cr · ' +
          '<span style="color:var(--blue);">' + fmtUsd(cwCost) + '</span> cw' +
        '</div>'
      : (priced.some(c=>c.estimateUsd!=null)?'<div>estimated</div>':'');
    const verdicts = sc
      .filter(c => c.verdict || c.score_given != null)
      .map(c => '<span class="pill">' + (c.verdict || "scored") + (c.score_given != null ? " " + c.score_given + "/10" : "") + '</span>')
      .join(" ");
    const medCount = sc.reduce((a, c) => a + Number(c.medium_caught || 0), 0);
    return '<tr>' +
      '<td><strong>' + s.stage + '</strong> <span style="color:var(--muted);">(r' + s.round + ')</span>' + (s.checks_run==null?'':'<small>'+Number(s.checks_run)+' checks</small>')+'</td>' +
      '<td>' + agentsHtml + '</td>' +
      '<td style="white-space:nowrap;">' + fmtSec(s.active_agent_ms) + (s.owner_wait_ms > 0 ? '<div style="font-size:10.5px;color:var(--amber);">+' + fmtSec(s.owner_wait_ms) + ' wait</div>' : '') + '</td>' +
      '<td><strong>' + fmtUsd(stageUsd) + '</strong><small> · '+priced.length+'/'+sc.length+' priced</small>' + costSub + '</td>' +
      '<td>' + (verdicts ? '<div style="margin-bottom:2px;">' + verdicts + '</div>' : '') + fmtFindings(Number(s.high_critical_caught || 0), medCount, Number(s.tests_pruned || 0)) + '</td>' +
    '</tr>';
  }).join("");

  const callRows = (rep.agentCalls || []).map(c => {
    const durMs = Math.max(0, Date.parse(c.finished_at) - Date.parse(c.started_at));
    const ch = Number(c.critical_caught || 0) + Number(c.high_caught || 0);
    const med = Number(c.medium_caught || 0);
    const pruned = Number(c.tests_pruned || 0);
    return '<tr>' +
      '<td><span class="pill">' + c.stage + ' r' + c.round + '</span></td>' +
      '<td><code>' + c.role + '</code>' + (c.phase === "post-workflow" ? ' <span class="pill" style="color:var(--amber);">post-wf</span>' : '') + '</td>' +
      '<td>' + c.provider + ' / <strong>' + c.model + '</strong> (' + c.effort + ')</td>' +
      '<td style="white-space:nowrap;">' + fmtSec(durMs) + '</td>' +
      '<td>' + (c.num_turns ?? "—") + '</td>' +
      '<td><strong>' + (c.cost_usd!=null?fmtUsd(c.cost_usd):c.estimateUsd!=null?fmtUsd(c.estimateUsd)+' est.':'—') + '</strong></td>' +
      '<td style="color:var(--accent);">' + fmtUsd(c.cost_usd==null?null:c.token_cost_usd) + '</td>' +
      '<td style="color:var(--amber);">' + fmtUsd(c.cost_usd==null?null:c.cache_read_cost_usd) + '</td>' +
      '<td style="color:var(--blue);">' + fmtUsd(c.cost_usd==null?null:c.cache_write_cost_usd) + '</td>' +
      '<td style="white-space:nowrap;">' + fmtTokens(c.input_tokens) + ' / ' + fmtTokens(c.output_tokens) + '</td>' +
      '<td style="white-space:nowrap;">' + fmtTokens(c.cache_read_tokens) + ' / ' + fmtTokens(c.cache_write_tokens) + '</td>' +
      '<td>' + (c.verdict ?? "—") + (c.score_given ? " (" + c.score_given + "/10)" : "") + '</td>' +
      '<td>' + fmtFindings(ch, med, pruned) + '</td>' +
    '</tr>';
  }).join("");

  const ivRows = (rep.interventions || []).length === 0
    ? '<div style="color:var(--muted);font-size:13px;">No owner interventions recorded.</div>'
    : rep.interventions.map(iv =>
        '<div class="ev"><div class="ev-head"><span>' + iv.stage + ' · ' + iv.kind + ' (wait: ' + fmtSec(iv.wait_ms) + ')</span><span>' + iv.at + '</span></div><div>' + iv.prompt_summary + '</div>' + (iv.resolution_summary ? '<div style="color:var(--accent);margin-top:4px;">→ ' + iv.resolution_summary + '</div>' : '') + '</div>'
      ).join("");

  const evRows = (rep.events || []).map(e =>
    '<div class="ev"><div class="ev-head"><span>#' + e.seq + ' · ' + e.stage + ' · ' + e.eventType + '</span><span>' + e.at + '</span></div><code>' + JSON.stringify(e.payload) + '</code></div>'
  ).join("");

  document.getElementById("detail-content").innerHTML =
    '<div class="detail-header">' +
      '<div>' +
        '<h2>' + (r.issue_key || r.work_item) + ' · ' + r.project + ' <span class="pill">' + r.status + '</span></h2>' +
        '<div style="color:var(--muted);font-size:12.5px;">Run <code>' + r.run_id + '</code> · Branch <code>' + (r.branch || "—") + '</code> · Started ' + r.started_at + '</div>' +
      '</div>' +
      '<div style="display:flex;gap:8px;flex-wrap:wrap;">' +
        '<span class="pill">lane: ' + r.lane + '</span>' +
        '<span class="pill">complexity: ' + r.complexity + '</span>' +
        '<span class="pill">driver: ' + r.driver + '</span>' +
        '<span class="pill">council: ' + (r.use_council ? "yes" : "no") + '</span>' +
        '<span class="pill">TLA+: ' + (r.require_tla ? "yes" : "no") + '</span>' +
      '</div>' +
    '</div>' +
    '<div class="kpis">' +
      '<div class="kpi"><label>Run reported cost</label><strong>' + fmtUsd(rep.accounting?rep.accounting.reportedUsd:r.known_cost_usd) + '</strong></div>' +
      '<div class="kpi"><label>Token Cost (In/Out)</label><strong style="color:var(--accent);">' + fmtUsd(rep.costBreakdown?.tokenCostUsd) + '</strong></div>' +
      '<div class="kpi"><label>Cache Read Cost</label><strong style="color:var(--amber);">' + fmtUsd(rep.costBreakdown?.cacheReadCostUsd) + '</strong></div>' +
      '<div class="kpi"><label>Cache Write Cost</label><strong style="color:var(--blue);">' + fmtUsd(rep.costBreakdown?.cacheWriteCostUsd) + '</strong></div>' +
      '<div class="kpi"><label>Active Agent Time</label><strong>' + fmtSec(r.active_agent_ms) + '</strong></div>' +
    '</div>' +
    costCard(rep)+
    renderCostSplitBar(
      "Reported run cost · Tokens vs. Cache Reads & Writes",
      rep.costBreakdown?.tokenCostUsd,
      rep.costBreakdown?.cacheReadCostUsd,
      rep.costBreakdown?.cacheWriteCostUsd,
      rep.costBreakdown?.cacheReadTokens,
      rep.costBreakdown?.cacheWriteTokens
    ) +
    '<div class="card" style="margin-bottom:18px;"><h2>How This Ticket Was Broken Up (' + (rep.agentCalls || []).length + ' Execution Slices)</h2><div class="slice-strip">' +
      (rep.agentCalls || []).map((c, i) => {
        const durMs = Math.max(0, Date.parse(c.finished_at) - Date.parse(c.started_at));
        const totalC = Number(c.cost_usd || 0);
        const crPct = totalC > 0 ? Math.round((Number(c.cache_read_cost_usd || 0) / totalC) * 100) : 0;
        return '<div class="slice-card">' +
          '<div class="slice-role"><span>#' + (i + 1) + ' <code>' + c.role + '</code></span><span class="pill">' + (c.verdict || c.stage) + '</span></div>' +
          '<div class="slice-meta">' + c.model + ' (' + c.effort + ') · ' + fmtSec(durMs) + '</div>' +
          '<div><strong>' + (c.cost_usd!=null?fmtUsd(c.cost_usd):c.estimateUsd!=null?fmtUsd(c.estimateUsd)+' est.':'—') + '</strong>' + (totalC > 0 ? ' · <span style="color:var(--amber);">' + crPct + '% cache read</span>' : c.cost_usd==null && c.estimateUsd==null ? " · unpriced" : "") + '</div>' +
        '</div>';
      }).join("") +
    '</div></div>' +
    '<div id="formal-detail" class="card formal"></div>' +
    '<div class="card" style="margin-bottom:20px;overflow-x:auto;"><h2>Per-Stage Breakdown</h2><table><thead><tr><th>Stage</th><th>Agent(s) &amp; Model</th><th>Agent / Wait</th><th>API equiv. · reported split</th><th>Verdict &amp; Findings</th></tr></thead><tbody>' + stageRows + '</tbody></table></div>' +
    '<div class="card" style="margin-bottom:20px;overflow-x:auto;"><h2>Workflow calls</h2><table><thead><tr><th>Stage</th><th>Role</th><th>Model (Effort)</th><th>Duration</th><th>Turns</th><th>API equiv.</th><th>Token $</th><th>Cache Read $</th><th>Cache Write $</th><th>In / Out</th><th>Cache R / W</th><th>Verdict</th><th>Findings</th></tr></thead><tbody>' + callRows + '</tbody></table></div>' +
    '<div class="card" style="margin-bottom:20px;"><h2>Owner Interventions</h2><div class="replay-list">' + ivRows + '</div></div>' +
    '<div class="card"><h2>Chronological Replay Timeline (' + (rep.events || []).length + ' events)</h2><div class="replay-list">' + evRows + '</div></div>';
  showFormal(document.getElementById('formal-detail'), rawFormal, true);
  const back = document.querySelector("#run-detail .back-btn");
  back.textContent = "← Back to " + currentLink().textContent;
  back.focus({preventScroll:true});
  window.scrollTo(0,0);
}

function closeDetail(fromHistory=false) {
  const detail = document.getElementById("run-detail");
  if (detail.hidden) return;
  if (!fromHistory && history.state?.recentRun) { history.back(); return; }
  displayPage(currentLink().dataset.view);
  if (returnToRun) {
    const {runId,offset,y,focus} = returnToRun;
    const row = activeTab==="runs" ? [...recent.querySelectorAll("tr[data-run]")].find(r=>r.dataset.run===runId) : null;
    const target = row?.querySelector("button") || focus;
    target?.focus({preventScroll:true});
    window.scrollTo(0,row && offset!=null ? window.scrollY+row.getBoundingClientRect().top-offset : y);
    returnToRun = undefined;
  }
}
document.addEventListener("keydown", e => { if (e.key === "Escape") closeDetail(); });

async function syncNow() {
  const button = document.getElementById("sync-button");
  const status = document.getElementById("sync-status");
  if (button.disabled) return;
  button.disabled = true;
  status.classList.remove("error");
  status.textContent = "Syncing…";
  try {
    const response = await fetch(factoryPath+"api/sync?force=true", {method:"POST",headers:{"X-Dashboard-Sync":"1"}});
    const result = await response.json();
    if (!response.ok || result.error) throw new Error(result.error || "Sync failed. Try again.");
    await Promise.all([load(), loadRollouts(), loadPortfolio(), refreshOperations()]);
    if(activeTab==="cost-efficiency") await loadEfficiency();
    if(activeTab==="static-analysis") await loadStatic();
    status.textContent = "Synced " + result.synced + (result.synced === 1 ? " run" : " runs") +
      (result.skippedDone ? " · " + result.skippedDone + " cached" : "");
  } catch (error) {
    status.classList.add("error");
    status.textContent = error.message || "Sync failed. Try again.";
  } finally {
    button.disabled = false;
  }
}

let activeTab = "runs";
let currentRollout = null, rolloutRequest=0;

const factoryPicker=document.getElementById("factory-select");
const factoryPath="${factory.path}";
if(factoryPicker){
  factoryPicker.onchange=()=>location.assign(factoryPicker.value+"#"+section());
  window.addEventListener("pageshow",()=>{factoryPicker.value=factoryPath;});
}
const pages=[...document.querySelectorAll("#sections a")];
const picker=document.getElementById("mobile-sections");
const currentLink=()=>document.getElementById("tab-"+activeTab);
const section=()=>pages.find(link=>link.hash===location.hash)?.hash.slice(1) || "runs";
function displayPage(id){
  for(const link of pages){
    document.getElementById(link.dataset.view).hidden=link.dataset.view!==id;
    if(link===currentLink())link.setAttribute("aria-current","page");
    else link.removeAttribute("aria-current");
  }
  document.getElementById("run-detail").hidden=id!=="run-detail";
  const title=id==="run-detail"?"Run replay":currentLink().textContent;
  document.getElementById("page-name").textContent=title;
  document.title=document.getElementById("factory-name").textContent+" · "+title+" · Factory";
  picker.value=activeTab;
}
function route(){
  ++detailRequest;
  activeTab=section();
  returnToRun=undefined;
  displayPage(currentLink().dataset.view);
  window.scrollTo(0,0);
  if(activeTab==="resources")loadResources();
  if(activeTab==="cost-efficiency")loadEfficiency();
  if(activeTab==="static-analysis")loadStatic();
  if(activeTab==="rollout")loadRollouts();
  if(activeTab==="portfolio")loadPortfolio();
  if(activeTab==="improvement")loadImprovement();
}
function navigate(hash){
  if(location.hash!==hash || history.state?.recentRun) history.pushState(null,"",hash);
  route();
  document.getElementById("page-name").focus({preventScroll:true});
}
for(const link of [...pages,...document.querySelectorAll(".notice")]){
  link.onclick=e=>{
    if(e.ctrlKey||e.metaKey||e.shiftKey||e.altKey)return;
    e.preventDefault();
    navigate(link.hash);
  };
}
picker.onchange=()=>navigate("#"+picker.value);
history.scrollRestoration="manual";
window.addEventListener("popstate",e=>{
  ++detailRequest;
  if(activeTab!==section())route();
  if(e.state?.recentRun)openDetail(e.state.recentRun,true);
  else closeDetail(true);
});
window.addEventListener("hashchange",()=>{if(activeTab!==section())route()});

let staticRequest=0;
async function loadStatic(){
  const request=++staticRequest, add=runNode;
  const host=document.getElementById("static-view");
  const fragment=document.createDocumentFragment();
  const duration=ms=>ms<1000?ms+" ms":(ms/1000).toFixed(2)+" s";
  const total=c=>c.rules.reduce((n,r)=>n+r.count,0);
  if(!host.childElementCount)host.textContent="Reading static checks…";
  try {
    const response=await fetch(factoryPath+"api/static-analysis",{cache:"no-store"});
    if(!response.ok)throw Error();
    const d=await response.json();
    if(request!==staticRequest)return;
    add(fragment,"h2","Static analysis");
    add(fragment,"p","Recent checks on changed code. Repeated checks of the same ticket, revision and stage count once.");
    const metrics=add(fragment,"div",null,"kpis");
    function metric(label,value,note){
      const card=add(metrics,"div",null,"kpi");
      add(card,"label",label);add(card,"strong",String(value));add(card,"small",note);
    }
    metric("Before council",d.reviewed,"Revisions checked");
    metric("Stopped before review",d.blocked,"Blocking findings");
    metric("Unavailable tools",d.unavailable,"Affected checks by revision and stage");
    metric("False positives",d.dispositions?d.dispositions.falsePositives+" / "+d.dispositions.reviewed:"—","Manually reviewed findings");
    function table(parent,labels,rows){
      const grid=add(add(parent,"div",null,"cost-table"),"table");
      const tr=add(add(grid,"thead"),"tr");labels.forEach(label=>add(tr,"th",label));
      const body=add(grid,"tbody");
      for(const row of rows){const line=add(body,"tr");row.forEach(cell=>add(line,"td",String(cell)));}
    }
    if(d.recent.length){
      const section=add(fragment,"section",null,"card cost-section");
      add(section,"h2","Recent checks");
      table(section,["Target","Ticket","Revision","Stage","Findings","Blocking","Unavailable","Tool time"],d.recent.map(r=>[
        r.project,r.ticket||"—",r.head.slice(0,8),r.phase,r.checks.reduce((n,c)=>n+total(c),0),
        r.checks.filter(c=>c.status==="blocked").reduce((n,c)=>n+c.blocked,0),
        r.checks.filter(c=>c.status==="unavailable").length,duration(r.checks.reduce((n,c)=>n+c.durationMs,0))
      ]));
    }else add(fragment,"p","No delivery checks recorded yet. Existing findings are listed separately below.");
    if(d.recurring.length){
      const section=add(fragment,"section",null,"card cost-section");
      add(section,"h2","Pre-review findings by rule");
      table(section,["Target","Tool","Rule","Tickets","Findings"],d.recurring.map(r=>[r.project,r.tool,r.rule,r.tickets,r.hits]));
    }
    add(fragment,"h2","Repository baselines");
    add(fragment,"p","Full snapshots include existing findings. Formatting counts files. Other tools count diagnostics. Existing findings do not fail delivery.");
    if(!d.baseline.length)add(fragment,"p","Run discovery and capture an initial baseline for this factory.","card");
    for(const run of d.baseline){
      const section=add(fragment,"section",null,"card cost-section");
      add(section,"h2",run.project);
      add(section,"small",run.head.slice(0,8)+" · "+new Date(run.ended).toISOString().slice(0,16).replace("T"," ")+" UTC");
      table(section,["Tool","Folder","Files","Default","Status","Findings","Tool time"],run.checks.map(c=>[
        c.tool,c.root,c.files,c.mode,c.status,c.status==="complete"?total(c):"—",duration(c.durationMs)]));
      const breakdown=run.checks.flatMap(c=>c.rules.map(r=>[c.tool,r.rule,r.mode,r.count]));
      if(breakdown.length){
        const details=add(section,"details");
        add(details,"summary","Findings and enforcement by rule");
        table(details,["Tool","Rule","Mode","Count"],breakdown);
      }
    }
    if(d.ignored)add(fragment,"small",d.ignored+" invalid records excluded.");
    host.replaceChildren(fragment);
  } catch { if(request===staticRequest)host.textContent="Static analysis data unavailable."; }
}
let costRequest=0;
async function loadCache(box,month,request){
  const add=runNode;
  add(box,"h2","Claude cache rebuilds");
  const info=add(box,"p","Checking linked sessions…");
  try{
    const response=await fetch(factoryPath+"api/cache?month="+encodeURIComponent(month),{cache:"no-store"});
    if(!response.ok)throw Error();
    const d=await response.json();
    if(request!==costRequest)return;
    if(d.status==="disabled"){info.textContent="Local transcript monitoring is off for this factory. Aggregate cache counts are still shown above.";return}
    if(d.status==="pending"){info.textContent="Waiting for the first Swamp sync. Refresh after it completes.";return}
    info.textContent=d.read+" of "+d.linked+" linked main sessions with timed usage · "+d.unavailable+" missing or incomplete files.";
    if(!d.read&&!d.events.length){add(box,"small","No comparable sessions yet. A missing estimate does not indicate zero cost.");return}
    function grid(parent,headers,rows){
      const table=add(add(parent,"div",null,"cost-table"),"table");
      const head=add(add(table,"thead"),"tr");
      for(const h of headers)add(head,"th",h);
      const body=add(table,"tbody");
      for(const values of rows){
        const row=add(body,"tr");
        values.forEach((value,i)=>{add(row,"td",String(value)).dataset.field=headers[i]});
      }
    }
    const money=x=>x!=null&&x>0&&x<0.01?"<$0.01":fmtUsd(x);
    grid(box,["Group","Sessions","5m writes","1h writes","Gaps ≥5m","Likely rebuilds","Priced","Rewrite cost","Extra vs read"],
      d.groups.map(g=>[g.name,g.sessions,fmtTokens(g.short),fmtTokens(g.hour),g.gaps,g.likely,g.priced+" / "+g.likely,money(g.writeUsd),money(g.extraUsd)]));
    add(box,"small","API-equivalent estimates only. A likely rebuild needs a same-model gap at least as long as the last observed cache lifetime and a rewrite covering at least half the previous prefix (minimum 1,024 tokens). Context changes can look similar. These estimates are excluded from totals.");
    const helpers=d.events.filter(e=>e.group!=="Main agents" && e.ttlMinutes===5);
    const eligible=helpers.filter(e=>e.gapMinutes<60);
    if(helpers.length)add(box,"p",eligible.length+" of "+helpers.length+" likely short-cache helper rebuilds followed gaps under an hour. Longer retention also raises write rates.");
    const retrospective=d.groups.reduce((n,g)=>n+g.baseline,0);
    if(retrospective)add(box,"small",retrospective+" estimates use the earliest available price snapshot retrospectively.");
    add(box,"p","First writes after approval · "+d.cold.approvals+"   /   On retries · "+d.cold.retries+"   /   "+fmtTokens(d.cold.writes)+" tokens. New sessions are excluded from expiry estimates.");
    if(d.events.length){
      const details=add(box,"details");
      add(details,"summary","Inspect "+d.events.length+" possible rebuilds by ticket");
      grid(details,["Ticket","Stage","Group","Previous tool","Gap","TTL","Rewritten","Extra vs read"],
        d.events.map(e=>[e.ticket,e.stage,e.group,e.tool,e.gapMinutes+" min",e.ttlMinutes+" min",fmtTokens(e.tokens),money(e.extraUsd)]));
    }
  }catch{info.textContent="Local cache timing unavailable. Other usage remains available."}
}
const costMonth=document.getElementById("cost-month");
costMonth.addEventListener("change",loadEfficiency);
function renderIos(parent,data) {
  if(!data||(!data.recent.length&&!data.ignored))return;
  const add=runNode;
  const sec=n=>n==null?"—":n>=60?Math.floor(n/60)+"m "+String(Math.floor(n%60)).padStart(2,"0")+"s":n.toFixed(1)+"s";
  const date=t=>new Date(t).toISOString().slice(5,16).replace("T"," ");
  const block=add(parent,"section",null,"card cost-section");
  block.id="ios-performance";
  add(block,"h2","iOS test performance");
  add(block,"p","Test time includes simulator setup and cleanup for native runs. Builds are shown separately. Local runs include uncommitted changes.");
  function grid(title,labels,rows) {
    const section=add(block,"div");
    add(section,"h3",title);
    const table=add(add(section,"div",null,"cost-table"),"table");
    const head=add(add(table,"thead"),"tr");
    labels.forEach(label=>add(head,"th",label));
    const body=add(table,"tbody");
    for(const row of rows) {
      const tr=add(body,"tr");
      for(const value of row)add(tr,"td",String(value));
    }
  }
  const trend=data.trend;
  if(trend.length){
    add(block,"h3","Passing full runs · latest first");
    const max=Math.max(...trend.map(r=>r.elapsed));
    for(const r of trend) {
      const line=add(block,"div",null,"ios-time");
      add(line,"span",date(r.ended)+" UTC · "+r.head+(r.working?" local":""));
      const bar=add(line,"progress");
      bar.max=max;bar.value=r.elapsed;bar.setAttribute("aria-label","Test duration in seconds");
      add(line,"b",sec(r.elapsed));
    }
    add(block,"p","Latest passing full run compared with the previous one. Suite totals sum individual test times, which can overlap.");
    for(const [title,rows] of [["Slowest suites",data.groups],["Slowest tests",data.slow]]) {
      grid(title,["Name","Previous","Latest","Change"],rows.map(r=>[
        r.name,sec(r.previous),sec(r.seconds),r.previous==null?"—":(r.seconds>r.previous?"+":"")+(r.seconds-r.previous).toFixed(1)+"s"
      ]));
    }
  }
  if(data.recent.length)grid("Recent runs",["UTC","Revision","Scope","Devices","Build","Test time","Passed","Failed","Skipped"],
    data.recent.map(r=>[date(r.ended),r.head.slice(0,8)+(r.working?" local":""),r.group+" #"+r.iteration,r.devices,
      r.iteration>1?"Reused":sec(r.build),sec(r.elapsed),r.counts.passed,r.counts.failed,r.counts.skipped]));
  if(data.ignored)add(block,"small",data.ignored+" invalid timing records excluded.");
}

async function loadEfficiency(){
  const request=++costRequest;
  const host=document.getElementById("cost-body");
  const add=runNode;
  const pct=n=>n==null?"—":(100*n).toFixed(1)+"%";
  const num=n=>n==null?"—":n.toLocaleString();
  const priced=r=>r.priced+" / "+r.calls;
  try {
    const res=await fetch(factoryPath+"api/efficiency"+(costMonth.value?"?month="+encodeURIComponent(costMonth.value):""),{cache:"no-store"});
    if(!res.ok) throw Error();
    const d=await res.json();
    if(request!==costRequest)return;
    document.getElementById("cost-project").textContent=d.project;
    costMonth.replaceChildren();
    for(const m of d.choices) {
      const o=add(costMonth,"option",new Date(m+"-01T00:00:00Z").toLocaleDateString("en-GB",{month:"long",year:"numeric",timeZone:"UTC"}));
      o.value=m;
    }
    costMonth.value=d.month;
    const t=d.total, fragment=document.createDocumentFragment();
    const cards=add(fragment,"div",null,"kpis");
    function metric(label,value,detail,ratio) {
      const box=add(cards,"div",null,"kpi");
      add(box,"label",label);
      add(box,"strong",value);
      add(box,"small",detail);
      if(ratio!=null) bar(box,ratio,label);
    }
    function bar(parent,n,label){
      const meter=add(parent,"progress");
      meter.max=1;meter.value=n;
      meter.setAttribute("aria-label",label);
    }
    metric("Reported model cost",fmtUsd(t.usd),priced(t)+" calls priced",t.calls?t.priced/t.calls:null);
    if(d.pricing)metric("API equivalent",fmtUsd(t.equivalentUsd),t.covered+" / "+t.calls+" covered · "+(t.calls-t.covered)+" unknown",t.calls?t.covered/t.calls:null);
    metric("Reported per merge",fmtUsd(d.perTicket),d.mergedTickets+" tickets · "+priced(d.delivery)+" calls priced");
    metric("Cache read share",pct(t.cacheShare),t.metered+" / "+t.calls+" complete counts",t.cacheShare);
    metric("Output tokens",fmtTokens(t.output),t.generated+" / "+t.calls+" calls with output");
    metric("Agent turns",num(t.turns),t.counted+" / "+t.calls+" calls with turns");
    if(d.pricing){
      const box=add(fragment,"section",null,"card cost-section");
      add(box,"h2","API-equivalent value");
      add(box,"p",t.estimated?fmtUsd(t.additionalUsd)+" estimated across "+t.estimated+" calls without reported prices. "+(t.calls-t.covered)+" calls remain unpriced.":"No additional estimates for this month.");
      if(t.qualified)add(box,"small",t.qualified+" estimates use assumptions. "+t.retrospective+" calls predate price tracking and use the first snapshot. Missing cache counts are excluded. Unknown context lengths use base rates.");
      add(box,"small",(d.pricing.stale?"Stale catalogue · ":"Last sync · ")+new Date(d.pricing.lastSync).toLocaleString()+" · "+d.pricing.models+" prices · "+d.pricing.pending+" pending review"+(d.pricing.sources.length?" · "+d.pricing.sources.join(", "):""));
      add(box,"small","API equivalent adds estimates only for unpriced calls. Billing and dispatch budgets use their original records. Only linked supervisor turns are included.");
    }else if(d.pricingError)add(fragment,"p","Price catalogue unreadable. Showing reported costs only.","card");
    const pair=add(fragment,"div",null,"cost-pair");
    const bill=add(pair,"div",null,"card");
    add(bill,"h2","API billing");
    const item=(p,name,value)=>{
      const line=add(p,"div",null,"fi-stat");
      add(line,"span",name);add(line,"b",value);
    };
    if(d.statement) {
      item(bill,"API usage billed",fmtUsd(d.statement.apiUsd));
      item(bill,"Monthly allocation",fmtUsd(d.statement.budgetUsd));
      item(bill,d.remaining<0?"Over allocation":"Remaining",fmtUsd(d.remaining==null?null:Math.abs(d.remaining)));
      item(bill,"Batch savings",fmtUsd(d.statement.batchSavingsUsd));
      add(bill,"small","Billing snapshot · "+new Date(d.statement.asOf).toLocaleString());
    } else {
      add(bill,"strong",d.invalid?"Invalid billing data":"No billing statement","cost-empty");
      add(bill,"p","API charges, batch savings and remaining credit are unknown. Model cost estimates can include work covered by a subscription.");
    }
    const route=add(pair,"div",null,"card");
    add(route,"h2","Funding by call");
    const labels={subscription:"Included in subscription",api:"API",overage:"Extra usage",unknown:"Unconfirmed"};
    for(const k of Object.keys(labels))item(route,labels[k],k!=="unknown"&&d.sources.unknown===t.calls?"—":num(d.sources[k]));
    add(route,"small","Run settings · "+d.modes.cli+" CLI · "+d.modes.apiKey+" API key · "+d.modes.unknown+" unknown. CLI alone cannot confirm billing.");

    if(!t.calls) add(fragment,"p","No agent calls recorded for this month.","card");
    else {
      function table(title,rows,detail){
        const block=add(fragment,"section",null,"card cost-section");
        add(block,"h2",title);
        const wrap=add(block,"div",null,"cost-table usage-grid");
        if(rows.length>10){wrap.style.maxHeight="420px";wrap.style.overflow="auto";}
        const grid=add(wrap,"table");
        const header=add(add(grid,"thead"),"tr");
        const fields=[
          ["Turns","turns","counted",num],
          ["Input","input","received",fmtTokens],
          ["Output","output","generated",fmtTokens],
          ["Cache reads","cacheRead","readCount",fmtTokens],
          ["Cache writes","cacheWrite","writeCount",fmtTokens],
          ["Read share","cacheShare","metered",pct],
          ["Reported","usd","priced",fmtUsd],
          ...(d.pricing?[["API equivalent","equivalentUsd","covered",fmtUsd]]:[]),
        ];
        for(const name of ["Group","Calls",...fields.map(f=>f[0])]) add(header,"th",name);
        const body=add(grid,"tbody");
        for(const r of rows){
          const tr=add(body,"tr");
          add(tr,"td",r.name);
          add(tr,"td",num(r.calls)).dataset.field="Calls";
          for (const [label,key,coverage,format] of fields){
            const count=r[coverage], value=r[key];
            const cell=add(tr,"td",value==null?"—":format(value));
            cell.dataset.field=label;
            cell.title=label+" · "+count+" of "+r.calls+" calls covered"+(value==null?"":" · "+num(value));
            if(r.calls && ((count>0 && count!==r.calls) || key==="usd" || key==="equivalentUsd"))
              add(cell,"small",count+" / "+r.calls,count>0 && count<r.calls?"partial":"");
            if(key==="cacheShare" && value!=null)bar(cell,value,r.name+" cache read share");
          }
        }
        add(block,"small",detail);
      }
      const summary=add(fragment,"section",null,"card cost-section");
      add(summary,"h2","Usage coverage");
      add(summary,"p",num(t.calls)+" calls · "+num(t.calls-t.priced)+" without a reported price · "+num(t.calls-t.counted)+" without turns · "+num(t.calls-t.metered)+" without complete cache data.");
      if(t.failedWithoutUsage)add(summary,"small",t.failedWithoutUsage+" calls exited with an error before reporting token counts.");
      if(d.unlinked.calls)add(summary,"small",d.unlinked.calls+" reviews without a linked workflow contributed "+fmtTokens(d.unlinked.input)+" input and "+fmtTokens(d.unlinked.output)+" output tokens. They are excluded from delivery averages.");
      if(t.reasoned)add(summary,"small",num(t.reasoning)+" reasoning tokens reported separately by "+t.reasoned+" calls. Output is shown as reported.");
      const limited=d.models.filter(r=>r.generated>0 && r.counted===0 && r.priced===0 && r.readCount===0);
      for(const r of limited)add(summary,"small",r.name+" reported tokens only. No turns, cache reads or prices were supplied.");
      add(summary,"small","Fractions show calls with data out of all calls in that row. A dash means unavailable. Model cost uses reported prices only. Subscription charges and API bills require separate billing records.");
      table("Provider and model",d.models,"A call using multiple models appears in each relevant row and counts once overall. Turns reported only for the whole call stay in the overall total. Read share uses calls with input, cache reads and cache writes.");
      table("Retries, repairs and follow-up",d.breakdown,"Repeat attempts are later runs of the same ticket. Repair and follow-up calls may overlap these runs. These rows cannot be added together.");
      table("Tickets this month",d.tickets,"All attempts in the selected month, including repairs. API equivalent adds estimates to reported costs. "+(d.supervision==="linked-only"?"Only supervision tied to one run is counted.":d.supervision==="partial"?"Some supervisor records could not be read.":"Supervisor tracking is off."));
      table("By agent role",d.roles,"All figures use available receipts. A dash indicates missing data. Per-ticket estimates cover calls this month for work items with a recorded merge, including earlier attempts in the month.");
    }
    const cacheBox=add(fragment,"section",null,"card cost-section");
    cacheBox.id="cache-rebuilds";
    const checks=d.verification;
    if(checks){
      const section=add(fragment,"section",null,"card cost-section");
      add(section,"h2","Verification time and defect yield");
      const time=ms=>ms<1000?ms+" ms":ms<60000?(ms/1000).toFixed(1)+"s":(ms/60000).toFixed(1)+" min";
      if(checks.invalidLedger)add(section,"p","Invalid defect annotations. Review factory/verified-defects.json.");
      function checksTable(parent,headings,rows) {
        const grid=add(add(parent,"div",null,"cost-table"),"table");
        const header=add(add(grid,"thead"),"tr");
        for(const heading of headings)add(header,"th",heading);
        const body=add(grid,"tbody");
        for(const row of rows){
          const line=add(body,"tr");
          for(const value of row)add(line,"td",String(value));
        }
      }
      if(!checks.groups.length)add(section,"p","No linked verification receipts for this month. Sync to import available checks.");
      else {
        const rows=checks.groups;
        const total=key=>rows.reduce((n,g)=>n+g[key],0);
        add(section,"p",num(total("checks"))+" checks · "+time(total("ms"))+" recorded · "+time(total("repeatMs"))+" in possible repeats · "+num(total("untriaged"))+" failures to classify");
        checksTable(section,["Category","Runs","Time","Failures","Infra","Unreviewed","Defects","Repeats","Repeat time"],
          rows.map(g=>[g.category,g.checks,time(g.ms),g.failed,g.infra,g.untriaged,
            !g.confirmed&&g.untriaged?"—":g.confirmed,g.repeats,time(g.repeatMs)]));
        add(section,"small","Times sum recorded checks. Possible repeats are successful checks with the same command, phase, commit and run. Explicit repeats, device matrices, formal checks and hygiene are excluded.");
        add(section,"small","Defects count distinct confirmed issues per category. Unreviewed failures and infrastructure errors are separate. Checks outside the workflow appear only in runner timings.");
        if(checks.failures.length){
          const details=add(section,"details");
          add(details,"summary","Failure evidence ("+checks.failures.length+")");
          add(details,"p","Map the receipt ID to an issue key or false in factory/verified-defects.json after investigation.");
          checksTable(details,["Ticket","Commit","Stage","Gate","Finding","Receipt ID"],
            checks.failures.map(f=>[f.ticket,f.head,f.phase,f.gate,f.result,f.id]));
        }
      }
    }
    renderIos(fragment,d.ios);
    host.replaceChildren(fragment);
    loadCache(cacheBox,d.month,request);
  } catch {
    if(request===costRequest) host.textContent="Cost and efficiency data unavailable. Reopen this tab to retry.";
  }
}

async function loadImprovement() {
  const view=document.getElementById("improvement-view");
  const add=(parent,tag,value,cls)=>{
    const el=document.createElement(tag);
    if(value!=null) el.textContent=value;
    if(cls) el.className=cls;
    parent.append(el);
    return el;
  };
  const money=n=>n==null?"Unmeasured":"$"+n.toFixed(n>0&&n<0.01?5:2);
  const when=t=>t?new Date(t).toLocaleString():"No analysis yet";
  try {
    const res=await fetch(factoryPath+"api/improvement",{cache:"no-store"});
    if(!res.ok) throw Error();
    const data=await res.json();
    view.replaceChildren();
    add(view,"h2","Factory Improvement");
    if(!data.projects?.length) {
      add(view,"p","No local report yet. The next factory-improve collection will appear here.");
      return;
    }
    const all=data.projects.flatMap(p=>p.rules);
    const avoided=all.filter(r=>r.avoidedUSD!=null);
    add(view,"p","Last report "+when(data.updated)+" · Advisory checks run outside delivery. Only an owner can approve a mandatory check.");
    const metrics=add(view,"div",null,"kpis");
    const metric=(label,value)=>{
      const box=add(metrics,"div",null,"kpi");
      add(box,"label",label); add(box,"strong",value);
    };
    metric("Advisory checks",all.filter(r=>r.stage==="Advisory").length);
    metric("Confirmed matches",all.reduce((n,r)=>n+r.confirmed,0));
    metric("False positives",all.reduce((n,r)=>n+r.false,0));
    metric("Avoided cost",money(avoided.length?avoided.reduce((n,r)=>n+r.avoidedUSD,0):null));
    metric("Monthly API estimate",money(data.spend)+" / "+money(data.monthlyUSD));
    if(data.reserved) add(view,"p",money(data.reserved)+" held for requests with unknown cost.");
    const strip=add(view,"div",null,"fi-strip");
    for(const p of data.projects) {
      const box=add(strip,"div",null,"card");
      add(box,"h2",p.name);
      add(box,"strong",p.tickets+" completed · "+p.rules.length+" checks");
      const stale=p.collected&&Date.now()-Date.parse(p.collected)>(p.settings.collectHours+1)*3600000;
      add(box,"p",p.error?"Collection failed · last available evidence":stale?"Collection overdue":p.provider,
        p.error||stale?"fi-warning":"");
      add(box,"p",p.pending+" / "+p.settings.tickets+" new tickets · "+p.settings.analysisDays+" day review interval");
      add(box,"p",p.collected?"Collected "+when(p.collected):"No collection yet");
      add(box,"p",p.analysed?"Analysed "+when(p.analysed):"No analysis yet");
    }
    for(const p of data.projects) {
      if(!p.runs) continue;
      const section=add(view,"section",null,"fi-project");
      add(section,"h3",p.name+" · "+p.settings.windowDays+" days");
      add(section,"p",p.runs+" finished runs · "+p.replays+" verified merge diffs · "+p.gateRecords+" gate records · "+p.reviewRecords+" review records");
      add(section,"p",money(p.cost)+" reported review cost · "+p.priced+" of "+p.reviews+" calls priced · "+Math.round(p.seconds/60)+" recorded gate minutes · "+(p.activeSeconds/3600).toFixed(1)+" active agent hours");
      if(p.rules.length) {
        const rules=add(section,"div",null,"fi-strip");
        for(const r of p.rules) {
          const card=add(rules,"article",null,"card");
          add(card,"span",r.stage,"pill");
          add(card,"strong",r.title);
          add(card,"p",r.scope+" · "+r.origin);
          add(card,"div",r.action);
          add(card,"p","Historical matches "+r.historyHits+" / "+r.historyKnown+" assessable tickets");
          add(card,"p","Shadow sample "+r.sample+" / "+r.target+" · "+r.hits+" matches");
          const meter=add(card,"progress"); meter.max=r.target; meter.value=r.sample;
          meter.setAttribute("aria-label",r.title+" shadow sample");
          add(card,"p",r.confirmed+" confirmed · "+r.false+" false positives · "+(r.avoidedUSD==null?"Avoided cost unmeasured":money(r.avoidedUSD)+" avoided"));
          add(card,"div",r.recommendation,"fi-next");
        }
      }
      const details=add(section,"details",null,"card");
      details.open=p.rules.length>0;
      add(details,"summary","Recurring patterns by distinct ticket");
      add(details,"p","Council topics are inferred from findings. A code match alone does not establish a defect.");
      const groups=add(details,"div",null,"fi-strip");
      for(const [key,label] of [["topics","Council topics"],["gates","Gate failures"],["operations","Operations"],["code","Changed code"]]) {
        const block=add(groups,"div"); add(block,"h2",label);
        const entries=Object.entries(p[key]).sort((a,b)=>b[1]-a[1]);
        if(!entries.length) add(block,"p","No observations");
        for(const [name,n] of entries) {
          const row=add(block,"div",null,"fi-stat");
          add(row,"span",name.replaceAll("-"," ")); add(row,"b",n);
        }
      }
      if(p.research?.length) {
        add(details,"h2","Council findings compared with code changes");
        add(details,"p","These possible checks need "+p.settings.minimum+" tickets with both a matching change and a related finding. Merged code may already include fixes.");
        for(const idea of p.research) {
          add(details,"div",idea.title+" · "+idea.matches+" code matches · "+idea.support+" with a related finding");
        }
      }
    }
    add(view,"h3","Across factories");
    if(!data.shared.length) add(view,"p","No pattern meets the shared threshold across two or more factories.");
    for(const s of data.shared) add(view,"p",s.pattern.replaceAll("-"," ")+" · "+Object.entries(s.support).map(([name,n])=>name+" "+n).join(" · "));
  } catch {
    view.textContent="Improvement report unavailable. Delivery and telemetry are unaffected.";
  }
}

async function loadPortfolio() {
  const data = await fetch(factoryPath+"api/portfolio").then(r => r.json());
  const list = data.projects || [];
  const table=document.getElementById("kit-status");
  table.replaceChildren();
  document.getElementById("kit-baseline").textContent=data.reference
    ? "Reference version "+data.reference : "Reference checkout unavailable. Local file checks still run.";
  const cell=(row,value)=>{const el=row.insertCell();el.textContent=value;return el;};
  for(const p of list){
    const k=p.kit;
    const row=table.insertRow();
    const factoryCell=cell(row,p.name);
    const f=Array.from(factoryPicker?.options||[]).find(o=>o.value==="/factory/"+p.name+"/");
    if(f){
      const link=document.createElement("a");
      link.href=f.value+"#rollout";
      link.textContent=f.textContent+" · Rollout";
      factoryCell.replaceChildren(link);
    }
    cell(row,k.version||"—");
    const status=cell(row,k.status+(k.count?" · "+(k.drift.length?k.drift.length+" changed":k.count+" files"):""));
    status.style.color=k.status==="Current"?"var(--accent)":"var(--amber)";
    if(k.drift.length){
      const details=document.createElement("details");
      const label=document.createElement("summary"); label.textContent="View files"; details.append(label);
      for(const path of k.drift){const line=document.createElement("div");line.textContent=path;details.append(line);}
      status.append(details);
    }
    cell(row,k.policy);
    cell(row,k.syncedAt?new Date(k.syncedAt).toLocaleString():"—");
  }
  document.getElementById("portfolio-body").innerHTML = htmlData(list).map(p =>
    '<tr>' +
      '<td><strong>' + p.name + '</strong></td>' +
      '<td>' + p.runCount + '</td>' +
      '<td><strong>' + fmtUsd(p.totalKnownCostUsd) + '</strong></td>' +
      '<td>' + fmtUsd(p.medianCostUsd) + '</td>' +
      '<td style="color:var(--accent);font-weight:700;">' + p.autonomousRatePct + '%</td>' +
      '<td style="color:' + (p.waitingDecisions > 0 ? 'var(--amber)' : 'var(--muted)') + ';font-weight:600;">' + p.waitingDecisions + '</td>' +
      '<td style="color:' + (p.failedRuns > 0 ? '#fb7185' : 'var(--muted)') + ';">' + p.failedRuns + '</td>' +
    '</tr>'
  ).join("");
}

async function loadRollouts() {
  const archived=document.getElementById("rollout-archived").checked;
  const request=++rolloutRequest;
  const list = await fetch(factoryPath+"api/rollouts"+(archived?"?archived=1":"")).then(r => r.json());
  if(request!==rolloutRequest)return;
  const sel = document.getElementById("rollout-select");
  if (!list.length) {
    currentRollout=null;
    window._rolloutDetail=null;
    document.getElementById("rollout-locks").textContent="";
    sel.replaceChildren(new Option(archived?"No archived plans":"No current plans",""));
    document.getElementById("rollout-kpis").innerHTML = "";
    document.getElementById("rollout-decisions").innerHTML = "";
    document.getElementById("rollout-board").innerHTML = archived ? '<div class="card"><h2>No archived plans</h2><p>Clear Archived plans to return to current rollouts.</p></div>' :
      '<div class="card"><h2>No Rollout Loaded</h2><p style="color:var(--muted);font-size:13px;">Initialize a <code>rollout.yaml</code> manifest into this SQLite DB to see waves, Blackboard locks, and release gates here:</p><pre style="margin-top:10px;background:var(--bg);padding:10px;border-radius:8px;font-size:12px;">deno task orchestrate init --manifest rollout.yaml --db &lt;dbPath&gt;</pre></div>';
    return;
  }
  const chosen = currentRollout && list.some(r => r.name === currentRollout) ? currentRollout : list[0].name;
  currentRollout = chosen;
  sel.replaceChildren(...list.map(r=>new Option(r.name+" ("+r.doneNodes+"/"+r.totalNodes+")",r.name,false,r.name===chosen)));
  await loadRolloutDetail(chosen);
}

async function loadRolloutDetail(name) {
  if (!name) return;
  currentRollout = name;
  const request=++rolloutRequest;
  const original = await fetch(factoryPath+"api/rollouts/" + encodeURIComponent(name)).then(r => r.json());
  if(request!==rolloutRequest)return;
  if(Boolean(original.archivedAt)!==document.getElementById("rollout-archived").checked)return loadRollouts();
  const d=htmlData(original);
  const lockEntries = Object.entries(d.heldLocks || {});
  document.getElementById("rollout-locks").innerHTML = d.archivedAt
    ? "Archived " + new Date(d.archivedAt).toLocaleDateString() + " · Ticket states are historical"
    : lockEntries.length
    ? "Held locks: " + lockEntries.map(([l, h]) => '<span class="lock-chip">🔒 ' + l + ' (' + h + ')</span>').join(" ")
    : "No domain locks currently held";

  const doneCount = (d.nodes || []).filter(n => n.status === "merged" || n.status === "gate-passed").length;
  document.getElementById("rollout-kpis").innerHTML = [
    ["Progress", doneCount + " / " + (d.nodes || []).length],
    ["Active Leads" + tip("Currently running or awaiting-design ticket leads vs. maxActiveLeads cap in rollout.yaml."), d.activeLeads + " / " + d.maxActiveLeads],
    ["Budget ledger" + tip("Recorded cost against the dispatch budget. Estimates never consume this budget."), fmtUsd(d.totalSpentUsd) + " / " + fmtUsd(d.maxBatchUsd)],
    ["API equivalent" + tip(d.accounting?costLine(d.accounting):"All attempts"),fmtUsd(d.accounting?.equivalentUsd)],
    ["Held Locks" + tip("Blackboard domain locks currently held by active/unmerged tickets (e.g. migrations) to prevent parallel merge collisions."), lockEntries.length],
    ["State", d.archivedAt ? "ARCHIVED" : d.paused ? "PAUSED" : "ACTIVE"]
  ].map(([l, v]) => '<div class="kpi"><label>' + l + '</label><strong>' + v + '</strong></div>').join("");

  const pendingGates = d.archivedAt ? [] : (d.nodes || []).filter(n => n.status === "gate-waiting" || n.status === "awaiting-design");
  document.getElementById("rollout-decisions").innerHTML = (d.accounting?'<p style="font-size:13px;color:var(--muted)">All ticket attempts · '+costLine(d.accounting)+' · '+d.accounting.supervisorTurns+' linked supervisor turns included. Card amounts show API equivalent.</p>':'')+(pendingGates.length ? (
    '<div class="decision-box"><h3>Awaiting approval (' + pendingGates.length + ')</h3>' +
    pendingGates.map(n =>
      '<div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:6px 0;border-top:1px solid rgba(251,191,36,0.2);">' +
        '<div><strong>' + n.id + ' · ' + n.title + '</strong> <span class="st-badge st-' + n.status + '">' + n.status + '</span>' +
        (n.checklist && n.checklist.length ? '<div style="font-size:11.5px;color:var(--muted);margin-top:3px;">• ' + n.checklist.join(" · ") + '</div>' : '') + '</div>' +
      '</div>'
    ).join("") + '</div>'
  ) : "");
  window._rolloutDetail = d;
  document.getElementById("rollout-board").innerHTML = '<div class="waves-board">' +
    (d.waves || []).map(w =>
      '<div class="wave-col"><h3><span>Wave ' + w.wave + '</span><span>' + w.nodes.length + '</span></h3>' +
      w.nodes.map(n =>
        '<div class="node-card ' + (n.type === "gate" ? "gate " : "") + 'st-' + n.status + '" data-node-id="' + n.id + '"' +
          (n.workflowRunId ? ' data-run="'+n.workflowRunId+'"' : '') + '>' +
          '<div class="dag-rel-tag rel-up">⬆ Depends on</div>' +
          '<div class="dag-rel-tag rel-down">⬇ Waiting on this</div>' +
          '<div class="dag-rel-tag rel-lock">🔒 Shared lock</div>' +
          '<div class="node-head"><span class="node-id">' + (n.type === "gate" ? "⚑ " : "") + n.id + (n.ticketRef ? ' <span style="color:var(--muted);font-weight:500;font-size:11px;">(' + n.ticketRef + ')</span>' : '') + '</span><span class="st-badge st-' + n.status + '">' + n.status + '</span></div>' +
          '<div class="node-title">' + n.title + '</div>' +
          '<div class="node-meta">' +
            (n.target ? '<span class="pill">' + n.target + '</span>' : '') +
            (n.complexity ? '<span class="pill">' + n.complexity + '</span>' : '') +
            (n.requireTla ? '<span class="pill" style="color:var(--blue);">TLA+</span>' : '') +
            (n.accounting ? '<span class="pill" title="'+costLine(n.accounting)+'">'+fmtUsd(n.accounting.equivalentUsd)+' · '+n.accounting.covered+'/'+n.accounting.calls+' priced</span>' : n.costUsd ? '<span class="pill" style="color:var(--accent);">' + fmtUsd(n.costUsd) + '</span>' : '') +
            (n.locks || []).map(l => '<span class="lock-chip">🔒 ' + l + '</span>').join("") +
          '</div>' +
          (n.dependsOn && n.dependsOn.length ? '<div style="font-size:11px;color:var(--muted);">After: ' + n.dependsOn.join(", ") + (n.stackOn ? ' (stack: ' + n.stackOn + ')' : '') + '</div>' : '') +
          (n.prUrl ? '<div style="margin-top:5px;"><a href="' + n.prUrl + '" target="_blank" rel="noopener noreferrer" style="color:var(--blue);font-size:11.5px;">View PR ↗</a></div>' : '') +
        '</div>'
      ).join("") +
      '</div>'
    ).join("") + '</div>';
  for(const card of document.querySelectorAll("#rollout-board .node-card")){
    card.addEventListener("mouseenter",()=>highlightDagNode(htmlText(card.dataset.nodeId)));
    card.addEventListener("mouseleave",clearDagHighlight);
    if(card.dataset.run)card.addEventListener("click",e=>openDetailFromDag(e,card.dataset.run));
  }
}

function openDetailFromDag(ev, runId) {
  if (ev.target && ev.target.closest && ev.target.closest("button,a")) return;
  openDetail(runId);
}

function highlightDagNode(nodeId) {
  const d = window._rolloutDetail;
  if (!d || !d.nodes) return;
  const byId = new Map(d.nodes.map(n => [n.id, n]));
  const focus = byId.get(nodeId);
  if (!focus) return;

  // Transitive upstream (what this node depends on)
  const upstream = new Set();
  const upQueue = [...(focus.dependsOn || []), ...(focus.stackOn ? [focus.stackOn] : [])];
  while (upQueue.length) {
    const cur = upQueue.shift();
    if (!cur || upstream.has(cur)) continue;
    upstream.add(cur);
    const parent = byId.get(cur);
    if (parent) {
      for (const dep of (parent.dependsOn || [])) upQueue.push(dep);
      if (parent.stackOn) upQueue.push(parent.stackOn);
    }
  }

  // Transitive downstream (what is waiting on this node)
  const downstream = new Set();
  const downQueue = [nodeId];
  while (downQueue.length) {
    const cur = downQueue.shift();
    for (const cand of d.nodes) {
      if (cand.id === nodeId || downstream.has(cand.id)) continue;
      if ((cand.dependsOn || []).includes(cur) || cand.stackOn === cur) {
        downstream.add(cand.id);
        downQueue.push(cand.id);
      }
    }
  }

  // Shared Blackboard lock contenders
  const focusLocks = new Set(focus.locks || []);
  const lockPeers = new Set();
  if (focusLocks.size > 0) {
    for (const cand of d.nodes) {
      if (cand.id === nodeId || upstream.has(cand.id) || downstream.has(cand.id)) continue;
      if ((cand.locks || []).some(l => focusLocks.has(l))) lockPeers.add(cand.id);
    }
  }

  document.querySelectorAll("#rollout-board .node-card").forEach(el => {
    const id = htmlText(el.getAttribute("data-node-id"));
    el.classList.remove("dag-dim", "dag-focus", "dag-upstream", "dag-downstream", "dag-lockpeer");
    if (id === nodeId) el.classList.add("dag-focus");
    else if (upstream.has(id)) el.classList.add("dag-upstream");
    else if (downstream.has(id)) el.classList.add("dag-downstream");
    else if (lockPeers.has(id)) el.classList.add("dag-lockpeer");
    else el.classList.add("dag-dim");
  });

  const directUp = (focus.dependsOn || []).join(", ") || "none (Wave 0 root)";
  const directDown = d.nodes.filter(n => (n.dependsOn || []).includes(nodeId) || n.stackOn === nodeId).map(n => n.id).join(", ") || "none";
  const peerList = [...lockPeers].join(", ") || "none";
  document.getElementById("rollout-hover-ribbon").innerHTML =
    '<strong style="color:#22d3ee;">' + focus.id + (focus.ticketRef ? ' (' + focus.ticketRef + ')' : '') + ' · ' + focus.title + '</strong>' +
    '<span><strong style="color:#60a5fa;">⬆ Depends on:</strong> ' + directUp + ' (' + upstream.size + ' total)</span>' +
    '<span><strong style="color:#6ee7b7;">⬇ Unblocks:</strong> ' + directDown + ' (' + downstream.size + ' total)</span>' +
    '<span><strong style="color:#fbbf24;">🔒 Lock peers:</strong> ' + peerList + '</span>';
}

function clearDagHighlight() {
  document.querySelectorAll("#rollout-board .node-card").forEach(el => {
    el.classList.remove("dag-dim", "dag-focus", "dag-upstream", "dag-downstream", "dag-lockpeer");
  });
  document.getElementById("rollout-hover-ribbon").innerHTML =
    'Hover any ticket or gate below to highlight its <span style="color:#60a5fa;font-weight:600;">⬆ upstream dependencies</span>, <span style="color:#6ee7b7;font-weight:600;">⬇ downstream tickets waiting on it</span>, and <span style="color:#fbbf24;font-weight:600;">🔒 shared domain locks</span>. Click a ran ticket to inspect its breakdown.';
}

const queueDemo=document.getElementById('queue-demo');
function previewQueue(){
  document.getElementById('queue-result').textContent={
    observe:'TASK-102 starts now. A monitor would record an overlap and a possible 12-minute wait under a one-slot policy.',
    one:'TASK-102 waits about 12 minutes for TASK-101. This avoids overlap between the two heavy checks and can delay delivery.',
    two:'TASK-102 starts now. Both slots are in use. A third participating heavy check would wait until either finishes.'
  }[queueDemo.value];
}
queueDemo.addEventListener('change',previewQueue);
previewQueue();
async function refreshOperations() {
  const byId=id=>document.getElementById(id);
  const clock=byId('watch-clock');
  const duration=ms=>ms==null?'—':ms<60000?Math.ceil(ms/1000)+'s':Math.floor(ms/60000)+'m '+Math.floor(ms%60000/1000)+'s';
  const stamp=ms=>new Date(ms).toLocaleTimeString('en-GB');
  const add=(parent,tag,text)=>{
    const el=document.createElement(tag);
    if(text!=null)el.textContent=text;
    parent.append(el);
    return el;
  };
  function table(id,head,rows,empty){
    const host=byId(id);
    host.replaceChildren();
    if(!rows.length){ add(host,'p',empty); return; }
    const t=add(host,'table');
    const h=add(add(t,'thead'),'tr');
    head.forEach(v=>add(h,'th',v));
    const body=add(t,'tbody');
    for(const row of rows){
      const tr=add(body,'tr');
      row.forEach(v=>add(tr,'td',v));
    }
  }
  try{
    const res=await fetch(factoryPath+'api/operations',{cache:'no-store'});
    if(!res.ok)throw Error();
    const o=await res.json();
    const modes=o.modes || [];
    const full=modes.find(m=>m.route==='full-delivery');
    const ratio=(n,d)=>d ? Math.round(100*n/d)+'% ('+n+'/'+d+')' : '—';
    byId('mode-autonomy').textContent=full?.finished
      ? 'Full Delivery reaching PR-ready without recorded owner intervention · '+ratio(full.autonomous,full.finished)+' of finished runs'
      : 'No completed Full Delivery runs yet.';
    table('mode-comparison',['Mode','Runs','Design receipts','Factory choices','Escalated','Revised or rejected','Design wait','Reported cost','Review revisions','TLC bugs'],
      modes.map(m=>[m.route,m.runs,m.recorded,m.automatic??'—',m.escalated??'—',m.overturned??'—',
        m.wait==null?'—':Math.round(m.wait/60000)+' min',m.priced?'$'+m.cost.toFixed(2)+' · '+m.priced+'/'+m.calls:'—',
        ratio(m.revised,m.reviewed),ratio(m.bugRuns,m.modelRuns)]),'No delivery runs recorded.');
    const current=o.live.filter(h=>h.state!=='completed');
    const alerts=current.filter(h=>h.state!=='active');
    const warning=byId('helper-warning');
    warning.hidden=!o.watching || !alerts.length;
    warning.textContent=alerts.length+" helper"+(alerts.length===1?" needs":"s need")+" attention. View operations →";
    const host=byId('watch-alerts');
    host.replaceChildren();
    clock.textContent=!o.watching?'Helper monitoring off':(o.partial?'Partial coverage':'Watchdog')+' · '+stamp(o.checked);
    if(o.watching){
      const info=o.stages?'Open helpers '+current.length+' · active stages '+o.stages:'No active helper stages';
      add(host,'small',info+(o.uncovered?' · '+o.uncovered+' with no helper signal':'')+' · checked every 30s');
      for(const h of alerts){
        add(host,'p',h.ticket+' · '+h.stage+' · '+h.id.slice(-6)+' '+h.state+' · last event '+stamp(h.last)+' · Inspect the helper before continuing.');
      }
    }
    const stats=byId('ops-metrics');
    stats.replaceChildren();
    const hasWatch=o.watching&&!o.partial||o.incidents.length;
    const metrics=[
      [hasWatch?duration(o.silenceMs):'—','recorded silence'],
      [hasWatch?o.affected:'—','runs affected'],
      [hasWatch?o.failures:'—','explicit failures'],
      [o.budgets.length?o.budgets.filter(r=>r.exhausted).length+'/'+o.budgets.length:'—','budgets exhausted'],
      [o.budgets.length?o.budgets.reduce((n,r)=>n+r.timeouts,0):'—','formal timeouts']
    ];
    for(const [v,label] of metrics){
      const s=add(stats,'span');add(s,'b',v);s.append(label);
    }
    const r=o.recent;
    const elapsed=ms=>ms>=3600000?Math.floor(ms/3600000)+'h '+Math.floor(ms/60000)%60+'m':duration(ms);
    byId('ops-recent').textContent=r.runs?'Last '+r.runs+' completed runs · '+elapsed(r.agentMs)+' agent time · '+elapsed(r.ownerMs)+' owner wait · '+r.interventions+' interventions':'No completed runs recorded.';
    const fu=o.followUp;
    const shares=byId('follow-up');
    shares.replaceChildren();
    const pct=v=>v==null?'—':v+'%';
    const usd=v=>'$'+v.toFixed(2);
    for(const [value,label] of [
      [pct(fu.callsPct),'follow-up calls · '+fu.post+' of '+fu.calls],
      [fu.postUnpriced && fu.postUnpriced===fu.post?'—':pct(fu.costPct),'reported follow-up cost · '+(fu.postUnpriced && fu.postUnpriced===fu.post?'unpriced':usd(fu.postCost))+' of '+(fu.calls===fu.unpriced?'unpriced':usd(fu.cost))],
      [fu.runs?fu.affected+'/'+fu.runs:'—','runs with follow-up']
    ]) {
      const cell=add(shares,'span');add(cell,'b',value);cell.append(label);
    }
    byId('follow-up-coverage').textContent=fu.runs?'After the workflow ended · latest '+fu.runs+
      ' finished runs with a delivery outcome · work measured by agent calls · reported model costs only · '+
      fu.unpriced+' calls without prices ('+fu.postUnpriced+' in follow-up).':'No finished deliveries with an outcome yet.';
    const study=o.study;
    const panel=byId('adoption-study');
    panel.className=shares.className;
    panel.replaceChildren();
    for(const [value,label] of [
      [study.runs+'/10','finished runs'],
      [study.verified,'distinct verified PRs'],
      [study.knownCostPerPR==null?'—':usd(study.knownCostPerPR),'model cost per verified PR'],
      [pct(study.callsPct),'follow-up calls'],
      [study.postUnpriced && study.postUnpriced===study.post?'—':pct(study.costPct),'follow-up share of reported cost']
    ]){const cell=add(panel,'span');add(cell,'b',String(value));cell.append(label);}
    byId('study-coverage').textContent=study.runs?
      'First ten finished runs tagged verified-pr-v2 · '+study.calls+' calls · '+(study.calls===study.unpriced?'unpriced':usd(study.cost)+' reported cost')+' · '+study.unpriced+' unpriced calls · includes failures and cancellations before an outcome · '+study.rows.map(row=>row.ticket).join(', '):
      'Waiting for the first completed delivery on verified-pr-v2. Earlier workflows are excluded.';
    const delivery=o.deliveries||[];
    const measured=delivery.filter(d=>d.passed!=null);
    const ready=delivery.filter(d=>d.state==='pr-ready').length;
    byId('delivery-history').querySelector('summary').textContent='Verification and delivery outcomes'+(measured.length?' · '+measured.filter(d=>d.passed).length+'/'+measured.length+' runs passed checks · '+ready+' PR-ready · '+delivery.filter(d=>d.merged).length+' merged':'');
    table('delivery-list',['Work item','Checks','TLC findings','Factory outcome','PR head at merge','Follow-up calls · model cost','Diagnostics and risk'],
      delivery.map(d=>[d.ticket,d.passed==null?'—':(d.passed?'Passed ':'Failed ')+d.sha.slice(0,7),d.findings|| (d.formal?'0 recorded':'—'),d.state||'Unknown',d.merged?'#'+d.merged.pr+' · '+(d.merged.head?d.merged.head.slice(0,7)+(d.sha?(d.sha===d.merged.head?' · matches':' · changed'):''):'unknown'):'—',
        ((r)=>r?r.post+'/'+r.calls+' · '+(r.post>0&&r.postUnpriced===r.post?'unpriced':usd(r.postCost)+(r.postUnpriced?' + unknown':'')):'—')(fu.rows.find(r=>r.id===d.id)),[d.failed,d.risks].filter(Boolean).join(' · ')||'—']),
      'No completed verification receipts or delivery outcomes recorded.');
    const helpers=[...current,...o.incidents.filter(h=>!current.some(x=>x.id===h.id))];
    table('helper-list',['Work item','Stage','Helper','Latest state','Quiet intervals · local time'],
      helpers.map(h=>[h.ticket,h.stage,h.id.slice(-6),h.state,h.gaps.map(([a,b])=>new Date(a).toLocaleDateString('en-GB')+' '+stamp(a)+' – '+stamp(b)+' ('+duration(b-a)+')').join(', ')||'—']),
      'No open helpers or recorded incidents.');
    table('budget-list',['Work item','Run','Used / limit','Attempts','Timeouts','Budget'],
      o.budgets.map(b=>[b.ticket,b.run.slice(0,8),duration(b.usedMs)+' / '+duration(b.limitMs),b.attempts,b.timeouts,b.exhausted?'Exhausted':'Within limit']),
      'No budget receipts yet. Older runs have no measured allowance.');
  }catch{clock.textContent='Watchdog data unavailable · previous figures may be stale';}
}
async function loadResources(){
  const byId=id=>document.getElementById(id), add=runNode;
  const clock=byId('resource-time');
  const size=n=>n==null?'—':n===0?'0 B':n<1e6?'<1 MB':n<1e9?(n/1e6).toFixed(1)+' MB':(n/1e9).toFixed(1)+' GB';
  const stamp=n=>n?new Date(n).toLocaleString():'No report';
  try{
    const res=await fetch(factoryPath+'api/resources',{cache:'no-store'});
    if(!res.ok)throw Error();
    const {checked,disk,sim,tlc,controllers}=await res.json();
    updateSpace(disk);
    const summary=byId('resource-summary'), inventory=byId('resource-inventory');
    summary.replaceChildren();inventory.replaceChildren();
    clock.textContent='Last checked · '+stamp(checked);
    function metric(value,label,detail,warn){
      const tile=add(summary,'div');
      add(tile,'small',label);
      add(tile,'strong',value,warn?'attention':'');
      add(tile,'small',detail);
      return tile;
    }
    const low=disk&&disk.total>0&&disk.free/disk.total<.1;
    const vol=metric(size(disk?.free),'Disk space available',disk?'of '+size(disk.total)+' on the temp volume':'Disk reading unavailable',low);
    if(disk&&disk.total){const bar=add(vol,'progress');bar.max=disk.total;bar.value=disk.total-disk.free;bar.setAttribute('aria-label','Disk space used')}
    metric((tlc.partial?'≥ ':'')+size(tlc.bytes),'TLC temporary files',tlc.count+(tlc.count===1?' folder · ':' folders · ')+tlc.old+' unchanged for 24h',tlc.old);
    metric(sim?(sim.unknown?'≥ ':'')+size(sim.bytes):'—','Factory-named simulators',sim?sim.devices.length+' of '+sim.total+' devices · '+sim.booted+' booted':'Inventory unavailable');
    const open=controllers.reduce((n,p)=>n+p.receipts,0),old=controllers.reduce((n,p)=>n+p.old,0);
    metric(open,'Simulator records still open',old+' older than 24h · '+controllers.length+(controllers.length===1?' factory':' factories'),old);
    const notes=[];
    if(low)notes.push('Less than 10% free on the temp volume.');
    if(tlc.old||old)notes.push('Review the items older than 24 hours. They may still belong to active work.');
    if(tlc.partial||sim?.unknown||controllers.some(p=>p.partial)) notes.push('Partial inventory. Sizes and counts are lower bounds.');
    if(!disk||!sim)notes.push('Some machine readings are unavailable.');
    const alert=byId('resource-alert');
    alert.classList.toggle('attention',notes.length>0);
    alert.textContent=notes.join(' ')||'No TLC folders or open simulator records older than 24 hours found.';
    function table(label,cols,rows){
      add(inventory,'h3',label);
      const table=add(add(inventory,'div',null,'scroll'),'table');
      const h=add(add(table,'thead'),'tr');
      cols.forEach(c=>add(h,'th',c));
      const body=add(table,'tbody');
      for(const values of rows){const tr=add(body,'tr');for(const value of values)add(tr,'td',value)}
    }
    const folders=tlc.folders ?? [];
    if(folders.length){
      table('TLC folders in the temporary directory',['Folder','Last change','Disk usage','Activity'],
        folders.map(f=>[f.name,stamp(f.modified),(f.modified?'':'≥ ')+size(f.bytes),!f.modified?'Incomplete':f.old?'Unchanged for 24h+':'Recent']));
    }
    table('Last reported cleanup',['Factory','TLC scratch removed','Simulator removed','Open records','Over 24h'],
      controllers.map(p=>[p.name,stamp(p.tlc),stamp(p.simulator),p.partial?'Incomplete':p.receipts,p.partial?'Incomplete':p.old]));
    const records=controllers.flatMap(p=>(p.records||[]).map(r=>({...r,project:p.name})));
    if(sim?.devices.length)table('Device data, largest first',['Simulator','State','Disk usage','Record by name'],
      sim.devices.map(d=>[d.name,d.state,size(d.bytes),records.filter(r=>r.device===d.name)
        .map(r=>r.project+' · '+(r.old?'over 24h':stamp(r.modified))).join(', ')||'No match']));
    else add(inventory,'p',sim?'No factory-named simulators found.':'Simulator inventory unavailable.');
    const missing=records.filter(r=>r.old&&!sim?.devices.some(d=>d.name===r.device));
    if(missing.length)table('Older records without a visible device',['Factory','Expected device name','Last updated'],
      missing.map(r=>[r.project,r.device,stamp(r.modified)]));
    add(inventory,'small','Names help identify devices. Only a matching creation record establishes ownership. Shutdown devices still occupy disk. The dashboard never deletes data.');
  }catch{clock.textContent='Resource reading unavailable · previous values may be stale'}
}
function refreshMachine(){
  if(document.hidden)return;
  if(activeTab==="resources")loadResources();
  else fetch(factoryPath+"api/disk",{cache:"no-store"}).then(r=>r.ok ? r.json() : null).then(updateSpace).catch(()=>updateSpace(null));
}
function updateSpace(disk){
  const warning=document.getElementById("space-warning");
  warning.hidden=!(disk?.total>0 && disk.free/disk.total<.1);
}
setInterval(refreshMachine,300000);
document.addEventListener("visibilitychange",refreshMachine);
refreshOperations();
setInterval(refreshOperations,15000);

// Browsing reads the current snapshot. Only the Sync button requests a write.
route();
if(activeTab!=="resources")refreshMachine();
load().catch(()=>document.getElementById("load-error").textContent="Run summary unavailable. Reload to retry.");
</script>
</body>
</html>`;

  const option = (flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
  const catalogueFile = option("--pricing-catalogue") ??
    join(dirname(dbPath), "llm-pricing", "catalogue.json");
  const accounting = readCosts(repoDir, catalogueFile);
  async function costProjection() {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("BEGIN");
      return await accounting.projection(db);
    } finally {
      db.close();
    }
  }
  const root = option("--watch-root"), projects = option("--claude-projects");
  if (Boolean(root) !== Boolean(projects)) {
    throw Error("Specify both --watch-root and --claude-projects");
  }
  const scan = watchdog();
  function tick() {
    const db = openTelemetryDb(dbPath);
    try {
      return scan(db, root && projects ? { root, projects, repo: repoDir } : undefined);
    } finally {
      db.close();
    }
  }
  let latest = tick();
  if (args.includes("--auto-sync")) {
    const update = () =>
      syncOnce(false, true).catch(() => console.warn("Automatic evidence sync incomplete"));
    update();
    setInterval(update, 120000);
  }
  if (root) {
    setInterval(() => {
      try {
        latest = tick();
      } catch {
        latest = { ...latest, partial: true, live: [] };
        console.warn("Helper monitor unavailable");
      }
    }, 30000);
  }

  return async (req: Request, url: URL) => {
    if (url.pathname === "/api/disk" && req.method === "GET") {
      return Response.json(await diskSpace(), { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname === "/api/resources") {
      if (req.method !== "GET") {
        return new Response(null, { status: 405, headers: { Allow: "GET" } });
      }
      try {
        return Response.json(await readResources(), { headers: { "Cache-Control": "no-store" } });
      } catch {
        return Response.json({ error: "Resource inventory unavailable" }, { status: 503 });
      }
    }
    if (url.pathname === "/api/static-analysis" && req.method === "GET") {
      try {
        return Response.json(await staticAnalysis(join(dirname(dbPath), "static-analysis")), {
          headers: { "Cache-Control": "no-store" },
        });
      } catch {
        return Response.json({ error: "Analysis unavailable" }, { status: 503 });
      }
    }
    if (url.pathname === "/api/cache" && req.method === "GET") {
      const month = url.searchParams.get("month") ?? new Date().toISOString().slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return new Response(null, { status: 400 });
      if (!projects || !root) return Response.json({ status: "disabled" });
      if (!cacheSources) return Response.json({ status: "pending" });
      const sources = cacheSources;
      const pending = pendingCache.get(month) ?? (async () => {
        let catalogue: Catalogue | undefined;
        try {
          catalogue = Catalogue.parse(JSON.parse(await Deno.readTextFile(catalogueFile)));
        } catch { /* Leave uncovered estimates blank. */ }
        return await readCache(sources, projects, month, catalogue);
      })().finally(() => pendingCache.delete(month));
      pendingCache.set(month, pending);
      try {
        return Response.json(await pending, { headers: { "Cache-Control": "no-store" } });
      } catch {
        return Response.json({ status: "unavailable" }, { status: 503 });
      }
    }
    if (url.pathname === "/api/efficiency" && req.method === "GET") {
      const month = url.searchParams.get("month") ?? new Date().toISOString().slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
        return Response.json({ error: "Invalid month" }, { status: 400 });
      }
      const project = portfolioProjects.find((p) => resolve(p.dbPath) === resolve(dbPath))?.name ??
        "Current factory";
      const ios = await iosTimings(join(dirname(dbPath), "ios-timings"), month);
      let verificationLabels: unknown;
      try {
        verificationLabels = JSON.parse(
          await Deno.readTextFile(join(repoDir, "factory", "verified-defects.json")),
        );
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) verificationLabels = null;
      }
      let ledger: unknown;
      try {
        ledger = JSON.parse(await Deno.readTextFile(join(dirname(dbPath), "sdlc-billing.json")));
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) ledger = null;
      }
      try {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          db.exec("BEGIN");
          const { activity, catalogue, pricingError } = await accounting.load(db);
          const result = efficiency(db, month, workflowAuth, ledger, catalogue, activity.rows);
          return Response.json({
            project,
            ios,
            verification: verificationReport(db, month, verificationLabels),
            pricingError,
            supervision: activity.status,
            ...result,
          }, { headers: { "Cache-Control": "no-store" } });
        } finally {
          db.close();
        }
      } catch {
        return Response.json({ error: "Cost data unavailable" }, { status: 503 });
      }
    }
    if (url.pathname === "/api/improvement" && req.method === "GET") {
      try {
        const report = JSON.parse(await Deno.readTextFile(improvementReport));
        if (report.version !== 1 || !Array.isArray(report.projects)) throw Error("Invalid report");
        return Response.json(report, { headers: { "Cache-Control": "no-store" } });
      } catch (e) {
        if (e instanceof Deno.errors.NotFound) return Response.json({ projects: [] });
        return Response.json({ error: "Invalid report" }, { status: 503 });
      }
    }
    if (url.pathname === "/api/operations" && req.method === "GET") {
      const db = openTelemetryDb(dbPath);
      try {
        return Response.json({
          ...report(db, latest),
          modes: deliveryModes(db),
          deliveries: deliveries(db),
          followUp: followUp(db),
          study: adoptionStudy(db),
        });
      } finally {
        db.close();
      }
    }
    if (url.pathname === "/api/sync" && req.method === "POST") {
      if (args.includes("--offline-demo")) return new Response("Offline demo", { status: 403 });
      const force = url.searchParams.get("force") === "true";
      try {
        return Response.json(await syncOnce(force));
      } catch {
        return Response.json({ error: "Receipt sync incomplete. Previous data retained." }, {
          status: 503,
        });
      }
    }
    if (url.pathname === "/api/portfolio") {
      const entries = portfolioProjects.length > 0
        ? portfolioProjects
        : [{ name: "current", dbPath }];
      const reference = await referenceVersion(option("--kit-manifest"));
      const items = await Promise.all(entries.map(async (p) => {
        const s = queryDashboardSummary(p.dbPath);
        const rollouts = rolloutList(p.dbPath);
        const waitingDecisions = rollouts.reduce((a, r) => a + (r.waitingDecisions ?? 0), 0);
        return {
          name: p.name,
          kit: await kitStatus(p.dbPath, reference),
          runCount: s.totals.runCount,
          totalKnownCostUsd: s.totals.totalKnownCostUsd,
          medianCostUsd: s.totals.medianCostUsd,
          autonomousRatePct: s.evals.autonomousCompletion.ticketRatePct,
          failedRuns: s.evals.failedRuns.length,
          waitingDecisions,
        };
      }));
      return Response.json({ projects: items, reference });
    }
    if (url.pathname === "/api/summary") {
      const summary = queryDashboardSummary(dbPath);
      const index = await costProjection();
      for (const run of summary.runs) run.accounting = index.runCosts.get(String(run.run_id));
      return Response.json({ ...summary, costInfo: index.meta });
    }
    if (url.pathname === "/api/replay") {
      const runId = url.searchParams.get("runId") ?? "";
      const replay = getRunReplay(dbPath, runId);
      if (!replay) return new Response("Not found", { status: 404 });
      const index = await costProjection();
      const calls = index.byRun.get(runId) ?? [];
      const quotes = replayEstimates(calls);
      const agentCalls = replay.agentCalls.map((c) => ({
        ...c,
        estimateUsd: quotes.get(Number((c as Record<string, unknown>).id)) ?? null,
      }));
      return Response.json({
        ...replay,
        agentCalls,
        accounting: index.runCosts.get(runId),
        ticketCost: index.tickets.get(
          index.key(String(replay.run.work_item), String(replay.run.run_id)),
        ),
        costInfo: index.meta,
      });
    }
    if (url.pathname === "/api/rollouts" && req.method === "GET") {
      return Response.json(
        url.searchParams.get("archived") === "1" ? listRollouts(dbPath, true) : rolloutList(dbPath),
      );
    }
    const rolloutMatch = url.pathname.match(/^\/api\/rollouts\/([^/]+)(\/(.+))?$/);
    if (rolloutMatch) {
      const rName = decodeURIComponent(rolloutMatch[1]);
      const sub = rolloutMatch[3] ?? "";
      if (!sub && req.method === "GET") {
        const detail = rolloutDetail(dbPath, rName);
        if (!detail) return new Response("Not found", { status: 404 });
        // A reused ticket may have later costs in a different rollout.
        if (detail.archivedAt) return Response.json(detail);
        const index = await costProjection();
        const items: string[] = [];
        for (const node of detail.nodes) {
          if (node.type !== "ticket") continue;
          const id = index.key(
            node.workItem || node.ticketRef?.toLowerCase() || "",
            node.workflowRunId ?? undefined,
          );
          if (!id) continue;
          items.push(id);
          Object.assign(node, { accounting: index.tickets.get(id) });
        }
        return Response.json({ ...detail, accounting: index.rollout(items), costInfo: index.meta });
      }
    }
    if (url.pathname !== "/") return new Response("Not found", { status: 404 });
    const nonce = crypto.randomUUID();
    return new Response(HTML.replace("<script>", '<script nonce="' + nonce + '">'), {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'none'; script-src 'nonce-" + nonce +
          "'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        "Referrer-Policy": "no-referrer",
      },
    });
  };
}

const handlers = new Map(
  await Promise.all(factories.map(async (f) => [f, await createDashboard(f)] as const)),
);
const hostname = "127.0.0.1";
function serve(listenPort: number, fallback: Factory) {
  Deno.serve({ hostname, port: listenPort }, (req) => {
    const incoming = new URL(req.url);
    const route = routeFactory(incoming, factories, fallback);
    if (!route) return new Response("Unknown factory", { status: 404 });
    const { factory, url } = route;
    const denied = guard(req, url.pathname, listenPort, password);
    if (denied) return denied;
    if (
      url.pathname === "/" && req.method === "GET" &&
      (listenPort !== port || (incoming.pathname !== "/" && incoming.pathname !== factory.path))
    ) {
      return Response.redirect("http://" + hostname + ":" + port + factory.path + url.search, 302);
    }
    if (url.pathname !== "/" && !url.pathname.startsWith("/api/")) {
      return new Response(null, { status: 404 });
    }
    return handlers.get(factory)!(req, url);
  });
}
serve(port, factories[0]);
for (const factory of factories) {
  if (factory.legacyPort) serve(factory.legacyPort, factory);
}
