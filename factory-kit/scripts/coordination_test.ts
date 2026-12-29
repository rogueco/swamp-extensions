import { python, windows } from "../extensions/behaviors/_lib/platform.ts";
import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import {
  allocate,
  bindReservation,
  checkScope,
  Lease,
  Registry,
  Scope,
} from "../extensions/behaviors/_lib/reservations.ts";
import { designDigest } from "../extensions/behaviors/_lib/delivery_integrity.ts";
import {
  checkPeers,
  deliveryName,
  locked,
  pendingDesign,
  progress,
  progressSummary,
  ticketFiles,
} from "./coordination.ts";
import { computeDispatchPlan, parseRolloutManifest } from "../extensions/behaviors/_lib/rollout.ts";

function item(key: string, paths: string[] = []): Lease {
  return {
    id: crypto.randomUUID(),
    item: key,
    source: "/code",
    repo: "repo",
    scope: Scope.parse({ paths }),
    at: "now",
    workflow: "factory-deliver",
    readOnly: false,
  };
}
Deno.test("tickets that merge their base again can share a repo and files, but never a ticket or lock", () => {
  const current = (key: string, paths: string[] = []) => ({ ...item(key, paths), base: "main" });
  const active = current("api-1", ["src/http"]);
  active.scope.locks = ["admin"];
  checkPeers([active], current("api-2"));
  checkPeers([current("api-3")], current("api-2"));
  checkPeers([active], current("api-2", ["src/http/file.go"]));
  assertThrows(() => checkPeers([active], current("api-1", ["other"])), Error, "duplicate");
  const locked = current("api-2");
  locked.scope.locks = ["admin"];
  assertThrows(() => checkPeers([active], locked), Error, "lock admin");
  // A run from an older kit loses its reviews when the base moves, so it still needs disjoint files.
  assertThrows(() => checkPeers([item("api-1")], current("api-2")), Error, "older delivery");
  assertThrows(() => checkPeers([current("api-1")], item("api-2")), Error, "older delivery");
  checkPeers([item("api-1", ["src/a"])], current("api-2", ["src/b"]));
});
Deno.test("an active ticket's committed, uncommitted and new files are all visible to the launcher", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir());
  const git = async (cwd: string, ...args: string[]) => {
    const out = await new Deno.Command("git", {
      cwd,
      args: ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      stderr: "null",
    }).output();
    assertEquals(out.success, true, args.join(" "));
  };
  try {
    const source = root + "/app", tree = root + "/tree";
    await Deno.mkdir(source + "/db/migrations", { recursive: true });
    await Deno.writeTextFile(source + "/db/migrations/046_init.sql", "");
    await Deno.writeTextFile(source + "/kept.txt", "one");
    await git(source, "init", "-qb", "main");
    await git(source, "add", "-A");
    await git(source, "commit", "-qm", "base");
    await git(source, "worktree", "add", "-qb", "factory/api-1", tree);
    assertEquals(await ticketFiles(source, "api-1", "main"), []);
    await Deno.writeTextFile(tree + "/db/migrations/047_first.sql", "");
    await git(tree, "add", "-A");
    await git(tree, "commit", "-qm", "work");
    await Deno.writeTextFile(tree + "/kept.txt", "two");
    await Deno.writeTextFile(tree + "/new file.txt", "");
    const files = await ticketFiles(source, "api-1", "main");
    assertEquals(files.sort(), ["db/migrations/047_first.sql", "kept.txt", "new file.txt"]);
    assertEquals(await ticketFiles(source, "api-2", "main"), []);
    // The next database ticket skips a number that exists only on the other branch.
    const next = item("api-2");
    allocate(
      { leases: [], numbers: [] },
      next,
      ["db/migrations/046_init.sql", ...files],
      [],
      true,
      "",
    );
    assertEquals(next.scope.migration?.number, 48);
    await assertRejects(() => ticketFiles(source, "api-1", "missing"));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
Deno.test("older runs share a repo only with declared, disjoint files", () => {
  const active = item("api-1", ["src/http", "Makefile"]);
  active.scope.locks = ["admin"];
  checkPeers([active], item("api-2", ["src/http2"]));
  assertThrows(() => checkPeers([active], item("api-2", ["src/HTTP/file.go"])));
  assertThrows(() => checkPeers([active], item("api-2", ["src"])));
  assertThrows(() => checkPeers([active], item("api-2")));
  assertThrows(() => checkPeers([active], item("api-1", ["other"])));
  const other = item("web-1");
  other.repo = "portal";
  checkPeers([active], other);
  other.scope.locks = ["admin"];
  assertThrows(() => checkPeers([active], other));
  assertThrows(() => Scope.parse({ paths: ["src/../folder"] }));
  assertEquals(deliveryName("factory-deliver-r1234567890abcdef"), true);
  assertEquals(deliveryName("factory-deliver-rother"), false);
});
Deno.test("migration numbering is repository scoped, persistent and checked on actual added files", async () => {
  const state: Registry = { leases: [], numbers: [] };
  const one = item("api-1", ["db", "app"]), two = item("api-2");
  const base = ["db/migrations/046_init.sql"];
  allocate(state, one, base, [], true, "");
  allocate(state, two, base, [], true, "");
  assertEquals(one.scope.migration?.number, 47);
  assertEquals(two.scope.migration?.number, 48);
  const restart = item("api-1");
  allocate(state, restart, base, ["db/migrations/047_change.sql"], true, "");
  assertEquals(restart.scope.migration?.number, 47);
  assertThrows(() => allocate(state, item("api-3"), base, [], true, "migration, use number 048."));
  assertThrows(() => allocate(state, item("api-3"), base, [], true, "migration, use number 046."));
  const tmp = await Deno.makeTempDir();
  try {
    state.leases.push(one);
    await Deno.mkdir(tmp + "/.swamp");
    await Deno.writeTextFile(tmp + "/.swamp/factory-reservations.json", JSON.stringify(state));
    const launch = {
      reservationId: one.id,
      workItem: one.item,
      sourcePath: one.source,
      lane: "full-delivery",
      deliveryRunId: crypto.randomUUID(),
      kitSkillsDir: "skills",
      restartFrom: crypto.randomUUID(),
      restartHead: "a".repeat(40),
      restartLimit: 1,
    };
    await assertRejects(() => bindReservation(tmp, launch), Error, "fresh approval");
    one.restartPermit = { parent: launch.restartFrom, head: launch.restartHead, limit: 1 };
    await Deno.writeTextFile(tmp + "/.swamp/factory-reservations.json", JSON.stringify(state));
    await assertRejects(() => bindReservation(tmp, { ...launch, restartLimit: 0 }));
    await bindReservation(tmp, launch);
    await assertRejects(() =>
      bindReservation(tmp, { ...launch, deliveryRunId: crypto.randomUUID() })
    );
    const check = (path: string) => checkScope(tmp, one.id, one.item, [path], [path]);
    await check("db/migrations/047_one.sql");
    await assertRejects(() => check("db/migrations/048_two.sql"));
    await assertRejects(() => check("src/elsewhere.ts"));
    await assertRejects(() => checkScope(tmp, one.id, two.item, [], []));
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});
Deno.test("a dependency fanout through a gate outranks an unrelated ready ticket without skipping dependencies", () => {
  const { manifest } = parseRolloutManifest(`
name: priority
budget: {maxActiveLeads: 1}
targets: {api: {repoPath: ../api}}
nodes:
 - {id: ordinary, target: api}
 - {id: root, target: api}
 - {id: approval, type: gate, dependsOn: [root]}
 - {id: downstream, target: api, dependsOn: [approval]}
`);
  assertEquals(computeDispatchPlan(manifest, new Map()).ticketsToDispatch.map((t) => t.node.id), [
    "root",
  ]);
  assertEquals(computeDispatchPlan(manifest, new Map(), { paused: true }).ticketsToDispatch, []);
});
Deno.test("new launches and Python maintenance serialize on the same controller lock", async () => {
  const dir = await Deno.makeTempDir();
  const cwd = Deno.cwd();
  try {
    Deno.chdir(dir);
    await Deno.mkdir(".swamp");
    const command = new Deno.Command(await python(), {
      args: [
        "-c",
        windows
          ? "import msvcrt; f=open('.swamp/factory-sync.lock','a'); f.seek(0); msvcrt.locking(f.fileno(),msvcrt.LK_NBLCK,1)"
          : "import fcntl; f=open('.swamp/factory-sync.lock','a'); fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)",
      ],
      stdout: "null",
      stderr: "null",
    });
    await locked(async () => {
      assertEquals((await command.output()).success, false);
    });
    assertEquals((await command.output()).success, true);
  } finally {
    Deno.chdir(cwd);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the relay binds the saved design, live wait and controller, excluding other gates", async () => {
  const root = await Deno.makeTempDir();
  try {
    const runId = crypto.randomUUID(),
      waitId = crypto.randomUUID(),
      workItem = "portal-1",
      workflowName = "factory-deliver",
      status = "suspended";
    const row = { runId, workflowName, status, inputs: { workItem } };
    const input = {
      workItem,
      ownerDecisions: "Keep settings",
      lane: "guided" as const,
      worktreeRoot: root,
    };
    const binding = { ...input, runId: crypto.randomUUID(), markdown: "Reviewed plan" };
    const digest = await designDigest(binding);
    const path = root + "/" + workItem + "-design-note-" + digest + ".md";
    await Deno.writeTextFile(path, binding.markdown);
    const wait = {
      waitId,
      runId,
      workflowName,
      expired: false,
      deadline: "2100-01-01T00:00:00.000Z",
      jobName: "design-and-build",
      stepName: "design-approval",
    };
    const pending = { unreadableWaits: [], waits: [wait] };
    const run = {
      id: runId,
      workflowName,
      status,
      inputs: input,
      jobs: [{
        name: wait.jobName,
        steps: [
          {
            name: "save-design-note",
            status: "succeeded",
            outputs: {
              ...binding,
              authority: "owner",
              needsApproval: true,
              decisions: [],
              escalation: "",
              digest,
              path,
            },
          },
          { name: wait.stepName, status: "waiting", wait: { id: waitId } },
        ],
      }],
    };
    const open = await pendingDesign(row, pending, run);
    assertEquals(open.digest, digest);
    assertEquals(open.state, "awaiting-owner");
    assertEquals(open.screenshots, []);
    const shown = { ...run, inputs: { ...input, screenshots: ["uat/a.png"] } };
    assertEquals((await pendingDesign(row, pending, shown)).screenshots, ["uat/a.png"]);
    const closed = { waits: [], unreadableWaits: [] };
    const receivedAt = "2024-01-02T09:00:00.125Z";
    const receipt = { id: crypto.randomUUID(), waitId, receivedAt };
    const withReceipt = (r: typeof receipt) => ({
      ...run,
      jobs: [{
        ...run.jobs[0],
        steps: [run.jobs[0].steps[0], {
          ...run.jobs[0].steps[1],
          wait: { id: waitId, deadline: wait.deadline, receipt: r },
        }],
      }],
    });
    const accepted = await pendingDesign(row, closed, withReceipt(receipt));
    assertEquals(accepted.state, "decision-received");
    assertEquals(accepted.receivedAt, receivedAt);
    await assertRejects(() => pendingDesign(row, closed, run));
    await assertRejects(() => pendingDesign(row, pending, withReceipt(receipt)));
    await assertRejects(() =>
      pendingDesign(row, closed, withReceipt({ ...receipt, waitId: crypto.randomUUID() }))
    );
    await assertRejects(() =>
      pendingDesign(
        row,
        closed,
        withReceipt({ ...receipt, receivedAt: "2101-01-01T00:00:00.000Z" }),
      )
    );

    await assertRejects(
      () => pendingDesign({ ...row, status: "failed" }, pending, run),
      Error,
      "No open design decision",
    );
    for (
      const patch of [
        { runId: crypto.randomUUID() },
        { waitId: crypto.randomUUID() },
        { expired: true },
        { deadline: "2020-01-01T00:00:00.000Z" },
        { stepName: "await-publication" },
        { stepName: "plan-approval" },
        { workflowName: "unrelated-delivery" },
      ]
    ) {
      await assertRejects(() =>
        pendingDesign(row, { ...pending, waits: [{ ...wait, ...patch }] }, run)
      );
    }
    await assertRejects(() => pendingDesign(row, { ...pending, waits: [wait, wait] }, run));
    await assertRejects(() =>
      pendingDesign(row, pending, { ...run, inputs: { ...input, ownerDecisions: "Changed" } })
    );
    await Deno.writeTextFile(path, "Changed after review");
    await assertRejects(() => pendingDesign(row, closed, withReceipt(receipt)));
    await assertRejects(() => pendingDesign(row, pending, run));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("one progress query per distinct run, without ticket contents or hidden failures", async () => {
  const id = crypto.randomUUID(), other = crypto.randomUUID();
  const now = Date.parse("2024-01-02T14:05:00Z");
  const raw = {
    id,
    workflowName: "factory-deliver",
    status: "running",
    inputs: { workItem: "case", ticketBrief: "private" },
    jobs: [{
      name: "checks",
      steps: [
        { name: "ok", status: "succeeded", outputs: "private" },
        { name: "build", status: "running", startedAt: "2024-01-02T14:00:00Z", outputs: "private" },
        { name: "test", status: "running", startedAt: "2024-01-02T14:00:01Z" },
        { name: "design", status: "waiting", startedAt: "2024-01-01T14:00:01Z" },
        { name: "failed-check", status: "failed", error: "private" },
      ],
    }],
  };
  const snapshot = progressSummary(id, raw, now);
  assertEquals(snapshot.steps.map((s) => [s.step, s.overFiveMinutes]), [
    ["build", true],
    ["test", false],
    ["design", undefined],
    ["failed-check", undefined],
  ]);
  assertEquals(snapshot.steps[0].elapsedSeconds, 300);
  assertEquals(snapshot.steps[2].waitingSeconds, 86400 + 299);
  assertEquals(snapshot.steps[2].elapsedSeconds, undefined);
  assertEquals(JSON.stringify(snapshot).includes("private"), false);
  assertThrows(() => progressSummary(other, raw));
  assertThrows(() => progressSummary(id, { ...raw, workflowName: "other" }));
  const calls: string[] = [];
  const result = await progress([id, id, other], (key) => {
    calls.push(key);
    return Promise.resolve(raw);
  });
  assertEquals(calls, [id, other]);
  assertEquals(result.map((r) => r.status), ["running", "unknown"]);
  await assertRejects(() => progress(["not-a-run"], () => Promise.resolve(raw)));
  await assertRejects(() => progress([], () => Promise.resolve(raw)));
});

Deno.test("progress bounds fan-out, distinguishes missing timing and hides lookup details", async () => {
  const ids = Array.from({ length: 6 }, () => crypto.randomUUID());
  let concurrent = 0, peak = 0;
  const results = await progress(ids, async (id) => {
    concurrent++;
    peak = Math.max(peak, concurrent);
    await new Promise((resolve) => setTimeout(resolve, 1));
    concurrent--;
    if (id === ids[1]) throw new DOMException("private", "AbortError");
    if (id === ids[2]) throw Error("private");
    if (id === ids[3]) return {};
    return {
      id,
      workflowName: id === ids[4] ? "foreign" : "factory-deliver",
      status: "running",
      inputs: { workItem: "task" },
      jobs: [{ name: "check", steps: [{ name: "test", status: "running" }] }],
    };
  });
  assertEquals(peak, 3);
  assertEquals(results.map((r) => "error" in r ? r.error : r.steps[0].timingUnknown), [
    true,
    "timeout",
    "lookup_failed",
    "invalid_shape",
    "wrong_run",
    true,
  ]);
  assertEquals(JSON.stringify(results).includes("private"), false);
  const expired = await progress(ids, () => {
    throw Error("should never be called");
  }, AbortSignal.abort());
  assertEquals(expired.every((r) => "error" in r && r.error === "timeout"), true);
});

Deno.test("recovery requires dead owners and preserves recorded runs and decisions", async () => {
  const { recoveryAction } = await import("./coordination.ts");
  const lease = Lease.parse({
    id: crypto.randomUUID(),
    item: "example",
    repo: "app",
    source: "app",
    workflow: "factory-deliver",
    at: "now",
    scope: {},
    readOnly: false,
    launcherPid: Deno.pid + 1,
    childPid: Deno.pid + 2,
  });
  const live = new Set([Deno.pid]);
  const runId = crypto.randomUUID();
  const row = {
    runId,
    status: "failed",
    workflowName: "factory-deliver",
    inputs: { reservationId: lease.id },
  };
  assertEquals(recoveryAction(lease, [], new Set(), live), "release");
  for (const pid of [lease.launcherPid!, lease.childPid!]) {
    assertThrows(() => recoveryAction(lease, [], new Set(), new Set([...live, pid])));
  }
  assertThrows(() => recoveryAction(lease, [row], new Set(), live));
  assertThrows(() => recoveryAction(lease, [], new Set([runId]), live));
  const resume = { ...lease, runId, resuming: true };
  assertThrows(() => recoveryAction(resume, [{ ...row, status: "running" }], new Set(), live));
  assertEquals(recoveryAction(resume, [row], new Set(), live), "clear-resume");
  const suspended = [{ ...row, status: "suspended" }];
  assertThrows(() =>
    recoveryAction({ ...resume, childPid: undefined }, suspended, new Set([runId]), live)
  );
  assertEquals(recoveryAction(resume, suspended, new Set([runId]), live), "clear-resume");
  assertEquals(recoveryAction(resume, suspended, new Set(), live), "clear-resume");
  assertThrows(() => recoveryAction({ ...resume, resuming: false }, suspended, new Set(), live));
});
