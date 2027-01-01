import { absolute, realPath, shellCommand, windows } from "./platform.ts";
import { scanCommits, type ScanContext } from "./secret_scan.ts";
import { destructiveDiff } from "./content_safety.ts";
import { skillsDir } from "./kit_paths.ts";
import { runCommand } from "./process.ts";
import { z } from "npm:zod@4.3.6";
import { evaluateGates, GateKind, type GateReceipt, InvariantName } from "./gates.ts";
import { dependencyLockfile, runHygieneCheck } from "./hygiene_check.ts";
import {
  addedFaults,
  affectedModel,
  alignCI,
  attachModels,
  deduplicateFormal,
  earlyChecks,
  expandMatrix,
  ModelPlan,
  orderingRisks,
  type Plan,
  possibleOrderingRisk,
  productionPath,
  requireFullTest,
  staticGate,
  staticSummary,
  targetFor,
  usesFormalBudget,
  wrapperModel,
} from "./verification_plan.ts";
import { failureEvidence, testCount, xmlCount } from "./test_counts.ts";

export const GateCommand = z.object({
  id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
  kind: GateKind,
  command: z.string().trim().min(1),
  required: z.boolean().default(true),
  timeoutSeconds: z.number().int().min(1).max(86400).optional(),
  preReview: z.boolean().optional(),
  formal: z.boolean().optional(),
  criticalInvariants: z.array(InvariantName).optional(),
  mutations: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
    invariant: InvariantName,
    command: z.string().trim().min(1),
  })).optional(),
});

export const FormalBudget = z.object({
  limitMs: z.number().int().positive(),
  usedMs: z.number().int().nonnegative(),
  attempts: z.number().int().nonnegative(),
  timeouts: z.number().int().nonnegative(),
  exhausted: z.boolean(),
  running: z.literal(false),
});

import { checkScope } from "./reservations.ts";
import { sharedChanges } from "./base_refresh.ts";
export const RunGatesInput = z.object({
  reservationId: z.union([z.uuid(), z.literal("")]).optional(),
  workItem: z.string().min(1),
  workingDir: z.string().min(1),
  diffBase: z.string().min(1).default("HEAD^"),
  requireCurrentBase: z.boolean().default(false),
  preReviewHead: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  previousHead: z.string().regex(/^[a-f0-9]{40}$/).optional(),
  fullDelivery: z.boolean().default(false),
  phase: z.enum(["pre-review", "final"]).default("final"),
  complexity: z.enum(["xs", "small", "medium", "large"]).default("medium"),
  requireTla: z.boolean().default(false),
  priorProtectedReview: z.boolean().default(false),
  priorOutsideReview: z.boolean().default(false),
  securityEnabled: z.boolean().default(true),
  engineeringEnabled: z.boolean().default(true),
  availableProviders: z.array(z.string()).optional(),
  kitSkillsDir: z.string().refine(absolute, "Use an absolute path").optional(),
  sourcePath: z.string().optional(),
  formalPlan: z.string().default("[]"),
  formalBudgetSeconds: z.number().int().min(1).max(86400).default(1800),
  formalBudgetId: z.uuid().optional(),
  formalBudgetScript: z.string().refine(absolute, "Use an absolute path").optional(),
  testMatrix: z.string().default(""),
  gates: z.array(GateCommand).default([]),
  verifyCommand: z.string().default(""),
});

const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function git(cwd: string, ...args: string[]) {
  const out = await new Deno.Command("git", { cwd, args, stdout: "piped", stderr: "piped" })
    .output();
  if (!out.success) throw new Error(`Cannot verify repository: git ${args[0]} failed`);
  return decode(out.stdout);
}

export async function cleanHead(cwd: string): Promise<string> {
  const sha = (await git(cwd, "rev-parse", "--verify", "HEAD")).trim();
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Cannot identify the commit under test");
  if (await git(cwd, "status", "--porcelain", "--untracked-files=normal")) {
    throw new Error("Verification requires a clean worktree. Inspect changes before retrying.");
  }
  return sha;
}

async function standaloneBudgetId(item: string) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode("factory:" + item)),
  );
  const hex = Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    "4" + hex.slice(13, 16),
    "8" + hex.slice(17, 20),
    hex.slice(20, 32),
  ].join("-");
}

const modelFile = /^docs\/formal\/[a-z][a-z0-9-]*\/factory-model\.json$/;

/**
 * Faults that a commit lists for its approved models and the approved list lacks. Any other
 * difference needs a design, so it is not reported here and the gates do not use it.
 */
export async function modelAdditions(cwd: string, diffBase: string, formalPlan: string) {
  const commitSha = await cleanHead(cwd);
  const base = (await git(cwd, "merge-base", "--", diffBase, commitSha)).trim();
  const plans = z.array(ModelPlan).parse(JSON.parse(formalPlan));
  const names = async (...args: string[]) =>
    (await git(cwd, ...args, "--", "docs/formal")).split("\n").filter((f) => modelFile.test(f));
  const inherited = await names("ls-tree", "-r", "--name-only", base);
  const added: (Plan["mutations"][number] & { model: string })[] = [];
  for (
    const file of await names(
      "diff",
      "--name-only",
      "--diff-filter=AM",
      "--no-renames",
      base,
      commitSha,
    )
  ) {
    const id = file.split("/")[2];
    const read = async (at: string) =>
      ModelPlan.safeParse(
        await git(cwd, "show", at + ":" + file).then(JSON.parse).catch(() => null),
      );
    const proposed = (await read(commitSha)).data;
    let index = plans.findIndex((p) => p.id === id);
    const approved = plans[index] ??
      (inherited.includes(file) ? (await read(base)).data : undefined);
    if (proposed?.id !== id || approved?.id !== id) continue;
    const faults = addedFaults(approved, proposed) ?? [];
    if (!faults.length) continue;
    if (index < 0) index = plans.length;
    plans[index] = proposed;
    added.push(...faults.map((fault) => ({ model: id, ...fault })));
  }
  return { commitSha, added, formalPlan: JSON.stringify(plans) };
}

async function checkDiff(
  cwd: string,
  base: string,
  sha: string,
  complexity: z.infer<typeof RunGatesInput>["complexity"],
) {
  const args = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-renames",
    base,
    sha,
    "--",
  ];
  const changedFiles = (await git(cwd, args[0], "--name-only", "-z", ...args.slice(1))).split("\0")
    .filter(Boolean);
  const patch = await git(cwd, args[0], "--unified=0", ...args.slice(1));
  const addedLines = [];
  let deletedLines = 0;
  let deletedForSize = 0;
  let inHunk = false;
  const modified: string[] = [];
  let file = -1;
  let line = 0;
  for (const row of patch.split("\n")) {
    if (row.startsWith("diff --git ")) {
      file++;
      inHunk = false;
      line = 0;
      continue;
    }
    const hunk = row.match(/^@@ -[\d,]+ \+(\d+)/);
    if (hunk) {
      inHunk = true;
      line = Number(hunk[1]);
      continue;
    }
    if (
      line && productionPath(changedFiles[file] ?? "") && /^[+-]/.test(row) &&
      !/^\s*(?:\/\/|#|\*)/.test(row.slice(1))
    ) modified.push(row.slice(1));
    if (inHunk && row.startsWith("-")) {
      deletedLines++;
      if (!dependencyLockfile(changedFiles[file] ?? "")) deletedForSize++;
    }
    if (line && row.startsWith("+")) {
      addedLines.push({ file: changedFiles[file], line: line++, text: row.slice(1) });
    }
  }
  if (file + 1 !== changedFiles.length) throw new Error("Incomplete diff for hygiene check");
  const destructivePaths: string[] = [];
  let containsDestructive = false;
  // Zero-context additions alone miss a removed WHERE or a split migration call.
  // Compare both whole versions of each file, including statements spanning several hunks.
  const full = await git(cwd, args[0], "--unified=2147483647", ...args.slice(1));
  let index = -1, body: string[] = [], inBody = false;
  const finishFile = () => {
    const { present, changed } = destructiveDiff(body);
    containsDestructive ||= present;
    if (changed) destructivePaths.push(changedFiles[index]);
    body = [];
    inBody = false;
  };
  for (const row of full.split("\n")) {
    if (row.startsWith("diff --git ")) {
      finishFile();
      index++;
      continue;
    }
    if (inBody) body.push(row);
    else inBody = row.startsWith("@@ ");
  }
  finishFile();
  if (index + 1 !== changedFiles.length) throw Error("Incomplete SQL approval check");
  return {
    ...runHygieneCheck({
      addedLines,
      deletedLines: deletedForSize,
      changedFiles,
      declaredComplexity: complexity,
    }),
    destructivePaths,
    containsDestructive,
    changedLines: addedLines.length + deletedLines,
    changedFiles,
    possibleReplay: modified.some(possibleOrderingRisk),
    risks: orderingRisks(modified.join("\n")),
  };
}

function canRetryExit(code: number | null) {
  // Timeout, unavailable commands and terminated processes need runner recovery.
  return code !== null && ![124, 126, 127, 137, 143].includes(code);
}

export async function evidenceStore(cwd: string, controller?: string) {
  if (!controller) return;
  const root = await realPath(controller);
  const candidate = await realPath(cwd);
  if (root === candidate || root.startsWith(candidate + "/")) {
    throw Error("Verification requires an independent controller");
  }
  const dir = root + "/.swamp/factory-evidence";
  await Deno.mkdir(dir, { recursive: true, mode: 0o700 });
  if (await realPath(dir) !== dir) throw Error("Refusing redirected evidence storage");
  return dir;
}

export const ExceptionRecord = z.object({
  workItem: z.string(),
  commitSha: z.string(),
  owner: z.string().trim().min(1),
  reason: z.string().trim().min(10),
}).strict();

/** Changed files that can alter what a trusted check runs, so they need a controller approval. */
export function runnerInputs(files: string[], commands: string[], onWindows = windows) {
  const configs =
    /(?:^|\/)(?:(?:vitest|vite|jest|eslint)\.(?:config|workspace|setup)(?:\.[\w-]+)*|(?:tsconfig|jsconfig)(?:\.[\w-]+)*\.json|pyproject\.toml|pytest\.ini|\.pytest\.ini|conftest\.py|tox\.ini|setup\.cfg|\.eslintrc(?:\.\w+)?|\.eslintignore|\.betterleaks(?:\.toml|ignore))$/i;
  const runner =
    /(^|\/)(?:Makefile|[Jj]ustfile|package\.json|deno\.jsonc?|gradlew|\.github\/workflows\/.+)$/;
  const folder = /^(?:scripts|tools)\//;
  const script = /\.(?:sh|py|bash|ps1|js|ts|rb)$/;
  if (!onWindows) {
    return files.filter((p) =>
      configs.test(p) || runner.test(p) || folder.test(p) ||
      (script.test(p) && commands.some((c) => c.includes(p)))
    );
  }
  // Windows ignores case, accepts either slash and lets cmd and PowerShell omit an extension.
  const fold = (s: string) => s.toLowerCase().replace(/[\\/]+(?:\.[\\/]+)*/g, "/");
  const native = /\.(?:ps1|psm1|bat|cmd)$/;
  const texts = commands.map(fold);
  // cmd and PowerShell find ci/verify.cmd from "verify", also after changing folder.
  const words = new Set(
    texts.filter((c) => /\b(?:cmd|pwsh|powershell)\b/.test(c)).flatMap((c) => c.split(/[^\w.-]+/)),
  );
  return files.filter((original) => {
    const p = fold(original);
    const base = p.slice(p.lastIndexOf("/") + 1);
    return configs.test(p) || runner.test(p) || folder.test(p) ||
      /(^|\/)(?:makefile|gradlew\.bat)$/.test(p) ||
      (script.test(p) && texts.some((c) => c.includes(p))) ||
      (native.test(p) &&
        (texts.some((c) => c.includes(base)) || words.has(base.replace(native, ""))));
  });
}

export async function runGates(
  raw: z.input<typeof RunGatesInput>,
  ctx: ScanContext = {},
) {
  const input = RunGatesInput.parse(raw);
  const { workingDir: cwd, gates, phase } = input;
  const fast = phase === "pre-review";
  if (input.verifyCommand.trim()) {
    if (gates.length) throw new Error("Specify gates or verifyCommand, not both");
    gates.push({ id: "verify", kind: "test", command: input.verifyCommand, required: true });
  }
  const commitSha = await cleanHead(cwd);
  if (input.previousHead === commitSha) {
    throw Error("No repair commit. Refusing to repeat unchanged checks.");
  }
  const start = Date.now();
  const base = (await git(cwd, "merge-base", "--", input.diffBase, commitSha)).trim();
  if (input.reservationId) {
    if (!ctx.repoDir) throw Error("Missing reservation controller");
    const names = async (flags: string[]) =>
      (await git(cwd, "diff", "--name-only", "--no-renames", "-z", ...flags, base, commitSha, "--"))
        .split("\0").filter(Boolean);
    await checkScope(
      ctx.repoDir,
      input.reservationId,
      input.workItem,
      await names([]),
      await names(["--diff-filter=A"]),
    );
  }
  const hygiene = await checkDiff(cwd, base, commitSha, input.complexity);
  await scanCommits(cwd, base, commitSha, ctx, input.workItem, phase);
  const store = await evidenceStore(cwd, ctx.repoDir);
  if (store && ctx.repoDir) {
    const root = await realPath(ctx.repoDir);
    const trusted = await skillsDir(root);
    if (input.kitSkillsDir && await realPath(input.kitSkillsDir) !== trusted) {
      throw Error("Untrusted verification skills");
    }
    const script = trusted + "/formal-model/budget.py";
    if (input.formalBudgetScript && input.formalBudgetScript !== script) {
      throw Error("Untrusted budget runner");
    }
    input.formalBudgetScript = script;
    input.kitSkillsDir = trusted;
  }
  const policy = ctx.repoDir ? (await realPath(ctx.repoDir)) + "/skills" : input.kitSkillsDir;
  const target = await targetFor(policy, input.sourcePath);
  alignCI(gates, target?.ci, target?.extraGates);
  const matrix = expandMatrix(gates, target, input.testMatrix);
  requireFullTest(gates, target?.fullTest, target?.fullTestRepeatFlag);
  if (gates.some((g) => g.id.startsWith("impact-"))) throw Error("Reserved gate prefix: impact-");
  const selected = new Map<string, NonNullable<GateReceipt["selection"]>>();
  if (fast && !matrix.has("matrix-probe")) {
    for (const { gate, category, suites } of earlyChecks(target, hygiene.changedFiles)) {
      if (
        gates.some((g) =>
          g.command === gate.command && g.required &&
          (selected.has(g.id) || g.kind === "test" && g.preReview && !g.formal)
        )
      ) continue;
      gates.push(gate);
      selected.set(gate.id, { category, suites });
    }
  }
  if (gates.some((g) => g.id === "factory-static")) throw Error("Reserved gate id: factory-static");
  if (target?.staticAnalysis && input.kitSkillsDir) {
    gates.unshift(staticGate(input.kitSkillsDir, target.staticAnalysis, phase, policy));
  }
  if (store && ctx.repoDir) {
    const commands = gates.flatMap((g) => [
      g.command,
      ...(g.mutations ?? []).map((m) => m.command),
    ]);
    const changed = runnerInputs(hygiene.changedFiles, commands);
    if (changed.length) {
      const name = "factory/runner-approvals/" + commitSha + ".json";
      if (!(await git(ctx.repoDir, "ls-tree", "HEAD", "--", name)).trim()) {
        throw Error(
          "Review changed verification inputs and record controller approval in " + name + ": " +
            changed.join(", "),
        );
      }
      const approval = ExceptionRecord.extend({ paths: z.array(z.string()) }).parse(
        JSON.parse(await git(ctx.repoDir, "show", "HEAD:" + name)),
      );
      if (
        approval.commitSha !== commitSha || approval.workItem !== input.workItem ||
        changed.some((p) => !approval.paths.includes(p))
      ) throw Error("Verification runner approval scope mismatch");
    }
  }
  const plans = z.array(ModelPlan).parse(JSON.parse(input.formalPlan));
  // Only an installation registry can select a controller-owned specification.
  const controllerIds = new Set<string>();
  const registered = (target?.models ?? []).map(({ location, ...model }) => {
    if (location === "controller") controllerIds.add(model.id);
    return model;
  });
  // Read inherited mappings at the immutable merge base, never execute candidate commands.
  const files = await git(cwd, "ls-tree", "-r", "--name-only", base, "--", "docs/formal");
  for (const file of files.split("\n").filter((f) => modelFile.test(f))) {
    const m = ModelPlan.parse(JSON.parse(await git(cwd, "show", base + ":" + file)));
    if (m.id !== file.split("/")[2]) throw Error("Model registry ID mismatch");
    if (controllerIds.has(m.id)) throw Error("Ambiguous controller and repository model " + m.id);
    if (!registered.some((r) => r.id === m.id)) registered.push(m);
  }
  const explicitModels = new Set<string>();
  for (const m of registered) {
    const declared = gates.some((g) =>
      wrapperModel(g) === m.id ||
      g.kind === "tla" && (g.id === m.id || g.id === m.id + "-mutations")
    );
    if (
      !declared &&
      !await affectedModel(m, hygiene.changedFiles, target?.impactRules, (file) =>
        Promise.all([
          git(cwd, "show", base + ":" + file),
          git(cwd, "show", commitSha + ":" + file),
        ]))
    ) continue;
    const approved = plans.find((p) => p.id === m.id);
    if (approved) {
      if (!addedFaults(m, approved)) {
        throw Error("Approved plan conflicts with registered model " + m.id);
      }
      continue;
    }
    const explicit = gates.find((g) =>
      g.id === m.id && g.kind === "tla" && g.required && g.criticalInvariants?.length &&
      g.mutations?.length
    );
    if (explicit && controllerIds.has(m.id)) {
      throw Error("Controller model cannot be replaced by a gate: " + m.id);
    }
    if (explicit) {
      explicitModels.add(m.id);
      if (
        m.mutations.some((x) =>
          !explicit.criticalInvariants!.includes(x.invariant) ||
          !explicit.mutations!.some((y) =>
            y.id === x.config.replace("mutations/", "") && y.invariant === x.invariant
          )
        )
      ) throw Error("Explicit gate omits registered checks for " + m.id);
    } else plans.push(m);
  }
  deduplicateFormal(gates, explicitModels);
  attachModels(gates, plans, input.kitSkillsDir ?? Deno.cwd() + "/skills", controllerIds);
  const riskReasons = [
    ...hygiene.risks,
    ...(hygiene.possibleReplay ? ["possible replay key"] : []),
    ...plans.map((m) => "model " + m.id),
    ...(hygiene.upgradedRequireTla ? ["sensitive path"] : []),
    ...(input.requireTla ? ["preflight or pre-review"] : []),
  ];
  const mandatory = input.requireTla || hygiene.risks.length > 0 || plans.length > 0 ||
    gates.some((g) => g.kind === "tla" && g.required);
  const potential = hygiene.upgradedRequireTla || hygiene.possibleReplay;
  const riskLevel = mandatory ? "required" : potential ? "potential" : "none";
  let exception;
  if (riskLevel === "potential" && ctx.repoDir) {
    const name = "factory/formal-exceptions/" + commitSha + ".json";
    if ((await git(ctx.repoDir, "ls-tree", "HEAD", "--", name)).trim()) {
      const record = ExceptionRecord.parse(
        JSON.parse(await git(ctx.repoDir, "show", "HEAD:" + name)),
      );
      if (record.workItem !== input.workItem || record.commitSha !== commitSha) {
        throw Error("Formal exception scope mismatch");
      }
      exception = record;
    }
  }
  const requireTla = mandatory || (potential && !exception);
  const missingFormal = requireTla && !gates.some((g) => g.kind === "tla" && g.required);
  const incomplete = gates.filter((g) =>
    g.kind === "tla" && g.required && (!g.criticalInvariants?.length ||
      !g.criticalInvariants.every((i) => g.mutations?.some((m) => m.invariant === i)))
  );
  const configurationBlocked = missingFormal || incomplete.length > 0;
  // A formal exception dismisses a model requirement only, never a review seat.
  // Old destructive SQL in a changed file needs no new approval, but still a full, outside review.
  const protectedReview = input.fullDelivery || hygiene.containsDestructive ||
    input.priorProtectedReview || mandatory || hygiene.scopeUpgradeRequired ||
    hygiene.upgradedRequireTla;
  // Lane and size alone never stop the builder's model from standing in. Risk does.
  const outsideReview = hygiene.containsDestructive || input.priorOutsideReview ||
    mandatory || hygiene.upgradedRequireTla;
  const fullCouncil = protectedReview || hygiene.upgradedComplexity !== "xs";
  const securityExpected = fullCouncil && input.securityEnabled;
  const engineeringExpected = fullCouncil && input.engineeringEnabled;
  if (
    !configurationBlocked && protectedReview &&
    (!securityExpected || !engineeringExpected ||
      (input.availableProviders &&
        !["openai", "google"].every((p) => input.availableProviders!.includes(p))))
  ) {
    throw Error("Protected changes require Codex security and Gemini engineering reviews");
  }
  const ids = new Set(["diff-hygiene", "base-current", "required-tla", "missing-tests"]);
  for (const gate of gates) {
    if (ids.has(gate.id)) throw new Error(`Duplicate or reserved gate id: ${gate.id}`);
    ids.add(gate.id);
    if (gate.mutations?.length || gate.criticalInvariants?.length) {
      if (gate.kind !== "tla" || !gate.required) {
        throw new Error("Mutation checks require a mandatory tla gate");
      }
      const names = gate.mutations?.map((m) => m.id) ?? [];
      if (new Set(names).size !== names.length) {
        throw new Error("Duplicate mutation ID in " + gate.id);
      }
    }
  }
  const findings = hygiene.findings.sort((a, b) =>
    Number(b.severity === "error") - Number(a.severity === "error")
  );
  const receipts: GateReceipt[] = [{
    id: "diff-hygiene",
    kind: "hygiene",
    command: "hygiene_check",
    required: true,
    exitCode: hygiene.passed ? 0 : 1,
    durationMs: Date.now() - start,
    testCount: null,
    summary: findings.map((f) => `${f.code} ${f.file ?? ""}${f.line ? ":" + f.line : ""}`).join(
      ", ",
    ).slice(0, 400),
  }];
  const moved = input.requireCurrentBase ? await sharedChanges(cwd, input.diffBase, commitSha) : [];
  if (moved.length) {
    receipts.push({
      id: "base-current",
      kind: "hygiene",
      command: "base_check",
      required: true,
      exitCode: 1,
      durationMs: 0,
      testCount: null,
      summary: `Merge ${input.diffBase} into this branch and keep both changes. It also changed ${
        moved.slice(0, 8).join(", ")
      }${moved.length > 8 ? ` and ${moved.length - 8} more` : ""}`.slice(0, 400),
    });
  }

  // Standalone retries in this Git worktree must not silently reset the clock.
  const budgetId = input.formalBudgetId ?? await standaloneBudgetId(input.workItem);
  let formalBudget: z.infer<typeof FormalBudget> | undefined;
  if (fast) {
    for (const gate of incomplete) {
      receipts.push({
        ...gate,
        mutations: undefined,
        exitCode: null,
        testCount: null,
        durationMs: 0,
        summary: "Declare critical invariants and a mutation for each",
      });
    }
  }
  async function execute(command: string, formal = false, timeoutSeconds = 1800) {
    const started = Date.now();
    const [sh, ...shArgs] = await shellCommand(command);
    const out = await runCommand(
      formal ? "python3" : sh,
      formal
        ? [
          input.formalBudgetScript ?? Deno.cwd() + "/skills/formal-model/budget.py",
          budgetId,
          String(input.formalBudgetSeconds),
          "--",
          sh,
          ...shArgs,
        ]
        : shArgs,
      cwd,
      {
        signal: ctx.signal,
        timeoutSeconds,
        budgeted: formal,
        env: {
          ...(formal ? { FACTORY_BUDGET_SCOPE: store ? "controller" : "worktree" } : {}),
          FACTORY_BASE: base,
          FACTORY_HEAD: commitSha,
          FACTORY_WORK_ITEM: input.workItem,
          FACTORY_SIMULATOR_RUNNER: (input.kitSkillsDir ?? Deno.cwd() + "/skills") +
            "/converge-loop/simulator.py",
        },
      },
    );
    if (await cleanHead(cwd) !== commitSha) throw new Error("HEAD changed during verification");
    if (formal) {
      const dir = store ?? (await git(cwd, "rev-parse", "--absolute-git-dir")).trim();
      const path = dir + "/factory-formal-" + budgetId + ".json";
      const state = FormalBudget.safeParse(JSON.parse(await Deno.readTextFile(path)));
      if (!state.success || state.data.limitMs !== input.formalBudgetSeconds * 1000) {
        throw new Error("Invalid or interrupted formal verification budget");
      }
      formalBudget = state.data;
    }
    return { ...out, durationMs: Date.now() - started };
  }

  const deferredGates: string[] = [];
  for (const { mutations, ...gate } of gates) {
    if (selected.has(gate.id)) {
      if (
        configurationBlocked || receipts.some((r) =>
          r.required &&
          (r.exitCode !== 0 || (r.kind === "test" && !r.testCount))
        )
      ) continue;
    } else if (matrix.has(gate.id)) {
      const probe = gate.id === "matrix-probe";
      const changedSinceProbe = input.previousHead !== undefined ||
        input.preReviewHead !== undefined && input.preReviewHead !== commitSha;
      if (fast && !probe) {
        deferredGates.push(gate.id);
        continue;
      }
      if (!fast && probe && !changedSinceProbe) continue;
      if (
        configurationBlocked ||
        receipts.some((r) => r.required && (r.exitCode !== 0 || r.kind === "test" && !r.testCount))
      ) continue;
    } else if (
      fast && !["fmt", "lint", "hygiene", "typecheck", "build"].includes(gate.kind) &&
      !(gate.kind === "test" && gate.preReview && !gate.formal)
    ) {
      deferredGates.push(gate.id);
      continue;
    }
    const budgeted = usesFormalBudget(gate);
    if (budgeted && formalBudget?.exhausted) {
      receipts.push({
        ...gate,
        exitCode: null,
        durationMs: 0,
        testCount: null,
        summary: "Formal budget exhausted before this check",
      });
      continue;
    }
    const out = await execute(gate.command, budgeted, gate.timeoutSeconds);
    const stdout = decode(out.stdout);
    const count = gate.kind !== "test"
      ? null
      : /^\s*<(?:\?xml|testsuite|assemblies|test-run)/.test(stdout)
      ? await xmlCount(stdout, ctx.signal)
      : testCount(stdout, decode(out.stderr));
    let diagnostics: GateReceipt["diagnostics"];
    if (gate.kind === "test" && (!out.success || !count)) {
      const details = failureEvidence(decode(out.stdout), decode(out.stderr), out.code);
      const gitDir = store ?? (await git(cwd, "rev-parse", "--absolute-git-dir")).trim();
      const artifact = "factory-test-" + commitSha.slice(0, 12) + "-" + crypto.randomUUID() +
        ".json";
      diagnostics = { ...details, artifact };
      await Deno.writeTextFile(
        gitDir + "/" + artifact,
        JSON.stringify({
          commitSha,
          gate: gate.id,
          at: new Date().toISOString(),
          durationMs: out.durationMs,
          exitCode: out.code,
          ...details,
        }) + "\n",
        { createNew: true, mode: 0o600 },
      );
    }
    const receipt: GateReceipt = {
      ...gate,
      ...(selected.has(gate.id) ? { selection: selected.get(gate.id) } : {}),
      exitCode: out.code,
      durationMs: out.durationMs,
      testCount: count,
      ...(diagnostics ? { diagnostics } : {}),
      summary: gate.id === "factory-static"
        ? staticSummary(decode(out.stdout), decode(out.stderr), out.success)
        : diagnostics
        ? (out.success
          ? "No passing tests confirmed. Check the test reporter format."
          : diagnostics.summary)
        : budgeted && out.code === 124
        ? "Formal check timed out or budget exhausted"
        : fast && !out.success
        ? gate.command.slice(0, 400)
        : undefined,
    };
    receipts.push(receipt);
    if (gate.kind !== "tla" || !out.success) continue;

    // Run only the affected invariants in the trusted plan, after the intact model passes.
    receipt.mutations = [];
    for (const mutation of mutations ?? []) {
      if (!gate.criticalInvariants?.includes(mutation.invariant)) continue;
      if (formalBudget?.exhausted) {
        receipt.summary = "Formal budget exhausted before all mutations ran";
        receipt.exitCode = null;
        break;
      }
      const result = await execute(mutation.command, true);
      const log = decode(result.stdout) + "\n" + decode(result.stderr);
      const violations = [
        ...log.matchAll(/^Error: Invariant ([A-Za-z][A-Za-z0-9_]*) is violated\.\r?$/gm),
      ];
      const temporal = "temporal" in mutation && mutation.temporal === true;
      const temporalErrors = log.match(/^Error: Temporal properties were violated\.\r?$/gm) ?? [];
      receipt.mutations.push({
        ...(temporal ? { temporal: true } : {}),
        id: mutation.id,
        invariant: mutation.invariant,
        observed: temporal
          ? (temporalErrors.length === 1 && !violations.length ? mutation.invariant : null)
          : violations.length === 1 && !temporalErrors.length
          ? violations[0][1]
          : null,
        exitCode: result.code,
        durationMs: result.durationMs,
      });
      receipt.durationMs += result.durationMs;
    }
  }

  if (!fast || missingFormal) {
    for (const kind of ["test", "tla"] as const) {
      if (fast && kind === "test") continue;
      if (kind === "tla" && !requireTla) continue;
      if (gates.some((g) => g.required && g.kind === kind)) continue;
      receipts.push({
        id: kind === "test" ? "missing-tests" : "required-tla",
        kind,
        required: true,
        command: "(missing required gate)",
        exitCode: null,
        testCount: null,
        durationMs: 0,
        summary: `Declare a required ${kind} command`,
      });
    }
  }
  // A missing final gate must not hide the builder's actual expenditure.
  if (!fast && !formalBudget && input.formalBudgetId) {
    const gitDir = store ?? (await git(cwd, "rev-parse", "--absolute-git-dir")).trim();
    try {
      formalBudget = FormalBudget.parse(
        JSON.parse(await Deno.readTextFile(gitDir + "/factory-formal-" + budgetId + ".json")),
      );
      if (formalBudget.limitMs !== input.formalBudgetSeconds * 1000) throw Error("Budget changed");
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  }
  if (await cleanHead(cwd) !== commitSha) throw new Error("HEAD changed during verification");
  const report = evaluateGates({ commitSha, receipts, requireNonzeroTests: !fast });
  const repairable = !fast && !report.passed && !formalBudget?.exhausted &&
    report.failedGates.every(({ id }) => {
      const gate = receipts.find((r) => r.id === id);
      if (!gate || !canRetryExit(gate.exitCode)) return false;
      if (gate.kind === "test") {
        return gate.exitCode !== 0 && gate.diagnostics?.failureKind === "code";
      }
      if (gate.kind === "tla" && gate.exitCode === 0) {
        const targets = gate.criticalInvariants ?? [];
        return targets.length > 0 &&
          targets.every((name) => gate.mutations?.some((m) => m.invariant === name)) &&
          gate.mutations?.every((m) => canRetryExit(m.exitCode));
      }
      return true;
    });
  return {
    ...report,
    expectedGates: gates.map((g) => g.id),
    deferredGates,
    repairable,
    phase,
    formalBudgetId: budgetId,
    riskReasons,
    destructivePaths: hygiene.destructivePaths,
    effectiveComplexity: hygiene.upgradedComplexity,
    changedLines: hygiene.changedLines,
    changedFileCount: hygiene.changedFiles.length,
    protectedReview,
    outsideReview,
    securityExpected,
    engineeringExpected,
    riskLevel,
    exception,
    configurationBlocked,
    requireTla,
    ...(formalBudget ? { formalBudget } : {}),
  };
}
