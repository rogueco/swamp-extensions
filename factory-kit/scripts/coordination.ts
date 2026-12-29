import { DesignBinding, verifyDesign } from "../extensions/behaviors/_lib/delivery_integrity.ts";
import { realPath, resolve, windows } from "../extensions/behaviors/_lib/platform.ts";
import { z } from "npm:zod@4.3.6";
import {
  allocate,
  conflict,
  Lease,
  Registry,
  Scope,
} from "../extensions/behaviors/_lib/reservations.ts";
import { shared } from "../extensions/behaviors/_lib/base_refresh.ts";
import { DatabaseSync } from "node:sqlite";
const registry = ".swamp/factory-reservations.json",
  maintenance = ".swamp/factory-maintenance.json";
const finished = new Set(["succeeded", "failed", "cancelled", "canceled", "skipped"]);
const pinned = /^factory-deliver-r([a-f0-9]{16})$/;
export function deliveryName(name: string) {
  return ["factory-deliver", "@rogueco/factory-deliver"].includes(name) || pinned.test(name);
}
const decoder = new TextDecoder();
async function read(path: string) {
  try {
    if (await realPath(path) !== resolve(await realPath("."), path)) {
      throw Error("Unsafe controller path");
    }
    return JSON.parse(await Deno.readTextFile(path));
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
}
async function save(state: Registry) {
  const tmp = registry + "." + crypto.randomUUID();
  await Deno.writeTextFile(tmp, JSON.stringify(Registry.parse(state)), {
    createNew: true,
    mode: 0o600,
  });
  await Deno.rename(tmp, registry);
}
export async function locked<T>(fn: () => Promise<T>) {
  const lock = await Deno.open(".swamp/factory-sync.lock", {
    create: true,
    // Windows refuses to lock a file that is open only for appending.
    read: true,
    write: true,
    mode: 0o600,
  });
  try {
    await lock.lock(true);
    return await fn();
  } finally {
    lock.close();
  }
}
async function output(bin: string, args: string[], cwd?: string, signal?: AbortSignal) {
  const proc = await new Deno.Command(bin, {
    cwd,
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: signal
      ? AbortSignal.any([signal, AbortSignal.timeout(60000)])
      : AbortSignal.timeout(60000),
  }).output();
  if (!proc.success) throw Error("Cannot check " + bin + " " + args[0] + " for delivery conflicts");
  return decoder.decode(proc.stdout);
}
const git = (cwd: string, ...args: string[]) =>
  output("git", ["--no-optional-locks", ...args], cwd);
/** Reads `ps -axo pid=` or `tasklist /FO CSV /NH`. */
export function processIds(table: string, csv = windows) {
  const row = csv ? /^"[^"]*","(\d{1,10})","[^"]*","\d+","[^"]*"$/ : /^\s*(\d{1,10})\s*$/;
  const ids = table.split(/\r?\n/).filter(Boolean).map((line) => row.exec(line)?.[1]);
  // A missing or partial table must not make a running delivery look abandoned.
  if (!ids.length || !ids.every(Boolean)) throw Error("Cannot read the process list");
  return new Set(ids.map(Number));
}
async function repoKey(path: string) {
  return await realPath(
    (await git(path, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim(),
  );
}
async function history(...args: string[]) {
  return JSON.parse(await output("swamp", ["workflow", ...args, "--json", "--no-telemetry"]));
}
async function hash(file: string) {
  if (await realPath(file) !== resolve(await realPath("."), file)) {
    throw Error("Redirected runtime file");
  }
  return Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", await Deno.readFile(file))),
    (x) => x.toString(16).padStart(2, "0"),
  ).join("");
}
export async function runtime(revision: string, digest?: string) {
  if (!/^[0-9a-f]{16}$/.test(revision)) throw Error("Invalid runtime revision");
  const path = "factory/revisions/" + revision + ".json";
  if (digest && await hash(path) !== digest) throw Error("Changed revision manifest");
  const data = z.object({
    workflow: z.literal("factory-deliver-r" + revision),
    behavior: z.literal("factory-kit-delivery-r" + revision),
    skills: z.literal("skills-r" + revision),
    files: z.record(z.string(), z.string()),
  }).parse(await read(path));
  for (const [file, checksum] of Object.entries(data.files)) {
    if (!resolve(file).startsWith(resolve(".") + "/") || await hash(file) !== checksum) {
      throw Error("Changed pinned runtime: " + file);
    }
  }
  return data;
}
const Index = z.object({
  runId: z.uuid(),
  workflowName: z.string(),
  status: z.string(),
  inputs: z.object({
    workItem: z.string().optional(),
    sourcePath: z.string().optional(),
    reservationId: z.string().optional(),
    lane: z.string().optional(),
  }).nullish(),
});
type Index = z.infer<typeof Index>;
async function inventory() {
  const rows = Index.array().parse((await history("history", "list")).results).filter((r) =>
    deliveryName(r.workflowName)
  );
  const pending = z.object({
    unreadableWaits: z.array(z.unknown()).length(0),
    waits: z.array(
      z.object({ runId: z.string().optional(), workflowRunId: z.string().optional() })
        .passthrough(),
    ),
  }).parse(await history("waits"));
  const waits = new Set(pending.waits.map((w) => w.runId ?? w.workflowRunId));
  if (waits.has(undefined)) throw Error("Unidentified workflow wait");
  const active = rows.filter((r) => !finished.has(r.status) || waits.has(r.runId));
  const state = Registry.parse((await read(registry)) ?? { leases: [], numbers: [] });
  const peers: Lease[] = [];
  for (const lease of state.leases) {
    const run = rows.find((r) => r.runId === lease.runId || r.inputs?.reservationId === lease.id);
    if (run) lease.runId = run.runId;
    if (!run || lease.resuming || active.includes(run)) peers.push(lease);
  }
  // An older launcher or a direct Swamp run has no declared scope. Treat the whole repository as busy.
  for (const row of active) {
    if (peers.some((l) => l.runId === row.runId)) continue;
    let input = row.inputs;
    if (!input?.sourcePath || !input?.workItem) {
      input = Index.shape.inputs.parse((await history("history", "get", row.runId)).inputs);
    }
    if (!input?.sourcePath || !input.workItem) {
      throw Error("Cannot identify live delivery " + row.runId);
    }
    peers.push({
      item: input.workItem,
      source: input.sourcePath,
      repo: await repoKey(input.sourcePath),
      readOnly: input.lane === "design-only",
      scope: Scope.parse({}),
      id: row.runId,
      runId: row.runId,
      at: "",
      workflow: row.workflowName,
    });
  }
  return { state, peers, rows, pending };
}

type Inputs = {
  workItem: string;
  sourcePath: string;
  worktreeRoot: string;
  sourceBase: string;
  sourceRemote: string;
  ticketBrief: string;
  lane: string;
  touchesDatabase?: boolean;
  coordination?: Scope;
  restartHead?: string;
};
// Match the exact attempt. A later delivery can reuse the same ticket in another plan.
export async function finishedDeliveries() {
  const { rows, peers } = await inventory();
  return rows.filter((r) =>
    finished.has(r.status) &&
    !peers.some((p) => p.runId === r.runId || p.id === r.inputs?.reservationId)
  ).map((r) => ({
    runId: r.runId,
    item: r.inputs?.workItem,
    reservation: r.inputs?.reservationId,
  }));
}

export function checkPeers(peers: Lease[], candidate: Lease) {
  for (const other of peers) {
    const why = conflict(candidate, other);
    if (why) throw Error("Delivery held by " + other.item + " (" + why + ")");
  }
}
/** Files an active ticket has changed so far, including work it has not committed. */
export async function ticketFiles(source: string, item: string, base: string) {
  const trees = (await git(source, "worktree", "list", "--porcelain")).split(/\r?\n\r?\n/);
  const tree = trees.map((t) => t.split(/\r?\n/)).find((t) =>
    t.includes("branch refs/heads/factory/" + item)
  )?.find((line) => line.startsWith("worktree "))?.slice(9);
  if (!tree) return [];
  const split = (await git(tree, "merge-base", base, "HEAD")).trim();
  const lists = await Promise.all([
    git(tree, "diff", "--name-only", "--no-renames", "-z", split, "--"),
    git(tree, "ls-files", "--others", "--exclude-standard", "-z"),
  ]);
  return [...new Set(lists.flatMap((l) => l.split("\0")).filter(Boolean))];
}
/** Other tickets that may write to the same repository. */
const writers = (peers: Lease[], lease: Lease) =>
  peers.filter((p) => !p.readOnly && !lease.readOnly && p.repo === lease.repo && p.id !== lease.id);

async function prepare(
  inputs: Inputs,
  workflow: string,
  state: Registry,
  peers: Lease[],
  locks: string[],
) {
  const { workItem: item, sourcePath: source } = inputs;
  const scope = Scope.parse(inputs.coordination ?? {});
  scope.locks = [...new Set([...locks, ...scope.locks])];
  const lease: Lease = {
    id: crypto.randomUUID(),
    item,
    repo: await repoKey(source),
    source,
    workflow,
    at: new Date().toISOString(),
    scope,
    base: inputs.sourceRemote === "."
      ? inputs.sourceBase
      : inputs.sourceRemote + "/" + inputs.sourceBase,
    readOnly: inputs.lane === "design-only",
  };
  const base = lease.base!;
  let changed: string[] = [];
  if (inputs.restartHead) {
    const tree = resolve(inputs.worktreeRoot, item);
    changed = (await git(tree, "diff", "--name-only", "-z", base + "..." + inputs.restartHead))
      .split("\0").filter(Boolean);
    if (scope.paths.length) scope.paths = [...new Set([...scope.paths, ...changed])];
  }
  checkPeers(peers, lease);
  const numbered = !lease.readOnly && !!(scope.migration || inputs.touchesDatabase);
  const active: string[] = [];
  for (const peer of writers(peers, lease)) {
    let files: string[] = [];
    try {
      files = await ticketFiles(source, peer.item, peer.base ?? base);
    } catch (error) {
      // An unread branch could hold the next migration number. Otherwise this is only a warning.
      if (numbered) throw error;
    }
    active.push(...files);
    const both = shared([...new Set([...files, ...peer.scope.paths])], scope.paths);
    if (both.length) {
      console.error(
        "Overlap with " + peer.item + " in " + both.slice(0, 5).join(", ") +
          ". Both can build. The later one merges " + base + " and repeats its checks and reviews.",
      );
    }
  }
  if (numbered) {
    const files = [
      ...(await git(source, "ls-files", "-z")).split("\0"),
      // The primary checkout can be behind the branch this ticket starts from.
      ...(await git(source, "ls-tree", "-r", "--name-only", "-z", base).catch(() => "")).split(
        "\0",
      ),
      ...active,
    ];
    allocate(state, lease, files, changed, !!inputs.touchesDatabase, inputs.ticketBrief);
  }
  return lease;
}
function spawn(args: string[], pipe: boolean) {
  return new Deno.Command("swamp", {
    args: ["workflow", ...args, "--json", "--no-telemetry"],
    env: { SWAMP_LOCK_TIMEOUT_MS: "1800000" },
    stdin: pipe ? "piped" : "null",
    stdout: "inherit",
    stderr: "inherit",
  }).spawn();
}
export async function launchDelivery(
  inputs: Inputs,
  locks: string[] = [],
  claim?: (reservationId: string) => Promise<string | void>,
  restartPermit?: Lease["restartPermit"],
) {
  const child = await locked(async () => {
    if (await read(maintenance)) {
      throw Error("Factory maintenance reserved. Existing deliveries may resume.");
    }
    const installed = await read("factory/kit.lock.json");
    const pin = installed?.runtime;
    if (installed && !pin) {
      throw Error("Complete the Factory Kit runtime installation before delivery");
    }
    for (const [path, checksum] of Object.entries(pin?.launchers ?? {})) {
      if (
        !/^factory\/launchers\/[a-f0-9]{16}\/[a-z_]+\.ts$/.test(path) ||
        await hash(path) !== checksum
      ) throw Error("Modified pinned launcher");
    }
    if (
      installed?.launchers &&
      !import.meta.url.endsWith("/factory/launchers/" + installed.launchers + "/coordination.ts")
    ) throw Error("Stale launcher. Use the installed Deno task.");
    const revision = pin ? await runtime(pin.revision, pin.digest) : undefined;
    const workflow = revision?.workflow ?? "@rogueco/factory-deliver";
    const { state, peers } = await inventory();
    const before = structuredClone(state);
    const lease = await prepare(inputs, workflow, state, peers, locks);
    const { coordination: _, ...args } = inputs;
    const m = lease.scope.migration;
    const instructions = [
      ...(lease.scope.paths.length
        ? ["Stay within the reserved repository paths " + JSON.stringify(lease.scope.paths) + "."]
        : []),
      ...(m
        ? [
          "If a migration is needed in " + m.directory + ", use reserved number " +
          String(m.number).padStart(m.digits ?? 1, "0") + ".",
        ]
        : []),
    ];
    const payload = {
      expectedParentCommit: "",
      ...args,
      reservationId: lease.id,
      ticketBrief: [args.ticketBrief, ...instructions].join("\n"),
      ...(revision
        ? { kitBehaviorName: revision.behavior, kitSkillsDir: await realPath(revision.skills) }
        : {}),
    };
    if (pin) lease.runtimeDigest = pin.digest;
    lease.launcherPid = Deno.pid;
    state.leases.push(lease);
    await save(state);
    try {
      const parent = await claim?.(lease.id);
      if (parent) payload.expectedParentCommit = parent;
    } catch (error) {
      await save(before);
      throw error;
    }
    console.error("Reserved " + lease.item + " on " + workflow + " (" + lease.id + ")");
    if (restartPermit) {
      if (!claim) throw Error("Missing restart validation");
      lease.restartPermit = restartPermit;
      await save(state);
    }
    const proc = spawn(["run", workflow, "--stdin", "--no-supersede"], true);
    lease.childPid = proc.pid;
    await save(state);
    const stdin = proc.stdin.getWriter();
    await stdin.write(new TextEncoder().encode(JSON.stringify(payload)));
    await stdin.close();
    return proc;
  });
  return (await child.status).code;
}

const response = z.tuple([
  z.uuid(),
  z.string().regex(/^[a-f0-9]{64}$/),
  z.enum(["approve", "revise", "reject"]),
  z.string().trim().min(1).max(4000),
]);
const designWait = z.object({
  waitId: z.uuid(),
  runId: z.uuid(),
  workflowName: z.string(),
  jobName: z.literal("design-and-build"),
  stepName: z.enum(["design-approval", "revised-design-approval"]),
  expired: z.literal(false),
  deadline: z.iso.datetime(),
});

const receipt = z.object({ id: z.uuid(), waitId: z.uuid(), receivedAt: z.iso.datetime() });

// The workflow run ID selects the wait. The separate design run ID binds the saved bytes.
export async function pendingDesign(row: Index, pending: unknown, detail: unknown) {
  if (row.status !== "suspended") {
    throw Error("No open design decision. This delivery is " + row.status + ". Check its history.");
  }
  const run = z.object({
    id: z.uuid(),
    workflowName: z.string(),
    status: z.literal("suspended"),
    inputs: z.object({
      workItem: z.string().min(1),
      worktreeRoot: z.string(),
      lane: z.string(),
      ownerDecisions: z.string().default(""),
      restartFrom: z.string().default(""),
      restartHead: z.string().default(""),
      screenshots: z.array(z.string()).nullish(),
    }),
    jobs: z.array(z.object({
      name: z.string(),
      steps: z.array(z.object({
        name: z.string(),
        status: z.string(),
        outputs: z.unknown(),
        wait: z.unknown(),
      })),
    })),
  }).parse(detail);
  const waits = z.object({
    unreadableWaits: z.array(z.unknown()).length(0),
    waits: z.array(z.object({ runId: z.uuid() }).passthrough()),
  }).parse(pending).waits.filter((w) => w.runId === row.runId);
  const steps = run.jobs.filter((j) => j.name === "design-and-build").flatMap((j) => j.steps);
  const waiting = steps.filter((s) =>
    s.status === "waiting" && designWait.shape.stepName.safeParse(s.name).success
  );
  if (waiting.length !== 1) throw Error("No unique Factory Kit design step is waiting.");
  const step = waiting[0];
  const snapshot = z.object({
    id: z.uuid(),
    receipt: receipt.nullish(),
    deadline: z.iso.datetime().optional(),
  }).parse(step.wait);
  const received = snapshot.receipt;
  if (
    received && (waits.length || received.waitId !== snapshot.id || !snapshot.deadline ||
      Date.parse(received.receivedAt) > Date.parse(snapshot.deadline))
  ) {
    throw Error("Inconsistent design receipt. Check this run before resuming.");
  }
  if (
    !deliveryName(row.workflowName) || run.id !== row.runId ||
    run.workflowName !== row.workflowName || row.status !== run.status ||
    run.inputs.workItem !== row.inputs?.workItem
  ) throw Error("Wrong delivery for this design.");
  if (!received) {
    const match = z.tuple([designWait]).safeParse(waits);
    if (!match.success) {
      throw Error("Expected exactly one open Factory Kit design wait. Check the current stage.");
    }
    const [wait] = match.data;
    if (
      wait.workflowName !== row.workflowName || step.name !== wait.stepName ||
      snapshot.id !== wait.waitId || Date.parse(wait.deadline) <= Date.now()
    ) throw Error("Design wait is stale or belongs to another delivery");
  }
  const revised = step.name === "revised-design-approval";
  const saved = steps.find((s) =>
    s.name === (revised ? "save-revised-design" : "save-design-note")
  );
  if (saved?.status !== "succeeded") throw Error("No matching pending design");
  const { workItem, worktreeRoot, lane, ownerDecisions, restartFrom, restartHead } = run.inputs;
  const d = DesignBinding.extend({
    needsApproval: z.literal(true),
    authority: z.literal("owner"),
    decisions: z.array(z.unknown()),
    escalation: z.string(),
  }).parse(saved.outputs);
  if (
    d.workItem !== workItem || d.ownerDecisions !== ownerDecisions ||
    (d.restartFrom ?? "") !== restartFrom ||
    (d.restartHead ?? "") !== restartHead || !/^[a-zA-Z0-9_-]+$/.test(workItem) ||
    resolve(d.path) !== resolve(worktreeRoot, workItem + "-design-note-" + d.digest + ".md")
  ) {
    throw Error("Design snapshot does not match delivery inputs");
  }
  await verifyDesign(DesignBinding.parse({ ...d, lane }));
  return {
    workItem,
    runId: run.id,
    waitId: snapshot.id,
    state: received ? "decision-received" : "awaiting-owner",
    receivedAt: received?.receivedAt,
    digest: d.digest,
    path: d.path,
    ownerDecisions,
    decisions: d.decisions,
    escalation: d.escalation,
    screenshots: run.inputs.screenshots ?? [],
    revised,
  };
}

async function inspect(id: string, rows: Index[]) {
  const row = rows.find((r) => r.runId === id);
  if (!row) throw Error("Unknown Factory Kit delivery");
  return await pendingDesign(row, await history("waits"), await history("history", "get", id));
}

function checkArchivedRun(id: string, reservation?: string) {
  const path = ".swamp/sdlc-telemetry.sqlite";
  try {
    Deno.statSync(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return;
    throw e;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rollout_archives'")
        .get()
    ) return;
    const retired = db.prepare(
      `SELECT 1 FROM rollout_archives h JOIN rollout_nodes n USING(rollout_name)
      LEFT JOIN rollout_attempts a USING(rollout_name,node_id)
      WHERE h.restored_at IS NULL AND (n.workflow_run_id=? OR a.reservation_id=?)`,
    ).get(id, reservation ?? null);
    if (retired) {
      throw Error(
        "This delivery belongs to an archived rollout. Restore the plan before resuming it.",
      );
    }
  } finally {
    db.close();
  }
}

async function resume(id: string, decisionArgs?: string[]) {
  const proc = await locked(async () => {
    const { state, rows, peers, pending } = await inventory();
    const row = rows.find((r) => r.runId === id);
    if (!row || !["suspended", "waiting", "failed", "paused"].includes(row.status)) {
      throw Error("Expected a stopped or waiting delivery");
    }
    checkArchivedRun(id, row.inputs?.reservationId);
    if (decisionArgs && row.status !== "suspended") {
      throw Error("No open design decision. Check this delivery’s history.");
    }
    let received = false;
    if (!decisionArgs && row.status === "suspended") {
      const detail = await history("history", "get", id);
      if (
        detail.jobs.some((j: { steps: { name: string; status: string }[] }) =>
          j.steps.some((s) =>
            s.status === "waiting" && designWait.shape.stepName.safeParse(s.name).success
          )
        )
      ) {
        const design = await pendingDesign(row, pending, detail);
        if (design.state !== "decision-received") {
          throw Error("The owner has not answered this design wait.");
        }
        received = true;
      }
    }
    const rev = row.workflowName.match(pinned)?.[1];
    let lease = state.leases.find((l) => l.runId === id);
    if (rev) {
      if (!lease?.runtimeDigest || lease.id !== row.inputs?.reservationId) {
        throw Error("Missing pinned reservation");
      }
      await runtime(rev, lease.runtimeDigest);
    } else if (!lease && (decisionArgs || received)) {
      // Legacy design waits predate reservations. Use their conservative whole-repo scope.
      lease = peers.find((l) => l.runId === id);
      if (lease) state.leases.push(lease);
    }
    if (!lease || lease.workflow !== row.workflowName) {
      throw Error("No matching reservation. Inspect legacy history.");
    }
    if (
      rows.some((r) =>
        r.inputs?.workItem === lease.item && r.runId !== id && rows.indexOf(r) < rows.indexOf(row)
      )
    ) throw Error("Newer delivery exists");
    if (lease.resuming) throw Error("A resume is already in progress");
    checkPeers(peers.filter((l) => l.runId !== id), lease);
    if (decisionArgs) {
      const [wait, digest, decision, note] = response.parse(decisionArgs);
      const expected = await inspect(id, rows);
      if (expected.state === "decision-received") {
        throw Error("A decision is already recorded. Resume this run without signalling again.");
      }
      if (
        wait !== expected.waitId || digest !== expected.digest || lease.item !== expected.workItem
      ) {
        throw Error("Decision does not match the reviewed design and wait");
      }
      try {
        await history("signal", wait, "--payload", JSON.stringify({ decision, digest, note }));
      } catch {
        throw Error(
          "Could not confirm the signal. Check Swamp history and permissions before retrying.",
        );
      }
      console.error(
        "Recorded " + decision + " for " + expected.workItem + " on " + digest + ". Resuming " + id,
      );
    }
    lease.launcherPid = Deno.pid;
    delete lease.childPid;
    lease.resuming = true;
    await save(state);
    let proc;
    try {
      proc = spawn(["resume", row.workflowName, "--run", id], false);
    } catch (error) {
      delete lease.resuming;
      await save(state);
      throw error;
    }
    // A failure to persist a live child must leave the reservation in place.
    lease.childPid = proc.pid;
    await save(state);
    return proc;
  });
  const status = await proc.status;
  await locked(async () => {
    const { state } = await inventory();
    const lease = state.leases.find((l) => l.runId === id);
    if (lease) {
      delete lease.resuming;
      await save(state);
    }
  });
  return status.code;
}
export async function relay(wait: string, digest: string, decision: string, note: string) {
  const list = z.object({
    unreadableWaits: z.array(z.unknown()).length(0),
    waits: z.array(z.object({ waitId: z.string() }).passthrough()),
  }).parse(await history("waits"));
  const [target] = z.tuple([designWait]).parse(list.waits.filter((w) => w.waitId === wait));
  return await resume(target.runId, [wait, digest, decision, note]);
}

// A monitoring snapshot never takes the admission lock or grants an approval.
// Only return identifiers and timing. History can include private prompts and logs.
const progressRun = z.object({
  id: z.uuid(),
  workflowName: z.string(),
  status: z.string(),
  inputs: z.object({ workItem: z.string().min(1) }),
  jobs: z.array(z.object({
    name: z.string(),
    steps: z.array(z.object({
      name: z.string(),
      status: z.string(),
      startedAt: z.string().nullish(),
    })),
  })),
});

class WrongRun extends Error {}

export function progressSummary(id: string, raw: unknown, now = Date.now()) {
  const run = progressRun.parse(raw);
  if (run.id !== id || !deliveryName(run.workflowName)) throw new WrongRun("Wrong delivery run");
  const steps = run.jobs.flatMap((job) =>
    job.steps.flatMap((step) => {
      if (["succeeded", "pending", "skipped"].includes(step.status)) return [];
      const start = Date.parse(step.startedAt ?? "");
      const active = !finished.has(run.status) && ["running", "waiting"].includes(step.status);
      const age = active && Number.isFinite(start) && start <= now
        ? Math.floor((now - start) / 1000)
        : undefined;
      const elapsedSeconds = step.status === "running" ? age : undefined;
      return [{
        job: job.name,
        step: step.name,
        status: step.status,
        elapsedSeconds,
        waitingSeconds: step.status === "waiting" ? age : undefined,
        timingUnknown: active && age === undefined ? true : undefined,
        overFiveMinutes: elapsedSeconds === undefined ? undefined : elapsedSeconds >= 300,
      }];
    })
  );
  return { runId: id, item: run.inputs.workItem, status: run.status, steps };
}

export async function progress(
  ids: string[],
  lookup = async (id: string, signal: AbortSignal) =>
    JSON.parse(
      await output(
        "swamp",
        ["workflow", "history", "get", id, "--json", "--no-telemetry"],
        undefined,
        signal,
      ),
    ) as unknown,
  deadline = AbortSignal.timeout(180_000),
) {
  const queue = [...new Set(z.array(z.uuid()).min(1).parse(ids))];

  // Bound local CLI concurrency and avoid repeated lookups of the same delivery.
  const results = [];
  for (let i = 0; i < queue.length; i += 3) {
    results.push(
      ...await Promise.all(
        queue.slice(i, i + 3).map(async (runId) => {
          try {
            deadline.throwIfAborted();
            return progressSummary(runId, await lookup(runId, deadline));
          } catch (error) {
            const code = deadline.aborted ||
                error instanceof DOMException && ["AbortError", "TimeoutError"].includes(error.name)
              ? "timeout"
              : error instanceof WrongRun
              ? "wrong_run"
              : error instanceof z.ZodError || error instanceof SyntaxError
              ? "invalid_shape"
              : "lookup_failed";
            return { runId, status: "unknown", error: code };
          }
        }),
      ),
    );
  }
  return results;
}

export function recoveryAction(
  lease: Lease,
  rows: Index[],
  waits: Set<string | undefined>,
  live: Set<number>,
) {
  if (
    (lease.resuming && !lease.childPid) || !live.has(Deno.pid) || !lease.launcherPid ||
    live.has(lease.launcherPid) ||
    (lease.childPid && live.has(lease.childPid))
  ) throw Error("Launcher or child is active, or process ownership is unknown");
  const matches = rows.filter((r) =>
    r.runId === lease.runId || r.inputs?.reservationId === lease.id
  );
  if (lease.resuming) {
    const row = matches[0];
    if (
      matches.length !== 1 || !row || row.runId !== lease.runId ||
      row.workflowName !== lease.workflow ||
      // A recorded decision removes the wait before resume. Keep the lease and let
      // resume validate the decision and its digest against the suspended run.
      (!finished.has(row.status) && row.status !== "suspended")
    ) throw Error("Resume is active or unaccounted for");
    return "clear-resume";
  }
  if (matches.length || lease.runId || waits.size || rows.some((r) => !finished.has(r.status))) {
    throw Error("Run history, a live delivery or a pending decision prevents release");
  }
  return "release";
}

async function blockOrphan(id: string) {
  const path = ".swamp/sdlc-telemetry.sqlite";
  try {
    if (await realPath(path) !== resolve(await realPath("."), path)) {
      throw Error("Redirected rollout database");
    }
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return;
    throw e;
  }
  const db = new DatabaseSync(path);
  try {
    if (
      !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rollout_attempts'")
        .get()
    ) return;
    if (
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rollout_archives'")
        .get() &&
      db.prepare(
        "SELECT 1 FROM rollout_attempts JOIN rollout_archives USING(rollout_name) WHERE restored_at IS NULL AND reservation_id=?",
      ).get(id)
    ) return;
    db.prepare(
      `UPDATE rollout_nodes SET status='blocked',error='Interrupted before workflow history',updated_at=?
    WHERE status='running' AND workflow_run_id IS NULL AND pr_url IS NULL AND EXISTS(
      SELECT 1 FROM rollout_attempts a WHERE a.rollout_name=rollout_nodes.rollout_name
        AND a.node_id=rollout_nodes.node_id AND a.reservation_id=?)`,
    ).run(new Date().toISOString(), id);
  } finally {
    db.close();
  }
}

async function recover(id: string) {
  await locked(async () => {
    const { state, rows, pending } = await inventory();
    const lease = state.leases.find((l) => l.id === id);
    if (!lease) throw Error("Unknown reservation");
    const live = processIds(
      windows
        ? await output("tasklist", ["/FO", "CSV", "/NH"])
        : await output("/bin/ps", ["-axo", "pid="]),
    );
    const action = recoveryAction(
      lease,
      rows,
      new Set(pending.waits.map((w) => w.runId ?? w.workflowRunId)),
      live,
    );
    if (action === "clear-resume") delete lease.resuming;
    else {
      await blockOrphan(id);
      state.leases = state.leases.filter((l) => l.id !== id);
    }
    await save(state);
    console.log(action, id);
  });
}

async function main() {
  const [verb, id, ...args] = Deno.args;
  if (verb === "recover") {
    if (args.length !== 1 || args[0] !== "--confirm-stopped") {
      throw Error("Confirm stopped processes and history before recovery with --confirm-stopped");
    }
    return await recover(z.uuid().parse(id));
  }
  if (verb === "progress") {
    const summaries = await progress(Deno.args.slice(1));
    console.log(JSON.stringify(summaries));
    if (summaries.some((s) => "error" in s)) Deno.exitCode = 1;
    return;
  }
  if (verb === "review") {
    const result = await locked(async () =>
      await inspect(z.uuid().parse(id), (await inventory()).rows)
    );
    console.log(JSON.stringify(result, null, 2));
    Deno.exit(0);
  }
  if (verb === "decide") Deno.exit(await resume(z.uuid().parse(id), args));
  if (verb === "resume" && id) Deno.exit(await resume(z.uuid().parse(id)));
  if (verb !== "status") {
    throw Error(
      "Use coordinate status, progress RUN [RUN ...], review RUN, decide RUN WAIT DIGEST approve|revise|reject NOTE, or resume RUN",
    );
  }
  await locked(async () => {
    const { peers, state, rows, pending } = await inventory();
    const decisions = new Map<string, string>();
    for (const row of rows.filter((r) => r.status === "suspended")) {
      try {
        const detail = await history("history", "get", row.runId);
        const open = detail.jobs.flatMap((j: { steps: unknown[] }) => j.steps).filter((
          s: { status: string },
        ) => s.status === "waiting");
        if (
          open.some((s: { name: string }) => designWait.shape.stepName.safeParse(s.name).success)
        ) {
          decisions.set(row.runId, (await pendingDesign(row, pending, detail)).state);
        }
      } catch {
        decisions.set(row.runId, "check-history");
      }
    }
    const files = new Map<string, string[]>();
    for (const peer of peers.filter((p) => !p.readOnly && p.base)) {
      const list = await ticketFiles(peer.source, peer.item, peer.base!).catch(() => undefined);
      if (list) files.set(peer.id, list);
    }
    const overlaps = (lease: Lease) =>
      writers(peers, lease).flatMap((peer) => {
        const both = shared(files.get(peer.id) ?? [], files.get(lease.id) ?? []);
        return both.length ? [{ item: peer.item, files: both }] : [];
      });
    console.log(JSON.stringify(
      {
        maintenance: await read(maintenance) ?? null,
        active: peers.map((lease) => ({ ...lease, overlaps: overlaps(lease) })).map((
          { item, workflow, runId, scope, id, resuming, launcherPid, childPid, base, overlaps },
        ) => ({
          base,
          changedFiles: files.get(id)?.length,
          overlaps,
          launcherPid,
          childPid,
          designState: runId && decisions.get(runId),
          resuming: !!resuming,
          item,
          workflow,
          runId,
          scope,
          id,
        })),
        migrations: state.numbers.map(({ item, directory, number }) => ({
          item,
          directory,
          number,
        })),
      },
      null,
      2,
    ));
  });
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(
      error instanceof z.ZodError
        ? "Invalid decision arguments or inconsistent workflow records. Check the ticket, wait and design."
        : error instanceof Error
        ? error.message
        : "Controller operation failed.",
    );
    Deno.exit(1);
  }
}
