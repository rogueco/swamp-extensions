import { parse, stringify } from "jsr:@std/yaml@1.0.5";
import { basename, join, relative } from "node:path";
import { deliveryInputs, Profile, requiredProviders, requiresFormalCheck } from "./factory.ts";
import { checkedHelper, skillsDir } from "../extensions/behaviors/_lib/kit_paths.ts";
import {
  findPython,
  python,
  realPath,
  shell,
  slashes,
  windows,
} from "../extensions/behaviors/_lib/platform.ts";
import { checkTicket } from "../extensions/behaviors/_lib/writing_check.ts";
import { githubRepository, manualRepository } from "../extensions/behaviors/_lib/delivery_modes.ts";

export const examples = {
  go: {
    kind: "backend",
    test: "go test -json -count=1 ./...",
    detail: "Go module. Keep go vet and CI race checks where required.",
  },
  dotnet: {
    kind: "backend",
    test: "dotnet test",
    detail: "One test project. Split multi-project summaries into separate gates.",
  },
  typescript: {
    kind: "frontend",
    test: "npm run test:ci",
    detail:
      "Requires an existing non-watch test:ci script with Jest or Vitest totals. Match the package manager.",
  },
  python: {
    kind: "backend",
    test: "python3 -m pytest -q",
    detail: "Run in the project environment with pytest installed.",
  },
  ios: {
    kind: "mobile",
    test: "xcodebuild test -scheme App -destination 'platform=iOS Simulator,name=iPhone 16'",
    detail:
      "Replace scheme and destination, or use the trusted simulator runner. Requires macOS and XCTest totals.",
  },
  android: {
    kind: "mobile",
    test: "./gradlew :app:testDebugUnitTest --rerun-tasks --console=plain",
    detail:
      "Set the module and variant. Configure a final test count or use a trusted report wrapper.",
  },
  custom: {
    kind: "fullstack",
    test: "",
    detail: "Supply an approved suite command from the repository root.",
  },
} as const;
type Stack = keyof typeof examples;

function defaults(driver: string, defaultLane: string) {
  return {
    defaultLane,
    driver,
    auth: "cli",
    availableProviders: ["anthropic", "openai", "google"],
    lanes: { "full-delivery": { publishPullRequest: false } },
  };
}

export function exampleProfile() {
  const targets = Object.entries(examples).filter(([name]) => name !== "custom").map((
    [name, example],
  ) => ({
    name,
    kind: example.kind,
    repoPath: "../example-" + name,
    stage5Gates: [{ id: "suite", kind: "test", command: example.test }],
  }));
  return {
    schemaVersion: 2,
    project: { name: "examples" },
    delivery: defaults("opus", "guided"),
    targets,
  };
}

type Inventory = {
  scopes: {
    root: string;
    stack: string;
    scripts: string[];
    manifests: string[];
    recommend: string[];
    verifyWiring: string[];
  }[];
  warnings: string[];
  ciFiles: string[];
  secretScanner: { status: string };
};
const profileFile = "factory-kit.yaml";
const decoder = new TextDecoder();

async function run(tool: string, args: string[], cwd: string) {
  const out = await new Deno.Command(tool, {
    args,
    cwd,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    signal: AbortSignal.timeout(60000),
  }).output();
  return out.success ? decoder.decode(out.stdout).trim() : undefined;
}

export async function inspect(root: string, source: string) {
  const repo = await realPath(source);
  if (!(await Deno.stat(repo)).isDirectory) throw Error("Select a repository directory");
  const helper = await checkedHelper(await skillsDir(root), "learn-repo/discover.py");
  const result = await run(await python(), ["-I", "-B", helper, repo], root);
  if (!result) {
    throw Error("Repository discovery failed. Check the Python installation and read access.");
  }
  const inventory: Inventory = JSON.parse(result);
  const { scopes } = inventory;
  const scope = scopes.length === 1 && scopes[0].root === "." ? scopes[0] : undefined;
  let stack: Stack = "custom";
  if (scope) {
    if (scope.stack === "go" || scope.stack === "dotnet" || scope.stack === "python") {
      stack = scope.stack;
    }
    if (["node", "react", "vue"].includes(scope.stack)) stack = "typescript";
    if (
      scope.stack === "swift" &&
      scope.manifests.some((p) => p.endsWith(".xcodeproj/project.pbxproj"))
    ) stack = "ios";
    if (scope.stack === "gradle" && await exists(join(repo, "gradlew"))) stack = "android";
  }
  const suggestedTest = (stack === "typescript" && !scope?.scripts.includes("test:ci")) ||
      ["ios", "android"].includes(stack)
    ? ""
    : examples[stack].test;
  return { repo, inventory, stack, suggestedTest };
}

async function exists(path: string) {
  try {
    await Deno.lstat(path);
    return true;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
}

export async function createProfile(
  root: string,
  repo: string,
  ask: (question: string, initial: string) => string,
  stack: Stack,
  initialTest: string,
) {
  const path = join(root, profileFile);
  if (await exists(path)) {
    throw Error(
      "Existing factory-kit.yaml preserved. Compare the discovery report and merge target changes manually.",
    );
  }
  const suite = ask("Required suite from repository root", initialTest).trim() ||
    ask("A required test command must report a positive count. Enter the suite command", "").trim();
  if (!suite) throw Error("A required test command must report a positive count.");
  const name = ask("Project", basename(repo));
  const target = ask("Target name", "app");
  const kind = ask("Kind (backend, frontend, mobile, fullstack, infra)", examples[stack].kind);
  const baseBranch = ask("Base branch", "main");
  const sourceRemote = ask("Git remote", "origin");
  let repositoryUrl: string | undefined;
  if (/^[a-zA-Z0-9][\w.-]*$/.test(sourceRemote)) {
    const url = await run("git", ["remote", "get-url", "--all", sourceRemote], repo);
    if (url) {
      try {
        repositoryUrl = "https://github.com/" + githubRepository(url);
      } catch {
        // Offline discovery is supported. Doctor checks the destination before delivery.
      }
    }
  }
  const driver = ask("Build driver (opus, fable, astra, sol)", "opus");
  const defaultLane = ask("Default mode (guided, delegated, design-only)", "guided");
  const gates = [];
  for (const kind of ["fmt", "lint", "typecheck", "build"]) {
    const command = ask("Required " + kind + " command (blank to skip)", "");
    if (command) gates.push({ id: kind, kind, command });
  }
  gates.push({ id: "test", kind: "test", command: suite });
  const draft = {
    schemaVersion: 2,
    project: { name },
    delivery: defaults(driver, defaultLane),
    targets: [{
      name: target,
      kind,
      baseBranch,
      sourceRemote,
      ...(repositoryUrl ? { repositoryUrl } : {}),
      repoPath: slashes(relative(root, repo)) || ".",
      stage5Gates: gates,
    }],
  };
  const yaml = stringify(draft);
  Profile.parse(parse(yaml));
  console.log(yaml);
  if (ask("Save this profile in the controller? Type yes to create it", "") !== "yes") {
    return false;
  }
  await Deno.writeTextFile(path, yaml, { createNew: true, mode: 0o600 });
  return true;
}

type Plan = Awaited<ReturnType<typeof deliveryInputs>>;
export function requirements(plan: Plan) {
  const tools = new Set(["git", "python3", "swamp"]);
  const manual = new Set<string>();
  const providers = new Set(requiredProviders(plan, plan.lane, plan.driver, plan.gates));
  if (providers.has("anthropic")) tools.add("claude");
  if (providers.has("openai")) tools.add("codex");
  if (providers.has("google") && plan.auth === "cli") tools.add("agy");
  if (plan.lane !== "design-only") tools.add("gh");
  if (
    plan.lane !== "design-only" &&
    (requiresFormalCheck(plan) || plan.gates.some((g) => g.kind === "tla"))
  ) {
    tools.add("java");
    manual.add("Check TLC, its JAR and model coverage on this host.");
  }
  for (const gate of plan.gates) {
    if (!gate.required) continue;
    const binary = gate.command.split(/\s+/)[0];
    if (
      /^(go|gofmt|dotnet|node|npm|pnpm|yarn|bun|python3?|pytest|ruff|swift|xcodebuild|gradle|cargo|deno|make|bash|sh|\.\/gradlew)$/
        .test(binary)
    ) {
      tools.add(binary);
      if (binary === "./gradlew" || binary === "gradle") tools.add("java");
    } else manual.add("Check the tools and working directory for gate " + gate.id + ".");
  }
  manual.add(
    "Confirm " + [...providers].join(", ") + " access using " + plan.auth +
      " authentication. Check provider quota separately.",
  );
  if (tools.has("gh")) {
    manual.add("Check gh auth status and access to the configured GitHub repository.");
  }
  return { tools: [...tools], manual: [...manual] };
}

async function executable(path: string) {
  try {
    const file = await Deno.stat(path);
    return file.isFile && (windows || Boolean((file.mode ?? 0) & 0o111));
  } catch (e) {
    // Windows cannot open the Microsoft Store placeholders that it puts on PATH.
    if (windows || e instanceof Deno.errors.NotFound || e instanceof Deno.errors.NotADirectory) {
      return false;
    }
    throw e;
  }
}

/** Finds a tool the way the runner will, given the PATH to search. */
export async function installed(tool: string, path: string, sourcePath: string) {
  if (windows && ["python3", "sh", "bash"].includes(tool)) {
    // These come from the real Python and Git for Windows, not from PATH.
    return await (tool === "python3" ? python() : shell()).then(() => true, () => false);
  }
  // The Store puts both a placeholder and its real Python on PATH. Only running it tells them apart.
  if (windows && tool === "python") return await findPython([tool]).then(() => true, () => false);
  const folders = path.split(windows ? ";" : ":").filter(Boolean);
  // Checks run in sh, which also starts npm's own script. The kit starts these ones itself.
  const direct = ["git", "gh", "swamp", "agy", "claude", "codex"].includes(tool);
  const names = !windows ? [tool] : direct ? [tool + ".exe"] : [tool + ".exe", tool + ".cmd", tool];
  const candidates = tool.startsWith("./")
    ? [join(sourcePath, tool)]
    : folders.flatMap((dir) => names.map((name) => join(dir, name)));
  return (await Promise.all(candidates.map(executable))).some(Boolean);
}

export async function doctor(
  root: string,
  name: string,
  ticket: string,
  path: string,
  serverConfigured = false,
  expectedItem?: string,
) {
  const profile = Profile.parse(parse(await Deno.readTextFile(join(root, profileFile))));
  const plan = await deliveryInputs(root, profile, name, parse(await Deno.readTextFile(ticket)));
  if (expectedItem !== undefined && expectedItem !== plan.workItem) {
    throw Error("Ticket ID does not match workItem");
  }
  const writing = checkTicket(plan);
  const problems = writing.findings.filter((x) => x.severity === "error").map((x) => x.message);
  const { tools, manual } = requirements(plan);
  manual.push(...writing.findings.filter((x) => x.severity === "warning").map((x) => x.message));
  const missing: string[] = [];
  for (const tool of tools) {
    if (!await installed(tool, path, plan.sourcePath)) missing.push(tool);
  }
  if (missing.length) problems.push("Missing executables: " + missing.join(", "));
  if (tools.includes("xcodebuild") && Deno.build.os !== "darwin") {
    problems.push("Run Xcode gates on macOS.");
  }
  const source = await realPath(plan.sourcePath);
  if (!missing.includes("git")) {
    const git = (...args: string[]) => run("git", args, source);
    if (await git("rev-parse", "--show-toplevel") !== source) {
      problems.push("repoPath must be a Git checkout root.");
    } else if (plan.lane !== "design-only") {
      const remote = plan.sourceRemote;
      if (!/^[a-zA-Z0-9][\w.-]*$/.test(remote)) problems.push("Invalid Git remote name.");
      else {
        const url = await git("remote", "get-url", "--all", remote);
        try {
          const actual = githubRepository(url ?? "");
          const target = profile.targets.find((t) => t.name === name)!;
          const expected = plan.lane === "full-delivery"
            ? githubRepository(target.repositoryUrl ?? "")
            : manualRepository(root, profile.targets, plan);
          if (!expected) {
            manual.push(
              "Set targets[].repositoryUrl to bind manual publication to a specific GitHub repository.",
            );
          }
          if (
            actual !==
              githubRepository(await git("remote", "get-url", "--push", "--all", remote) ?? "") ||
            (expected && actual !== expected)
          ) {
            problems.push("GitHub remote does not match the publication target.");
          }
        } catch {
          problems.push(
            "PR confirmation requires matching GitHub fetch, push and configured destinations. Check for conflicting targets.",
          );
        }
        if (
          await git(
            "show-ref",
            "--verify",
            "--quiet",
            "refs/remotes/" + remote + "/" + plan.sourceBase,
          ) === undefined
        ) {
          manual.push("Fetch and confirm the configured remote base branch before delivery.");
        }
      }
    }
  }
  const scanner = await checkedHelper(await skillsDir(root), "setup-factory/betterleaks.py");
  if (!missing.includes("python3") && !await run(await python(), ["-I", "-B", scanner], root)) {
    problems.push(
      "Betterleaks self-test failed. Run the pinned setup helper and check its result.",
    );
  }
  const config = join(root, ".swamp.yaml");
  if (!await exists(config)) problems.push("Run doctor from an installed Swamp controller.");
  else {
    const settings = parse(await Deno.readTextFile(config)) as {
      datastore?: { format?: number };
      serverAddress?: string;
    };
    if (settings.datastore?.format === 3 && (serverConfigured || settings.serverAddress)) {
      problems.push("Use server-side execution for delivery signal waits. See docs/storage.md.");
    } else if (
      !missing.includes("swamp") &&
      await run("swamp", [
          "workflow",
          "validate",
          "@rogueco/factory-deliver",
          "--no-telemetry",
          "--json",
        ], root) === undefined
    ) {
      problems.push(
        "Validate factory-deliver and check @swamp/git and @swamp/agent-runner in this controller.",
      );
    }
  }
  return { target: name, lane: plan.lane, tools, problems, manual };
}

if (import.meta.main) {
  try {
    const [repo, flag, file, extra] = Deno.args;
    const root = await realPath(".");
    if (repo === "--examples" && !flag) console.log(stringify(exampleProfile()));
    else if (repo === "doctor" && flag && file && Deno.args.length <= 4) {
      const report = await doctor(
        root,
        flag,
        file,
        Deno.env.get("PATH") ?? "",
        Boolean(Deno.env.get("SWAMP_SERVE_URL") || Deno.env.get("SWAMP_SERVER_URL")),
        extra,
      );
      console.log(JSON.stringify(report, null, 2));
      if (report.problems.length) Deno.exitCode = 1;
    } else if (
      !repo || repo.startsWith("-") || repo === "doctor" || file || (flag && flag !== "--guided")
    ) {
      throw Error("Usage: setup REPOSITORY [--guided] | --examples | doctor TARGET TICKET.yaml");
    } else {
      const report = await inspect(root, repo);
      if (flag !== "--guided") console.log(JSON.stringify(report, null, 2));
      else {
        const { scopes, ciFiles, warnings, secretScanner } = report.inventory;
        console.log("Betterleaks", secretScanner.status, "· CI files", JSON.stringify(ciFiles));
        for (const scope of scopes) {
          console.log(
            scope.stack,
            JSON.stringify(scope.root),
            "· scripts",
            JSON.stringify(scope.scripts),
          );
          if (scope.verifyWiring.length) console.log("Check wiring", scope.verifyWiring.join(", "));
          if (scope.recommend.length) console.log("Consider", scope.recommend.join(", "));
        }
        for (const warning of warnings) console.log(JSON.stringify(warning));
        if (!Deno.stdin.isTerminal()) throw Error("Guided setup needs an interactive terminal.");
        const ask = (question: string, initial: string) => {
          const value = prompt(question, initial);
          if (value === null) throw Error("Cancelled without writing a profile.");
          return value.trim() || initial;
        };
        console.log(
          "Choose one stack for suggestions. Keep all required CI checks, including other projects. Commands run from the Git root.",
        );
        const selected = ask("Stack (" + Object.keys(examples).join(", ") + ")", report.stack);
        if (!Object.hasOwn(examples, selected)) throw Error("Unknown stack");
        const stack = selected as Stack;
        console.log(examples[stack].detail);
        if (examples[stack].test) console.log("Example: " + examples[stack].test);
        const saved = await createProfile(
          root,
          report.repo,
          ask,
          stack,
          stack === report.stack ? report.suggestedTest : "",
        );
        console.log(
          saved
            ? "Created factory-kit.yaml. Review the profile and run doctor before delivery."
            : "Profile unchanged.",
        );
      }
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Setup failed.");
    Deno.exitCode = 1;
  }
}
