import { join, resolve } from "node:path";

export type Project = { name: string; dbPath: string };
export type Factory = Project & {
  label: string;
  repoDir: string;
  args: string[];
  path: string;
  legacyPort?: number;
};

function portNumber(raw: string) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw Error("Invalid dashboard port");
  return n;
}

export function dashboardConfig(argv: string[]) {
  const first = argv.indexOf("--factory");
  const shared = first < 0 ? argv : argv.slice(0, first);
  function option(args: string[], key: string) {
    const i = args.indexOf(key);
    if (i === -1) return;
    const value = args[i + 1];
    if (!value || value.startsWith("--") || args.lastIndexOf(key) !== i) {
      throw Error("Expected one value for " + key);
    }
    return value;
  }
  const port = portNumber(option(shared, "--port") ?? "4190");
  if (first < 0) {
    const repoDir = resolve(option(shared, "--repo-dir") ?? Deno.cwd());
    const dbPath = resolve(repoDir, option(shared, "--db") ?? ".swamp/sdlc-telemetry.sqlite");
    const projects = (option(shared, "--projects") ?? "").split(",").flatMap((entry) => {
      const i = entry.indexOf("=");
      return i > 0 && entry.slice(i + 1).trim()
        ? [{ name: entry.slice(0, i).trim(), dbPath: entry.slice(i + 1).trim() }]
        : [];
    });
    const name = projects.find((p) => resolve(p.dbPath) === resolve(dbPath))?.name ??
      "Local factory";
    const factories: Factory[] = [{
      name,
      label: name,
      dbPath,
      repoDir,
      args: argv,
      path: "/",
    }];
    return { port, factories, projects };
  }
  if (
    ["--projects", "--seed-demo"].some((k) => argv.includes(k)) ||
    [
      "--cache-root",
      "--db",
      "--repo-dir",
      "--delivery-repos",
      "--watch-root",
      "--claude-projects",
      "--legacy-port",
    ]
      .some((k) => shared.includes(k))
  ) {
    throw Error(
      "Set repository and monitoring options per --factory. Portfolio membership is automatic.",
    );
  }
  const factories: Factory[] = [];
  const ports = new Set([port]);
  for (let start = first; start < argv.length;) {
    const next = argv.indexOf("--factory", start + 1);
    const local = argv.slice(start, next === -1 ? argv.length : next);
    start += local.length;
    const name = option(local, "--factory")!;
    const repoDir = option(local, "--repo-dir");
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(name) || !repoDir || local.includes("--port")) {
      throw Error(
        "Each --factory needs a lowercase ID and --repo-dir. Specify --port once before the factories.",
      );
    }
    const dbPath = option(local, "--db") ?? join(repoDir, ".swamp", "sdlc-telemetry.sqlite");
    if (
      factories.some((f) =>
        f.name === name || resolve(f.dbPath) === resolve(dbPath) ||
        resolve(f.repoDir) === resolve(repoDir)
      )
    ) {
      throw Error("Duplicate factory, controller or database");
    }
    const alias = option(local, "--legacy-port");
    const legacyPort = alias ? portNumber(alias) : undefined;
    if (legacyPort) {
      if (ports.has(legacyPort)) throw Error("Duplicate dashboard port");
      ports.add(legacyPort);
    }
    factories.push({
      name,
      label: option(local, "--label") ?? name,
      repoDir,
      dbPath,
      args: [...local, ...shared],
      path: "/factory/" + name + "/",
      legacyPort,
    });
  }
  return { port, factories, projects: factories.map(({ name, dbPath }) => ({ name, dbPath })) };
}

// Only configured IDs can select a controller. Never accept paths from a request.
export function routeFactory(url: URL, factories: Factory[], fallback = factories[0]) {
  const match = /^\/factory\/([^/]+)(\/.*)?$/.exec(url.pathname);
  if (!match) return url.pathname.startsWith("/factory/") ? null : { factory: fallback, url };
  const factory = factories.find((f) => f.path === "/factory/" + match[1] + "/");
  if (!factory) return null;
  const local = new URL(url);
  local.pathname = match[2] || "/";
  return { factory, url: local };
}

// Waiting and running both hold the same lead slot and locks. Project live
// changes onto the read model without updating the orchestrator's reservations.
export function activeStages(
  runs: { runId: string; status: string }[],
  waits: { waits?: { runId: string; stepName: string }[]; unreadableWaits?: unknown[] } | null,
) {
  const result = new Map<string, "running" | "awaiting-design">();
  for (const run of runs) {
    if (run.status === "running") result.set(run.runId, "running");
    else if (["suspended", "paused", "waiting"].includes(run.status)) {
      const pending = waits?.waits?.filter((w) => w.runId === run.runId);
      if (pending?.length) {
        result.set(
          run.runId,
          pending.some((w) => ["design-approval", "revised-design-approval"].includes(w.stepName))
            ? "awaiting-design"
            : "running",
        );
      }
    }
  }
  return result;
}
export function reflectStages(
  nodes: { status: string; workflowRunId: string | null; type: string }[],
  stages: ReturnType<typeof activeStages>,
) {
  for (const node of nodes) {
    if (
      node.type !== "ticket" || !node.workflowRunId ||
      !["running", "awaiting-design"].includes(node.status)
    ) continue;
    node.status = stages.get(node.workflowRunId) ?? node.status;
  }
}

// Use the same single-final-decision contract as Factory Kit, even on a zero process exit.
export function reviewVerdict(text: string, recorded?: string | null) {
  try {
    return extractReviewVerdict(recorded?.trim() ? JSON.stringify({ verdict: recorded }) : text)
      .verdict;
  } catch {
    return undefined;
  }
}
function extractReviewVerdict(
  text: string,
): { verdict: "approve" | "revise"; score: number | null } {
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
    let fenced = false;
    const lines = trimmed.split(/\r?\n/).map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced;
        return "";
      }
      return fenced ? "" : line.replaceAll("**", "").replace(/^#+\s*/, "").trim();
    });
    const pattern =
      /^verdict\s*[:\-–—]\s*(approve|approved|revise|changes requested|pass|fail)\b(?:\s*[\[(]?\s*(?:score\s*[:\-–—]?\s*)?\d+(?:\.\d+)?\s*\/\s*10[\])]?)?\.?$/i;
    const decisions = lines.filter((line) => /^verdict\s*[:\-–—]/i.test(line));
    const last = lines.at(-1);
    if (decisions.length === 1 && decisions[0] === last) {
      verdict = last?.match(pattern)?.[1].toLowerCase();
    }
    const found = lines.join("\n").match(/\bscore\s*[:\-–—]?\s*(\d+(?:\.\d+)?)/i);
    if (found) score = Number(found[1]);
  }
  if (verdict && /^(approve|approved|pass)$/.test(verdict)) return { verdict: "approve", score };
  if (verdict && /^(revise|changes requested|fail)$/.test(verdict)) {
    return { verdict: "revise", score };
  }
  throw Error("Review contained no explicit APPROVE/REVISE verdict or conflicting decisions.");
}
