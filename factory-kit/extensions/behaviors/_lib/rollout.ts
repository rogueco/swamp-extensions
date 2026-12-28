import { Lane } from "./delivery_modes.ts";
import { parse as parseYaml } from "jsr:@std/yaml@1.0.5";
import { z } from "npm:zod@4.3.6";

export const NodeTypeSchema = z.enum(["ticket", "gate"]);
export type NodeType = z.infer<typeof NodeTypeSchema>;

export const NodeStatusSchema = z.enum([
  "queued",
  "ready",
  "running",
  "awaiting-design",
  "pr-ready",
  "merged",
  "failed",
  "blocked",
  "gate-waiting",
  "gate-passed",
]);
export type NodeStatus = z.infer<typeof NodeStatusSchema>;

export const UnlockOnSchema = z.enum(["merged", "pr-ready"]);
export type UnlockOn = z.infer<typeof UnlockOnSchema>;

export const RolloutNodeSpecSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1).optional(),
  type: NodeTypeSchema.default("ticket"),
  target: z.string().min(1).optional(),
  dependsOn: z.array(z.string().min(1)).default([]),
  locks: z.array(z.string().min(1)).default([]),
  stackOn: z.string().min(1).optional(),
  unlockOn: UnlockOnSchema.optional(),
  complexity: z.enum(["xs", "small", "medium", "large"]).optional(),
  lane: Lane.optional(),
  driver: z.enum(["opus", "fable", "sol", "astra", "neon"]).optional(),
  tla: z.boolean().default(false),
  ticketRef: z.string().min(1).optional(),
  briefPath: z.string().min(1).optional(),
  screenshots: z.array(z.string().min(1)).default([]),
  checklist: z.array(z.string().min(1)).default([]),
});
export type RolloutNodeSpec = z.infer<typeof RolloutNodeSpecSchema>;

export const RolloutTargetSchema = z.object({
  repoPath: z.string().min(1),
  baseBranch: z.string().min(1).default("main"),
});
export type RolloutTarget = z.infer<typeof RolloutTargetSchema>;

export const DEFAULT_MAX_ACTIVE_LEADS = 4;

export const RolloutManifestSchema = z.object({
  requireTicketRefs: z.boolean().optional(),
  name: z.string().min(1),
  description: z.string().optional(),
  budget: z
    .object({
      maxActiveLeads: z.number().int().min(1).default(DEFAULT_MAX_ACTIVE_LEADS),
      maxBatchUsd: z.number().positive().default(150),
      maxStackDepth: z.number().int().min(1).default(2),
    })
    .prefault({}),
  defaults: z
    .object({
      driver: z.enum(["opus", "fable", "sol", "astra", "neon"]).default("opus"),
      lane: Lane.exclude(["full-delivery"]).default("guided"),
      complexity: z.enum(["xs", "small", "medium", "large"]).default("medium"),
      unlockOn: UnlockOnSchema.default("merged"),
    })
    .default({
      driver: "opus",
      lane: "guided",
      complexity: "medium",
      unlockOn: "merged",
    }),
  targets: z.record(z.string(), RolloutTargetSchema).default({}),
  nodes: z.array(RolloutNodeSpecSchema).min(1),
});
export type RolloutManifest = z.infer<typeof RolloutManifestSchema>;

export interface NodeRuntimeState {
  id: string;
  status: NodeStatus;
  workflowRunId?: string | null;
  workItem?: string | null;
  branch?: string | null;
  prUrl?: string | null;
  costUsd: number;
  gateNote?: string | null;
  error?: string | null;
  updatedAt: string;
}

export interface DagValidationResult {
  ok: boolean;
  errors: string[];
}

export interface DispatchPlan {
  paused: boolean;
  budgetExceeded: boolean;
  totalSpentUsd: number;
  maxBatchUsd: number;
  activeLeads: number;
  maxActiveLeads: number;
  heldLocks: Record<string, string>;
  unboundTickets: string[];
  gatesToOpen: RolloutNodeSpec[];
  ticketsToDispatch: Array<{
    node: RolloutNodeSpec;
    wave: number;
    baseBranch: string;
    driver: string;
    lane: string;
    complexity: string;
  }>;
  blockedByLocks: Array<{ nodeId: string; waitingOn: Record<string, string> }>;
}

export function parseRolloutManifest(rawText: string): {
  manifest: RolloutManifest;
  validation: DagValidationResult;
} {
  const trimmed = rawText.trim();
  const parsed = trimmed.startsWith("{") ? JSON.parse(trimmed) : parseYaml(rawText);
  const manifest = RolloutManifestSchema.parse(parsed);
  const validation = validateRolloutDag(manifest);
  return { manifest, validation };
}

export function validateRolloutDag(manifest: RolloutManifest): DagValidationResult {
  const errors: string[] = [];
  const byId = new Map<string, RolloutNodeSpec>();

  const refs = new Set<string>();
  for (const node of manifest.nodes) {
    if (manifest.requireTicketRefs && node.ticketRef) {
      if (
        !/^[A-Z]+-[1-9]\d*$/.test(node.ticketRef) || refs.has(node.ticketRef) ||
        node.type !== "ticket"
      ) errors.push("Expected a unique Squeeze ticket on " + node.id);
      refs.add(node.ticketRef);
    }
    if (byId.has(node.id)) {
      errors.push(`Duplicate node id: ${node.id}`);
    } else {
      byId.set(node.id, node);
    }
    if (node.type === "ticket" && !node.target) {
      errors.push(`Ticket node '${node.id}' must specify a target`);
    }
  }

  for (const node of manifest.nodes) {
    for (const dep of node.dependsOn) {
      if (!byId.has(dep)) {
        errors.push(`Node '${node.id}' dependsOn unknown node '${dep}'`);
      }
      if (dep === node.id) {
        errors.push(`Node '${node.id}' cannot depend on itself`);
      }
    }
    if (node.stackOn) {
      if (!byId.has(node.stackOn)) {
        errors.push(`Node '${node.id}' stackOn references unknown node '${node.stackOn}'`);
      }
      if (node.stackOn === node.id) {
        errors.push(`Node '${node.id}' cannot stackOn itself`);
      }
    }
  }

  // Cycle detection includes both dependency and stacking edges.
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const node of manifest.nodes) {
    inDegree.set(node.id, 0);
    children.set(node.id, []);
  }
  for (const node of manifest.nodes) {
    const parents = new Set(node.dependsOn);
    if (node.stackOn) parents.add(node.stackOn);
    for (const parent of parents) {
      if (!byId.has(parent) || parent === node.id) continue;
      inDegree.set(node.id, (inDegree.get(node.id) ?? 0) + 1);
      children.get(parent)!.push(node.id);
    }
  }

  const queue: string[] = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  let visited = 0;
  while (queue.length > 0) {
    const curr = queue.shift()!;
    visited++;
    for (const next of children.get(curr) ?? []) {
      const nextDeg = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  if (visited < byId.size) {
    errors.push("Rollout manifest contains a dependency cycle");
  }

  if (errors.length === 0) {
    for (const node of manifest.nodes) {
      let depth = 0;
      let cursor: RolloutNodeSpec | undefined = node;
      while (cursor?.stackOn) {
        depth++;
        cursor = byId.get(cursor.stackOn);
      }
      if (depth > manifest.budget.maxStackDepth) {
        errors.push(
          `Node '${node.id}' exceeds maxStackDepth (${depth} > ${manifest.budget.maxStackDepth})`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Roots are wave zero. Each child follows its latest parent. */
export function computeWaves(manifest: RolloutManifest): Map<string, number> {
  const byId = new Map(manifest.nodes.map((n) => [n.id, n]));
  const memo = new Map<string, number>();

  function waveOf(id: string, trail: Set<string>): number {
    if (memo.has(id)) return memo.get(id)!;
    if (trail.has(id)) return 0;
    const node = byId.get(id);
    if (!node) return 0;
    const parents = new Set(node.dependsOn);
    if (node.stackOn) parents.add(node.stackOn);
    if (parents.size === 0) {
      memo.set(id, 0);
      return 0;
    }
    const nextTrail = new Set(trail);
    nextTrail.add(id);
    let maxParent = 0;
    for (const p of parents) {
      maxParent = Math.max(maxParent, waveOf(p, nextTrail));
    }
    const w = maxParent + 1;
    memo.set(id, w);
    return w;
  }

  for (const node of manifest.nodes) {
    waveOf(node.id, new Set());
  }
  return memo;
}

function isDependencySatisfied(
  parentNode: RolloutNodeSpec,
  parentState: NodeRuntimeState | undefined,
  unlockOn: UnlockOn,
): boolean {
  if (!parentState) return false;
  if (parentNode.type === "gate") {
    return parentState.status === "gate-passed";
  }
  if (unlockOn === "pr-ready") {
    return parentState.status === "pr-ready" || parentState.status === "merged";
  }
  return parentState.status === "merged";
}

function holdsLocks(status: NodeStatus): boolean {
  return status === "running" || status === "awaiting-design" || status === "pr-ready";
}

function isActiveLead(status: NodeStatus): boolean {
  return status === "running" || status === "awaiting-design";
}

/** Plan eligible gates and tickets without changing rollout state. */
const COMPLEXITY_RESERVE_USD: Record<string, number> = {
  xs: 3,
  small: 12,
  medium: 18,
  large: 25,
};

function estimatedReserveUsd(node: RolloutNodeSpec, defaultComplexity = "medium"): number {
  return COMPLEXITY_RESERVE_USD[node.complexity ?? defaultComplexity] ?? 18;
}

export function computeDispatchPlan(
  manifest: RolloutManifest,
  states: Map<string, NodeRuntimeState>,
  opts: { paused?: boolean } = {},
): DispatchPlan {
  const paused = opts.paused ?? false;
  const byId = new Map(manifest.nodes.map((n) => [n.id, n]));
  const waves = computeWaves(manifest);

  let activeLeads = 0;
  let totalSpentUsd = 0;
  let reservedBudgetUsd = 0;
  const heldLocks: Record<string, string> = {};

  for (const node of manifest.nodes) {
    const st = states.get(node.id);
    if (!st) continue;
    totalSpentUsd += st.costUsd ?? 0;
    if (node.type === "ticket" && isActiveLead(st.status)) {
      activeLeads++;
      reservedBudgetUsd += Math.max(
        0,
        estimatedReserveUsd(node, manifest.defaults.complexity) - (st.costUsd ?? 0),
      );
    }
    if (node.type === "ticket" && holdsLocks(st.status)) {
      for (const lock of node.locks) {
        if (!heldLocks[lock]) heldLocks[lock] = node.id;
      }
    }
  }

  totalSpentUsd = Math.round(totalSpentUsd * 10000) / 10000;
  const budgetExceeded = totalSpentUsd + reservedBudgetUsd >= manifest.budget.maxBatchUsd;

  // Count each downstream ticket once, including dependencies through gates.
  const descendants = new Map<string, Set<string>>();
  for (const ticket of manifest.nodes) {
    if (ticket.type !== "ticket" || states.get(ticket.id)?.status === "merged") continue;
    const pending = ticket.stackOn ? [...ticket.dependsOn, ticket.stackOn] : [...ticket.dependsOn];
    while (pending.length) {
      const id = pending.pop()!;
      const set = descendants.get(id) ?? new Set<string>();
      if (set.has(ticket.id)) continue;
      set.add(ticket.id);
      descendants.set(id, set);
      const node = byId.get(id);
      if (node) {
        pending.push(...node.dependsOn);
        if (node.stackOn) pending.push(node.stackOn);
      }
    }
  }
  const orderedNodes = [...manifest.nodes].sort((a, b) => {
    const wa = waves.get(a.id) ?? 0;
    const wb = waves.get(b.id) ?? 0;
    return (descendants.get(b.id)?.size ?? 0) - (descendants.get(a.id)?.size ?? 0) || wa - wb;
  });

  const gatesToOpen: RolloutNodeSpec[] = [];
  const ticketsToDispatch: DispatchPlan["ticketsToDispatch"] = [];
  const blockedByLocks: DispatchPlan["blockedByLocks"] = [];

  // Siblings compete for locks before the caller persists this plan.
  const reservedLocks: Record<string, string> = { ...heldLocks };
  let plannedActive = activeLeads;

  const unboundTickets = manifest.requireTicketRefs
    ? manifest.nodes.filter((n) => n.type === "ticket" && !n.ticketRef).map((n) => n.id)
    : [];
  for (const node of orderedNodes) {
    if (unboundTickets.length) break;
    const st = states.get(node.id);
    const status: NodeStatus = st?.status ?? "queued";
    if (status !== "queued" && status !== "ready") continue;

    const unlockRule: UnlockOn = node.unlockOn ??
      (node.stackOn ? "pr-ready" : manifest.defaults.unlockOn);
    let depsReady = true;
    for (const depId of node.dependsOn) {
      const parent = byId.get(depId);
      if (!parent) {
        depsReady = false;
        break;
      }
      const ruleForDep: UnlockOn = node.stackOn === depId ? "pr-ready" : unlockRule;
      if (!isDependencySatisfied(parent, states.get(depId), ruleForDep)) {
        depsReady = false;
        break;
      }
    }
    if (depsReady && node.stackOn) {
      const stackParent = byId.get(node.stackOn);
      if (
        !stackParent ||
        !isDependencySatisfied(stackParent, states.get(node.stackOn), "pr-ready")
      ) {
        depsReady = false;
      }
    }
    if (!depsReady) continue;

    if (node.type === "gate") {
      gatesToOpen.push(node);
      continue;
    }

    if (paused || budgetExceeded) continue;
    const nodeReserve = estimatedReserveUsd(node, manifest.defaults.complexity);
    if (totalSpentUsd + reservedBudgetUsd + nodeReserve > manifest.budget.maxBatchUsd) {
      continue;
    }

    const waitingOn: Record<string, string> = {};
    for (const lock of node.locks) {
      if (reservedLocks[lock]) {
        waitingOn[lock] = reservedLocks[lock];
      }
    }
    if (Object.keys(waitingOn).length > 0) {
      blockedByLocks.push({ nodeId: node.id, waitingOn });
      continue;
    }

    if (plannedActive >= manifest.budget.maxActiveLeads) continue;

    for (const lock of node.locks) {
      reservedLocks[lock] = node.id;
    }
    plannedActive++;
    reservedBudgetUsd += nodeReserve;

    const targetSpec = node.target ? manifest.targets[node.target] : undefined;
    const parentBranch = node.stackOn ? states.get(node.stackOn)?.branch : undefined;
    const baseBranch = parentBranch ?? targetSpec?.baseBranch ?? "main";

    ticketsToDispatch.push({
      node,
      wave: waves.get(node.id) ?? 0,
      baseBranch,
      driver: node.driver ?? manifest.defaults.driver,
      lane: node.lane ?? manifest.defaults.lane,
      complexity: node.complexity ?? manifest.defaults.complexity,
    });
  }

  return {
    paused,
    budgetExceeded,
    totalSpentUsd,
    maxBatchUsd: manifest.budget.maxBatchUsd,
    activeLeads,
    maxActiveLeads: manifest.budget.maxActiveLeads,
    heldLocks,
    unboundTickets,
    gatesToOpen,
    ticketsToDispatch,
    blockedByLocks,
  };
}
