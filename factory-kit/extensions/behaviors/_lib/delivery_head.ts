import { z } from "npm:zod@4.3.6";
import { githubRepository } from "./delivery_modes.ts";
import { cleanHead } from "./gate_runner.ts";

const head = z.string().regex(/^[0-9a-f]{40}$/);
const proof = z.object({
  workItem: z.string(),
  budgetId: z.uuid(),
  commitSha: head,
  passed: z.boolean(),
  protectedReview: z.boolean().optional(),
  outsideReview: z.boolean().optional(),
  fullDelivery: z.boolean().optional(),
  destructive: z.boolean().optional(),
  outcomeExempt: z.boolean().default(false),
  tests: z.number().int().positive().nullable(),
  at: z.string(),
});
type Proof = z.infer<typeof proof>;

async function command(cwd: string, bin: string, args: string[]) {
  const out = await new Deno.Command(bin, {
    cwd,
    args,
    signal: AbortSignal.timeout(20000),
    stdout: "piped",
    stderr: "null",
    stdin: "null",
    env: { GH_PROMPT_DISABLED: "1", GH_HOST: "github.com", GH_HTTP_TIMEOUT: "20" },
  }).output();
  if (!out.success) throw Error("Cannot read " + bin + " evidence");
  return new TextDecoder().decode(out.stdout).trim();
}

async function receiptPath(cwd: string, id: string, store?: string) {
  const dir = store ?? await command(cwd, "git", ["rev-parse", "--absolute-git-dir"]);
  return dir + "/factory-verification-" + z.uuid().parse(id) + ".json";
}

async function digest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Finalisation requires this on-disk receipt even if the caller reports a pass.
export async function recordProof(cwd: string, receipt: Proof, store?: string) {
  const file = await receiptPath(cwd, receipt.budgetId, store);
  const tmp = file + "." + crypto.randomUUID();
  const encoded = JSON.stringify(proof.parse(receipt));
  await Deno.writeTextFile(tmp, encoded, {
    mode: 0o600,
    createNew: true,
  });
  await Deno.rename(tmp, file);
  return digest(encoded);
}
export async function requireProof(
  cwd: string,
  item: string,
  id: string,
  sha: string,
  store?: string,
  expectedDigest?: string,
) {
  const encoded = await Deno.readTextFile(await receiptPath(cwd, id, store));
  if (store && await digest(encoded) !== expectedDigest) {
    throw Error("Evidence differs from the Swamp gate receipt");
  }
  const stored = proof.parse(JSON.parse(encoded));
  if (
    !stored.passed || !stored.tests || stored.workItem !== item || stored.commitSha !== sha ||
    stored.budgetId !== id || await cleanHead(cwd) !== sha
  ) throw Error("No passing verification for this work item, run and commit");
  return stored;
}

export function matchingPR(raw: unknown, repo: string, branch: string, sha: string, base: string) {
  if (!Array.isArray(raw) || raw.length !== 1 || !head.safeParse(sha).success) return;
  const pr = raw[0];
  if (
    !base || pr?.base?.ref !== base || pr?.state !== "open" || pr.head?.ref !== branch ||
    pr.head?.sha !== sha ||
    pr.head?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() ||
    pr.base?.repo?.full_name?.toLowerCase() !== repo.toLowerCase() ||
    !Number.isSafeInteger(pr.number) || pr.number < 1
  ) return;
  return {
    prNumber: pr.number as number,
    prHeadSha: sha,
    repository: repo,
    observedAt: new Date().toISOString(),
  };
}

export async function publicationRepository(cwd: string, remote: string, expected?: string) {
  if (!/^[a-zA-Z0-9][\w.-]*$/.test(remote)) throw Error("Invalid publication remote");
  const fetch = githubRepository(await command(cwd, "git", ["remote", "get-url", "--all", remote]));
  const push = githubRepository(
    await command(cwd, "git", ["remote", "get-url", "--push", "--all", remote]),
  );
  if (fetch !== push) throw Error("Git fetch and push repositories differ");
  if (expected && fetch !== expected) {
    throw Error("Git remote differs from the configured repository");
  }
  return fetch;
}

export async function readPR(
  cwd: string,
  item: string,
  sha: string,
  base: string,
  remote = "origin",
  expected?: string,
) {
  if (!/^[a-zA-Z0-9][\w.-]*$/.test(remote)) return;
  const branch = "factory/" + item;
  try {
    if (await command(cwd, "git", ["branch", "--show-current"]) !== branch) return;
    const repo = await publicationRepository(cwd, remote, expected);
    const query = encodeURIComponent(repo.split("/")[0] + ":" + branch);
    const raw = await command(cwd, "gh", [
      "api",
      "--hostname",
      "github.com",
      "repos/" + repo + "/pulls?state=open&head=" + query + "&base=" + encodeURIComponent(base),
    ]);
    const result = matchingPR(JSON.parse(raw), repo, branch, sha, base);
    if (result && await cleanHead(cwd) === sha) return result;
  } catch {
    // A failed GitHub lookup leaves publication unconfirmed.
  }
}
