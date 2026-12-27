import { assertEquals } from "jsr:@std/assert@1.0.19";
import {
  computeDispatchPlan,
  computeWaves,
  type NodeRuntimeState,
  parseRolloutManifest,
} from "./_lib/rollout.ts";

const SAMPLE_YAML = `
name: example-rollout
budget:
  maxActiveLeads: 2
  maxBatchUsd: 100
  maxStackDepth: 2
defaults:
  driver: opus
  lane: design-gate
  unlockOn: merged
targets:
  api:
    repoPath: /tmp/example-api
    baseBranch: main
  web:
    repoPath: /tmp/example-web
nodes:
  - id: A0
    title: Baseline fixtures
    target: api
  - id: A1
    title: Schema expansion
    target: api
    dependsOn: [A0]
    locks: [api:migrations]
  - id: A2
    title: Inbox API
    target: api
    dependsOn: [A1]
    locks: [api:inbox, api:migrations]
  - id: A3
    title: Document search
    target: api
    dependsOn: [A1]
    locks: [api:documents]
  - id: A4
    title: Report scheduling
    target: api
    dependsOn: [A1]
    locks: [api:reports, api:migrations]
  - id: G1
    title: API release gate
    type: gate
    dependsOn: [A2, A3, A4]
    checklist:
      - Freeze OpenAPI contract
      - Observe 24h in prod
  - id: W1
    title: Invite links
    target: web
    dependsOn: [G1]
  - id: W2
    title: Stacked web slice
    target: web
    dependsOn: [W1]
    stackOn: W1
`;

function makeState(
  id: string,
  status: NodeRuntimeState["status"],
  extra: Partial<NodeRuntimeState> = {},
): NodeRuntimeState {
  return {
    id,
    status,
    costUsd: 0,
    updatedAt: "2026-12-13T19:00:00Z",
    ...extra,
  };
}

Deno.test("parseRolloutManifest validates DAG and computes topological waves", () => {
  const { manifest, validation } = parseRolloutManifest(SAMPLE_YAML);
  assertEquals(validation.ok, true);
  assertEquals(validation.errors, []);

  const waves = computeWaves(manifest);
  assertEquals(waves.get("A0"), 0);
  assertEquals(waves.get("A1"), 1);
  assertEquals(waves.get("A2"), 2);
  assertEquals(waves.get("A3"), 2);
  assertEquals(waves.get("A4"), 2);
  assertEquals(waves.get("G1"), 3);
  assertEquals(waves.get("W1"), 4);
  assertEquals(waves.get("W2"), 5);
});

Deno.test("validateRolloutDag rejects dependency cycles and excessive stack depth", () => {
  const cyclic = `
name: cyclic
nodes:
  - id: A
    target: api
    dependsOn: [B]
  - id: B
    target: api
    dependsOn: [A]
`;
  const r1 = parseRolloutManifest(cyclic);
  assertEquals(r1.validation.ok, false);
  assertEquals(r1.validation.errors.some((e) => e.includes("cycle")), true);

  const deepStack = `
name: deep
budget:
  maxStackDepth: 1
nodes:
  - id: A
    target: api
  - id: B
    target: api
    stackOn: A
  - id: C
    target: api
    stackOn: B
`;
  const r2 = parseRolloutManifest(deepStack);
  assertEquals(r2.validation.ok, false);
  assertEquals(r2.validation.errors.some((e) => e.includes("maxStackDepth")), true);
});

Deno.test("computeDispatchPlan enforces Blackboard locks while running unlocked siblings in parallel", () => {
  const { manifest } = parseRolloutManifest(SAMPLE_YAML);
  const states = new Map<string, NodeRuntimeState>([
    ["A0", makeState("A0", "merged", { costUsd: 8 })],
    ["A1", makeState("A1", "merged", { costUsd: 12 })],
  ]);

  const plan = computeDispatchPlan(manifest, states);
  assertEquals(plan.ticketsToDispatch.map((t) => t.node.id), ["A2", "A3"]);
  assertEquals(plan.blockedByLocks.map((b) => b.nodeId), ["A4"]);
  assertEquals(plan.blockedByLocks[0].waitingOn["api:migrations"], "A2");
});

Deno.test("computeDispatchPlan opens human gate without auto-passing and blocks downstream", () => {
  const { manifest } = parseRolloutManifest(SAMPLE_YAML);
  const states = new Map<string, NodeRuntimeState>([
    ["A0", makeState("A0", "merged")],
    ["A1", makeState("A1", "merged")],
    ["A2", makeState("A2", "merged")],
    ["A3", makeState("A3", "merged")],
    ["A4", makeState("A4", "merged")],
  ]);

  const plan = computeDispatchPlan(manifest, states);
  assertEquals(plan.gatesToOpen.map((g) => g.id), ["G1"]);
  assertEquals(plan.ticketsToDispatch.length, 0);

  states.set("G1", makeState("G1", "gate-passed"));
  const afterGate = computeDispatchPlan(manifest, states);
  assertEquals(afterGate.ticketsToDispatch.map((t) => t.node.id), ["W1"]);
});

Deno.test("computeDispatchPlan supports stacked PRs unlocking on pr-ready and respects budget cap", () => {
  const { manifest } = parseRolloutManifest(SAMPLE_YAML);
  const states = new Map<string, NodeRuntimeState>([
    ["A0", makeState("A0", "merged", { costUsd: 10 })],
    ["A1", makeState("A1", "merged", { costUsd: 10 })],
    ["A2", makeState("A2", "merged", { costUsd: 10 })],
    ["A3", makeState("A3", "merged", { costUsd: 10 })],
    ["A4", makeState("A4", "merged", { costUsd: 10 })],
    ["G1", makeState("G1", "gate-passed")],
    ["W1", makeState("W1", "pr-ready", { branch: "factory/w1", costUsd: 12 })],
  ]);

  const plan = computeDispatchPlan(manifest, states);
  assertEquals(plan.ticketsToDispatch.map((t) => t.node.id), ["W2"]);
  assertEquals(plan.ticketsToDispatch[0].baseBranch, "factory/w1");

  states.set("W1", makeState("W1", "pr-ready", { branch: "factory/w1", costUsd: 60 }));
  const overBudget = computeDispatchPlan(manifest, states);
  assertEquals(overBudget.budgetExceeded, true);
  assertEquals(overBudget.ticketsToDispatch.length, 0);

  // A reservation can exceed the budget before actual spend reaches the cap.
  states.set("W1", makeState("W1", "pr-ready", { branch: "factory/w1", costUsd: 49 }));
  const nearCap = computeDispatchPlan(manifest, states);
  assertEquals(nearCap.budgetExceeded, false);
  assertEquals(nearCap.ticketsToDispatch.length, 0);

  // Reservation uses the inherited complexity when the node omits it.
  const { manifest: largeDefaultManifest } = parseRolloutManifest(`
schemaVersion: 1
name: large-default-test
budget:
  maxActiveLeads: 2
  maxBatchUsd: 100
  maxStackDepth: 2
defaults:
  complexity: large
targets:
  api:
    repoPath: ../api
    baseBranch: main
nodes:
  - id: N1
    type: ticket
    title: Done ticket
    target: api
  - id: N2
    type: ticket
    title: Inherits large complexity
    target: api
    dependsOn: [N1]
`);
  const largeStates = new Map<string, NodeRuntimeState>([
    ["N1", makeState("N1", "merged", { costUsd: 80 })],
  ]);
  const largePlan = computeDispatchPlan(largeDefaultManifest, largeStates);
  assertEquals(largePlan.ticketsToDispatch.length, 0);
});

Deno.test("an unbound Squeeze rollout cannot open gates or reserve a partial batch", () => {
  const { manifest } = parseRolloutManifest(`
name: example
requireTicketRefs: true
nodes:
  - {id: api,target: service,ticketRef: EX-1}
  - {id: web,target: site}
  - {id: owner,type: gate}
`);
  const plan = computeDispatchPlan(manifest, new Map());
  assertEquals(plan.unboundTickets, ["web"]);
  assertEquals(plan.gatesToOpen, []);
  assertEquals(plan.ticketsToDispatch, []);
  manifest.nodes[1].ticketRef = "EX-2";
  assertEquals(computeDispatchPlan(manifest, new Map()).ticketsToDispatch.length, 2);
  manifest.nodes[1].ticketRef = "EX-1";
  assertEquals(parseRolloutManifest(JSON.stringify(manifest)).validation.ok, false);
});
