import { slashes, windows } from "./platform.ts";
import { z } from "npm:zod@4.3.6";
import { InvariantName } from "./gates.ts";
import type { GateCommand } from "./gate_runner.ts";

type Gate = z.infer<typeof GateCommand>;
const config = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
export const ModelPlan = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  module: InvariantName,
  paths: z.array(
    z.string().regex(/^[\w+.@/-]+$/).refine((x) => !x.includes("..") && !x.startsWith("/")),
  ).min(1),
  configs: z.array(config).min(1),
  mutations: z.array(
    z.object({
      config: z.string().regex(/^(?:mutations\/)?[A-Za-z0-9][A-Za-z0-9_-]*$/),
      invariant: InvariantName,
      temporal: z.boolean().optional(),
    }).strict(),
  ).min(1),
}).strict().refine(
  (m) =>
    new Set([...m.configs, ...m.mutations.map((x) => x.config)]).size ===
      m.configs.length + m.mutations.length,
  "Duplicate TLC configuration",
);
export type Plan = z.infer<typeof ModelPlan>;
export function designModels(markdown: string) {
  return markdown.split(/\r?\n/).filter((line) => /^\s*FORMAL_MODEL\s/.test(line))
    .map((line) => ModelPlan.parse(JSON.parse(line.trim().slice(13))));
}

/** The faults a model gains, or nothing at all if anything else about it changes. */
export function addedFaults(approved: Plan, proposed: Plan) {
  const text = (value: unknown) => JSON.stringify(value);
  const kept = new Set(approved.mutations.map(text));
  const added = proposed.mutations.filter((m) => !kept.has(text(m)));
  const same = text({ ...proposed, mutations: [] }) === text({ ...approved, mutations: [] }) &&
    proposed.mutations.length - added.length === approved.mutations.length;
  return same ? added : undefined;
}

// Only the installation may narrow an inherited file mapping. Match an exact
// function edit against both Git trees, including its surrounding context.
const ImpactRule = z.object({
  path: z.string().regex(/^[\w+.@/-]+$/),
  unaffected: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).min(1),
  dependencies: z.array(z.string().min(1)).min(1),
  before: z.string().min(1),
  after: z.string().min(1),
}).strict();

const TestLeg = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_.-]+$/),
  command: z.string().trim().min(1),
  timeoutSeconds: z.number().int().positive().max(86400).default(1800),
}).strict();
const paths = z.array(
  z.string().regex(/^[\w+.@-][\w+.@/-]*$/).refine((v) => !v.includes("..") && !v.includes("//")),
).min(1);
const EarlyCheck = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,48}$/),
  category: z.enum(["focused", "logic", "hosted", "journey", "snapshot", "integration"]),
  kind: z.enum(["test", "custom"]).default("test"),
  suiteFlag: z.literal("--tests").optional(),
  command: z.string().trim().min(1),
  timeoutSeconds: z.number().int().min(1).max(3600).default(600),
  rules: z.array(
    z.object({
      paths,
      suites: z.array(z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_./#-]*$/)).default([]),
    }).strict(),
  ).min(1),
}).strict();
const Target = z.object({
  earlyChecks: z.array(EarlyCheck).refine(
    (checks) => new Set(checks.map((c) => c.id)).size === checks.length,
    "Duplicate early check",
  ).optional(),
  testMatrices: z.record(
    z.string(),
    z.object({
      probe: TestLeg.optional(),
      legs: z.array(TestLeg).min(1),
      repeat: z.number().int().min(1).max(10).default(1),
    }).strict(),
  ).optional(),
  staticAnalysis: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/).optional(),
  impactRules: z.array(ImpactRule).optional(),
  fullTest: z.string().trim().min(1).optional(),
  fullTestRepeatFlag: z.literal("--repeat").optional(),
  repositories: z.array(z.string().regex(/^[\w.-]+$/)).min(1),
  ci: z.enum(["go-race", "cargo", "declared"]).default("declared"),
  models: z.array(ModelPlan.extend({ location: z.literal("controller").optional() }))
    .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length, "Duplicate model ID")
    .default([]),
  extraGates: z.array(
    z.object({
      id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/),
      kind: z.enum(["fmt", "lint", "typecheck", "build", "test", "custom", "freshness", "hygiene"]),
      command: z.string().trim().min(1),
      formal: z.boolean().optional(),
    }).strict(),
  ).optional(),
}).strict();
export const Registry = z.object({ targets: z.array(Target) }).strict();
export async function targetFor(
  skills: string | undefined,
  source: string | undefined,
  onWindows = windows,
) {
  if (!skills || !source) return;
  let raw;
  try {
    raw = await Deno.readTextFile(skills + "/verification-registry.json");
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return;
    throw e;
  }
  const repo = slashes(source).replace(/\/+$/, "").split("/").pop()!
    .replace(onWindows ? /\.git$/i : /\.git$/, "");
  // Windows opens Orders-API and orders-api alike, so either must keep its checks.
  const same = (name: string) =>
    onWindows ? name.toLowerCase() === repo.toLowerCase() : name === repo;
  const targets = Registry.parse(JSON.parse(raw)).targets.filter((t) => t.repositories.some(same));
  if (targets.length > 1) throw Error("Ambiguous verification profile for " + repo);
  const target = targets[0];
  if (target?.ci === "cargo" && !target.extraGates) {
    throw Error(
      "Migrate local Cargo CI commands to extraGates in the trusted registry. Use [] only for standard Cargo checks.",
    );
  }
  return target;
}

// Restrict rewrites to recognised, complete test commands. Preserve focused
// commands and require the full suite alongside them.
export function alignCI(
  gates: Gate[],
  ci?: z.infer<typeof Target>["ci"],
  extraGates: z.infer<typeof Target>["extraGates"] = [],
) {
  for (const check of extraGates) {
    const same = gates.find((g) =>
      g.command === check.command && g.kind === check.kind && g.required
    );
    if (same) { if (check.formal) same.formal = true; }
    else gates.push({ ...check, required: true });
  }
  if (ci === "go-race") {
    const command = `coverage=$(mktemp) || exit 1
trap 'rm -f "$coverage"' EXIT
go test ./... -count=1 -race -p 2 -coverprofile="$coverage" -covermode=atomic -json`;
    for (const g of gates) {
      if (
        g.kind === "test" &&
        /^go test \.\/\.\.\. -count=1 -race(?: -p 2)?(?: -json)?$/.test(g.command)
      ) g.command = command;
    }
    if (!gates.some((g) => g.required && g.kind === "test" && g.command === command)) {
      gates.push({ id: "ci-go-race", kind: "test", command, required: true });
    }
  }
  if (ci === "cargo") {
    for (
      const [id, kind, command] of [
        ["ci-cargo-fmt", "fmt", "cargo fmt --all -- --check"],
        ["ci-cargo-clippy", "lint", "cargo clippy --all-targets -- -D warnings"],
        ["ci-cargo-test", "test", "cargo test --all-targets"],
        ["ci-cargo-doc", "custom", "cargo test --doc"],
      ] as const
    ) {
      if (!gates.some((g) => g.command === command && g.required && g.kind === kind)) {
        gates.push({ id, kind, command, required: true });
      }
    }
  }
}

export function staticGate(
  skills: string,
  profile: string,
  phase: "pre-review" | "final",
  policy = skills,
): Gate {
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const runner = quote(skills + "/learn-repo/analysis.py");
  const file = quote(policy + "/analysis/" + profile + ".json");
  return {
    id: "factory-static",
    kind: "lint",
    required: true,
    command: "python3 -B " + runner + " " + file + " --phase " + phase +
      ' --ticket="$FACTORY_WORK_ITEM"',
  };
}

export function staticSummary(stdout: string, stderr: string, success: boolean) {
  const rows = stdout.split(/\r?\n/).filter((s) => /^(?:block|advise) /.test(s))
    .sort((a, b) => Number(b.startsWith("block ")) - Number(a.startsWith("block ")));
  const unavailable = stderr.split(/\r?\n/).filter((s) => /^[-\w]+ unavailable in /.test(s))
    .map((line) => line.split(":")[0]);
  return [...rows, ...unavailable].join(" · ").replace(/[|`<>]/g, "").slice(0, 400) ||
    (success ? "Static checks complete" : "Static analysis failed. Check the profile and tools.");
}

export function orderingRisks(text: string) {
  // Remove database cursor syntax and display labels while keeping pagination and lock signals.
  const words = text
    .replace(/\b(?:with\s+)?[\w.]+\.cursor\([^)]*\)(?:\s+as\s+cursor\b)?/gi, " ")
    .replace(/\bcursor\s*=\s*(?=$|[;\n])/gmi, " ")
    .replace(
      /\bcursor\.(?:execute(?:many|script)?|fetchone|fetchall|fetchmany|close|rowcount|description|lastrowid)\b/gi,
      " ",
    )
    .replace(
      /(?:["'`]cursor["'`]|\bcursor)\s*:\s*(?:["'`](?:pointer|default|auto|text|not-allowed|grab|grabbing|move|help|wait|progress)["'`]|pointer\b)/gi,
      " ",
    )
    .replace(/(["'`])(?:sign|log) out\1|>\s*(?:sign|log) out\s*</gi, " ")
    .replace(/\bidempotency-key\b/gi, " ")
    .replace(/\bwait(?:ing)? for updates?\b/gi, " ")
    .replace(
      /\b(?:signOut|logOut)(?:Button|Label|Icon|Title|Link|MenuItem)\b/gi,
      " ",
    )
    .replace(/\b(?:log|sign)[ _-]?out\s+(?:button|label|icon|link)\b/gi, " ").replace(
      /([a-z])([A-Z])/g,
      "$1 $2",
    ).replace(/[_-]/g, " ");
  const rules: [string, RegExp][] = [
    [
      "account isolation",
      /\b(?:switch(?:ing)? accounts?|account switch(?:ing)?|sign out|log out|(?:credential|session) (?:epoch|generation|version)s?|token (?:epoch|version)s?|cross account)\b/i,
    ],
    [
      "offline delivery",
      /\b(?:outbox|offline (?:queue|sync)|pending (?:write|upload)s?|sync engine)\b/i,
    ],
    [
      "replay or duplicate writes",
      /\b(?:replay (?:protection|pending|queue|request|event|message)s?|idempoten(?!cy keys?\b)\w*|deduplicat(?:e|ed|es|ing|ion) (?:requests?|events?|messages?|writes?|uploads?|retries|submissions?)|at most once|exactly once|retr(?:y|ied|ies) (?:queue|write|upload|request|submission)s?|lost repl(?:y|ies))\b/i,
    ],
    [
      "optimistic reconciliation",
      /\b(?:optimistic (?:update|write|insert|delete|change|edit|mark|flag|state|value|entry|entries|item|message)s?|reconcile (?:pending|optimistic|outbox|cached|local|remote|server|state|history))\b/i,
    ],
    [
      "response ordering",
      /\b(?:(?:late|delayed|stale|out of order) (?:response|reply|replies|result|read|cache|snapshot)s?|stale while revalidate|(?:request|refresh|fetch|reload) (?:epoch|generation|sequence)s?)\b/i,
    ],
    [
      "concurrent writes",
      /\b(?:concurrent (?:reads?|writes?|updates?|publishers?)|competing (?:workers?|publishers?)|compare and swap|advisory lock|background (?:publisher|worker)s?|background jobs? (?:race|queue|retry|overlap)|skip locked|for update)\b/i,
    ],
  ];
  const risks = rules.filter(([, re]) => re.test(words)).map(([label]) => label);
  if (
    /\b(?:pagination|paginate|cursor|load older|next page)\b/i.test(words) &&
    /\b(?:refresh|delete|realtime|invalidate)\w*\b/i.test(words)
  ) risks.push("overlapping pages");
  return risks;
}

// A key identifier alone can also be request plumbing. A registered model
// or separate evidence of retries always takes precedence over a dismissal.
export function possibleOrderingRisk(text: string) {
  return /\bidempotency(?:[ _]?key)s?\b/i.test(text);
}

export function productionPath(path: string) {
  return !/(^|\/)(?:[^/]*Tests?|tests?|fixtures?|vendor|generated|node_modules)\/|(?:_test|\.test|\.spec|Tests?)\.[^/]+$/i
    .test(path) &&
    /\.(?:swift|kt|java|go|rs|cs|ts|tsx|js|jsx|py|sql|rb|vue)$/i.test(path);
}

type Profile = z.infer<typeof Target>;

// The changed paths select trusted controller entries. No diff text becomes shell input.
export function earlyChecks(target: Profile | undefined, files: string[]) {
  return (target?.earlyChecks ?? []).flatMap((check) => {
    const matches = check.rules.filter((rule) =>
      rule.paths.some((path) =>
        files.some((file) => path.endsWith("/") ? file.startsWith(path) : file === path)
      )
    );
    if (!matches.length) return [];
    const suites = Array.from(new Set(matches.flatMap((rule) => rule.suites))).sort();
    const args = check.suiteFlag ? suites.flatMap((suite) => [check.suiteFlag, suite]) : suites;
    const command = [check.command, ...args].join(" ");
    return [{
      id: "impact-" + check.id,
      category: check.category,
      suites,
      gate: {
        id: "impact-" + check.id,
        kind: check.kind,
        command,
        required: true,
        timeoutSeconds: check.timeoutSeconds,
      },
    }];
  });
}

// Only controller-defined legs may satisfy a target's mandatory full suite.
export function expandMatrix(gates: Gate[], target: Profile | undefined, name?: string) {
  const ids = new Set<string>();
  if (!name) return ids;
  const matrix = target?.testMatrices?.[name];
  if (!matrix) throw Error("Unknown test matrix " + name);
  const commands = new Set(matrix.legs.map((l) => l.command));
  if (commands.size !== matrix.legs.length) throw Error("Duplicate matrix command");
  if (target?.fullTest && !commands.has(target.fullTest)) {
    throw Error("Matrix must include the exact full suite");
  }
  for (let i = gates.length - 1; i >= 0; i--) {
    const g = gates[i];
    if (g.kind === "test" && commands.has(g.command) && !g.formal) gates.splice(i, 1);
  }
  const add = (leg: z.infer<typeof TestLeg>, id: string) => {
    ids.add(id);
    gates.push({ ...leg, id, required: true, kind: "test" });
  };
  if (matrix.probe) add(matrix.probe, "matrix-probe");
  for (let n = 1; n <= matrix.repeat; n++) {
    for (const leg of matrix.legs) add(leg, "matrix-" + leg.id + "-" + n);
  }
  return ids;
}

export function requireFullTest(gates: Gate[], command?: string, repeatFlag?: "--repeat") {
  if (!command) return;
  const same = gates.find((g) => {
    if (g.kind !== "test") return false;
    const current = g.command.trim();
    if (current === command) return true;
    const prefix = command + " " + repeatFlag + " ";
    return !!repeatFlag && current.startsWith(prefix) &&
      /^(?:[1-9]|10)$/.test(current.slice(prefix.length));
  });
  if (same) same.required = true;
  else gates.push({ id: "full-suite", kind: "test", command, required: true });
}

export async function affectedModel(
  model: Plan,
  files: string[],
  rules: Profile["impactRules"],
  read: (file: string) => Promise<[string, string]>,
) {
  for (const file of files) {
    if (!matchesModel(model, [file])) continue;
    if (file.startsWith("docs/formal/")) return true;
    const candidates = rules?.filter((rule) =>
      file === rule.path && rule.unaffected.includes(model.id) &&
      !files.some((f) => rule.dependencies.some((d) => d.endsWith("/") ? f.startsWith(d) : f === d))
    );
    if (candidates?.length !== 1) return true;
    const { before, after } = candidates[0];
    try {
      const [old, current] = await read(file);
      if (
        old.includes("\uFFFD") || old.includes("\0") || old.split(before).length !== 2 ||
        old.replace(before, () => after) !== current || old === current
      ) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export function matchesModel(m: Plan, files: string[]) {
  return files.some((f) =>
    f.startsWith("docs/formal/" + m.id + "/") ||
    m.paths.some((path) => path.endsWith("/") ? f.startsWith(path) : f === path)
  );
}

// Only a bare, conventional wrapper is interchangeable with a registered plan.
// Do not silently remove additional shell operations or custom configurations.
export function wrapperModel(g: Gate) {
  if (!["custom", "tla"].includes(g.kind) || g.mutations?.length || g.criticalInvariants?.length) {
    return;
  }
  const match = g.command.trim().match(
    /^(?:(?:perl -e 'alarm shift; exec @ARGV' \d+|(?:g?timeout) \d+[smh]?) )?(?:(?:sh|bash) )?(?:\.\/)?docs\/formal\/([a-z][a-z0-9-]*)\/(check(?:-mutations)?\.sh)$/,
  );
  return match?.[1];
}

export function usesFormalBudget(g: Gate) {
  return g.kind === "tla" || g.formal === true ||
    /(?:\btlc2\.TLC\b|\btla2tools[^/\s]*\.jar|\btlc(?:\.py)?\b|(?:^|\/|\s)docs\/formal\/|(?:^|\/|\s)formal\/[^ ]+\/check(?:-mutations)?\.sh)/i
      .test(g.command) ||
    /(?:^|[-_.])(?:tla|tlc|formal|mutations?)(?:$|[-_.])/i.test(g.id);
}

export function deduplicateFormal(gates: Gate[], models: Set<string>) {
  const seen = new Map<string, Gate>();
  for (let i = 0; i < gates.length;) {
    const gate = gates[i];
    const wrapper = wrapperModel(gate);
    if (wrapper && models.has(wrapper)) {
      gates.splice(i, 1);
      continue;
    }
    if (!usesFormalBudget(gate)) {
      i++;
      continue;
    }
    if (["fmt", "lint", "hygiene"].includes(gate.kind)) {
      throw Error("Formal checks cannot run as mechanical gates: " + gate.id);
    }
    const script = gate.command.match(
      /docs\/formal\/([a-z][a-z0-9-]*)\/check(?:-mutations)?\.sh\b/,
    );
    if (script && models.has(script[1]) && gate.kind !== "tla") {
      throw Error("Separate extra commands from the registered model wrapper for " + script[1]);
    }
    const command = wrapper
      ? gate.command.slice(gate.command.indexOf("docs/formal/"))
      : gate.command;
    const key = JSON.stringify([gate.kind, command, gate.criticalInvariants, gate.mutations]);
    const first = seen.get(key);
    if (first) {
      first.required ||= gate.required;
      gates.splice(i, 1);
    } else {
      seen.set(key, gate);
      i++;
    }
  }
}

export function attachModels(
  gates: Gate[],
  plans: Plan[],
  skills: string,
  controllerIds = new Set<string>(),
) {
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  deduplicateFormal(gates, new Set(plans.map((p) => p.id)));
  const ids = new Set<string>();
  for (const m of plans) {
    if (ids.has(m.id)) throw Error("Duplicate model plan " + m.id);
    ids.add(m.id);
    const location = controllerIds.has(m.id) ? " --controller " : " ";
    const prefix = "python3 " + quote(skills + "/formal-model/tlc.py") + location + m.id + " " +
      m.module + " ";
    const criticalInvariants = [...new Set(m.mutations.map((x) => x.invariant))];
    const mutations = m.mutations.map((x) => ({
      id: x.config.replace("mutations/", ""),
      invariant: x.invariant,
      command: prefix + x.config + " " + x.invariant + " " + (x.temporal ? "temporal" : "safety"),
      ...(x.temporal ? { temporal: true } : {}),
    }));
    gates.push({
      id: m.id,
      kind: "tla",
      required: true,
      criticalInvariants,
      mutations,
      command: m.configs.map((c) =>
        prefix + c + " " + criticalInvariants.join(",") + " intact " + m.configs.join(" ")
      )
        .join(" && "),
    });
  }
}
