import { realPath, resolve, shell } from "../extensions/behaviors/_lib/platform.ts";
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { blockStoppedDelivery, prepare, restartInputs, verifyTicket } from "./ticket.ts";
import { deliveryInputs, Profile, refuseLauncherTicket } from "./factory.ts";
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
  ticketOptions: { board: "api" },
  kind: "backend",
  repoPath: "../api",
  stage5Gates: [{ id: "suite", kind: "test", command: "make test" }],
};
const profile = {
  schemaVersion: 2,
  project: { name: "example" },
  delivery: { defaultLane: "guided" },
  targets: [target],
  tickets: {
    instructions: "Synthetic data only",
    workRoot: "work",
    source: "integrations/example/source.sh",
    options: { tracker: "example", board: "main" },
  },
};

Deno.test("a ticket uses profile authority, including instructions, context, routing and mode", async () => {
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
    assertEquals(inputs.ticketContext, { tracker: "example", board: "api" });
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
Deno.test("tickets launch with no source, and only a tracked target may use a configured one", async () => {
  const root = await realPath(await Deno.makeTempDir());
  try {
    const { ticketOptions: _, ...plain } = target;
    const { tickets, ...bare } = { ...profile, targets: [plain] };
    const { inputs } = await prepare(root, bare, "EX-42", brief);
    assertEquals([inputs.workItem, inputs.issueKey, inputs.ticketBrief], [
      "ex-42",
      "EX-42",
      "No data",
    ]);
    assertEquals("ticketContext" in inputs, false);
    assertEquals(inputs.worktreeRoot.startsWith(resolve(root, "../.factory-worktrees")), true);
    await refuseLauncherTicket(root, bare, "service", inputs);
    // Without a source the options still reach the lifecycle reporter.
    const { source: _source, ...unchecked } = tickets;
    const passed = { ...bare, tickets: unchecked, targets: [target] };
    assertEquals((await prepare(root, passed, "EX-42", brief)).inputs.ticketContext, {
      tracker: "example",
      board: "api",
    });
    await refuseLauncherTicket(root, passed, "service", inputs);
    // A target cannot skip the source by leaving out ticketOptions.
    const skipped = { ...profile, targets: [plain] };
    await assertRejects(() => prepare(root, skipped, "EX-42", brief), Error, "ticketOptions");
    // An empty set of options is a tracked target with nothing to pass on.
    const empty = {
      ...profile,
      tickets: { workRoot: "work", source: tickets.source },
      targets: [{ ...target, ticketOptions: {} }],
    };
    assertEquals("ticketContext" in (await prepare(root, empty, "EX-42", brief)).inputs, false);
    for (const tracked of [profile, empty]) {
      await assertRejects(
        () => refuseLauncherTicket(root, tracked, "service", inputs),
        Error,
        "deno task ticket",
      );
    }
    for (const issueKey of ["EX-43", "BAD-42", undefined]) {
      const ticket = { ...brief, workItem: "ex-42", issueKey };
      await assertRejects(() => deliveryInputs(root, profile, "service", ticket), Error, "match");
    }
    for (
      const source of [
        "../source.sh",
        "scripts/source.sh",
        "integrations/source.sh",
        "integrations/example/../../source.sh",
        "/integrations/example/source.sh",
        "integrations/example/source.ts",
        "integrations/example/source.sh; id",
      ]
    ) {
      const changed = { ...profile, tickets: { ...tickets, source } };
      assertEquals(Profile.safeParse(changed).success, false, source);
    }
    const rooted = (workRoot?: string, name = "service") => ({
      ...profile,
      tickets: { ...tickets, workRoot },
      targets: [{ ...target, name }],
    });
    for (const [path, folder] of [[undefined, "work"], [".trees/a/b.c", ".trees/a/b.c"]]) {
      const { inputs } = await prepare(root, rooted(path), "EX-42", brief);
      assertEquals(inputs.worktreeRoot, resolve(root, folder!, "service"));
    }
    for (
      const path of [
        ...["", ".", "..", "/work", "work/", "work//a", "work/..", "../work", "./work", "a/b/c/d"],
        ...["work.", "work\\a", "C:/work", "-work", "wo rk", "SKILLS~1", "work\n"],
        ...["integrations", "factory/a", "skills", "skills-r0123", "Skills-Runtime", "extensions"],
        ...["workflows", "models", "scripts", "docs", "formal", "vaults", "grants", "scorecards"],
        ...[".git", ".GIT/a", ".swamp", ".agents", ".claude", "Factory", "DOCS/a"],
      ]
    ) assertEquals(Profile.safeParse(rooted(path)).success, false, path);
    // The target name becomes a folder, whether or not the target has a source.
    for (
      const changed of [rooted("work", "../api"), {
        ...passed,
        targets: [{ ...plain, name: "../api" }],
      }]
    ) {
      await assertRejects(() => prepare(root, changed, "EX-42", brief), Error, "folder name");
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("factory deliver leaves rollout tickets to the ticket launcher", async () => {
  const root = await realPath(await Deno.makeTempDir());
  try {
    const { ticketOptions: _, ...plain } = target;
    const config = (resolveBranches: boolean) => ({
      schemaVersion: 2,
      project: profile.project,
      delivery: profile.delivery,
      targets: [plain],
      rollout: { manifest: "rollout.yaml", resolveBranches },
    });
    await Deno.writeTextFile(
      root + "/rollout.yaml",
      `
name: sample
targets: {service: {repoPath: ../api}}
nodes:
  - {id: first, target: service, ticketRef: EX-1}
`,
    );
    for (const branches of [true, false]) {
      const check = (workItem: string, issueKey?: string) =>
        refuseLauncherTicket(root, config(branches), "service", { workItem, issueKey });
      await check("ex-2", "EX-2");
      await assertRejects(() => check("ex-1"), Error, "in the rollout");
      await assertRejects(() => check("ex-2", "EX-1"), Error, "in the rollout");
    }
    // Publication could not resolve this work item, so stop before the build.
    await assertRejects(
      () => refuseLauncherTicket(root, config(true), "service", { workItem: "fix-readme" }),
      Error,
      "ticket key",
    );
    await refuseLauncherTicket(root, config(false), "service", { workItem: "fix-readme" });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Design Only starts without a ticket key, and no mode bypasses the launcher", async () => {
  const root = await realPath(await Deno.makeTempDir());
  try {
    const { ticketOptions: _, ...plain } = target;
    const config = (defaults: { delivery?: string; project?: string } = {}) => ({
      schemaVersion: 2,
      project: { name: "example", defaultLane: defaults.project },
      delivery: { defaultLane: defaults.delivery },
      targets: [plain],
      rollout: { manifest: "rollout.yaml", resolveBranches: true },
    });
    await Deno.writeTextFile(
      root + "/rollout.yaml",
      `
name: sample
targets: {service: {repoPath: ../api}}
nodes:
  - {id: first, target: service, ticketRef: EX-1}
`,
    );
    const check = (raw: unknown, workItem: string, lane?: typeof lanes[number]) =>
      refuseLauncherTicket(root, raw, "service", { workItem, lane });
    const lanes = ["design-only", "guided", "delegated", "full-delivery"] as const;
    // It never publishes, so it needs no branch. The mode can also come from the profile.
    await check(config(), "fix-readme", "design-only");
    await check(config({ delivery: "design-only" }), "fix-readme");
    await check(config({ project: "design-only" }), "fix-readme");
    await check(config({ delivery: "guided" }), "fix-readme", "design-only");
    // A mode that builds still needs a key, whatever the profile's default is.
    for (const lane of lanes.slice(1)) {
      const raw = config({ delivery: "design-only" });
      await assertRejects(() => check(raw, "fix-readme", lane), Error, "ticket key");
    }
    const guided = config({ delivery: "guided", project: "design-only" });
    await assertRejects(() => check(guided, "fix-readme"), Error, "ticket key");
    await assertRejects(() => check(config(), "fix-readme"), Error, "ticket key");
    const tracked = { ...profile, rollout: config().rollout };
    for (const lane of lanes) {
      await assertRejects(() => check(config(), "ex-1", lane), Error, "in the rollout");
      await assertRejects(() => check(tracked, "fix-readme", lane), Error, "ticket source");
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("factory deliver names a missing rollout file in every mode", async () => {
  const root = await realPath(await Deno.makeTempDir());
  try {
    const { ticketOptions: _, ...plain } = target;
    for (const resolveBranches of [true, false]) {
      const raw = {
        schemaVersion: 2,
        project: profile.project,
        delivery: profile.delivery,
        targets: [plain],
        rollout: { manifest: "rollout.yaml", resolveBranches },
      };
      for (const lane of ["design-only", "guided", "delegated", "full-delivery"] as const) {
        const error = await assertRejects(
          () => refuseLauncherTicket(root, raw, "service", { workItem: "ex-9", lane }),
          Error,
        );
        assertEquals(error.message, "Missing rollout file rollout.yaml");
      }
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a ticket source can pass or refuse a launch, and a faulty one stops it", async () => {
  const root = await realPath(await Deno.makeTempDir());
  const dir = root + "/integrations/example", sh = await shell();
  const request = {
    key: "EX-42",
    workItem: "ex-42",
    target: "service",
    lane: "guided",
    context: { board: "$(touch injected) 'quoted'" },
  };
  const run = (name: string, input = request, timeoutMs?: number) =>
    verifyTicket(root, "integrations/example/" + name + ".sh", input, sh, timeoutMs);
  const write = (name: string, code: string) => Deno.writeTextFile(dir + "/" + name + ".sh", code);
  // Git's sh names folders /c/a/b, which Windows cannot open. pwd -W prints C:/a/b.
  const pwd = Deno.build.os === "windows" ? "pwd -W" : "pwd";
  try {
    await Deno.mkdir(dir, { recursive: true });
    await write(
      "passing",
      `printf '%s\\n' "$(${pwd})" "$#" "$1" > seen; cat >> seen; printf '{"key":"EX-42"}'`,
    );
    await run("passing");
    // The key and context arrive only on stdin, and the script runs from the controller root.
    const [cwd, count, action, input] = (await Deno.readTextFile(root + "/seen")).split("\n");
    assertEquals([await realPath(cwd), count, action], [root, "1", "verify"]);
    assertEquals(JSON.parse(input), { version: 1, ...request });
    await assertRejects(() => Deno.lstat(root + "/injected"), Deno.errors.NotFound);
    // It may answer without reading a large input.
    await write("unread", `printf '{"key":"EX-42"}'`);
    await run("unread", { ...request, context: { board: "x".repeat(300_000) } });
    for (
      const [name, code, message] of [
        ["refusing", `printf '{"key":"EX-42"}'; exit 3`, "stopped this launch"],
        ["other", `printf '{"key":"EX-43"}'`, "another ticket"],
        ["null", "echo null", "another ticket"],
        ["silent", ":", "did not print JSON"],
        ["text", "echo EX-42", "did not print JSON"],
        ["loud", "while :; do echo 0123456789012345678901234567890123456789; done", "64 KB"],
      ]
    ) {
      await write(name, code);
      await assertRejects(() => run(name), Error, message);
    }
    await write("slow", "exec sleep 30");
    const started = Date.now();
    await assertRejects(() => run("slow", request, 300), Error, "too long");
    assertEquals(Date.now() - started < 10_000, true);
    await assertRejects(() => run("absent"), Error, "Missing ticket source");
    await Deno.mkdir(dir + "/folder.sh");
    await assertRejects(() => run("folder"), Error, "Redirected ticket source");
    if (Deno.build.os !== "windows") {
      await Deno.symlink(dir + "/passing.sh", dir + "/linked.sh");
      await assertRejects(() => run("linked"), Error, "Redirected ticket source");
      await Deno.symlink(dir, root + "/integrations/redirected");
      await assertRejects(
        () => verifyTicket(root, "integrations/redirected/passing.sh", request, sh),
        Error,
        "Redirected ticket source",
      );
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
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
    const context = "Restart differs from previous ticketContext";
    const notices: string[] = [];
    const compare = (before: unknown, now: Record<string, string> | undefined) => {
      Object.assign(old.inputs, { ticketContext: before });
      const next = { ...inputs, ticketContext: now };
      return restartInputs(next, options, read, 0, (text) => notices.push(text));
    };
    await compare({ board: "api", tracker: "a" }, { tracker: "a", board: "api" });
    // Swamp records an omitted context as an empty one.
    await compare({}, undefined);
    await compare(undefined, undefined);
    for (
      const [before, now] of [
        [{ board: "api" }, { board: "other" }],
        [{ board: "api" }, { board: "api", tracker: "a" }],
        [{ board: "api" }, undefined],
      ]
    ) await assertRejects(() => compare(before, now), Error, context);
    assertEquals(notices, []);
    // With nothing recorded, the owner's approval of the restart covers the new options.
    for (const before of [undefined, {}]) {
      const restart = await compare(before, { board: "api" });
      assertEquals("ticketContext" in restart, false);
      assertEquals(notices.splice(0).length, 1);
    }
    await compare(inputs.ticketContext, inputs.ticketContext);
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
    // Nobody approves an unattended restart, so options that the last run lacked stop it.
    for (const ticketContext of [undefined, {}]) {
      const bare = chain([full], approved, { ticketContext });
      await assertRejects(() => start(bare, 3), Error, "recorded no ticket options");
      await start(bare, 3, "guided");
      await start(chain(["delegated"], approved, { ticketContext }), 3, "delegated");
    }
    assertEquals((await start(chain([full, full, full]), 3)).designNoteMarkdown, "abc\n");
    for (const lane of [full, "guided", "delegated"] as const) {
      const run = (ticketContext: unknown) => chain([lane], approved, { ticketContext });
      await start(run({ board: "api", tracker: "example" }), 3, lane);
      for (const other of [{ board: "api" }, { board: "main", tracker: "example" }]) {
        await assertRejects(() => start(run(other), 3, lane), Error, "previous ticketContext");
      }
    }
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
        [...approved, { name: "check-scope-model-list", status: "failed" }],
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

for (const source of [true, false]) {
  Deno.test(
    "a reviewed stack inherits one target, checks parent evidence and publishes to the same base " +
      (source ? "with a ticket source" : "with no ticket source"),
    async () => {
      const root = await Deno.realPath(await Deno.makeTempDir());
      const db = openDb(":memory:");
      try {
        const { ticketOptions, ...plain } = target, { tickets, ...bare } = profile;
        const config = {
          ...bare,
          ...(source ? { tickets } : {}),
          targets: [{
            ...plain,
            ...(source ? { ticketOptions } : {}),
            repositoryUrl: "https://github.com/example/api",
          }],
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
        if (source) {
          const loose = {
            ...config,
            targets: [{ ...config.targets[0], ticketOptions: undefined }],
          };
          await assertRejects(() => prepare(root, loose, "EX-2", brief));
        }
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
    },
  );
}
