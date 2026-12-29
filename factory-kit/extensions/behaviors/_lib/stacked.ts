import { realPath, resolve } from "./platform.ts";
import { z } from "npm:zod@4.3.6";
import { githubRepository } from "./delivery_modes.ts";
import { parseRolloutManifest, type RolloutManifest } from "./rollout.ts";

export const RolloutSettings = z.object({
  manifest: z.literal("rollout.yaml"),
  resolveBranches: z.boolean().optional(),
}).strict();

const routing = z.object({
  schemaVersion: z.literal(2),
  tickets: z.object({ source: z.string().optional() }).passthrough().optional(),
  targets: z.array(
    z.object({
      name: z.string(),
      repoPath: z.string(),
      project: z.string().optional(),
      repositoryUrl: z.string().optional(),
      ticketOptions: z.record(z.string(), z.string()).optional(),
      baseBranch: z.string().default("main"),
      sourceRemote: z.string().default("origin"),
    }).passthrough(),
  ),
}).passthrough();

export type Parent = { id: string; branch: string; repository: string; remote: string };
export type Binding = {
  raw: unknown;
  permanent?: string;
  selected?: string;
  parent?: Parent;
  plan?: RolloutManifest;
};

// Only a reviewed controller manifest can select a different base. The permanent
// profile owns the checkout, remote, checks, publication rights and project.
export async function bindRollout(root: string, raw: unknown, workItem?: string): Promise<Binding> {
  const settings = z.object({ rollout: RolloutSettings.optional() }).parse(raw).rollout;
  if (!settings?.resolveBranches) return { raw };
  if (!workItem || !/^[a-z]+-[1-9][0-9]*$/.test(workItem)) {
    throw Error("Rollout branches need a ticket key such as EX-123 as the work item");
  }
  const path = resolve(root, settings.manifest);
  if (await realPath(path) !== path) throw Error("Redirected rollout manifest");
  const { manifest: plan, validation } = parseRolloutManifest(await Deno.readTextFile(path));
  if (!validation.ok) throw Error("Invalid rollout");
  const nodes = plan.nodes.filter((n) => n.ticketRef === workItem.toUpperCase());
  if (!nodes.length) return { raw, plan };
  const n = nodes[0];
  if (
    nodes.length !== 1 || n.type !== "ticket" || !n.target || !/^[a-zA-Z0-9_-]+$/.test(n.target)
  ) throw Error("Ambiguous rollout ticket");
  const spec = plan.targets[n.target];
  if (!spec) throw Error("Missing rollout checkout");
  const parsed = routing.parse(raw);
  const matches = parsed.targets.filter((t) =>
    resolve(root, t.repoPath) === resolve(root, spec.repoPath)
  );
  const t = matches[0];
  if (
    matches.length !== 1 || (parsed.tickets?.source && !t.ticketOptions) ||
    t.project !== n.ticketRef!.split("-")[0] ||
    parsed.targets.some((other) => other !== t && other.name === n.target)
  ) {
    throw Error("Expected a unique permanent rollout target in the same project");
  }
  let base = spec.baseBranch;
  let parent: Parent | undefined;
  if (n.stackOn || base !== t.baseBranch) {
    const parents = plan.nodes.filter((p) =>
      p.type === "ticket" && p.ticketRef &&
      (n.stackOn
        ? n.stackOn === p.id
        : n.dependsOn.includes(p.id) && base === "factory/" + p.ticketRef.toLowerCase())
    );
    const p = parents[0];
    const parentSpec = p?.target && plan.targets[p.target];
    if (
      parents.length !== 1 || !parentSpec || !p.ticketRef ||
      !(/^[A-Z]+-[1-9][0-9]*$/).test(p.ticketRef) ||
      p.ticketRef.split("-")[0] !== t.project ||
      resolve(root, parentSpec.repoPath) !== resolve(root, t.repoPath)
    ) {
      throw Error("Stack base must identify a direct parent in this checkout");
    }
    const branch = "factory/" + p.ticketRef.toLowerCase();
    if (base !== t.baseBranch && base !== branch) throw Error("Conflicting stack bases");
    if (!/^[a-zA-Z0-9][\w.-]*$/.test(t.sourceRemote)) throw Error("Invalid stack remote");
    parent = {
      id: p.id,
      branch,
      repository: githubRepository(t.repositoryUrl ?? ""),
      remote: t.sourceRemote,
    };
    base = branch;
  }
  return {
    raw: {
      ...parsed,
      targets: [{ ...t, name: n.target, baseBranch: base }],
    },
    permanent: t.name,
    selected: n.target,
    parent,
    plan,
  };
}

export function parentNumber(parent: Parent, row: unknown) {
  const r = z.object({
    status: z.enum(["pr-ready", "merged"]),
    branch: z.string(),
    pr_url: z.string(),
  }).parse(row);
  const url = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9][0-9]*)$/.exec(r.pr_url);
  if (!url || url[1].toLowerCase() !== parent.repository || parent.branch !== r.branch) {
    throw Error("Parent PR does not match the rollout");
  }
  return { number: url[2], merged: r.status === "merged" };
}

export function verifyParentHead(
  parent: Parent,
  expected: ReturnType<typeof parentNumber>,
  pr: unknown,
  ref: string,
) {
  const repo = z.object({ full_name: z.string() });
  const result = z.object({
    number: z.number().int().positive(),
    state: z.string(),
    merged: z.boolean(),
    head: z.object({ ref: z.string(), sha: z.string().regex(/^[0-9a-f]{40}$/), repo }),
    base: z.object({ repo }),
  }).parse(pr);
  if (
    String(result.number) !== expected.number || result.merged !== expected.merged ||
    result.state !== (expected.merged ? "closed" : "open") || result.head.ref !== parent.branch ||
    [result.base.repo, result.head.repo].some((r) =>
      r.full_name.toLowerCase() !== parent.repository
    ) ||
    ref !== result.head.sha + "\trefs/heads/" + parent.branch
  ) throw Error("Parent PR and remote head disagree. Reconcile the stack before launch.");
  return result.head.sha;
}
