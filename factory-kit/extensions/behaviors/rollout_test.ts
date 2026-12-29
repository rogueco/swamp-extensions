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
  library:
    repoPath: /tmp/example-library
    baseBranch: main
  kiosk:
    repoPath: /tmp/example-kiosk
nodes:
  - id: loans
    title: Record loans
    target: library
    locks: [library:loans]
  - id: shelves
    title: List shelves
    target: library
  - id: fines
    title: Charge for late returns
    target: library
    dependsOn: [loans]
    locks: [library:loans, library:email]
  - id: holds
    title: Reserve a book
    target: library
    dependsOn: [loans, shelves]
    locks: [library:email]
  - id: labels
    title: Print shelf labels
    target: library
    dependsOn: [shelves]
  - id: opening
    title: Open the kiosk
    type: gate
    dependsOn: [fines, holds]
    checklist:
      - Try a loan at the desk
  - id: returns
    title: Return a book
    target: kiosk
    dependsOn: [opening]
  - id: receipts
    title: Print a receipt
    target: kiosk
    dependsOn: [returns]
    stackOn: returns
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
  assertEquals(Object.fromEntries(waves), {
    loans: 0,
    shelves: 0,
    fines: 1,
    holds: 1,
    labels: 1,
    opening: 2,
    returns: 3,
    receipts: 4,
  });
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
    ["loans", makeState("loans", "merged", { costUsd: 8 })],
    ["shelves", makeState("shelves", "merged", { costUsd: 12 })],
  ]);

  const plan = computeDispatchPlan(manifest, states);
  assertEquals(plan.ticketsToDispatch.map((t) => t.node.id), ["fines", "labels"]);
  assertEquals(plan.blockedByLocks.map((b) => b.nodeId), ["holds"]);
  assertEquals(plan.blockedByLocks[0].waitingOn["library:email"], "fines");
});

Deno.test("computeDispatchPlan opens human gate without auto-passing and blocks downstream", () => {
  const { manifest } = parseRolloutManifest(SAMPLE_YAML);
  const states = new Map<string, NodeRuntimeState>([
    ["loans", makeState("loans", "merged")],
    ["shelves", makeState("shelves", "merged")],
    ["fines", makeState("fines", "merged")],
    ["holds", makeState("holds", "merged")],
    ["labels", makeState("labels", "merged")],
  ]);

  const plan = computeDispatchPlan(manifest, states);
  assertEquals(plan.gatesToOpen.map((g) => g.id), ["opening"]);
  assertEquals(plan.ticketsToDispatch.length, 0);

  states.set("opening", makeState("opening", "gate-passed"));
  const afterGate = computeDispatchPlan(manifest, states);
  assertEquals(afterGate.ticketsToDispatch.map((t) => t.node.id), ["returns"]);
});

Deno.test("computeDispatchPlan supports stacked PRs unlocking on pr-ready and respects budget cap", () => {
  const { manifest } = parseRolloutManifest(SAMPLE_YAML);
  const states = new Map<string, NodeRuntimeState>([
    ["loans", makeState("loans", "merged", { costUsd: 10 })],
    ["shelves", makeState("shelves", "merged", { costUsd: 10 })],
    ["fines", makeState("fines", "merged", { costUsd: 10 })],
    ["holds", makeState("holds", "merged", { costUsd: 10 })],
    ["labels", makeState("labels", "merged", { costUsd: 10 })],
    ["opening", makeState("opening", "gate-passed")],
    ["returns", makeState("returns", "pr-ready", { branch: "factory/ex-7", costUsd: 12 })],
  ]);

  const plan = computeDispatchPlan(manifest, states);
  assertEquals(plan.ticketsToDispatch.map((t) => t.node.id), ["receipts"]);
  assertEquals(plan.ticketsToDispatch[0].baseBranch, "factory/ex-7");

  states.set("returns", makeState("returns", "pr-ready", { branch: "factory/ex-7", costUsd: 60 }));
  const overBudget = computeDispatchPlan(manifest, states);
  assertEquals(overBudget.budgetExceeded, true);
  assertEquals(overBudget.ticketsToDispatch.length, 0);

  // A reservation can exceed the budget before actual spend reaches the cap.
  states.set("returns", makeState("returns", "pr-ready", { branch: "factory/ex-7", costUsd: 49 }));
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

Deno.test("an unbound rollout cannot open gates or reserve a partial batch", () => {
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
