import { bindRollout } from "./stacked.ts";
import { ownerImageSection } from "./review_images.ts";
import { scanText } from "./secret_scan.ts";
import { parse } from "jsr:@std/yaml@1.0.5";
import { resolve, slashes } from "./platform.ts";
import { z } from "npm:zod@4.3.6";
import {
  DestinationFields,
  githubRepository,
  type Lane,
  LanePolicies,
  manualRepository,
} from "./delivery_modes.ts";
import { matchingPR } from "./delivery_head.ts";
import { cleanHead, GateCommand } from "./gate_runner.ts";
import { runCommand } from "./process.ts";

const gates = z.array(GateCommand.strict());
const profile = z.object({
  schemaVersion: z.literal(2),
  delivery: z.object({ lanes: LanePolicies }),
  targets: z.array(
    z.object({
      ...DestinationFields,
      stage5Gates: gates.default([]),
    }),
  ),
});
/**
 * Whether a restart needs a fresh owner decision. Only the trusted controller can let
 * Full Delivery repeat routine work. Ticket inputs cannot, and every other mode still asks.
 */
export async function restartLimit(root: string) {
  const current = profile.parse(parse(await Deno.readTextFile(resolve(root, "factory-kit.yaml"))));
  return current.delivery.lanes["full-delivery"]?.maxRestarts ?? 0;
}
export async function ownerRestart(
  root: string | undefined,
  lane: Lane | undefined,
  restartFrom: string | undefined,
) {
  if (!restartFrom) return false;
  if (lane !== "full-delivery" || !root) return true;
  return !(await restartLimit(root));
}
type Target = {
  workItem?: string;
  sourcePath?: string;
  sourceBase?: string;
  sourceRemote?: string;
  publicationGates?: unknown;
};
// A manual push and its subsequent confirmation must use the controller's
// destination even if both Git URLs changed after the initial doctor check.
export async function manualDestination(root: string | undefined, target: Target) {
  if (!root || !target.sourcePath) throw Error("Manual publication requires a controller target");
  let yaml: string;
  try {
    yaml = await Deno.readTextFile(resolve(root, "factory-kit.yaml"));
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
  const parsed = z.object({
    schemaVersion: z.union([z.literal(1), z.literal(2)]),
    targets: z.array(z.object(DestinationFields)),
  }).parse((await bindRollout(root, parse(yaml), target.workItem)).raw);
  return manualRepository(root, parsed.targets, target);
}
export async function publicationTarget(root: string | undefined, target: Target) {
  if (!root || !target.sourcePath) throw Error("Full Delivery needs a trusted controller");
  const raw = parse(await Deno.readTextFile(resolve(root, "factory-kit.yaml")));
  const p = profile.parse((await bindRollout(root, raw, target.workItem)).raw);
  const matches = p.targets.filter((t) =>
    t.repoPath && resolve(root, t.repoPath) === slashes(target.sourcePath ?? "") &&
    t.sourceRemote === target.sourceRemote &&
    t.baseBranch === target.sourceBase
  );
  const t = matches[0];
  if (
    !p.delivery.lanes["full-delivery"]?.publishPullRequest || matches.length !== 1 ||
    !t.stage5Gates.some((g) => g.kind === "test" && g.required) ||
    JSON.stringify(gates.parse(target.publicationGates)) !== JSON.stringify(t.stage5Gates)
  ) {
    throw Error(
      "Full Delivery requires explicit controller opt-in, a unique target and unchanged gates",
    );
  }
  if (!/^[a-zA-Z0-9][\w.-]*$/.test(t.sourceRemote)) throw Error("Invalid publication remote");
  return {
    repo: githubRepository(t.repositoryUrl ?? ""),
    base: t.baseBranch,
    remote: t.sourceRemote,
    source: target.sourcePath,
  };
}

type Publish = {
  cwd: string;
  workItem: string;
  sha: string;
  title: string;
  body: string;
  screenshots?: string[];
  signal?: AbortSignal;
} & Awaited<ReturnType<typeof publicationTarget>>;
type Exec = (
  bin: string,
  args: string[],
  cwd: string,
  stdin?: string,
  signal?: AbortSignal,
) => Promise<string>;
const command: Exec = async (bin, args, cwd, stdin, signal) => {
  const result = await runCommand(bin, args, cwd, {
    stdin,
    signal,
    timeoutSeconds: 60,
    env: { GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  if (!result.success) {
    throw Error(
      "Publication failed at " + bin + " " + args[0] +
        ". Check the remote and credentials before resuming.",
    );
  }
  return new TextDecoder().decode(result.stdout).trim();
};

const startEvidence = "<!-- factory-verification:start -->";
const endEvidence = "<!-- factory-verification:end -->";
function evidenceRange(body: string) {
  const start = body.indexOf(startEvidence), end = body.indexOf(endEvidence);
  if (start === -1 && end === -1) return;
  if (
    start < 0 || end < start || start !== body.lastIndexOf(startEvidence) ||
    end !== body.lastIndexOf(endEvidence)
  ) throw Error("Ambiguous Factory Kit evidence markers");
  return { start, end: end + endEvidence.length };
}

export function refreshEvidence(existing: string, fresh: string) {
  const source = evidenceRange(fresh), prior = evidenceRange(existing);
  if (!source) throw Error("Missing fresh Factory Kit evidence");
  const block = fresh.slice(source.start, source.end);
  if (!prior) return existing + "\n\n" + block;
  return existing.slice(0, prior.start) + block + existing.slice(prior.end);
}

export async function publishVerified(p: Publish, run: Exec = command, scan = scanText) {
  const { cwd, repo, sha, remote, base } = p;
  const branch = "factory/" + p.workItem;
  if (
    !/^[a-z][a-z0-9-]{0,62}$/.test(p.workItem) || !/^[0-9a-f]{40}$/.test(sha) || base === branch ||
    !p.title.trim() || !p.body.trim()
  ) throw Error("Missing or invalid PR evidence");
  const git = (...args: string[]) => run("git", args, cwd, undefined, p.signal);
  const common = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
  if (
    await git("branch", "--show-current") !== branch ||
    await git(...common) !== await run("git", common, p.source, undefined, p.signal)
  ) throw Error("Unexpected worktree or branch");
  for (const flags of [[], ["--push"]]) {
    if (githubRepository(await git("remote", "get-url", ...flags, "--all", remote)) !== repo) {
      throw Error("Wrong publication repository");
    }
  }
  const api = ["api", "--hostname", "github.com"];
  const path = "repos/" + repo + "/pulls";
  const query = path + "?state=open&head=" + encodeURIComponent(repo.split("/")[0] + ":" + branch);
  const lookup = async (confirmation?: AbortSignal) => {
    let response;
    try {
      response = await run("gh", [...api, query], cwd, undefined, confirmation ?? p.signal);
    } catch (error) {
      // A failed initial read must never be mistaken for permission to create a PR.
      if (!confirmation || p.signal?.aborted) throw error;
      return;
    }
    const raw = JSON.parse(response);
    if (!Array.isArray(raw) || raw.length > 1 || (raw.length && raw[0]?.base?.ref !== base)) {
      throw Error("Unexpected PR base or ambiguous lookup");
    }
    if (!raw.length) return;
    const matched = matchingPR(raw, repo, branch, raw[0]?.head?.sha, base);
    if (!matched) throw Error("Unexpected PR identity");
    return { ...matched, title: raw[0].title ?? "", body: raw[0].body ?? "" };
  };
  const section = ownerImageSection(p.screenshots ?? []);
  if (section && !p.body.includes(section)) throw Error("Missing owner screenshot review section");
  const existing = await lookup();
  await scan(p.title + "\n" + p.body, "PR title and description", p.signal);
  let replacement = refreshEvidence(existing?.body ?? p.body, p.body);
  if (section && !replacement.includes(section)) replacement += "\n\n" + section;
  if (existing) {
    await scan(existing.title + "\n" + existing.body, "existing PR", p.signal);
    await scan(replacement, "updated PR description", p.signal);
  }
  if (await cleanHead(cwd) !== sha) throw Error("Candidate changed before push");
  if (existing?.prHeadSha !== sha) {
    await git(
      "-c",
      "core.hooksPath=/dev/null",
      "push",
      "--no-follow-tags",
      "--recurse-submodules=no",
      remote,
      sha + ":refs/heads/" + branch,
    );
    if (!existing) {
      const head = await git("ls-remote", "--refs", remote, "refs/heads/" + branch);
      if (head !== sha + "\trefs/heads/" + branch) throw Error("Remote changed before opening PR");
      await run(
        "gh",
        [...api, "--method", "POST", path, "--input", "-"],
        cwd,
        JSON.stringify({ title: p.title, body: p.body, head: branch, base, draft: true }),
        p.signal,
      );
    }
  }
  if (existing && replacement !== existing.body) {
    const current = await lookup();
    if (!current || current.prNumber !== existing.prNumber || current.body !== existing.body) {
      throw Error("PR changed before evidence update");
    }
    const body = replacement;
    await run(
      "gh",
      [...api, "--method", "PATCH", path + "/" + current.prNumber, "--input", "-"],
      cwd,
      JSON.stringify({ body }),
      p.signal,
    );
  }
  const observed = await confirmPublishedHead(
    async (signal) => {
      const current = await lookup(signal);
      return current?.body.replaceAll("\r\n", "\n") === replacement.replaceAll("\r\n", "\n")
        ? current
        : undefined;
    },
    sha,
    p.signal,
  );
  if (await cleanHead(cwd) !== sha) throw Error("Candidate changed after publication");
  const { title, body, ...receipt } = observed;
  if (title || body) await scan(title + "\n" + body, "published PR", p.signal);
  return receipt;
}

export async function confirmPublishedHead<T extends { prHeadSha: string }>(
  lookup: (signal: AbortSignal) => Promise<T | undefined>,
  sha: string,
  signal?: AbortSignal,
  wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
) {
  const timeout = AbortSignal.timeout(30000);
  const poll = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const deadline = Date.now() + 30000;
  for (const pause of [0, 1000, 2000, 3000, 4000, 5000, 5000, 5000, 5000]) {
    signal?.throwIfAborted();
    if (pause) await wait(Math.min(pause, Math.max(0, deadline - Date.now())));
    signal?.throwIfAborted();
    if (timeout.aborted) break;
    const observed = await lookup(poll);
    if (observed?.prHeadSha === sha) return observed;
    if (Date.now() >= deadline) break;
  }
  throw Error(
    "Publication unconfirmed. Inspect the open PR and resume finalize-delivery on the same verified commit.",
  );
}
