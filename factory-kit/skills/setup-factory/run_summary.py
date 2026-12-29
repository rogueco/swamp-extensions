"""Summarise one delivery as JSON from local Swamp history, receipts and telemetry. Sends nothing.

Run it from the controller root. A null outcome means the delivery is still running or waiting.
The output holds the run's inputs, so keep it private.
"""
import json
import re
import sqlite3
import shutil
import subprocess
import sys
from pathlib import Path

FIELDS = dict(inputTokens="input_tokens", outputTokens="output_tokens",
              cacheReadTokens="cache_read_tokens", cacheWriteTokens="cache_write_tokens",
              costUsd="cost_usd")
# The job that calls a lifecycle reporter. It reports the delivery and is not part of it.
REPORT_JOB = "lifecycle-report"
CANCELLED = {"cancelled", "canceled"}
ENDED = {"succeeded", "failed", "skipped", *CANCELLED}


def swamp(*args):
    proc = subprocess.run(["swamp", *args, "--json", "--no-telemetry"], input="", text=True,
                          capture_output=True, timeout=90)
    if proc.returncode:
        # Never echo command bodies, ticket text, credentials or raw provider responses.
        reason = re.search(r"HTTP(?: status)? [45]\d\d\b|(?:timed out|permission denied|unauthorized|forbidden)\b",
                           proc.stdout + proc.stderr, re.I)
        raise ValueError(f"{' '.join(args[:2])} exited {proc.returncode}" + (f" ({reason[0]})" if reason else ""))
    return json.loads(proc.stdout)


def query(where, select):
    data = swamp("data", "query", where, "--select", select, "--limit", "1000")
    if data["limited"] or len(data["results"]) != data["total"]:
        raise ValueError("Incomplete local history or usage")
    return data["results"]


def projection(calls, runs, excluded):
    # Keep estimates apart from the reported amounts.
    try:
        config = Path(".swamp/factory-costs.json")
        settings = json.loads(config.read_text()) if config.is_file() else {}
        catalogue = Path(settings.get("catalogue") or ".swamp/llm-pricing/catalogue.json").resolve()
        project = settings.get("claudeProject")
        allowed = [str(catalogue)]
        if project:
            path = Path(project)
            if (path.parent != Path.home() / ".claude/projects" or path.is_symlink()
                    or path.name.lower() != re.sub("[^a-z0-9]", "-", str(Path.cwd()).lower())):
                raise ValueError("Invalid controller project")
            allowed.append(str(path))
        if any("," in path for path in allowed):
            raise ValueError("Invalid usage path")
        deno = shutil.which("deno") or str(Path.home() / ".swamp/deno/deno")
        data = dict(current=runs[0]["run_id"], calls=calls, runs=runs, excluded=sorted(excluded),
                    catalogue=str(catalogue), claudeProject=project)
        out = subprocess.run([deno, "run", "--no-config", "--cached-only", "--no-prompt",
                              "--allow-read=" + ",".join(allowed), str(Path(__file__).with_name("usage.ts"))],
                             input=json.dumps(data), capture_output=True, text=True, timeout=30)
        if out.returncode == 0:
            return json.loads(out.stdout)
    except (OSError, ValueError, TypeError, subprocess.TimeoutExpired):
        pass
    return None


def usage(history, receipts):
    run = history["id"]
    item = history["inputs"]["workItem"]
    project = history["inputs"].get("project", "default")
    calls, excluded = {}, set()
    refs = [dict(run_id=run, work_item=item, started_at=history["startedAt"],
                 finished_at=history.get("completedAt"))]
    for receipt in receipts:
        name, content = receipt["call"], receipt["content"]
        if not isinstance(content, dict):
            continue
        if name.startswith("run-"):
            if isinstance(content.get("sessionId"), str):
                excluded.add(content["sessionId"])
            u = content.get("usage") or {}
            if not isinstance(u, dict) or (not u and not receipt.get("behavior","").startswith("factory-")):
                continue
            key = name
        elif name.startswith("gemini-" + item + "-"):
            # Swamp reuses the same resource name on each review round.
            key = f'{receipt["behavior"]}/{name}@{receipt["version"]}'
            u = content
        else:
            continue
        calls[key] = dict(run_id=run, call_id=key, work_item=item, model=u.get("model") or "unknown",
                          provider=u.get("provider") or "unknown", role="workflow", phase="automated",
                          started_at=receipt.get("at") or history["startedAt"], num_turns=u.get("numTurns"),
                          usage_details=json.dumps(dict(byModel=u.get("byModel") or {})),
                          **{col: u.get(field) for field, col in FIELDS.items()})
    db = Path(".swamp/sdlc-telemetry.sqlite")
    prior = []
    if db.is_file():
        conn = sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)
        try:
            conn.row_factory = sqlite3.Row
            conn.execute("BEGIN")
            tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            if {"runs", "agent_calls"} <= tables:
                refs.extend(dict(r) for r in conn.execute(
                    "SELECT run_id,work_item,started_at,finished_at FROM runs WHERE project=? AND work_item=? AND run_id!=?",
                    (project,item,run)))
                for row in conn.execute("""SELECT a.run_id,work_item,call_id,model,provider,role,phase,
                    a.started_at,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost_usd,
                    num_turns,usage_details FROM agent_calls a JOIN runs USING(run_id) WHERE runs.project=? AND work_item=?""", (project,item,)):
                    if row["run_id"] == run:
                        call = calls.setdefault(row["call_id"], {})
                        call.update({k:v for k,v in dict(row).items() if v is not None or k not in call})
                    else:
                        prior.append(dict(row))
        finally:
            conn.close()
    totals = {}
    for call in calls.values():
        model = totals.setdefault(call["model"], dict(calls=0, priced=0, **dict.fromkeys(FIELDS, 0)))
        model["calls"] += 1
        for key, col in FIELDS.items():
            model[key] += call.get(col) or 0
        model["priced"] += int(call.get("cost_usd") is not None)
    return totals, projection([*calls.values(), *prior], refs, excluded)


def dollars(value):
    return f"${value:.2f}" if value is not None else "—"


def outcome(history, records, item):
    """Decide from recorded evidence. None only means that the run is still running or waiting."""
    jobs = [j for j in history["jobs"] if j["name"] != REPORT_JOB]
    steps = [s for j in jobs for s in j.get("steps", [])]
    if history["status"] in CANCELLED or any(
            s["status"] in CANCELLED or (s["status"] == "failed" and
            str(s.get("error", "")).strip().lower() in CANCELLED) for s in [*jobs, *steps]):
        return "cancelled", None
    # While the reporter runs, its own job is the only one that has not ended.
    reporting = history["status"] == "running" and jobs and all(j["status"] in ENDED for j in jobs)
    if history["status"] not in ENDED and not reporting:
        return None, None
    done = {s["name"] for s in steps if s["status"] == "succeeded"}
    if history["inputs"].get("lane") == "design-only":
        # The saved design note is the whole result. There is no commit to verify.
        return "succeeded" if "save-design-note" in done else "failed", None
    state = records.get("outcome-state-" + item, {})
    sha = state.get("verifiedSha") or ""
    ready = ("require-pr-evidence" in done and state.get("prReady") is True and state.get("state") == "pr-ready"
             and re.fullmatch("[0-9a-f]{40}", sha) and state.get("prHeadSha") == sha)
    return ("succeeded", sha) if ready else ("failed", None)


def verdict(records, item, sha):
    """The outcome verifier's receipt. Approval counts only for the verified commit."""
    receipt = records.get("gemini-" + item + "-outcome-verifier")
    if not receipt:
        return None
    reviewed = receipt.get("reviewedSha")
    return dict(approved=bool(sha) and reviewed == sha and receipt.get("needsRepair") is False
                and (receipt.get("aggregatedVerdict") or receipt.get("verdict")) == "approve",
                score=receipt.get("aggregatedScore") or receipt.get("score"), sha=reviewed)


def markdown(history, result, sha, review, totals, prices):
    lines = [f'Factory run `{history["id"]}` started {history["startedAt"]}.']
    if result is None:
        lines.append("It has not finished.")
    if sha:
        lines.append(f"Verified PR head `{sha}`.")
    if review and review["approved"]:
        lines.append("Outcome verifier approved" + (f" ({review['score']}/10)." if review["score"] else "."))
    lines.extend(["", "Cumulative workflow usage across attempts", "",
                  "| Model | Calls | Input | Output | Cache read | Cache write | Reported | Added estimate | Priced |",
                  "|---|---|---|---|---|---|---|---|---|"])
    for model, row in sorted(totals.items()):
        q = (prices or {}).get("models", {}).get(model, {})
        label = re.sub(r"[^a-zA-Z0-9_.:/-]", "_", model)[:100]
        values = [label, row["calls"], *(row[k] for k in FIELDS if k != "costUsd"),
                  dollars(row["costUsd"] if row["priced"] else None), dollars(q.get("estimatedUsd")),
                  f'{q.get("covered",row["priced"])}/{row["calls"]}']
        lines.append("| " + " | ".join(map(str, values)) + " |")
    if prices:
        for label, row in (("This workflow", prices["run"]),
                           ("Ticket including locally synced attempts", prices["ticket"])):
            lines.extend(["", f'{label} · {dollars(row["reportedUsd"])} reported · '
                          f'{dollars(row["estimatedUsd"])} added estimates · '
                          f'{dollars(row["equivalentUsd"])} API equivalent · '
                          f'{row["covered"]}/{row["calls"]} priced · {row["unpriced"]} unknown · '
                          f'{row["qualified"]} qualified estimates. '
                          f'Includes {row["supervisorTurns"]} linked supervisor turns '
                          f'({dollars(row["supervisorUsd"])}).'])
        lines.extend(["", "Supervisor coverage is " + prices["status"] + ". "
                      "Only directly linked turns are included at report time. "
                      + ("Price snapshot " + prices["catalogue"] if prices["catalogue"] else "No price catalogue available.")])
    else:
        lines.extend(["", "API estimates and supervisor coverage unavailable."])
    lines.extend(["", "API equivalents are indicative.", "", "Merge and release remain separate decisions."])
    return "\n".join(lines)


def summarise(run):
    if not re.fullmatch("[a-zA-Z0-9_-]+", run):
        raise ValueError("Invalid run ID")
    history = swamp("workflow", "history", "get", run)
    if history["id"] != run:
        raise ValueError("Delivery identity mismatch")
    receipts = query(f'tags.workflowRunId == "{run}" && version >= 0',
                     '{"call":name,"content":content,"version":version,"behavior":modelName,"at":createdAt}')
    records = {r["call"]: r["content"] for r in sorted(receipts, key=lambda r: r.get("version", 0))
               if isinstance(r["content"], dict)}
    item = history["inputs"]["workItem"]
    totals, prices = usage(history, receipts)
    result, sha = outcome(history, records, item)
    review = verdict(records, item, sha)
    return dict(
        version=1,
        run=dict(id=run, status=history["status"], startedAt=history["startedAt"],
                 completedAt=history.get("completedAt"), inputs=history["inputs"]),
        outcome=result, branch="factory/" + item, verifiedSha=sha,
        jobs=[dict(name=j["name"], status=j["status"], completedAt=j.get("completedAt"))
              for j in history["jobs"] if j["name"] != REPORT_JOB],
        review=review, usage=dict(byModel=totals, projection=prices),
        summary=markdown(history, result, sha, review, totals, prices))


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: run_summary.py RUN_ID")
    try:
        print(json.dumps(summarise(sys.argv[1])))
    except (ValueError, OSError, sqlite3.Error, subprocess.TimeoutExpired, KeyError, TypeError) as error:
        sys.exit("Run summary failed: " + (str(error) if type(error) is ValueError else type(error).__name__))
