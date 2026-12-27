import { runCommand } from "./process.ts";

// Read only machine output, never follow paths printed by a candidate.
export async function xmlCount(text: string, signal?: AbortSignal) {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return null;
  const result = await runCommand(
    "python3",
    [
      "-I",
      "-c",
      String.raw`
import sys, xml.etree.ElementTree as ET
root=ET.fromstring(sys.stdin.buffer.read())
if root.tag not in ("testsuite","testsuites","assemblies","test-run"): sys.exit(1)
count=0
for node in root.iter():
    if node.tag in ("failure","error","errors") and (node.tag!="errors" or len(node)): sys.exit(1)
    if any(int(node.get(k,"0")) for k in ("failures","errors","failed")): sys.exit(1)
    if node.tag=="testcase":
        if node.find("skipped") is None and node.get("status") not in ("disabled","notrun","skipped"): count+=1
    elif node.tag in ("test","test-case"):
        result=node.get("result")
        if result in ("Pass","Passed"): count+=1
        elif result not in ("Skip","Skipped"): sys.exit(1)
print(count)
`,
    ],
    Deno.cwd(),
    { stdin: text, timeoutSeconds: 10, signal },
  );
  return result.success ? Number(new TextDecoder().decode(result.stdout)) : null;
}

export function testCount(stdout: string, stderr = ""): number | null {
  const text = stdout.trim();
  if (text.startsWith("{")) {
    try {
      const records = text.startsWith("{\n") || text.startsWith("{\r\n")
        ? [JSON.parse(text)]
        : text.split(/\r?\n/).map((line) => JSON.parse(line));
      if (records.length === 1 && "numPassedTests" in records[0]) {
        const { numPassedTests, numFailedTests, success } = records[0];
        return success === true && numFailedTests === 0 && Number.isSafeInteger(numPassedTests) &&
            numPassedTests >= 0
          ? numPassedTests
          : null;
      }
      // go test -json. A truncated stream cannot certify unfinished packages.
      const done = new Set<string>();
      const packages = new Set<string>();
      let count = 0;
      for (const event of records) {
        if (!event?.Package || !event.Action || event.Action === "fail") return null;
        packages.add(event.Package);
        if (event.Test && event.Action === "pass") count++;
        if (!event.Test && ["pass", "skip"].includes(event.Action)) done.add(event.Package);
      }
      return done.size === packages.size ? count : null;
    } catch {
      return null;
    }
  }

  const ansi = new RegExp("\x1b" + String.raw`\[[0-9;]*m`, "g");
  const log = [text, stderr].join("\n").replace(ansi, "").replaceAll("\r", "");
  if (/^\s*Tests:?\s+[^\n]*\b[1-9]\d*\s+failed\b/im.test(log)) return null;
  if (
    /^\s*(?:=+\s*)?(?:\d+ (?:passed|skipped|xfailed|warnings?), )*[1-9]\d* (?:failed|errors?)\b/im
      .test(log)
  ) return null;
  const reports = [...log.matchAll(/^FACTORY_TESTS (\{.*\})$/gm)];
  if (reports.length) {
    if (reports.length !== 1) return null;
    try {
      const { passed, failed } = JSON.parse(reports[0][1]);
      return failed === 0 && Number.isSafeInteger(passed) && passed >= 0 ? passed : null;
    } catch {
      return null;
    }
  }

  // XCTest repeats suite counts. Only the outer suite is authoritative.
  const suite = [
    ...log.matchAll(
      /^Test Suite '(?:All|Selected) tests' passed[^\n]*\n\s*Executed (\d+) tests?, (?:with (\d+) tests? skipped and )?(?:with )?0 failures?\b/gm,
    ),
  ];
  if (suite.length === 1) return Math.max(0, Number(suite[0][1]) - Number(suite[0][2] ?? 0));
  if (suite.length > 1) return null;
  const rust = [...log.matchAll(/^test result: ok\. (\d+) passed; 0 failed;/gm)];
  if (rust.length) return rust.reduce((sum, match) => sum + Number(match[1]), 0);
  const totals = [
    ...log.matchAll(
      /^\s*(\d+) (?:tests? completed|examples?)(?:, (\d+) (?:failed|failures?))?(?:, (\d+) (?:skipped|pending))?\s*$/gm,
    ),
  ];
  if (totals.length) {
    return totals.length === 1 && !Number(totals[0][2])
      ? Math.max(0, Number(totals[0][1]) - Number(totals[0][3] ?? 0))
      : null;
  }
  const summaries = [
    /^\s*(?:=+ )?(?:\d+ (?:skipped|deselected|xfailed), )*(\d+) passed(?:, \d+ (?:skipped|xfailed|xpassed|deselected|warnings?))* in [\d.]+s(?: \([^)]*\))?(?: =+)?\s*$/gm,
    /^\s*(?:✔\s+)?Test run with (\d+) tests? (?:in \d+ suites? )?passed (?:after|in) /gm,
    /^\s*ok \| (\d+) passed \| 0 failed\b/gm, // Deno
    /^\s*Tests:?\s+(?:\d+ (?:skipped|todo|pending)(?:,\s*|\s+\|\s+))*(\d+) passed(?:,|\s+\||\s+\(|$)/gm, // Jest/Vitest
    /^\s*Passed!\s+- Failed:\s*0,\s*Passed:\s*(\d+),/gm, // dotnet
  ].flatMap((pattern) => [...log.matchAll(pattern)]);
  if (summaries.length !== 1) return null;
  const count = Number(summaries[0][1]);
  return Number.isSafeInteger(count) ? count : null;
}

// Store filtered identifiers and hints. Raw assertion text can contain secrets.
export function failureEvidence(stdout: string, stderr: string, exit: number) {
  const names = new Set<string>(), packages = new Set<string>(), hints = new Set<string>();
  const add = (set: Set<string>, s: unknown) => {
    if (
      typeof s === "string" && set.size < 100 && /^[\w.:/+\-\[\]]{1,120}$/.test(s) &&
      !/(?:token|secret|password|bearer|ghp_|sk-|akia|@|[0-9]{8}|[0-9a-f]{24}|[a-z0-9]{8}-[a-z0-9]{4}-)/i
        .test(s)
    ) set.add(s);
  };
  function reported(value: unknown) {
    if (!value || typeof value !== "object") return;
    const report = value as Record<string, unknown>;
    for (const prop of ["failedTests", "testFailures", "failures"]) {
      const group = report[prop];
      if (!Array.isArray(group)) continue;
      for (const failure of group) {
        const id = typeof failure === "string"
          ? failure
          : failure?.testIdentifierString ?? failure?.testName;
        if (typeof id === "string") add(names, id.replace(/\(\)$/, ""));
      }
    }
    if (Array.isArray(report.testResults)) {
      for (const suite of report.testResults) {
        if (!Array.isArray(suite?.assertionResults)) continue;
        for (const t of suite.assertionResults) if (t?.status === "failed") add(names, t.title);
      }
    }
  }
  const log = (stdout + "\n" + stderr).replace(
    new RegExp("\x1b" + String.raw`\[[0-9;]*m`, "g"),
    "",
  );
  if (stdout.trimStart().startsWith("{")) {
    try {
      reported(JSON.parse(stdout));
    } catch { /* streaming JSON */ }
  }
  for (const line of log.split(/\r?\n/)) {
    if (line.startsWith("{") || line.startsWith("FACTORY_TESTS ")) {
      try {
        const event = JSON.parse(line.replace(/^FACTORY_TESTS /, ""));
        reported(event);
        if (event?.Action === "fail") {
          add(packages, event.Package);
          add(names, event.Test?.split?.("/")[0]);
        }
      } catch { /* A plain-text diagnostic can also start with a brace. */ }
    }
    // A parameterised case may give its arguments in brackets after the name.
    const swift = line.match(
      /^\s*(?:FAILED |[✘✗] Test |Test case ')([\w./]+)(?:\((?:[\w]+:)*\))?(?: \[.*?\])?(?:' failed|:| failed)/i,
    );
    if (swift) add(names, swift[1]);
    const m = line.match(
      /^\s*(?:--- FAIL: |test |Failed |FAIL\s+|✕ |× |✗ |● )([\w.:/+-]+)(?:\s+\.\.\. FAILED|\s+\(|\s+\[|$)/,
    ) ?? line.match(/Test Case '-?\[?([\w.]+)[ .]([\w]+)\]?' failed/);
    if (m) add(names, m[2] ? m[1] + "." + m[2] : m[1]);
  }
  let infrastructure = false;
  let possibleInfrastructure = false;
  let codeFailure = names.size > 0 || packages.size > 0;
  for (
    const [pattern, hint, kind] of [
      [
        /port .*5432\/tcp.*not found|Cannot connect to the Docker daemon|container.*failed to start/i,
        "Check Docker and database container startup",
        "infrastructure",
      ],
      [/WARNING: DATA RACE/, "Inspect the race detector report", "code"],
      [/timed out|timeout exceeded/i, "Check suite timeout and blocked workers", "ambiguous"],
      [/build failed|compilation failed|error: cannot find/i, "Check compilation errors", "code"],
      [/no space left on device/i, "Check free disk space", "infrastructure"],
      [
        /unable to find a destination|failed to boot|CoreSimulatorService.*(invalid|unavailable)/i,
        "Check simulator availability",
        "infrastructure",
      ],
      [
        /permission denied|not permitted|operation refused/i,
        "Check runner permissions",
        "ambiguous",
      ],
    ] as const
  ) {
    if (!pattern.test(log)) continue;
    hints.add(hint);
    if (kind === "infrastructure") infrastructure = true;
    else if (kind === "ambiguous") possibleInfrastructure = true;
    else codeFailure = true;
  }
  // Swift Testing may report a parameterized case under a large hosted parent.
  // Suggest the nested suite only after the identifier has passed redaction.
  for (const name of names) {
    const nested = name.match(/^((?:\w+\/)+\w+Tests)\/\w+$/);
    if (nested && hints.size < 6) {
      hints.add(
        "Reproduce in " + nested[1] + " first. Check the selected cases before widening scope",
      );
    }
  }
  if (exit === 65 && !names.size) hints.add("Inspect the XCTest result bundle and build log");
  const summary = [
    "Exit " + exit,
    names.size ? "Tests " + [...names].slice(0, 5).join(", ") : "No failing test name reported",
    packages.size ? "Packages " + [...packages].join(", ") : "",
    ...hints,
    hints.size ? "" : "Rerun this gate at the recorded commit",
  ].filter(Boolean).join(" · ").slice(0, 400);
  const failureKind: "infrastructure" | "code" | "unknown" =
    infrastructure || (possibleInfrastructure && !names.size)
      ? "infrastructure"
      : codeFailure
      ? "code"
      : "unknown";
  return { failureKind, summary, tests: [...names], packages: [...packages], hints: [...hints] };
}
export function failureSummary(stdout: string, stderr: string, exit: number) {
  return failureEvidence(stdout, stderr, exit).summary;
}
