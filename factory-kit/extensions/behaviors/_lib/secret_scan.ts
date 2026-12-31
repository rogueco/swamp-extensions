import { checkedHelper, skillsDir } from "./kit_paths.ts";
import { runCommand } from "./process.ts";
import { hasSecret } from "./hygiene_check.ts";

export type ScanContext = {
  repoDir?: string;
  signal?: AbortSignal;
  writeResource?: (spec: string, name: string, value: unknown) => Promise<unknown>;
};

type Pass = { text: string; knownFormats?: boolean };

export function scanText(
  text: string,
  label: string,
  signal?: AbortSignal,
  ctx: ScanContext = {},
  workItem = "",
  stage = "pr",
  commitSha?: string,
) {
  return scan([{ text }], label, signal, ctx, workItem, stage, commitSha);
}

/**
 * Scan text and a patch before they go to a reviewer. Known credential formats and passwords in
 * connection strings block anywhere in the patch. Rules that guess from a name such as `password`
 * apply to the text and to what the patch adds, so removing a test password does not block.
 */
export function scanReview(
  text: string,
  patch: string,
  label: string,
  signal?: AbortSignal,
  ctx: ScanContext = {},
  workItem = "",
  stage = "pr",
  commitSha?: string,
) {
  return scan(
    [
      { text: text + "\n" + patch, knownFormats: true },
      { text: text + "\n" + newPatchText(patch) },
    ],
    label,
    signal,
    ctx,
    workItem,
    stage,
    commitSha,
  );
}

/** Drop removed lines, context and hunk headings. Keep file headers, paths and added lines. */
export function newPatchText(patch: string) {
  const result: string[] = [];
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) inHunk = false;
    else if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (inHunk && /^[- ]/.test(line)) continue;
    result.push(inHunk && line.startsWith("+") ? line.slice(1) : line);
  }
  return result.join("\n");
}

// Only fixed categories enter telemetry. Never forward scanner input or diagnostics.
async function scan(
  passes: Pass[],
  label: string,
  signal: AbortSignal | undefined,
  ctx: ScanContext,
  workItem: string,
  stage: string,
  commitSha?: string,
) {
  const start = performance.now();
  let status = "error";
  try {
    if (passes.some((pass) => hasSecret(pass.text, pass.knownFormats))) {
      status = "blocked";
      throw Error("Possible credential in " + label + ". Remove it before publication.");
    }
    const helper = await checkedHelper(
      await skillsDir(ctx.repoDir ?? Deno.cwd()),
      "setup-factory/betterleaks.py",
    );
    const folder = await Deno.makeTempDir({ prefix: "factory-scan-" });
    try {
      for (const { text, knownFormats } of passes) {
        const result = await runCommand(
          "python3",
          [
            "-I",
            helper,
            "--scan",
            ...(knownFormats ? ["--known-formats"] : []),
          ],
          folder,
          {
            // The default generic URI rule flags our literal loopback test account.
            // Strip its userinfo only, preserving every other byte on the same line.
            stdin: text.replace(
              /\b(postgres(?:ql)?:\/\/)postgres:postgres@(?=(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/test(?:$|[\s"'`),;]))/gi,
              "$1",
            )
              // A variable passed under its own name is not a value. Quoted and other values still
              // reach the scanner.
              .replace(/\bpassword: password(?=\s*[,)])/g, "password"),
            signal,
            timeoutSeconds: 45,
          },
        );
        if (result.code === 42) {
          status = "finding";
          throw Error(
            "Betterleaks found a possible credential in " + label +
              ". Remove it before publication.",
          );
        }
        if (!result.success) {
          throw Error(
            "Betterleaks scan incomplete. Check the controller with python3 skills/setup-factory/betterleaks.py and install the pinned binary with --install.",
          );
        }
      }
      status = "clean";
    } finally {
      await Deno.remove(folder, { recursive: true });
    }
  } finally {
    if (ctx.writeResource && workItem) {
      await ctx.writeResource("secretScan", "secret-scan-" + stage + "-" + workItem, {
        workItem,
        stage,
        ...(commitSha ? { commitSha } : {}),
        status,
        scanner: status === "blocked" ? "built-in" : "betterleaks",
        durationMs: Math.round(performance.now() - start),
      });
    }
  }
}

export async function scanCommits(
  cwd: string,
  base: string,
  sha: string,
  ctx: ScanContext = {},
  workItem = "",
  phase = "final",
) {
  if (![base, sha].every((x) => /^[a-f0-9]{40}$/.test(x))) throw Error("Missing secret scan range");
  await checkBinaryHistory(cwd, base, sha, ctx.signal);
  const result = await runCommand(
    "git",
    [
      "log",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--no-color",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--output-indicator-new=+",
      "--output-indicator-old=-",
      "--no-show-signature",
      "--format=%x00%B%x00",
      "-m",
      "--patch",
      "--unified=0",
      base + ".." + sha,
      "--",
    ],
    cwd,
    { signal: ctx.signal, timeoutSeconds: 45 },
  );
  if (!result.success || (!result.stdout.length && base !== sha)) {
    throw Error("Cannot scan outgoing Git history");
  }
  const patch = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
  await scanText(
    base === sha ? "Empty change" : outgoingText(patch),
    "outgoing commits",
    ctx.signal,
    ctx,
    workItem,
    phase,
    sha,
  );
}

// NUL delimiters distinguish commit messages from patch syntax, even for
// messages containing diff headers. Scan every commit, including intermediate
// additions later removed on the same branch.
export function outgoingText(log: string) {
  const sections = log.split("\0");
  if (sections.length < 3 || sections.length % 2 === 0 || sections[0].trim()) {
    throw Error("Unexpected outgoing commit stream");
  }
  const result: string[] = [];
  for (let i = 1; i < sections.length; i += 2) {
    result.push(sections[i]);
    let inHunk = false;
    for (const line of sections[i + 1].split("\n")) {
      if (line.startsWith("diff --git ")) inHunk = false;
      else if (line.startsWith("@@ ")) inHunk = true;
      else if (inHunk && line.startsWith("+")) result.push(line.slice(1));
      else if (!inHunk && line.startsWith("+++ b/")) result.push(line.slice(6));
    }
  }
  return result.join("\n");
}
// Git omits binary bodies from patches. Pair each raw post-image with its
// NUL-delimited numstat record (renames disabled). The separate screenshot
// review can only inspect blobs still present in the final diff.
export async function checkBinaryHistory(
  cwd: string,
  base: string,
  head: string,
  signal?: AbortSignal,
) {
  const read = async (args: string[]) => {
    const out = await runCommand(
      "git",
      [
        ...args,
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--no-abbrev",
        "--raw",
        "--numstat",
        "-z",
        "--",
      ],
      cwd,
      { signal, timeoutSeconds: 45 },
    );
    if (!out.success) throw Error("Cannot check binary history");
    const fields = new TextDecoder("utf-8", { fatal: true }).decode(out.stdout).split("\0");
    if (fields.pop() !== "") throw Error("Incomplete binary history");
    const binary = new Set<string>();
    const blobs = new Map<string, string>();
    for (let i = 0; i < fields.length; i++) {
      const row = fields[i];
      if (row.startsWith(":")) {
        const raw = /^:\d{6} \d{6} [0-9a-f]{40} ([0-9a-f]{40}) [A-Z]$/.exec(row);
        const path = fields[++i];
        if (!raw || !path || blobs.has(path)) throw Error("Unexpected Git object record");
        blobs.set(path, raw[1]);
      } else {
        const stat = /^(\d+\t\d+|-\t-)\t(.+)$/s.exec(row);
        const blob = stat && blobs.get(stat[2]);
        if (!stat || !blob) throw Error("Unexpected Git size record");
        blobs.delete(stat[2]);
        if (stat[1] === "-\t-" && !/^0+$/.test(blob)) binary.add(blob + ":" + stat[2]);
      }
    }
    if (blobs.size) throw Error("Missing Git size record");
    return binary;
  };
  const history = await read(["log", "--format=", "--no-show-signature", "-m", base + ".." + head]);
  if (!history.size) return;
  const final = await read(["diff", base, head]);
  for (const item of history) {
    if (!final.has(item)) {
      throw Error(
        "Unreviewed binary in outgoing history. Rebuild the branch without intermediate binary versions and verify again.",
      );
    }
  }
}
