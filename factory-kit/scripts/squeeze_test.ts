import { realPath, resolve } from "../extensions/behaviors/_lib/platform.ts";
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { blockStoppedDelivery, checkBinding, prepare, restartInputs } from "./squeeze.ts";
import { claim, loadNodeStates, openDb, syncManifestToDb } from "./orchestrate.ts";
import { computeDispatchPlan, parseRolloutManifest } from "../extensions/behaviors/_lib/rollout.ts";

const brief = {
  goal: "Example",
  criteria: ["Test: When ready, show the result."],
  ticketBrief: "No data",
  outOfScope: "Publishing",
};
const target = {
  name: "service",
  project: "EX",
  squeeze: "example",
  kind: "backend",
  repoPath: "../api",
  stage5Gates: [{ id: "suite", kind: "test", command: "make test" }],
};
const profile = {
  schemaVersion: 2,
  project: { name: "example" },
  delivery: { defaultLane: "guided" },
  targets: [target],
  squeeze: { instructions: "Synthetic data only", workflow: "example-opus", workRoot: "work" },
};

Deno.test("Squeeze uses profile authority, including instructions, issue routing and mode", async () => {
  const root = await Deno.makeTempDir();
  try {
    const { inputs } = await prepare(root, profile, "EX-42", brief);
    const shots = ["uat/baseline 1.png"];
    assertEquals(
      (await prepare(root, profile, "EX-42", { ...brief, screenshots: shots })).inputs.screenshots,
      shots,
    );
    for (const path of ["../leak.png", "/root.png", "uat/*.png", ".git/file.png"]) {
      await assertRejects(() => prepare(root, profile, "EX-42", { ...brief, screenshots: [path] }));
    }
    assertEquals(inputs.hubProject, "example");
    assertEquals(inputs.hubWorkflow, "example-opus");
    assertEquals(inputs.workItem, "ex-42");
    assertEquals(inputs.lane, "guided");
    assertEquals(inputs.ticketBrief, "No data\nSynthetic data only");
    assertEquals(inputs.worktreeRoot, resolve(root, "work/service"));
    for (
      const [key, extra] of [
        ["EX-1", { gates: [] }],
        ["EX-1", { lane: "delegated" }],
        ["BAD-1", {}],
        ["EX-0", {}],
        ["EX-1", { ownerDecisions: "approved" }],
      ] as const
    ) {
      await assertRejects(() => prepare(root, profile, key, { ...brief, ...extra }));
    }
    const both = { ...profile, targets: [target, { ...target, name: "specs" }] };
    await assertRejects(() => prepare(root, both, "EX-1", brief));
    assertEquals((await prepare(root, both, "EX-1", brief, "specs")).selected.name, "specs");
    for (const mode of ["full-delivery", "direct", "design-gate", "shaped"]) {
      await assertRejects(() => prepare(root, profile, "EX-1", brief, "service", mode));
    }
  } finally {
    await Deno.remove(root);
  }
});
Deno.test("Squeeze checks the advertised workflow, queue completeness and duplicate issue", () => {
  const ready = {
    inventory: { complete: true },
    workflows: ["build"],
    projects: [{ key: "EX" }],
    queuedOrBlockedRuns: [{ issueKey: "EX-2" }],
  };
  checkBinding(ready, "EX-1", "build");
  assertThrows(() => checkBinding(ready, "EX-2", "build"));
  assertThrows(() => checkBinding(ready, "EX-1", "other"));
  assertThrows(() => checkBinding({ ...ready, inventory: { complete: false } }, "EX-1", "build"));
});
Deno.test("rollout reservations enforce release gates, shared locks, pause, manifest and exact routing", () => {
  const db = openDb(":memory:");
  try {
    const { manifest, validation } = parseRolloutManifest(`
name: sample
defaults: {lane: guided}
targets: {service: {repoPath: ../api}}
nodes:
  - {id: unit, target: service, ticketRef: EX-1, locks: [db]}
  - {id: sibling, target: service, ticketRef: EX-2, locks: [db]}
  - {id: release, type: gate, dependsOn: [unit]}
  - {id: next, target: service, ticketRef: EX-3, dependsOn: [release]}
`);
    assertEquals(validation.errors, []);
    const reserve = (key: string) =>
      claim(db, manifest, key, "service", "guided", "opus", "medium", false);
    assertThrows(() => reserve("EX-1"));
    syncManifestToDb(db, manifest, "test.yaml");
    assertThrows(() => reserve("EX-3"));
    assertThrows(() =>
      claim(db, manifest, "EX-1", "service", "delegated", "opus", "medium", false)
    );
    reserve("EX-1");
    assertThrows(() => reserve("EX-1"));
    assertThrows(() => reserve("EX-2"));
    db.exec("UPDATE rollout_nodes SET status='merged' WHERE node_id='unit'");
    assertEquals(
      computeDispatchPlan(manifest, loadNodeStates(db, "sample")).gatesToOpen.map((g) => g.id),
      ["release"],
    );
    assertThrows(() => reserve("EX-3"));
    db.exec(
      "UPDATE rollout_nodes SET status='gate-passed' WHERE node_id='release'; UPDATE rollouts SET paused=1",
    );
    assertThrows(() => reserve("EX-3"));
    const changed = structuredClone(manifest);
    changed.nodes.find((n) => n.id === "release")!.checklist.push("Additional sign-off");
    assertThrows(() => syncManifestToDb(db, changed, "new.yaml"), Error, "fresh gate approvals");
    syncManifestToDb(db, manifest, "test.yaml");
    db.exec("UPDATE rollouts SET paused=0");
    reserve("EX-3");
  } finally {
    db.close();
  }
});

Deno.test("restart pins the prior stopped run, original repository, approved bytes and clean branch", async () => {
  const root = await realPath(await Deno.makeTempDir());
  const git = async (cwd: string, ...args: string[]) => {
    const p = await new Deno.Command("git", { cwd, args }).output();
    if (!p.success) throw Error(new TextDecoder().decode(p.stderr));
    return new TextDecoder().decode(p.stdout).trim();
  };
  try {
    const { inputs } = await prepare(
      root,
      { ...profile, targets: [{ ...target, repoPath: root + "/repo" }] },
      "EX-42",
      brief,
    );
    const tree = inputs.worktreeRoot + "/ex-42";
    await git(root, "init", "-qb", "main", "repo");
    await git(
      inputs.sourcePath,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      "base",
      "--allow-empty",
    );
    await git(inputs.sourcePath, "worktree", "add", "-qb", "factory/ex-42", tree);
    const runId = crypto.randomUUID();
    const options = {
      "--restart-from": runId,
      "--expected-head": await git(tree, "rev-parse", "HEAD"),
      "--design": root + "/design.md",
      "--design-sha256": "edeaaff3f1774ad2888673770c6d64097e391bc362d7d6fb34982ddf0efd18cb",
    };
    await Deno.writeTextFile(options["--design"], "abc\n");
    const old = {
      id: runId,
      workflowName: "factory-deliver",
      inputs: { ...inputs, ownerDecisions: "Existing constraint" },
      status: "failed",
      jobs: [{ steps: [] as { name: string; status: string; dataArtifacts?: unknown[] }[] }],
    };
    const rows = [{ runId, startedAt: "2026-12-23", ...old }];
    const waits: { runId: string }[] = [];
    const read = (...args: string[]) =>
      Promise.resolve(
        args[0] === "waits"
          ? { waits, unreadableWaits: [] }
          : args[1] === "list"
          ? { results: rows }
          : old,
      );
    const check = (changes = {}) => restartInputs(inputs, { ...options, ...changes }, read);
    old.inputs.lane = "full-delivery";
    assertEquals((await check()).ownerDecisions, "Existing constraint");
    for (const lane of ["full-delivery", "delegated"] as const) {
      await assertRejects(() => restartInputs({ ...inputs, lane }, options, read));
    }
    old.inputs.lane = "guided";
    const result = await check();
    assertEquals(result.designNoteMarkdown, "abc\n");
    assertEquals(result.ownerDecisions, "Existing constraint");
    await assertRejects(() => check({ "--expected-head": "f".repeat(40) }));
    await assertRejects(() => check({ "--design-sha256": "0".repeat(64) }));
    old.status = "running";
    await assertRejects(() => check());
    old.status = "failed";
    waits.push({ runId });
    await assertRejects(() => check());
    waits.pop();
    rows.push({ ...rows[0], runId: crypto.randomUUID(), status: "running" });
    await assertRejects(() => check());
    rows.pop();
    old.jobs[0].steps.push({ name: "finalize-delivery", status: "succeeded" });
    await assertRejects(() => check());
    old.jobs[0].steps.pop();
    const finalized = (changes = {}, name = "outcome-state-ex-42") => {
      old.jobs[0].steps = [{
        name: "finalize-delivery",
        status: "succeeded",
        dataArtifacts: [{
          name,
          attributes: {
            state: "changes-required",
            prReady: false,
            awaitingPublication: false,
            verifiedSha: options["--expected-head"],
            ...changes,
          },
        }],
      }];
    };
    finalized();
    assertEquals((await check()).restartFrom, runId);
    for (
      const changes of [
        { state: "verified", awaitingPublication: true },
        { state: "pr-ready", prReady: true },
        { state: "review-incomplete" },
        { awaitingPublication: true },
        { awaitingPublication: undefined },
        { prReady: true },
        { prNumber: 7 },
        { prHeadSha: options["--expected-head"] },
        { publicationCommand: "publish" },
        { verifiedSha: "f".repeat(40) },
      ]
    ) {
      finalized(changes);
      await assertRejects(() => check(), Error, "Expected a stopped unpublished delivery");
    }
    finalized({}, "outcome-state-ex-43");
    await assertRejects(() => check(), Error, "Expected a stopped unpublished delivery");
    for (const name of ["confirm-pr-head", "require-pr-evidence"]) {
      finalized();
      old.jobs[0].steps.push({ name, status: "succeeded" });
      await assertRejects(() => check(), Error, "Expected a stopped unpublished delivery");
    }
    old.jobs[0].steps = [];
    const declare = (
      before: string[] | undefined,
      screenshots: string[] | undefined,
      lane: typeof inputs.lane = "guided",
      last: string = lane,
    ) => {
      Object.assign(old.inputs, { screenshots: before, lane: last });
      return restartInputs({ ...inputs, lane, screenshots }, options, read);
    };
    const differs = "Restart differs from previous screenshots";
    for (const before of [undefined, []]) {
      await declare(before, ["a.png"]);
      await declare(before, ["a.png"], "guided", "full-delivery");
      await declare(before, ["a.png"], "delegated");
      await declare(before, before ? undefined : []);
    }
    await declare(["a.png"], ["b.png", "a.png"]);
    for (const screenshots of [undefined, [], ["b.png"], ["a.png", "a.png"]]) {
      await assertRejects(() => declare(["a.png"], screenshots), Error, differs);
    }
    // Resume an incomplete review, unless it lacked images that this restart declares.
    const incomplete = { state: "review-incomplete" }, stopped = "Expected a stopped unpublished";
    finalized(incomplete);
    await declare(undefined, ["a.png"], "guided", "full-delivery");
    await declare(["a.png"], ["a.png", "b.png"]);
    await assertRejects(() => declare(undefined, undefined), Error, stopped);
    await assertRejects(() => declare(["a.png"], ["a.png"]), Error, stopped);
    await assertRejects(() => declare(["a.png"], ["b.png"]), Error, stopped);
    for (
      const changes of [
        { state: "verified" },
        { state: "implemented" },
        { ...incomplete, awaitingPublication: true },
        { ...incomplete, prReady: true },
        { ...incomplete, prNumber: 7 },
        { ...incomplete, verifiedSha: "f".repeat(40) },
      ]
    ) {
      finalized(changes);
      await assertRejects(() => declare(undefined, ["a.png"]), Error, stopped);
    }
    old.jobs[0].steps = [];
    await declare(undefined, undefined);
    // Swamp records a risk flag that the brief left out as false.
    const risks = { orderingRisk: false, sensitive: false, touchesDatabase: false };
    Object.assign(old.inputs, risks);
    await check();
    for (const risk of ["orderingRisk", "sensitive", "touchesDatabase"]) {
      const changed = "Restart differs from previous " + risk;
      Object.assign(old.inputs, risks, { [risk]: true });
      await assertRejects(() => check(), Error, changed);
      Object.assign(old.inputs, risks);
      const raised = { ...inputs, [risk]: true };
      await assertRejects(() => restartInputs(raised, options, read), Error, changed);
    }
    await Deno.writeTextFile(tree + "/dirty", "uncommitted");
    await assertRejects(() => check());
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("unattended restarts need the controller's setting, an authorised design and a traceable limit", async () => {
  const root = await realPath(await Deno.makeTempDir());
  const git = async (cwd: string, ...args: string[]) => {
    const p = await new Deno.Command("git", { cwd, args }).output();
    if (!p.success) throw Error(new TextDecoder().decode(p.stderr));
    return new TextDecoder().decode(p.stdout).trim();
  };
  try {
    const { inputs: guided } = await prepare(
      root,
      { ...profile, targets: [{ ...target, repoPath: root + "/repo" }] },
      "EX-42",
      brief,
    );
    const inputs = { ...guided, lane: "full-delivery" as const };
    const tree = inputs.worktreeRoot + "/ex-42";
    await git(root, "init", "-qb", "main", "repo");
    await git(
      inputs.sourcePath,
      ...["-c", "user.name=Test", "-c", "user.email=test@example.invalid"],
      ...["-c", "commit.gpgSign=false", "commit", "-qm", "base", "--allow-empty"],
    );
    await git(inputs.sourcePath, "worktree", "add", "-qb", "factory/ex-42", tree);
    await Deno.writeTextFile(root + "/design.md", "abc\n");
    const head = await git(tree, "rev-parse", "HEAD"), full = "full-delivery";
    const approved = [{ name: "require-approved-design", status: "succeeded" }, {
      name: "finalize-delivery",
      status: "succeeded",
      dataArtifacts: [{
        name: "outcome-state-ex-42",
        attributes: {
          verifiedSha: head,
          prReady: false,
          awaitingPublication: false,
          state: "changes-required",
        },
      }],
    }];
    // Oldest first. Each run restarts the one before it.
    const chain = (lanes: string[], steps = approved, changes = {}) => {
      const ids = lanes.map(() => crypto.randomUUID() as string);
      const runs = lanes.map((lane, i) => ({
        id: ids[i],
        runId: ids[i],
        workflowName: "factory-deliver",
        status: "failed",
        startedAt: "2026-12-2" + i,
        inputs: { ...inputs, lane, restartFrom: ids[i - 1] ?? "", ownerDecisions: "", ...changes },
        jobs: [{ steps }],
      }));
      return { runs, last: ids[ids.length - 1] };
    };
    const start = (
      { runs, last }: ReturnType<typeof chain>,
      max?: number,
      lane: "full-delivery" | "guided" | "delegated" = "full-delivery",
      missing = "",
      screenshots?: string[],
    ) => {
      const options = {
        "--restart-from": last,
        "--expected-head": head,
        "--design": root + "/design.md",
        "--design-sha256": "edeaaff3f1774ad2888673770c6d64097e391bc362d7d6fb34982ddf0efd18cb",
      };
      return restartInputs(
        { ...inputs, lane, screenshots },
        options,
        (...args: string[]) => {
          if (args[0] === "waits") return Promise.resolve({ waits: [], unreadableWaits: [] });
          if (args[1] === "list") return Promise.resolve({ results: runs });
          const found = runs.find((r) => r.id === args[2] && r.id !== missing);
          return found ? Promise.resolve(found) : Promise.reject(Error("No such run"));
        },
        max,
      );
    };
    const once = chain([full]);
    for (const max of [undefined, 0]) {
      await assertRejects(() => start(once, max), Error, "explicit Guided restart");
    }
    await assertRejects(
      () => start(chain([full], approved, { watchOutFor: "Delayed replies" }), 3),
      Error,
      "watchOutFor",
    );
    assertEquals((await start(once, 3)).restartFrom, once.last);
    assertEquals((await start(chain([full, full, full]), 3)).designNoteMarkdown, "abc\n");
    const limit = "restart limit reached (3)";
    await assertRejects(() => start(chain([full, full, full, full]), 3), Error, limit);
    await assertRejects(() => start(chain([full, "guided", "guided", full]), 3), Error, limit);
    await assertRejects(() => start(chain([full, full]), 1), Error, "restart limit reached (1)");
    // The owner can still approve a Guided restart past the limit.
    await start(chain([full, full, full, full]), 3, "guided");
    // A Guided recovery returns to Full Delivery only if the ticket was launched there.
    await start(chain([full, "guided"]), 3);
    await assertRejects(() => start(chain(["guided", "guided"]), 3), Error, "first launched");
    await assertRejects(() => start(chain(["delegated"]), 3), Error, "first launched");
    await assertRejects(() => start(once, 3, "delegated"), Error, "Restart differs");
    const add = (run: typeof once, lane: "full-delivery" | "guided", ...paths: string[]) =>
      start(run, 3, lane, "", paths);
    await assertRejects(() => add(once, full, "a.png"), Error, "owner's approval");
    await add(once, "guided", "a.png");
    const declared = chain([full], approved, { screenshots: ["a.png"] });
    await add(declared, full, "a.png");
    await assertRejects(() => add(declared, full, "a.png", "b.png"), Error, "owner's approval");
    const gap = chain([full, full, full]);
    await assertRejects(() => start(gap, 3, full, gap.runs[0].id), Error, "No such run");
    await assertRejects(
      () => start(chain([full], approved, { workItem: "ex-43" }), 3),
      Error,
      "another ticket",
    );
    for (
      const steps of [
        [],
        [{ name: "require-approved-design", status: "failed" }],
        [...approved, { name: "check-scope-repair-implement", status: "failed" }],
        [approved[0], { name: "pin-review", status: "failed" }],
        [approved[0]],
      ]
    ) {
      for (const lanes of [[full], [full, "guided"]]) {
        await assertRejects(() => start(chain(lanes, steps), 3), Error, "owner decision");
      }
      await start(chain([full], steps), 3, "guided");
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("restart claims are atomic, preserve rollout safeguards and carry forward cumulative spend", () => {
  const db = openDb(":memory:");
  try {
    const { manifest } = parseRolloutManifest(`
name: sample
defaults: {lane: guided}
targets: {service: {repoPath: ../api}}
nodes:
  - {id: unit, target: service, ticketRef: EX-1}
`);
    syncManifestToDb(db, manifest, "test.yaml");
    db.exec(`CREATE TABLE runs(project TEXT,work_item TEXT,known_cost_usd REAL);
  INSERT INTO runs VALUES('demo','ex-1',1.23456),('demo','ex-1',8.123456),('other','ex-1',500);
  UPDATE rollout_nodes SET status='awaiting-design',work_item='ex-1',branch='factory/ex-1',workflow_run_id='prior',cost_usd=0.375;`);
    const reserve = (restartFrom = "prior") =>
      claim(db, manifest, "EX-1", "service", "guided", "opus", "medium", false, {
        project: "demo",
        restartFrom,
        restartHead: "a".repeat(40),
      });
    assertThrows(() => reserve("other"));
    db.exec("UPDATE rollouts SET paused=1");
    assertThrows(() => reserve());
    assertEquals(loadNodeStates(db, "sample").get("unit")?.status, "awaiting-design");
    db.exec("UPDATE rollouts SET paused=0");
    reserve();
    assertEquals(loadNodeStates(db, "sample").get("unit")?.costUsd.toFixed(6), "9.358016");
    assertThrows(() => reserve());
    assertEquals(loadNodeStates(db, "sample").get("unit")?.status, "running");
  } finally {
    db.close();
  }
});

Deno.test("rollouts default to four active tickets and enforce the configured limit at claim time", () => {
  for (
    const [budget, limit] of [
      ["", 4],
      ["budget: {maxBatchUsd: 200}", 4],
      ["budget: {maxActiveLeads: 2}", 2],
    ] as const
  ) {
    const { manifest } = parseRolloutManifest(`
name: sample
${budget}
targets: {api: {repoPath: ../api}}
nodes:
${
      [1, 2, 3, 4, 5].map((i) => "  - {id: t" + i + ", target: api, ticketRef: EX-" + i + "}").join(
        "\n",
      )
    }
`);
    const db = openDb(":memory:");
    try {
      syncManifestToDb(db, manifest, "sample.yaml");
      const plan = () => computeDispatchPlan(manifest, loadNodeStates(db, "sample"));
      assertEquals(plan().ticketsToDispatch.length, limit);
      assertEquals(
        db.prepare("SELECT max_active_leads FROM rollouts").get()?.max_active_leads,
        limit,
      );
      const start = (i: number) =>
        claim(db, manifest, "EX-" + i, "api", "guided", "opus", "medium", false);
      for (let i = 1; i <= limit; i++) start(i);
      db.exec("UPDATE rollout_nodes SET status='awaiting-design' WHERE node_id='t1'");
      assertEquals(plan().activeLeads, limit);
      assertThrows(() => start(limit + 1), Error, "ineligible");
      db.exec("UPDATE rollout_nodes SET status='merged' WHERE node_id='t1'");
      start(limit + 1);
      assertEquals(plan().activeLeads, limit);
    } finally {
      db.close();
    }
  }
});

Deno.test("a stopped unattended rollout releases its slot, retains dependencies and can recover as Guided", () => {
  const db = openDb(":memory:");
  try {
    const { manifest } = parseRolloutManifest(`
name: sample
budget: {maxActiveLeads: 1}
targets: {service: {repoPath: ../api}}
nodes:
  - {id: first, target: service, lane: full-delivery, ticketRef: EX-1, locks: [db]}
  - {id: next, target: service, dependsOn: [first], ticketRef: EX-2}
  - {id: other, target: service, ticketRef: EX-3, locks: [db]}
`);
    syncManifestToDb(db, manifest, "sample.yaml");
    const ready = () =>
      computeDispatchPlan(manifest, loadNodeStates(db, "sample")).ticketsToDispatch.map((t) =>
        t.node.id
      );
    const runId = crypto.randomUUID(), reservationId = crypto.randomUUID();
    const run = {
      runId,
      status: "failed",
      startedAt: "2026-12-24",
      workflowName: "factory-deliver",
      inputs: { lane: "full-delivery", issueKey: "EX-1", workItem: "ex-1", reservationId },
    };
    const stop = (rows: unknown[]) =>
      blockStoppedDelivery(db, "sample", "EX-1", reservationId, rows);
    const start = (lane: string, restart = false) =>
      claim(
        db,
        manifest,
        "EX-1",
        "service",
        lane,
        "opus",
        "medium",
        false,
        restart ? { project: "demo", restartFrom: runId, restartHead: "a".repeat(40) } : undefined,
        restart ? crypto.randomUUID() : reservationId,
      );
    assertThrows(() => start("guided"));
    start("full-delivery");
    assertEquals(ready(), []);
    assertEquals(stop([{ ...run, status: "running" }]), false);
    assertEquals(
      stop([run, { ...run, runId: crypto.randomUUID(), startedAt: "2026-12-25" }]),
      false,
    );
    assertEquals(stop([{ ...run, inputs: { ...run.inputs, reservationId: "other" } }]), false);
    assertEquals(stop([run]), true);
    assertEquals(ready(), ["other"]);
    // Standalone rollouts have no telemetry tables.
    start("guided", true);
    assertEquals(ready(), []);
    assertEquals(stop([run]), false);
    assertEquals(loadNodeStates(db, "sample").get("first")?.workflowRunId, null);
    db.prepare(
      "UPDATE rollout_nodes SET status='blocked',workflow_run_id=? WHERE ticket_ref='EX-1'",
    ).run(runId);
    db.exec("DELETE FROM factory_restarts");
    start("full-delivery", true);
    assertEquals(ready(), []);
  } finally {
    db.close();
  }
});

import { parentNumber, verifyParentHead } from "../extensions/behaviors/_lib/stacked.ts";
import { publicationTarget } from "../extensions/behaviors/_lib/publication.ts";

Deno.test("a reviewed stack inherits one target, checks parent evidence and publishes to the same base", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir());
  const db = openDb(":memory:");
  try {
    const config = {
      ...profile,
      targets: [{ ...target, repositoryUrl: "https://github.com/example/api" }],
      rollout: { manifest: "rollout.yaml", resolveBranches: true },
    };
    const yaml = `
name: sample
defaults: {lane: guided}
targets: {service: {repoPath: ../api}}
nodes:
  - {id: first, target: service, ticketRef: EX-1}
  - {id: child, target: service, ticketRef: EX-2, stackOn: first}
`;
    await Deno.writeTextFile(root + "/factory-kit.yaml", JSON.stringify(config));
    await Deno.writeTextFile(root + "/rollout.yaml", yaml);
    const { binding, inputs } = await prepare(root, config, "EX-2", brief);
    const parent = binding.parent!;
    assertEquals(inputs.sourceBase, "factory/ex-1");
    assertEquals(inputs.gates?.map((g) => g.id), ["suite"]);
    await assertRejects(() => prepare(root, config, "EX-2", brief, "other"));
    const publication = { ...inputs, publicationGates: inputs.gates };
    await assertRejects(() => publicationTarget(root, { ...publication, sourceBase: "main" }));
    const manifest = binding.plan!;
    syncManifestToDb(db, manifest, "rollout.yaml");
    db.exec(
      "UPDATE rollout_nodes SET status='pr-ready',branch='factory/ex-1',pr_url='https://github.com/example/api/pull/2' WHERE node_id='first'",
    );
    const reserve = (branch?: string) =>
      claim(
        db,
        manifest,
        "EX-2",
        "service",
        "guided",
        "opus",
        "medium",
        false,
        undefined,
        undefined,
        branch,
      );
    assertThrows(() => reserve());
    assertThrows(() => reserve("main"));
    const row = {
      status: "pr-ready",
      branch: parent.branch,
      pr_url: "https://github.com/example/api/pull/2",
    };
    const num = parentNumber(parent, row);
    assertThrows(() => parentNumber(parent, { ...row, status: "failed" }));
    assertThrows(() =>
      parentNumber(parent, { ...row, pr_url: "https://github.com/fork/api/pull/2" })
    );
    const repo = { full_name: "example/api" }, sha = "a".repeat(40);
    const pr = {
      number: 2,
      state: "open",
      merged: false,
      head: { ref: parent.branch, repo, sha },
      base: { repo },
    };
    const ref = sha + "\trefs/heads/" + parent.branch;
    assertEquals(verifyParentHead(parent, num, pr, ref), sha);
    assertThrows(() => verifyParentHead(parent, num, pr, ref.replace(sha, "b".repeat(40))));
    assertThrows(() =>
      verifyParentHead(parent, num, {
        ...pr,
        head: { ...pr.head, repo: { full_name: "fork/api" } },
      }, ref)
    );
    reserve(parent.branch);
    await Deno.writeTextFile(root + "/rollout.yaml", yaml.replace("../api", "../different"));
    await assertRejects(() => prepare(root, config, "EX-2", brief));
  } finally {
    db.close();
    await Deno.remove(root, { recursive: true });
  }
});
