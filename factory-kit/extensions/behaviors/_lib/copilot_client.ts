import { scanReview } from "./secret_scan.ts";
import { z } from "npm:zod@4.3.6";
import { runCommand } from "./process.ts";
import {
  extractReviewVerdict,
  isCapacityError,
  readFilteredGitDiffChunks,
  reviewSection,
} from "./gemini_client.ts";

export const CopilotCliInput = z.object({
  workingDir: z.string().min(1),
  additionalDirs: z.array(z.string()).default([]),
  diffBase: z.string().optional(),
  maxDiffBytes: z.number().int().positive().default(120_000),
  model: z.string().min(1),
  readOnly: z.boolean().default(true),
  requireVerdict: z.boolean().default(false),
  prompt: z.string().min(1),
  binary: z.string().default("copilot"),
});
export type CopilotCliInput = z.infer<typeof CopilotCliInput>;

export const CopilotCallResult = z.object({
  provider: z.literal("copilot"),
  model: z.string(),
  text: z.string(),
  verdict: z.enum(["approve", "revise"]).nullable(),
  score: z.number().nullable(),
  needsRepair: z.boolean(),
  durationMs: z.number().int().nonnegative(),
  capacityStop: z.boolean(),
});
export type CopilotCallResult = z.infer<typeof CopilotCallResult>;

export const copilotDeps = {
  exec: async (
    binary: string,
    args: string[],
    cwd: string,
    stdin?: string,
    signal?: AbortSignal,
  ): Promise<{ success: boolean; code: number; stdout: string; stderr: string }> => {
    const out = await runCommand(binary, args, cwd, { stdin, signal });
    return {
      success: out.success,
      code: out.code,
      stdout: new TextDecoder().decode(out.stdout).trim(),
      stderr: new TextDecoder().decode(out.stderr).trim(),
    };
  },
};

const READ_ONLY_REVIEW_HEADER = [
  "Review in read-only mode. Leave files and repositories unchanged.",
  "Give findings by severity and a score out of 10. End with one unquoted line,",
  "Verdict: approve or Verdict: revise.",
].join("\n");

export async function callCopilotCli(
  raw: z.input<typeof CopilotCliInput>,
  signal?: AbortSignal,
  repoDir?: string,
): Promise<CopilotCallResult> {
  const input = CopilotCliInput.parse(raw);

  const base = input.readOnly && input.diffBase?.trim();
  const diff = base
    ? await readFilteredGitDiffChunks(input.workingDir, base, input.maxDiffBytes)
    : undefined;
  if (diff?.excludedFiles?.length) {
    throw Error("Binary files require review: " + diff.excludedFiles.join(", "));
  }
  if (diff?.invalidBase) throw Error("Cannot read the requested Git diff");
  if (diff && !diff.chunks.length && input.requireVerdict) {
    throw Error("No reviewable changes in the filtered diff");
  }

  const prompt = input.readOnly && input.requireVerdict
    ? `${READ_ONLY_REVIEW_HEADER}\n\n${input.prompt}`
    : input.prompt;
  await scanReview(
    [prompt, base, diff?.stat].join("\n"),
    diff?.chunks.map((c) => c.patch).join("") ?? "",
    "outbound Copilot text",
    signal,
    { repoDir },
  );
  const replies: string[] = [];
  let verdict: CopilotCallResult["verdict"] = input.requireVerdict ? "approve" : null;
  let score: number | null = null;
  const started = Date.now();
  const count = diff?.chunks.length || 1;
  for (let i = 0; i < count; i++) {
    const fullPrompt = diff?.chunks.length && base
      ? `${prompt}\n\n${reviewSection(diff, base, i)}`
      : prompt;
    const args = ["--model", input.model, "--silent"];
    for (const dir of input.additionalDirs) args.push("--add-dir", dir);
    if (!input.readOnly) args.push("--allow-all-tools");

    let res = await copilotDeps.exec(input.binary, args, input.workingDir, fullPrompt, signal);
    if (res.success && input.requireVerdict) {
      try {
        extractReviewVerdict(res.stdout);
      } catch {
        res = await copilotDeps.exec(
          input.binary,
          args,
          input.workingDir,
          fullPrompt + "\nEnd with exactly one final verdict.",
          signal,
        );
      }
    }
    if (!res.success) {
      if (isCapacityError(res.stderr + "\n" + res.stdout)) {
        return {
          provider: "copilot",
          model: input.model,
          text: "",
          verdict: null,
          score: null,
          needsRepair: false,
          durationMs: Math.max(0, Date.now() - started),
          capacityStop: true,
        };
      }
      throw new Error(
        `copilot CLI failed (exit ${res.code})`,
      );
    }
    const text = res.stdout.trim();
    if (!text) throw new Error("copilot CLI returned an empty response body");
    if (input.requireVerdict) {
      const parsed = extractReviewVerdict(text);
      if (parsed.verdict === "revise") verdict = "revise";
      if (parsed.score !== null) score = Math.min(score ?? parsed.score, parsed.score);
    }
    replies.push(count > 1 ? `### Chunk ${i + 1}/${count}\n\n${text}` : text);
  }

  return {
    provider: "copilot",
    model: input.model,
    text: replies.join("\n\n---\n\n"),
    verdict,
    score,
    needsRepair: verdict === "revise",
    durationMs: Math.max(0, Date.now() - started),
    capacityStop: false,
  };
}
