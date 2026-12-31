import { realPath, windows } from "./platform.ts";
import { scanReview } from "./secret_scan.ts";
import {
  imageInstructions,
  reviewCoverage,
  type ReviewImage,
  Screenshots,
  writeImages,
} from "./review_images.ts";
import { DEFAULT_PROVIDER_CATALOG as catalog, Reviewer, Unavailable } from "./orchestration.ts";
import { runCommand } from "./process.ts";
import { z } from "npm:zod@4.3.6";

export const GeminiRequestInput = z.object({
  apiKey: z.string().min(1).meta({ sensitive: true }),
  model: z.string().default(catalog.google.flagship),
  systemInstruction: z.string().min(1),
  prompt: z.string().min(1),
  endpointBase: z
    .string()
    .url()
    .default("https://generativelanguage.googleapis.com/v1beta/models"),
});
export type GeminiRequestInput = z.infer<typeof GeminiRequestInput>;

const tokenCount = z.number().int().nonnegative().nullable();
const ReviewUsage = z.object({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  cacheReadTokens: tokenCount.optional(),
  cacheWriteTokens: tokenCount.optional(),
  reasoningOutputTokens: tokenCount.optional(),
  numTurns: tokenCount.optional(),
  costUsd: z.number().nonnegative().nullable().optional(),
});
type ReviewUsage = z.infer<typeof ReviewUsage>;

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function reportedUsage(u: Record<string, unknown> = {}): ReviewUsage {
  const price = u.cost_usd ?? u.costUsd;
  return {
    inputTokens: count(u.input_tokens ?? u.inputTokens),
    outputTokens: count(u.output_tokens ?? u.outputTokens),
    cacheReadTokens: count(u.cache_read_input_tokens ?? u.cache_read_tokens ?? u.cacheReadTokens),
    cacheWriteTokens: count(
      u.cache_creation_input_tokens ?? u.cache_write_tokens ?? u.cacheWriteTokens,
    ),
    reasoningOutputTokens: count(u.reasoning_output_tokens ?? u.reasoningOutputTokens),
    numTurns: count(u.num_turns ?? u.numTurns),
    costUsd: typeof price === "number" && Number.isFinite(price) && price >= 0 ? price : null,
  };
}

// A partial chunk sum cannot be presented as usage for the entire review.
export function sumReviewUsage(parts: ReviewUsage[]): ReviewUsage {
  function sum(key: keyof ReviewUsage) {
    let total = 0;
    for (const part of parts) {
      const value = part[key];
      if (value == null) return null;
      total += value;
    }
    return parts.length ? total : null;
  }
  return {
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    cacheReadTokens: sum("cacheReadTokens"),
    cacheWriteTokens: sum("cacheWriteTokens"),
    numTurns: sum("numTurns"),
    costUsd: sum("costUsd"),
    reasoningOutputTokens: sum("reasoningOutputTokens"),
  };
}

function promptUsage(total: unknown, cached: unknown) {
  const input = count(total);
  const reads = count(cached);
  if (input != null && reads != null && reads > input) {
    return { inputTokens: null, cacheReadTokens: null };
  }
  return { inputTokens: input == null ? null : input - (reads ?? 0), cacheReadTokens: reads };
}

export function parseCodexReview(stdout: string) {
  let text = "";
  let complete = false;
  const turns: ReviewUsage[] = [];
  for (const line of stdout.trim().split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      throw Error("Invalid Codex review JSON event");
    }
    if (event.type === "turn.failed") throw Error("Codex review failed");
    if (event.type === "turn.started") {
      complete = false;
      text = "";
    }
    if (event.type === "item.completed" && event.item?.type === "agent_message") {
      text = typeof event.item.text === "string" ? event.item.text.trim() : "";
      complete = false;
    }
    if (event.type === "turn.completed") {
      const u = event.usage ?? {};
      turns.push({
        ...reportedUsage(u),
        ...promptUsage(u.input_tokens, u.cached_input_tokens),
        numTurns: 1,
      });
      complete = true;
    }
  }
  if (!complete || !text) throw Error("Incomplete Codex review");
  return { text, ...sumReviewUsage(turns) };
}

function reviewTotals(parts: Array<ReviewUsage & { model: string }>) {
  const models = [...new Set(parts.map((p) => p.model))];
  return {
    ...sumReviewUsage(parts),
    ...(models.length > 1
      ? {
        byModel: Object.fromEntries(models.map((model) => [
          model,
          sumReviewUsage(parts.filter((p) => p.model === model)),
        ])),
      }
      : {}),
  };
}

export const GeminiCallResult = ReviewUsage.extend({
  byModel: z.record(z.string(), ReviewUsage).optional(),
  provider: z.enum(["google", "openai", "anthropic"]).default("google"),
  model: z.string(),
  text: z.string(),
  durationMs: z.number().int().nonnegative(),
  capacityStop: z.boolean(),
  unavailable: z.array(Unavailable).default([]),
  noReviewer: z.boolean().default(false),
  excludedFiles: z.array(z.string()).optional(),
  reviewedScreenshots: Screenshots.optional(),
  revisionRequested: z.boolean().optional(),
  reviewedFiles: z.array(z.string()).default([]),
  truncatedFiles: z.array(z.string()).default([]),
  chunkCount: z.number().int().nonnegative().default(1),
  reviewIncomplete: z.boolean().default(false),
  aggregatedVerdict: z.enum(["approve", "revise"]).optional(),
  aggregatedScore: z.number().nullable().optional(),
});
export type GeminiCallResult = z.infer<typeof GeminiCallResult>;

export const AgyCliInput = z.object({
  screenshots: Screenshots.optional(),
  reviewers: z.array(Reviewer).min(1).optional(),
  workingDir: z.string().min(1),
  additionalDirs: z.array(z.string()).default([]),
  diffBase: z.string().trim().min(1),
  maxDiffBytes: z.number().int().positive().default(120_000),
  model: z.string().optional(),
  effort: z.enum(["low", "medium", "high", "xhigh", "max"]).default("medium"),
  mode: z.enum(["plan", "auto", "accept-edits"]).default("plan"),
  prompt: z.string().min(1),
  binary: z.string().default("agy"),
});
export type AgyCliInput = z.infer<typeof AgyCliInput>;

export const DIFF_EXCLUDE_PATHSPECS: string[] = [];

export interface DiffChunk {
  files: string[];
  patch: string;
}

/** Keep whole files together when possible. The limit counts UTF-8 patch bytes. */
export function chunkDiffByFile(
  patch: string,
  maxBytes = 120_000,
): { chunks: DiffChunk[]; reviewedFiles: string[]; truncatedFiles: string[] } {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw Error("Invalid diff byte limit");
  const chunks: DiffChunk[] = [];
  const reviewedFiles: string[] = [];
  const encoder = new TextEncoder();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let size = 0;
  for (const section of patch.split(/(?=^diff --git )/m)) {
    if (!section.trim()) continue;
    const file = section.match(/^diff --git a\/(.+?) b\/(.+?)$/m)?.[2] ?? "unknown";
    reviewedFiles.push(file);
    const bytes = encoder.encode(section);
    if (size && size + bytes.length <= maxBytes) {
      const last = chunks[chunks.length - 1];
      last.files.push(file);
      last.patch += section;
      size += bytes.length;
      continue;
    }

    for (let start = 0; start < bytes.length;) {
      let end = Math.min(start + maxBytes, bytes.length);
      if (end < bytes.length) {
        // Prefer complete lines. A single long line may need multiple UTF-8 slices.
        const newline = bytes.subarray(start, end).lastIndexOf(10);
        if (newline >= 0) end = start + newline + 1;
        else while (end > start && (bytes[end] & 0xc0) === 0x80) end--;
        if (end === start) throw Error("Diff byte limit is smaller than a character");
      }
      chunks.push({ files: [file], patch: decoder.decode(bytes.subarray(start, end)) });
      size = end - start;
      start = end;
    }
  }
  return { chunks, reviewedFiles, truncatedFiles: [] };
}

export async function readFilteredGitDiffChunks(
  workingDir: string,
  diffBase: string,
  maxBytes = 120_000,
  screenshots: string[] = [],
): Promise<{
  images?: ReviewImage[];
  stat: string;
  chunks: DiffChunk[];
  reviewedFiles: string[];
  truncatedFiles: string[];
  excludedFiles?: string[];
  invalidBase: boolean;
}> {
  const runGit = async (args: string[]) => {
    const out = await new Deno.Command("git", {
      args: ["-C", workingDir, ...args],
      stdout: "piped",
      stderr: "piped",
    }).output();
    return {
      ok: out.success,
      stdout: new TextDecoder().decode(out.stdout),
    };
  };

  const baseCheck = await runGit(["merge-base", "--", diffBase, "HEAD"]);
  if (!baseCheck.ok || !/^[a-f0-9]{40}$/.test(baseCheck.stdout.trim())) {
    return { stat: "", chunks: [], reviewedFiles: [], truncatedFiles: [], invalidBase: true };
  }

  const coverage = await reviewCoverage(workingDir, baseCheck.stdout.trim(), "HEAD", screenshots);
  const statRes = await runGit([
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--stat",
    baseCheck.stdout.trim(),
    "HEAD",
  ]);
  const patchRes = await runGit([
    "diff",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    baseCheck.stdout.trim(),
    "HEAD",
    "--",
    ".",
    ...DIFF_EXCLUDE_PATHSPECS,
  ]);
  if (!statRes.ok || !patchRes.ok) {
    return { stat: "", chunks: [], reviewedFiles: [], truncatedFiles: [], invalidBase: true };
  }
  const stat = statRes.stdout.trim();
  const patch = patchRes.stdout;
  if (!stat && !patch) {
    return { stat: "", chunks: [], reviewedFiles: [], truncatedFiles: [], invalidBase: false };
  }
  const chunked = chunkDiffByFile(patch, maxBytes);
  return { stat, ...chunked, ...coverage, invalidBase: false };
}

export function reviewSection(
  diff: Awaited<ReturnType<typeof readFilteredGitDiffChunks>>,
  base: string,
  index: number,
) {
  const { files, patch } = diff.chunks[index];
  const header = diff.chunks.length > 1
    ? `## Review Chunk ${index + 1} of ${diff.chunks.length} (${
      files.join(", ")
    })\nReview this part of the patch. Large files can span chunks.\n\n`
    : "";
  return `## Committed Diff Stat (${base}...HEAD)\n\`\`\`\n${diff.stat}\n\`\`\`\n\n${header}## Filtered Diff\n\`\`\`diff\n${patch}\n\`\`\``;
}

/** The reviewer could not deliver a review. A change request never raises this. */
class ReviewerUnavailable extends Error {
  constructor(readonly reason: Unavailable["reason"]) {
    super("Reviewer unavailable: " + reason);
  }
}

// Read only the output of a failed run, and keep none of it.
function whyUnavailable(code: number, said: string): Unavailable["reason"] {
  if (code === 127) return "not installed";
  if (code === 124) return "timed out";
  if (
    isCapacityError(said) ||
    /(?:hit|reached) your (?:[\w-]+ ){0,3}limit|(?:limit|quota) reached|credit balance is too low/i
      .test(said)
  ) return "out of usage";
  if (
    /not logged in|\/login\b|authenticat|unauthori[sz]ed|invalid api key|session expired|sign in again|\b401\b/i
      .test(said)
  ) return "signed out";
  if (
    /\bmodel\b.{0,80}\bnot (?:exist|found|supported|available)|unknown model|model_not_found/is
      .test(said)
  ) return "model not available";
  return "stopped with an error";
}

export function parseAgyJsonOutput(
  stdout: string,
  fallbackModel = catalog.google.flagship,
): {
  text: string;
  model: string;
} & ReviewUsage {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("agy CLI returned empty stdout");
  }
  let parsed: {
    status?: string;
    response?: string;
    result?: string;
    text?: string;
    model?: string;
    error?: string;
    usage?: Record<string, unknown>;
  };
  try {
    // agy can print a warning before its JSON response.
    const start = trimmed.search(/^[ \t]*\{/m);
    parsed = JSON.parse(start < 0 ? trimmed : trimmed.slice(start));
  } catch {
    if (isCapacityError(trimmed)) throw new ReviewerUnavailable("out of usage");
    throw new Error("agy CLI returned non-JSON output");
  }

  if (parsed.status && parsed.status !== "SUCCESS") {
    throw new ReviewerUnavailable(
      whyUnavailable(1, `status=${parsed.status}\n${parsed.error ?? ""}`),
    );
  }

  const text = (parsed.response ?? parsed.result ?? parsed.text ?? "").trim();
  if (!text) {
    throw new Error("agy CLI returned an empty response body (cannot pass as a valid review)");
  }

  return {
    text,
    model: parsed.model ?? fallbackModel,
    ...reportedUsage(parsed.usage ?? {}),
  };
}

export function parseClaudeReview(stdout: string, model: string) {
  const reply = JSON.parse(stdout);
  const text = typeof reply?.result === "string" ? reply.result.trim() : "";
  if (reply?.is_error) throw new ReviewerUnavailable(whyUnavailable(1, text));
  if (!text) throw Error("Claude returned an empty review");
  const { usage, num_turns, total_cost_usd: cost_usd } = reply;
  return { text, model, ...reportedUsage({ ...usage, num_turns, cost_usd }) };
}

export interface ParsedReviewVerdict {
  verdict: "approve" | "revise";
  score: number | null;
}

/** The reply without fenced text, Markdown emphasis or heading marks. */
function plainLines(text: string) {
  let fenced = false;
  return text.trim().split(/\r?\n/).map((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      return "";
    }
    return fenced ? "" : line.replaceAll("**", "").replace(/^#+\s*/, "").trim();
  });
}

/** The verdict line, when there is exactly one and nothing follows it. */
function finalVerdictLine(lines: string[]) {
  const decisions = lines.filter((line) => /^verdict\s*[:\-–—]/i.test(line));
  return decisions.length === 1 && decisions[0] === lines.at(-1) ? decisions[0] : undefined;
}

/** True when the reviewer says that it did not do the review. That is never a verdict on the code. */
export function reviewDeclined(text: string): boolean {
  return /^verdict\s*[:\-–—]\s*not reviewed\.?$/i.test(finalVerdictLine(plainLines(text)) ?? "");
}

/** Accept one result object or a single final, unquoted verdict line. */
export function extractReviewVerdict(text: string): ParsedReviewVerdict {
  const trimmed = text.trim();
  if (!trimmed) {
    throw new Error("Review response is empty; cannot determine verdict.");
  }

  // Quoted examples and intermediate verdicts are not reviewer decisions.
  const json = trimmed.replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1");
  let verdict: string | undefined, score: number | null = null;
  if (json.startsWith("{")) {
    // Count decoded property names before JSON.parse discards duplicate keys.
    const keys = Array.from(json.matchAll(/("(?:[^"\\]|\\.)*")\s*:/g), (m) => JSON.parse(m[1]));
    if (keys.filter((k) => k === "verdict").length !== 1) {
      throw Error("Missing or ambiguous verdict");
    }
    const value = JSON.parse(json);
    if (typeof value?.verdict === "string") verdict = value.verdict.trim().toLowerCase();
    if (typeof value?.score === "number") score = value.score;
  } else {
    const lines = plainLines(trimmed);
    const pattern =
      /^verdict\s*[:\-–—]\s*(approve|approved|revise|changes requested|pass|fail)\b(?:\s*[\[(]?\s*(?:score\s*[:\-–—]?\s*)?\d+(?:\.\d+)?\s*\/\s*10[\])]?)?\.?$/i;
    verdict = finalVerdictLine(lines)?.match(pattern)?.[1].toLowerCase();
    const found = lines.join("\n").match(/\bscore\s*[:\-–—]?\s*(\d+(?:\.\d+)?)/i);
    if (found) score = Number(found[1]);
  }
  if (verdict && /^(approve|approved|pass)$/.test(verdict)) return { verdict: "approve", score };
  if (verdict && /^(revise|changes requested|fail)$/.test(verdict)) {
    return { verdict: "revise", score };
  }
  throw Error("Review contained no explicit APPROVE/REVISE verdict or conflicting decisions.");
}

/** Undefined when the reviewer gave no clear decision. */
export function readableVerdict(text: string): ParsedReviewVerdict["verdict"] | undefined {
  try {
    return extractReviewVerdict(text).verdict;
  } catch {
    return undefined;
  }
}

export interface AggregatedChunkVerdict {
  verdict: "approve" | "revise";
  score: number | null;
  chunkVerdicts: ParsedReviewVerdict[];
  reviewIncomplete: boolean;
}

/** Every chunk must approve. The lowest reported score carries through. */
export function aggregateChunkVerdicts(rawChunkTexts: string[]): AggregatedChunkVerdict {
  if (rawChunkTexts.length === 0) {
    return { verdict: "revise", score: null, chunkVerdicts: [], reviewIncomplete: true };
  }
  const chunkVerdicts: ParsedReviewVerdict[] = [];
  let anyRevise = false;
  let reviewIncomplete = false;
  let minScore: number | null = null;

  for (const raw of rawChunkTexts) {
    try {
      const parsed = extractReviewVerdict(raw);
      chunkVerdicts.push(parsed);
      if (parsed.verdict !== "approve") anyRevise = true;
      if (parsed.score !== null) {
        minScore = minScore === null ? parsed.score : Math.min(minScore, parsed.score);
      }
    } catch {
      reviewIncomplete = true;
      anyRevise = true;
      chunkVerdicts.push({ verdict: "revise", score: null });
    }
  }

  return {
    verdict: anyRevise || reviewIncomplete ? "revise" : "approve",
    score: minScore,
    chunkVerdicts,
    reviewIncomplete,
  };
}

const NO_TOOLS_HEADER = [
  "Review the supplied evidence in one response without tools.",
  "Give findings by severity and a score out of 10. End with one unquoted line,",
  "Verdict: approve or Verdict: revise. If you could not do the review, say why and end with",
  "Verdict: not reviewed.",
].join("\n");

export function isCapacityError(text: string): boolean {
  return /\b(?:quota (?:has been )?(?:exceeded|exhausted)|rate[- ]limit(?:ed| exceeded)?|usage limit|out of usage|(?:out of|insufficient|no remaining) credits?|credits? exhausted|resource_exhausted|too many requests)\b|(?:^|HTTP(?:\/[\d.]+)?\s+|status[:= ]+|error[:= ]+)429\b/im
    .test(text);
}

// A new session must not inherit the caller's session, API keys or provider settings.
const FRESH_SESSION_ENV = [
  "PATH",
  "HOME",
  "TMPDIR",
  "USER",
  "LANG",
  "LC_ALL",
  "SHELL",
  "TERM",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "CLAUDE_CONFIG_DIR",
  // Windows programs cannot start or find their own sign-in without these.
  ...(windows
    ? [
      "SYSTEMROOT",
      "SYSTEMDRIVE",
      "COMSPEC",
      "PATHEXT",
      "USERPROFILE",
      "USERNAME",
      "APPDATA",
      "LOCALAPPDATA",
      "PROGRAMDATA",
      "PROGRAMFILES",
      "TEMP",
      "TMP",
    ]
    : []),
];

export const reviewCliDeps = {
  run: async (
    binary: string,
    args: string[],
    cwd: string,
    stdin?: string,
    signal?: AbortSignal,
    freshSession = false,
  ): Promise<{ success: boolean; code: number; stdout: string; stderr: string }> => {
    try {
      const env = freshSession
        ? Object.fromEntries(FRESH_SESSION_ENV.flatMap((name) => {
          const value = Deno.env.get(name);
          return value === undefined ? [] : [[name, value]];
        }))
        : undefined;
      const out = await runCommand(binary, args, cwd, {
        stdin,
        signal,
        env,
        clearEnv: freshSession,
      });
      return {
        success: out.success,
        code: out.code,
        stdout: new TextDecoder().decode(out.stdout).trim(),
        stderr: new TextDecoder().decode(out.stderr).trim(),
      };
    } catch (err) {
      signal?.throwIfAborted();
      return {
        success: false,
        code: 127,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      };
    }
  },
};

type Reply = ReviewUsage & { model: string; text: string };
type Candidate = Reviewer & {
  opensImages: boolean;
  /** The longest prompt this reviewer reads in full, when it has a limit. */
  inputBytes?: number;
  ask: (prompt: string, images: ReviewImage[]) => Promise<Reply>;
};

/**
 * agy 1.6.4 reads about the first 192,000 bytes of its input. It drops the rest without failing, so
 * a longer prompt would be reviewed with its last part, the code, missing.
 */
const AGY_INPUT_BYTES = 185_000;
/** Below this, a large change would be split into too many small parts to review well. */
const MIN_DIFF_BYTES = 30_000;
const byteLength = (text: string) => new TextEncoder().encode(text).length;

/** Every call starts a new session, so a reviewer never sees the builder's context. */
function cliCandidate(input: AgyCliInput, reviewer: Reviewer, signal?: AbortSignal): Candidate {
  const { provider, model } = reviewer;
  const answer = async (
    binary: string,
    args: string[],
    cwd: string,
    prompt: string,
    read: (stdout: string) => Reply,
    freshSession = false,
  ) => {
    const out = await reviewCliDeps.run(binary, args, cwd, prompt, signal, freshSession);
    if (!out.success) {
      // Codex prints the code it has read as item events. They do not explain the failure.
      const events = out.stdout.replaceAll(/^\{"type":"item\..*$/gm, "");
      throw new ReviewerUnavailable(whyUnavailable(out.code, out.stderr + "\n" + events));
    }
    try {
      return read(out.stdout);
    } catch (err) {
      if (err instanceof ReviewerUnavailable) throw err;
      throw new ReviewerUnavailable("no usable reply");
    }
  };
  const withImages = async (
    images: ReviewImage[],
    use: (folder: string, paths: string[]) => Promise<Reply>,
  ) => {
    const folder = await realPath(await Deno.makeTempDir({ prefix: "factory-review-" }));
    try {
      return await use(folder, await writeImages(folder, images));
    } finally {
      await Deno.remove(folder, { recursive: true });
    }
  };
  if (provider === "openai") {
    return {
      ...reviewer,
      opensImages: true,
      ask: (prompt, images) =>
        withImages(images, (_folder, paths) =>
          answer(
            "codex",
            [
              "exec",
              "--model",
              model,
              "--sandbox",
              "read-only",
              "--ephemeral",
              "--json",
              ...paths.flatMap((path) => ["--image", path]),
              "-",
            ],
            input.workingDir,
            images.length ? prompt + "\n" + imageInstructions(images) : prompt,
            (stdout) => ({ model, ...parseCodexReview(stdout) }),
          )),
    };
  }
  if (provider === "anthropic") {
    return {
      ...reviewer,
      opensImages: true,
      // The working folder holds only the declared screenshots, the one thing it may open.
      ask: (prompt, images) =>
        withImages(images, (folder, paths) =>
          answer(
            "claude",
            [
              "-p",
              "--output-format",
              "json",
              "--model",
              model,
              "--effort",
              input.effort,
              "--no-session-persistence",
              "--safe-mode",
              "--restricted",
              "--strict-mcp-config",
              "--tools",
              paths.length ? "Read" : "",
            ],
            folder,
            images.length
              ? prompt + "\nUse the Read tool for these files only.\n" +
                imageInstructions(images, paths)
              : prompt,
            (stdout) => parseClaudeReview(stdout, model),
            true,
          )),
    };
  }
  return {
    ...reviewer,
    // agy takes text only.
    opensImages: false,
    inputBytes: AGY_INPUT_BYTES,
    ask: (prompt) =>
      answer(
        input.binary,
        [
          // agy 1.6.3 rejects an empty --print value. Piped stdin alone selects print mode.
          "--input-format",
          "text",
          "--mode",
          input.mode,
          "--effort",
          input.effort,
          "--disable-slash-commands",
          "--output-format",
          "json",
          "--model",
          model,
          ...input.additionalDirs.flatMap((dir) => ["--add-dir", dir]),
        ],
        input.workingDir,
        prompt,
        (stdout) => parseAgyJsonOutput(stdout, model),
      ),
  };
}

/** Ask each reviewer in turn. Move on only when one is unavailable, never over its verdict. */
export function callAgyCli(
  raw: z.input<typeof AgyCliInput>,
  signal?: AbortSignal,
  repoDir?: string,
): Promise<GeminiCallResult> {
  const input = AgyCliInput.parse(raw);
  const reviewers = input.reviewers ?? [
    { provider: "google", model: input.model?.trim() || catalog.google.flagship },
    { provider: "openai", model: catalog.openai.default },
  ];
  return reviewDiff(
    input,
    reviewers.map((reviewer) => cliCandidate(input, reviewer, signal)),
    signal,
    repoDir,
  );
}

/** API access has one reviewer and no stand-ins. */
export function callApiReview(
  raw: z.input<typeof AgyCliInput>,
  apiKey: string,
  systemInstruction: string,
  signal?: AbortSignal,
  repoDir?: string,
) {
  const input = AgyCliInput.parse(raw);
  const model = input.model?.trim() || catalog.google.flagship;
  return reviewDiff(
    input,
    [{
      provider: "google",
      model,
      opensImages: true,
      ask: async (prompt, images) => {
        const reply = await callGemini(
          {
            apiKey,
            systemInstruction,
            model,
            prompt: images.length ? prompt + "\n" + imageInstructions(images) : prompt,
          },
          signal,
          images,
        );
        if (reply.capacityStop) throw new ReviewerUnavailable("out of usage");
        // A verdict from a reply that was cut off cannot be trusted.
        return reply.reviewIncomplete
          ? { ...reply, text: reply.text + "\n[Reply cut off]" }
          : reply;
      },
    }],
    signal,
    repoDir,
    systemInstruction,
  );
}

const quoted = (text: string) => text.split("\n").map((line) => "> " + line).join("\n");

async function reviewDiff(
  input: AgyCliInput,
  candidates: Candidate[],
  signal?: AbortSignal,
  repoDir?: string,
  system = "",
): Promise<GeminiCallResult> {
  const started = Date.now();
  const diffData = await readFilteredGitDiffChunks(
    input.workingDir,
    input.diffBase,
    input.maxDiffBytes,
    input.screenshots,
  );
  if (diffData.invalidBase) {
    throw new Error(
      `Invalid git diffBase "${input.diffBase}" in ${input.workingDir}; refusing to review an empty diff.`,
    );
  }
  // Check the whole contextual patch before sending even the first chunk.
  await scanReview(
    [
      system,
      input.prompt,
      input.diffBase,
      diffData.stat,
      ...(diffData.images ?? []).map((i) => i.path),
    ].join("\n"),
    diffData.chunks.map((c) => c.patch).join(""),
    "outbound reviewer text",
    signal,
    { repoDir },
  );
  // Split the change so each part fits beside the ticket and the earlier findings. The file names
  // are counted once in full, the most that any part's heading can list.
  const shortestInput = Math.min(...candidates.map((c) => c.inputBytes ?? Infinity));
  const room = shortestInput - byteLength(
    [NO_TOOLS_HEADER, input.prompt, diffData.stat, diffData.reviewedFiles.join(", ")].join("\n"),
  ) - 1_000;
  const chunks = room >= MIN_DIFF_BYTES && room < input.maxDiffBytes
    ? chunkDiffByFile(diffData.chunks.map((c) => c.patch).join(""), room).chunks
    : diffData.chunks;
  const partPrompt = (i: number) =>
    `${NO_TOOLS_HEADER}\n\n${input.prompt}\n\n${
      reviewSection({ ...diffData, chunks }, input.diffBase, i)
    }`;
  const longestPrompt = Math.max(0, ...chunks.map((_, i) => byteLength(partPrompt(i))));
  const images = diffData.images ?? [];
  const usageParts: Array<ReviewUsage & { model: string }> = [];
  const unavailable: Unavailable[] = [];
  // A reviewer that stops part-way leaves its findings, and any change request still counts.
  const unfinished: string[] = [];
  let revisionRequested = false;
  const result = () => ({
    durationMs: Math.max(0, Date.now() - started),
    ...reviewTotals(usageParts),
    unavailable,
    revisionRequested,
    reviewedScreenshots: [...new Set(images.map((image) => image.path))],
    excludedFiles: diffData.excludedFiles,
    reviewedFiles: diffData.reviewedFiles,
    truncatedFiles: diffData.truncatedFiles,
    chunkCount: chunks.length,
  });

  for (const { provider, model, opensImages, inputBytes = Infinity, ask } of candidates) {
    if (images.length && !opensImages) {
      unavailable.push({ provider, model, reason: "cannot open screenshots" });
      continue;
    }
    // Never ask for a verdict on code the reviewer would not receive.
    if (longestPrompt > inputBytes) {
      unavailable.push({ provider, model, reason: "input too long" });
      continue;
    }
    const replies: string[] = [];
    let answeredBy = model;
    try {
      for (let i = 0; i < chunks.length; i++) {
        const prompt = partPrompt(i);
        const send = async (text: string) => {
          const reply = await ask(text, i === 0 ? images : []);
          usageParts.push(reply);
          answeredBy = reply.model;
          replies[i] = reply.text;
          if (reviewDeclined(reply.text)) throw new ReviewerUnavailable("declined the review");
          return readableVerdict(reply.text);
        };
        const verdict = await send(prompt) ??
          await send(prompt + "\nFinish with exactly one verdict line and nothing after it.");
        // A malformed verdict blocks coverage without inventing a code change.
        if (verdict === "revise") revisionRequested = true;
      }
    } catch (err) {
      if (!(err instanceof ReviewerUnavailable)) throw err;
      unavailable.push({ provider, model, reason: err.reason });
      if (replies.length) {
        unfinished.push(
          `### Unfinished review by ${answeredBy}\n\n${quoted(replies.join("\n\n"))}`,
        );
      }
      continue;
    }

    const agg = aggregateChunkVerdicts(replies);
    const reviewIncomplete = !!diffData.excludedFiles?.length ||
      diffData.truncatedFiles.length > 0 || agg.reviewIncomplete;
    const verdict = reviewIncomplete || revisionRequested ? "revise" : agg.verdict;
    const text = [
      ...unfinished,
      ...replies.map((reply, i) =>
        chunks.length > 1
          ? `### Chunk ${i + 1}/${chunks.length} (${chunks[i].files.join(", ")})\n\n${reply}`
          : reply
      ),
    ].join("\n\n---\n\n");
    const manifestFooter = diffData.reviewedFiles.length > 0
      ? `\n\n### Reviewed File Manifest (${diffData.reviewedFiles.length} files across ${chunks.length} chunk${
        chunks.length === 1 ? "" : "s"
      }${diffData.truncatedFiles.length ? `, ${diffData.truncatedFiles.length} truncated` : ""})\n${
        diffData.reviewedFiles.map((f) => `- \`${f}\``).join("\n")
      }\n\n**Aggregated Verdict:** ${verdict.toUpperCase()}${
        agg.score !== null ? ` (Lowest Score: ${agg.score}/10)` : ""
      }`
      : "";
    return {
      ...result(),
      provider,
      model: answeredBy,
      text: text + manifestFooter,
      capacityStop: false,
      noReviewer: false,
      reviewIncomplete,
      aggregatedVerdict: verdict,
      aggregatedScore: agg.score,
    };
  }

  return {
    ...result(),
    provider: candidates[0].provider,
    model: candidates[0].model,
    text: unfinished.join("\n\n---\n\n"),
    capacityStop: unavailable.some((u) => u.reason === "out of usage"),
    noReviewer: true,
    reviewIncomplete: true,
    aggregatedVerdict: "revise",
    aggregatedScore: null,
  };
}

export const geminiDeps = {
  fetch: (...args: Parameters<typeof fetch>) => fetch(...args),
  timeoutMs: 120_000,
};

export async function callGemini(
  raw: z.input<typeof GeminiRequestInput>,
  signal?: AbortSignal,
  images: ReviewImage[] = [],
): Promise<GeminiCallResult> {
  const input = GeminiRequestInput.parse(raw);
  const url = `${input.endpointBase.replace(/\/$/, "")}/${
    encodeURIComponent(input.model)
  }:generateContent`;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), geminiDeps.timeoutMs);

  try {
    const res = await geminiDeps.fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": input.apiKey,
      },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: input.systemInstruction }] },
        contents: [{
          role: "user",
          parts: [
            { text: input.prompt },
            ...images.map(({ mimeType, bytes }) => ({
              inlineData: { mimeType, data: bytes.toBase64() },
            })),
          ],
        }],
      }),
      signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    });

    const durationMs = Math.max(0, Date.now() - started);

    if (res.status === 429 || res.status === 503) {
      await res.body?.cancel().catch(() => {});
      return {
        provider: "google",
        model: input.model,
        text: "",
        durationMs,
        inputTokens: null,
        outputTokens: null,
        capacityStop: true,
        unavailable: [],
        noReviewer: false,
        reviewedFiles: [],
        truncatedFiles: [],
        chunkCount: 1,
        reviewIncomplete: true,
      };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Gemini API error (${res.status})`);
    }

    const body = (await res.json().catch((error) => {
      if (error instanceof SyntaxError) throw Error("Gemini API returned invalid JSON");
      throw error;
    })) as {
      candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: {
        promptTokenCount?: number;
        cachedContentTokenCount?: number;
        thoughtsTokenCount?: number;
        candidatesTokenCount?: number;
      };
    };
    const text = body.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("").trim() ??
      "";

    return {
      provider: "google",
      model: input.model,
      text,
      durationMs,
      ...promptUsage(
        body.usageMetadata?.promptTokenCount,
        body.usageMetadata?.cachedContentTokenCount,
      ),
      reasoningOutputTokens: count(body.usageMetadata?.thoughtsTokenCount),
      outputTokens: body.usageMetadata?.candidatesTokenCount ?? null,
      capacityStop: false,
      unavailable: [],
      noReviewer: false,
      reviewedFiles: [],
      truncatedFiles: [],
      chunkCount: 1,
      reviewIncomplete: !!body.candidates?.[0]?.finishReason &&
        body.candidates[0].finishReason !== "STOP",
    };
  } finally {
    clearTimeout(timer);
  }
}
