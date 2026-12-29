import { DatabaseSync } from "node:sqlite";
import {
  type Binding,
  bindRollout,
  parentNumber,
  verifyParentHead,
} from "../extensions/behaviors/_lib/stacked.ts";
import { githubRepository } from "../extensions/behaviors/_lib/delivery_modes.ts";
import { deliveryName, launchDelivery, locked } from "./coordination.ts";
import { parse } from "jsr:@std/yaml@1.0.5";
import { z } from "npm:zod@4.3.6";
import { realPath, resolve } from "../extensions/behaviors/_lib/platform.ts";
import { deliveryInputs, Profile, Ticket } from "./factory.ts";
import { claim, openDb } from "./orchestrate.ts";
import { parseRolloutManifest } from "../extensions/behaviors/_lib/rollout.ts";
import { Mode } from "../extensions/behaviors/_lib/delivery_modes.ts";

const Brief = Ticket.pick({
  goal: true,
  criteria: true,
  ticketBrief: true,
  screenshots: true,
  outOfScope: true,
  appetite: true,
  complexity: true,
  watchOutFor: true,
  orderingRisk: true,
  touchesDatabase: true,
  sensitive: true,
  coordination: true,
}).required({ outOfScope: true });
export async function prepare(
  root: string,
  raw: unknown,
  key: string,
  brief: unknown,
  target?: string,
  mode?: string,
) {
  const binding = await bindRollout(root, raw, key.toLowerCase());
  if (binding.selected) {
    if (target && target !== binding.selected && target !== binding.permanent) {
      throw Error("Ticket conflicts with the rollout target");
    }
    target = binding.selected;
  }
  const profile = Profile.parse(binding.raw);
  if (profile.schemaVersion !== 2 || !profile.squeeze) {
    throw Error("Configure Squeeze in the V2 profile");
  }
  if (!/^[A-Z]+-[1-9]\d*$/.test(key)) throw Error("Expected an exact Squeeze identifier");
  const options = profile.targets.filter((t) =>
    t.project === key.split("-")[0] && t.squeeze && (!target || t.name === target)
  );
  if (options.length !== 1) throw Error("Select exactly one bound --target for " + key);
  const selected = options[0];
  const lane = Mode.parse(mode ?? profile.delivery.defaultLane ?? profile.project.defaultLane);
  const inputs = await deliveryInputs(root, binding.raw, selected.name, {
    ...Brief.parse(brief),
    issueKey: key,
    workItem: key.toLowerCase(),
    lane,
  });
  return { profile, selected, inputs, binding };
}

export function checkBinding(value: unknown, issue: string, workflow: string) {
  const ready = z.object({
    inventory: z.object({ complete: z.literal(true) }),
    projects: z.array(z.object({ key: z.string() })),
    workflows: z.array(z.string()),
    queuedOrBlockedRuns: z.array(z.object({ issueKey: z.string().nullable() })),
  }).parse(value);
  if (!ready.workflows.includes(workflow)) throw Error("Unknown Squeeze reporting workflow");
  if (!ready.projects.some((p) => p.key === issue.split("-")[0])) {
    console.error(
      "No queue assignment for this project. Hand-started runs use separate project checks.",
    );
  }
  if (ready.queuedOrBlockedRuns.some((r) => r.issueKey === issue)) {
    throw Error("Squeeze already has pending work for this issue");
  }
}
async function lookup(model: string, method: string, ...args: string[]) {
  const r = await new Deno.Command("swamp", {
    args: ["behavior", "run", model, method, ...args, "--no-telemetry", "--json"],
    stdout: "piped",
    stderr: "null",
  }).output();
  if (!r.success) throw Error("Check Squeeze access for " + model);
  const data = JSON.parse(new TextDecoder().decode(r.stdout));
  const records = data.dataArtifacts?.filter((a: { attributes: { operation: string } }) =>
    a.attributes?.operation === method
  );
  if (data.status !== "succeeded" || records?.length !== 1) throw Error("Missing Squeeze receipt");
  return records[0].attributes.value;
}
async function absent(path: string) {
  try {
    await Deno.lstat(path);
    throw Error("Existing work item. Inspect its original run instead.");
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
}
const RestartOptions = z.object({
  "--restart-from": z.uuid(),
  "--expected-head": z.string().regex(/^[a-f0-9]{40}$/),
  "--design": z.string().min(1),
  "--design-sha256": z.string().regex(/^[a-f0-9]{64}$/),
}).strict();

async function readLocal(bin: "git" | "swamp" | "gh", args: string[], cwd?: string) {
  const result = await new Deno.Command(bin, {
    args,
    cwd,
    stdout: "piped",
    stderr: "piped",
    stdin: "null",
    signal: AbortSignal.timeout(60000),
  }).output();
  if (!result.success) throw Error("Could not verify using " + bin + " " + args[0]);
  return new TextDecoder().decode(result.stdout).trim();
}

async function history(...args: string[]) {
  return JSON.parse(await readLocal("swamp", ["workflow", ...args, "--no-telemetry", "--json"]));
}

const previousRun = z.object({
  id: z.uuid(),
  workflowName: z.string(),
  status: z.enum(["failed", "cancelled", "canceled"]),
  inputs: z.record(z.string(), z.unknown()),
  jobs: z.array(z.object({
    steps: z.array(z.object({
      name: z.string(),
      status: z.string(),
      dataArtifacts: z.array(z.object({ name: z.string(), attributes: z.unknown() })).optional(),
    })),
  })),
});
// Finalize also succeeds when it records unresolved findings or an incomplete review.
// Only those outcomes, with nothing published or waiting to publish, may be restarted.
const unpublishedOutcome = z.object({
  state: z.enum(["changes-required", "review-incomplete"]),
  prReady: z.literal(false),
  awaitingPublication: z.literal(false),
  prNumber: z.undefined().optional(),
  prHeadSha: z.undefined().optional(),
  publicationCommand: z.undefined().optional(),
  verifiedSha: z.string(),
});
const runIndex = z.array(z.object({
  runId: z.uuid(),
  status: z.string(),
  startedAt: z.string(),
  workflowName: z.string(),
  inputs: z.record(z.string(), z.unknown()).nullish(),
}));
// A terminal unattended run must release its rollout slot even without a dashboard sync.
// Only reconcile the exact launcher reservation, never an older attempt at the same ticket.
export function blockStoppedDelivery(
  db: ReturnType<typeof openDb>,
  rollout: string,
  key: string,
  reservationId: string,
  list: unknown,
) {
  const work = key.toLowerCase();
  const related = runIndex.parse(list).filter((r) =>
    deliveryName(r.workflowName) &&
    (r.inputs?.workItem === work || r.inputs?.issueKey === key)
  );
  const run = related.find((r) => r.inputs?.reservationId === reservationId);
  if (
    !reservationId || !run || run.status !== "failed" || run.inputs?.lane !== "full-delivery" ||
    run.inputs.workItem !== work || run.inputs.issueKey !== key ||
    related.some((r) => r !== run && r.startedAt >= run.startedAt)
  ) return false;
  const update = db.prepare(`UPDATE rollout_nodes SET status='blocked',workflow_run_id=?,
    branch=?,updated_at=? WHERE rollout_name=? AND ticket_ref=? AND work_item=?
    AND NOT EXISTS (SELECT 1 FROM rollout_archives h WHERE h.rollout_name=rollout_nodes.rollout_name AND h.restored_at IS NULL)
    AND status='running' AND pr_url IS NULL AND (workflow_run_id=? OR (workflow_run_id IS NULL AND EXISTS(
 SELECT 1 FROM rollout_attempts a WHERE a.rollout_name=rollout_nodes.rollout_name AND a.node_id=rollout_nodes.node_id AND a.reservation_id=?)))`)
    .run(
      run.runId,
      "factory/" + work,
      new Date().toISOString(),
      rollout,
      key,
      work,
      run.runId,
      reservationId,
    );
  return update.changes === 1;
}
export function checkPrevious(
  runId: string,
  inputs: Record<string, unknown>,
  prior: unknown,
  list: unknown,
  pending: unknown,
  restartHead?: string,
  unattended = false,
) {
  const old = previousRun.parse(prior);
  if (inputs.lane === "full-delivery" && !unattended) {
    throw Error("A revised design requires an explicit Guided restart");
  }
  // Never use a restart to pass an owner's rejection or a decision the last run left to them.
  const steps = old.jobs.flatMap((j) => j.steps);
  if (
    inputs.lane === "full-delivery" &&
    (!steps.some((s) => s.name === "require-approved-design" && s.status === "succeeded") ||
      steps.some((s) =>
        s.status === "failed" && /^(check-scope-|destructive-|pin-.*review)/.test(s.name)
      ) ||
      !steps.some((s) =>
        s.name === "finalize-delivery" && s.status === "succeeded" && s.dataArtifacts?.some((a) => {
          const outcome = unpublishedOutcome.safeParse(a.attributes);
          return a.name === "outcome-state-" + inputs.workItem && outcome.success &&
            outcome.data.state === "changes-required" && outcome.data.verifiedSha === restartHead;
        })
      ))
  ) throw Error("The last run stopped for an owner decision. Use an explicit Guided restart");
  // The owner approves every restart outside Full Delivery, so it may declare images that
  // the last run left out. It cannot drop one, and an unattended restart cannot add any.
  const paths = (value: unknown) => z.array(z.string()).parse(value ?? []);
  const before = paths(old.inputs.screenshots), declared = paths(inputs.screenshots);
  const addsScreenshots = inputs.lane !== "full-delivery" &&
    before.every((path) => declared.includes(path)) &&
    declared.some((path) => !before.includes(path));
  // unattendedRestart has already traced a Guided recovery back to a Full Delivery launch.
  const laneChange = old.inputs.lane === "full-delivery" && inputs.lane === "guided" ||
    old.inputs.lane === "guided" && inputs.lane === "full-delivery";
  if (
    old.id !== runId || !deliveryName(old.workflowName) ||
    inputs.lane === "design-only" ||
    old.jobs.some((j) =>
      j.steps.some((s) =>
        /^(finalize-delivery|confirm-pr-head|require-pr-evidence)$/.test(s.name) &&
        s.status === "succeeded" &&
        !(s.name === "finalize-delivery" && s.dataArtifacts?.some((a) => {
          const outcome = unpublishedOutcome.safeParse(a.attributes);
          return a.name === "outcome-state-" + inputs.workItem && outcome.success &&
            outcome.data.verifiedSha === restartHead &&
            (outcome.data.state === "changes-required" || addsScreenshots);
        }))
      )
    )
  ) {
    throw Error(
      "Expected a stopped unpublished delivery. If its review was incomplete, resume it, " +
        "or declare the screenshots it lacked in a Guided restart",
    );
  }
  for (
    const field of [
      "issueKey",
      "workItem",
      "sourcePath",
      "worktreeRoot",
      "sourceBase",
      "sourceRemote",
      "hubProject",
      "hubWorkflow",
      "lane",
      "driver",
      "project",
      "complexity",
      "orderingRisk",
      "sensitive",
      "touchesDatabase",
      "goal",
      "criteria",
      "screenshots",
      "outOfScope",
      "watchOutFor",
      "gates",
      "formalBudgetSeconds",
    ]
  ) {
    if (field === "lane" && laneChange) continue;
    if (field === "screenshots") {
      if (addsScreenshots || JSON.stringify(before) === JSON.stringify(declared)) continue;
      throw Error(
        "Restart differs from previous screenshots. Keep the earlier paths. " +
          "Adding one needs the owner's approval in a Guided restart",
      );
    }
    // Swamp records an unset risk flag as false, which declares the same thing.
    if (
      JSON.stringify(old.inputs[field] || undefined) !== JSON.stringify(inputs[field] || undefined)
    ) {
      throw Error("Restart differs from previous " + field);
    }
  }
  const runs = runIndex.parse(list);
  const current = runs.find((r) => r.runId === runId);
  if (!current || current.status !== old.status) throw Error("Previous run status changed");
  const terminal = ["failed", "cancelled", "canceled", "skipped", "succeeded"];
  const related = new Set([runId]);
  for (const r of runs) {
    if (r.runId === runId) continue;
    if (!r.inputs?.workItem && !r.inputs?.issueKey && !terminal.includes(r.status)) {
      throw Error("Cannot identify active work");
    }
    if (r.inputs?.issueKey !== inputs.issueKey && r.inputs?.workItem !== inputs.workItem) continue;
    related.add(r.runId);
    if (!terminal.includes(r.status) || r.startedAt >= current.startedAt) {
      throw Error("Active or newer delivery for this ticket");
    }
  }
  const waits = z.object({
    unreadableWaits: z.array(z.unknown()).length(0),
    waits: z.array(z.object({ runId: z.string() })),
  }).parse(pending);
  if (waits.waits.some((w) => related.has(w.runId))) {
    throw Error("Outstanding wait for this ticket");
  }
  return z.string().parse(old.inputs.ownerDecisions ?? "");
}

const link = z.object({
  inputs: z.object({
    workItem: z.string(),
    lane: z.string(),
    restartFrom: z.union([z.uuid(), z.literal("")]).optional(),
  }),
});
// Follow saved history back to the first launch. Restarts in every mode count.
// Missing history stops the launch, so the limit cannot be lost with old runs.
async function unattendedRestart(prior: unknown, workItem: string, max: number, read: Read) {
  let run = link.parse(prior), restarts = 1;
  while (true) {
    if (run.inputs.workItem !== workItem) throw Error("Restart history names another ticket");
    if (restarts > max) {
      throw Error("Full Delivery restart limit reached (" + max + "). Report it to the owner");
    }
    if (!run.inputs.restartFrom) break;
    restarts++;
    run = link.parse(await read("history", "get", run.inputs.restartFrom));
  }
  if (run.inputs.lane !== "full-delivery") {
    throw Error("Only a ticket first launched in Full Delivery can restart unattended");
  }
}

type Read = typeof history;
export async function restartInputs(
  inputs: Awaited<ReturnType<typeof prepare>>["inputs"],
  options: Record<string, string>,
  read: Read = history,
  maxRestarts = 0,
) {
  const flags = RestartOptions.parse(options);
  const restartFrom = flags["--restart-from"], restartHead = flags["--expected-head"];
  const bytes = await Deno.readFile(flags["--design"]);
  const digest = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  if (digest !== flags["--design-sha256"]) throw Error("Revised design checksum mismatch");
  const designNoteMarkdown = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    bytes,
  );
  if (!designNoteMarkdown.trim()) throw Error("Empty design");
  const tree = resolve(inputs.worktreeRoot, inputs.workItem);
  const git = (cwd: string, ...args: string[]) =>
    readLocal("git", ["--no-optional-locks", ...args], cwd);
  const common = async (cwd: string) =>
    await realPath(await git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  if (
    await realPath(tree) !== tree ||
    await realPath(await git(tree, "rev-parse", "--show-toplevel")) !== tree ||
    await common(tree) !== await common(inputs.sourcePath) ||
    await git(tree, "symbolic-ref", "--short", "HEAD") !== "factory/" + inputs.workItem ||
    await git(tree, "rev-parse", "HEAD") !== restartHead ||
    await git(tree, "status", "--porcelain", "--untracked-files=normal")
  ) throw Error("Expected the clean pinned ticket worktree");
  const old = await read("history", "get", restartFrom);
  const unattended = inputs.lane === "full-delivery" && maxRestarts > 0;
  if (unattended) await unattendedRestart(old, inputs.workItem, maxRestarts, read);
  const ownerDecisions = checkPrevious(
    restartFrom,
    inputs,
    old,
    (await read("history", "list")).results,
    await read("waits"),
    restartHead,
    unattended,
  );
  return { restartFrom, restartHead, ownerDecisions, designNoteMarkdown };
}

async function checkParent(binding: Binding, source: string) {
  const { parent, plan } = binding;
  if (!parent || !plan) return;
  const db = new DatabaseSync(".swamp/sdlc-telemetry.sqlite", { readOnly: true });
  let row;
  try {
    row = db.prepare(
      "SELECT status,branch,pr_url FROM rollout_nodes WHERE rollout_name=? AND node_id=?",
    ).get(plan.name, parent.id);
  } finally {
    db.close();
  }
  const expected = parentNumber(parent, row);
  const url = await readLocal("git", ["remote", "get-url", "--all", parent.remote], source);
  if (githubRepository(url) !== parent.repository) throw Error("Unexpected stack repository");
  const pr = JSON.parse(
    await readLocal("gh", [
      "api",
      "--hostname",
      "github.com",
      "repos/" + parent.repository + "/pulls/" + expected.number,
    ]),
  );
  const ref = await readLocal("git", [
    "ls-remote",
    "--refs",
    parent.remote,
    "refs/heads/" + parent.branch,
  ], source);
  return verifyParentHead(parent, expected, pr, ref);
}

async function main() {
  const [key, file, ...args] = Deno.args;
  let target, mode, run = false, check = false;
  const options: Record<string, string> = {};
  while (args.length) {
    const arg = args.shift();
    if (arg === "--run") run = true;
    else if (arg === "--check") check = true;
    else if (arg === "--target" && args.length) target = args.shift();
    else if (arg === "--lane" && args.length) mode = args.shift();
    else if (arg && arg in RestartOptions.shape && !(arg in options) && args.length) {
      options[arg] = args.shift()!;
    } else throw Error("Invalid or repeated Squeeze argument");
  }
  if (!key || !file || run && check) {
    throw Error(
      "Usage: deno task squeeze KEY BRIEF.json [--target NAME] [--lane MODE] [--check | --run]",
    );
  }
  const root = await realPath(".");
  const raw = parse(await Deno.readTextFile("factory-kit.yaml"));
  const { profile, selected, inputs, binding } = await prepare(
    root,
    raw,
    key,
    JSON.parse(await Deno.readTextFile(file)),
    target,
    mode,
  );
  const plan = profile.rollout && inputs.lane !== "design-only"
    ? parseRolloutManifest(await Deno.readTextFile(profile.rollout.manifest))
    : undefined;
  if (plan && !plan.validation.ok) throw Error("Invalid rollout");
  if (plan && binding.plan && JSON.stringify(plan.manifest) !== JSON.stringify(binding.plan)) {
    throw Error("Rollout changed during launch");
  }
  const nodes = plan?.manifest.nodes.filter((n) => n.ticketRef === key) ?? [];
  if (plan && nodes.length) {
    if (nodes.length !== 1 || nodes[0].target !== selected.name) {
      throw Error("Ticket conflicts with the rollout target");
    }
    const spec = plan.manifest.targets[selected.name];
    if (
      !spec || resolve(root, spec.repoPath).toLowerCase() !== inputs.sourcePath.toLowerCase() ||
      (binding.parent?.branch ?? spec.baseBranch) !== inputs.sourceBase
    ) throw Error("Rollout checkout or branch differs from profile");
    if (plan.manifest.nodes.some((n) => n.type === "ticket" && !n.ticketRef)) {
      throw Error("Bind the rollout tickets before launch");
    }
  }
  const maxRestarts = profile.delivery.lanes?.["full-delivery"]?.maxRestarts ?? 0;
  const restart = Object.keys(options).length
    ? await restartInputs(inputs, options, history, maxRestarts)
    : undefined;
  const launch = { ...inputs, ...restart };
  if (!run && !check) {
    console.log(JSON.stringify(launch, null, 2));
    return;
  }
  const base = inputs.worktreeRoot;
  for (
    const folder of [
      resolve(root, profile.squeeze!.workRoot.split("/")[0]),
      resolve(root, profile.squeeze!.workRoot),
      base,
    ]
  ) {
    try {
      if (await realPath(folder) !== folder) throw Error("Redirected work root");
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  }
  if (!restart) await absent(resolve(base, inputs.workItem));
  await absent(resolve(root, profile.squeeze!.workRoot, key));
  await Deno.stat(resolve(inputs.sourcePath, ".git"));
  const hub = inputs.hubProject!;
  if (inputs.lane !== "design-only") {
    checkBinding(await lookup("squeeze-factory-" + hub, "ready"), key, inputs.hubWorkflow!);
  }
  const issue = await lookup("squeeze-issues-" + hub, "getIssue", "--input", "issue=" + key);
  if (issue.key !== key) throw Error("Unexpected Squeeze issue");
  if (!run) {
    if (plan) await checkParent(binding, inputs.sourcePath);
    console.log("Squeeze binding and issue verified. No delivery started.");
    return;
  }
  let reservationId = "";
  const exitCode = await launchDelivery(
    launch,
    nodes[0]?.locks ?? [],
    async (id) => {
      reservationId = id;
      if (restart) await restartInputs(inputs, options, history, maxRestarts);
      else await absent(resolve(base, inputs.workItem));
      await Deno.mkdir(base, { recursive: true, mode: 0o700 });
      if (await realPath(base) !== base) throw Error("Redirected work root");
      if (plan && nodes.length) {
        const { manifest } = plan;
        const checkedHead = await checkParent(binding, inputs.sourcePath);
        const db = openDb(".swamp/sdlc-telemetry.sqlite");
        try {
          claim(
            db,
            manifest,
            key,
            selected.name,
            inputs.lane,
            inputs.driver,
            inputs.complexity,
            !!inputs.orderingRisk,
            restart ? { ...restart, project: inputs.project } : undefined,
            id,
            checkedHead ? binding.parent?.branch : undefined,
          );
        } finally {
          db.close();
        }
        return checkedHead;
      }
      if (restart && !nodes.length) {
        await Deno.writeTextFile(
          resolve(root, ".swamp", "restart-" + restart.restartFrom),
          restart.restartHead,
          { createNew: true, mode: 0o600 },
        );
      }
    },
    restart && inputs.lane === "full-delivery" && maxRestarts > 0
      ? { parent: restart.restartFrom, head: restart.restartHead, limit: maxRestarts }
      : undefined,
  );
  if (plan && nodes.length && inputs.lane === "full-delivery" && exitCode !== 0) {
    await locked(async () => {
      const list = await history("history", "list");
      const db = openDb(".swamp/sdlc-telemetry.sqlite");
      try {
        blockStoppedDelivery(db, plan.manifest.name, key, reservationId, list.results);
      } finally {
        db.close();
      }
    });
  }
  Deno.exit(exitCode);
}
if (import.meta.main) {
  try {
    await main();
  } catch (e) {
    console.error(
      e instanceof z.ZodError
        ? "Invalid input at " + e.issues.map((i) => i.path.join(".")).join(", ")
        : e instanceof Error
        ? e.message
        : "Launch failed",
    );
    Deno.exit(1);
  }
}
