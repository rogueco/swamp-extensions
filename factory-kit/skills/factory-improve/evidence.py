"""Read historical evidence. Keep prose, paths, code and identifiers out of shared reports."""
import json
import re
import sqlite3
import subprocess
from contextlib import closing
from pathlib import Path

# A seat record repeats the reply already saved by the reviewer's own step.
FILTER = ('name.startsWith("council-gate-") || '
          '(stepName.startsWith("council-") && !name.startsWith("seat-")) || '
          'name.startsWith("gates-") || name.startsWith("pre-gates-")')

# Only explicit finding headings/table rows qualify. A mention in a summary is not a finding.
HEADING = re.compile(r"^(?:\|\s*)?(?:(?:[A-Z]{1,12}-?\d+)\b|(?:high|critical|medium|low)\s*[:·-])", re.I)
TOPICS = {
    "state-ordering": r"stale|race condition|out.of.order|late (?:response|reply)|cancelled|after sign.out",
    "account-boundary": r"cross.account|another (?:user|account)|account switch|wrong account|sign.out",
    "formal-coverage": r"\bTLA\+|\bTLC\b|invariant|model (?:check|miss|does|treats|timed|omit)",
    "contract-drift": r"swagger|openapi|server contract|wire format|schema drift",
    "test-coverage": r"untested|no test|missing test|doesn.t test|nothing tests|test.{0,24}(?:catch|assert|pass)",
    "accessibility": r"accessibility|voiceover|dynamic type",
    "test-delay": r"Task\.sleep|time\.Sleep|Thread\.sleep|fixed (?:delay|sleep)",
    "unchecked-crash": r"try!|fatalError\(|force.unwrap",
    "lint-bypass": r"nolint|swiftlint:disable|eslint-disable",
}


def findings(text):
    for raw in text.splitlines():
        line = raw.replace("*", "").lstrip(" #-\t")[:600]
        if not HEADING.match(line) or re.search(r":\s*(0\b|none)|\b(?:approved|resolved)\b", line, re.I):
            continue
        if not re.search(r"\b(high|critical|medium|low)\b|^[HCML]-?\d+\b", line, re.I):
            continue
        for topic, pattern in TOPICS.items():
            if re.search(pattern, line, re.I):
                yield topic


def query(root):
    cursor = []
    while True:
        cmd = ["swamp", "data", "query", FILTER, "--sort", "createdAt:asc", "--limit",
               "200", "--json", "--no-telemetry", *cursor]
        data = json.loads(subprocess.check_output(cmd, cwd=root, timeout=100, stderr=subprocess.PIPE))
        yield from data["results"]
        if not data.get("nextCursor"):
            if data.get("limited"):
                raise ValueError("Incomplete Swamp query")
            return
        cursor = ["--cursor", data["nextCursor"]]


def db(root):
    path = Path(root, ".swamp/sdlc-telemetry.sqlite").resolve()
    con = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=3)
    con.row_factory = sqlite3.Row
    return con


def completed(project, since):
    with closing(db(project["root"])) as con:
        return {r[0] for r in con.execute(
            "SELECT DISTINCT work_item FROM runs WHERE status='done' AND finished_at>=?", (since,))}


def git(repo, *args):
    return subprocess.check_output(["git", "--no-pager", "-C", str(repo), *args],
                                   stderr=subprocess.PIPE, timeout=15).decode(errors="replace")


def added(repo, base, head):
    for sha in [base, head]:
        if not re.fullmatch("[0-9a-f]{40,64}", sha):
            raise ValueError("full commit ID required")
    diff = git(repo, "diff", "--no-ext-diff", "--no-textconv", "--no-renames",
               "-U0", base, head, "--", "*.go", "*.swift", "*.kt", "*.ts", "*.tsx", "*.cs")
    source = ""
    for line in diff.splitlines():
        if line.startswith("+++ b/"):
            source = line[6:]
        elif line.startswith("+") and source:
            yield source, line[1:]


# Require independent council corroboration before proposing these weak proxies.
# They describe changes only. Existing tests and equivalent names may provide coverage.
PROXIES = {
    "async-tests": ("state-ordering", r"\bawait\b|\bTask\s*\{",
                    r"cancel|stale|race|outoforder|delayed|latereply"),
    "identity-tests": ("account-boundary", r"signout|accountid|userdefaults",
                       r"accountswitch|switchaccount|signout|logout|otheraccount"),
    "contract-tests": ("contract-drift", r'json:"|CodingKeys|Codable',
                       r"contract|decod|encod|marshal|json"),
}


def scan(lines):
    hits = set()
    affected, tested = set(), set()
    for path, line in lines:
        if re.search(r"(?:[Tt]ests?[./]|_test\.go|\.spec\.|\.test\.)", path):
            for key, (_, _, pattern) in PROXIES.items():
                if re.search(pattern, line, re.I):
                    tested.add(key)
            if re.search(TOPICS["test-delay"], line):
                hits.add("test-delay")
        else:
            for key, (_, pattern, _) in PROXIES.items():
                if re.search(pattern, line, re.I):
                    affected.add(key)
            if path.endswith(".swift") and re.search(r"\btry!\s|\bfatalError\(", line):
                hits.add("unchecked-crash")
        if re.search(TOPICS["lint-bypass"], line):
            hits.add("lint-bypass")
    return sorted(hits | (affected - tested))


def gate_facts(content):
    facts = set()
    for failure in content.get("failedGates", []):
        reason = failure.get("reason", "").lower()
        kind = failure.get("kind")
        if kind == "test":
            facts.add("test-failed")
            if "no failing test name" in reason:
                facts.add("missing-test-name")
            if "count unavailable" in reason:
                facts.add("missing-count")
        if kind == "tla":
            if "declare a required" in reason:
                facts.add("missing-formal")
            if "timed out" in reason or "budget exhausted" in reason:
                facts.add("formal-timeout")
            if "missing critical invariant" in reason:
                facts.add("missing-invariants")
        if kind in ("fmt", "lint", "hygiene", "typecheck"):
            facts.add(kind + "-failed")
    return sorted(facts)


def collect(project, since):
    root = project["root"]
    with closing(db(root)) as con:
        tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        rows = {}
        merges = {}
        for r in con.execute("SELECT * FROM runs WHERE status IN ('done','failed','escalated') "
                             "AND finished_at>=? ORDER BY finished_at", (since,)):
            rows[r["run_id"]] = dict(ticket=r["work_item"], end=r["finished_at"], done=r["status"] == "done",
                topics=[], ops=[], reviews=0, priced=0, cost=0., gates=None, code=None, seconds=0,
                activeSeconds=round(r["active_agent_ms"]/1000), reviewRecords=0, gateRecords=0)
        if not rows:
            return {}
        if "delivery_evidence" in tables:
            for r in con.execute("SELECT run_id,merged FROM delivery_evidence WHERE merged IS NOT NULL"):
                if r[0] in rows and r[1]:
                    merges[r[0]] = json.loads(r[1]) or {}
        if "formal_budgets" in tables:
            for r in con.execute("SELECT run_id,receipt FROM formal_budgets"):
                if r[0] in rows and json.loads(r[1]).get("exhausted"):
                    rows[r[0]]["ops"].append("formal-exhaustion")
        for r in con.execute("SELECT * FROM agent_calls"):
            row = rows.get(r["run_id"])
            if not row:
                continue
            role = r["role"]
            if role.startswith("council:") or role == "outcome-verifier":
                row["reviews"] += 1
                if r["cost_usd"] is not None:
                    row["priced"] += 1
                    row["cost"] += r["cost_usd"]
            if "post-workflow" in role:
                row["ops"].append("post-workflow")
            if "repair" in role:
                row["ops"].append("rework")
            if (dict(r).get("num_turns") or 0) >= project.get("turnThreshold", 80):
                row["ops"].append("high-turns")
    for record in query(root):
        row = rows.get(record.get("workflowRunId"))
        c = record.get("content") or {}
        if not row or not isinstance(c, dict):
            continue
        if "failedGates" in c:
            row["gates"] = sorted(set(row["gates"] or []) | set(gate_facts(c)))
            row["gateRecords"] += 1
            row["seconds"] += (c.get("totalDurationMs") or 0)/1000
        else:
            prose = c.get("combinedFindings") or c.get("text") or c.get("output")
            if not isinstance(prose, str):
                continue
            row["reviewRecords"] += 1
            if c.get("capacityStop") or c.get("reviewIncomplete"):
                row["ops"].append("review-incomplete")
            if c.get("needsRepair") or re.search(r"verdict\W+revise\b", prose, re.I):
                row["topics"] += list(findings(prose))
    for rid, row in rows.items():
        row["topics"] = sorted(set(row["topics"]))
        row["ops"] = sorted(set(row["ops"]))
        merge = merges.get(rid, {})
        sha = merge.get("sha", "")
        if not re.fullmatch("[0-9a-f]{40,64}", sha) or merge.get("ticket") != row["ticket"]:
            continue
        for repo in project.get("repos", []):
            try:
                parents = git(repo, "show", "-s", "--format=%P", sha).split()
                if len(parents) == 2 and parents[1] == merge.get("head"):
                    row["code"] = scan(added(repo, parents[0], sha))
                    break
            except (OSError, subprocess.SubprocessError):
                continue
    return rows
