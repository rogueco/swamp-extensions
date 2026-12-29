import { z } from "npm:zod@4.3.6";
import { fold } from "./reservations.ts";

const decoder = new TextDecoder();
async function run(cwd: string, args: string[]) {
  const out = await new Deno.Command("git", {
    cwd,
    args,
    env: { GIT_TERMINAL_PROMPT: "0" },
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(120_000),
  }).output();
  return {
    ok: out.success,
    text: decoder.decode(out.stdout).trim(),
    error: decoder.decode(out.stderr).trim().slice(0, 300),
  };
}
async function git(cwd: string, ...args: string[]) {
  const out = await run(cwd, args);
  if (!out.ok) throw Error("Base check failed at git " + args[0] + ": " + out.error);
  return out.text;
}
const names = async (cwd: string, ...args: string[]) =>
  (await git(cwd, "diff", "--name-only", "--no-renames", "-z", ...args, "--")).split("\0")
    .filter(Boolean);

const parents = (path: string) =>
  path.split("/").map((_, i, parts) => parts.slice(0, i + 1).join("/"));
/** Paths in the first list that the second also changes, including a file that became a folder. */
export function shared(theirs: string[], ours: string[]) {
  const files = new Set(ours.map(fold));
  const trees = new Set(ours.flatMap((p) => parents(fold(p))));
  return theirs.filter((p) => trees.has(fold(p)) || parents(fold(p)).some((x) => files.has(x)));
}

/** Files the base and the ticket have both changed since the ticket last included its base. */
export async function sharedChanges(cwd: string, base: string, commit: string) {
  const split = await git(cwd, "merge-base", base, commit);
  return shared(await names(cwd, split, base), await names(cwd, split, commit));
}

/** False when history was rewritten or cannot be read. */
export const descends = async (cwd: string, from: string, to: string) =>
  (await run(cwd, ["merge-base", "--is-ancestor", from, to])).ok;

/** A review survives a newer base only when nothing the ticket changed has moved underneath it. */
export async function reviewCoversBase(
  cwd: string,
  reviewed: string,
  current: string,
  commit: string,
) {
  if (reviewed === current) return true;
  if (!await descends(cwd, reviewed, current)) return false;
  const split = await git(cwd, "merge-base", reviewed, commit);
  return !shared(await names(cwd, reviewed, current), await names(cwd, split, commit)).length;
}

export const RefreshBase = z.object({
  workItem: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  workingDir: z.string().min(1),
  sourceBase: z.string().min(1).default("main"),
  sourceRemote: z.string().regex(/^(?:\.|[a-zA-Z0-9][\w.-]*)$/).default("origin"),
});
export const BaseRefresh = z.object({
  workItem: z.string(),
  // current: nothing to merge. unchecked: the remote could not be read.
  state: z.enum(["current", "merged", "conflict", "unchecked"]),
  baseRef: z.string(),
  baseSha: z.string().optional(),
  commitSha: z.string(),
  files: z.array(z.string()),
  reason: z.string().optional(),
});

/** Read the remote tip without moving the tracking branch that other deliveries compare with. */
async function remoteTip(cwd: string, remote: string, branch: string) {
  const ref = "refs/heads/" + branch, tmp = "refs/factory/tmp/" + crypto.randomUUID();
  await git(cwd, "check-ref-format", ref);
  try {
    await git(
      cwd,
      "fetch",
      "--quiet",
      "--no-write-fetch-head",
      "--no-tags",
      "--refmap=",
      remote,
      "+" + ref + ":" + tmp,
    );
    return await git(cwd, "rev-parse", "--verify", tmp + "^{commit}");
  } finally {
    await run(cwd, ["update-ref", "-d", tmp]);
  }
}

/** Merge the target branch when it changed the ticket's files. Leave a conflict for the builder. */
export async function refreshBase(
  raw: z.input<typeof RefreshBase>,
  commitSha: string,
): Promise<z.infer<typeof BaseRefresh>> {
  const { workItem, workingDir: cwd, sourceBase, sourceRemote } = RefreshBase.parse(raw);
  const local = sourceRemote === ".";
  const baseRef = local ? sourceBase : sourceRemote + "/" + sourceBase;
  const tracking = "refs/remotes/" + baseRef;
  const result = { workItem, baseRef, commitSha, files: [] as string[] };
  let tip: string;
  try {
    tip = local
      ? await git(cwd, "rev-parse", "--verify", "--end-of-options", sourceBase + "^{commit}")
      : await remoteTip(cwd, sourceRemote, sourceBase);
  } catch (e) {
    // Being offline must not discard finished work. The final receipts still name their base.
    return { ...result, state: "unchecked", reason: e instanceof Error ? e.message : "" };
  }
  const files = await sharedChanges(cwd, tip, commitSha);
  if (!files.length) return { ...result, state: "current", baseSha: tip };
  if (!local) {
    // Later checks and reviews compare with the tracking branch, so it must include this tip.
    const old = await run(cwd, ["rev-parse", "--verify", "--quiet", tracking]);
    if (!old.ok || !await descends(cwd, tip, old.text)) {
      await run(cwd, ["update-ref", tracking, tip, old.ok ? old.text : "0".repeat(40)]);
    }
    const now = await git(cwd, "rev-parse", "--verify", tracking);
    if (!await descends(cwd, tip, now)) throw Error("Could not update " + baseRef);
    tip = now;
  }
  const merge = await run(cwd, [
    "-c",
    "core.hooksPath=/dev/null",
    "merge",
    "--quiet",
    "--no-ff",
    "-m",
    "Merge " + baseRef + " into factory/" + workItem,
    tip,
  ]);
  if (merge.ok) {
    return {
      ...result,
      state: "merged",
      baseSha: tip,
      files,
      commitSha: await git(cwd, "rev-parse", "HEAD"),
    };
  }
  const conflicts = await names(cwd, "--diff-filter=U");
  await run(cwd, ["merge", "--abort"]);
  if (
    await git(cwd, "rev-parse", "HEAD") !== commitSha ||
    await git(cwd, "status", "--porcelain")
  ) throw Error("Could not restore the ticket branch after a failed merge");
  if (!conflicts.length) throw Error("Could not merge " + baseRef + ": " + merge.error);
  return { ...result, state: "conflict", baseSha: tip, files: conflicts };
}
