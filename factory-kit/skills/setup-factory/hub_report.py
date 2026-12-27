"""Report one Swamp delivery. Squeeze's own run resources are the acknowledgement ledger."""
from datetime import datetime
import fcntl
import json
import os
import re
import sqlite3
import shutil
import subprocess
import sys
from pathlib import Path

FIELDS = dict(inputTokens="input_tokens", outputTokens="output_tokens",
              cacheReadTokens="cache_read_tokens", cacheWriteTokens="cache_write_tokens",
              costUsd="cost_usd")
FINAL = {"done": "ready", "failed": "failed", "cancelled": "cancelled"}


def swamp(*args, payload=None):
    proc = subprocess.run(["swamp", *args, "--json", "--no-telemetry"],
                          input=json.dumps(payload) if payload else "", text=True,
                          capture_output=True, timeout=90)
    if proc.returncode:
        # Never echo command bodies, ticket text, credentials or raw provider responses.
        output = proc.stdout + proc.stderr
        reason = re.search(
            r"This run is final; its result cannot change\.|This run reference already identifies different work\.|"
            r"A final report retry must keep its result and Ask answer unchanged\.|"
            r"HTTP(?: status)? [45]\d\d\b|(?:timed out|permission denied|unauthorized|forbidden)\b",
            output, re.I)
        command = args[3] if payload else " ".join(args[:2])
        raise ValueError(f"{command} exited {proc.returncode}" + (f" ({reason[0]})" if reason else ""))
    return json.loads(proc.stdout)


def query(where, select):
    data = swamp("data", "query", where, "--select", select, "--limit", "1000")
    if data["limited"] or len(data["results"]) != data["total"]:
        raise ValueError("Incomplete local report history or usage")
    return data["results"]


def send(reporter, method, payload, expected):
    if os.getenv("HUB_DRY_RUN") == "1":
        print(json.dumps(payload))
        return
    response = swamp("behavior", "run", reporter, method, "--stdin", "--literal-inputs", payload=payload)
    records = [a["attributes"]["value"] for a in response.get("dataArtifacts", [])
               if a.get("attributes", {}).get("operation") == "report"]
    if (response.get("status") != "succeeded" or len(records) != 1
            or records[0].get("run", {}).get("state") != expected):
        raise ValueError(f"{method} missing expected Squeeze acknowledgement ({expected})")
    print(json.dumps(dict(hubRun=payload["runId"], status=records[0]["run"]["state"],
                          unmatchedCount=len(records[0].get("unmatched_outcomes") or []))))


def projection(calls, runs, excluded):
    # Keep estimates out of the reporter's cumulative acknowledgement counters.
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
    # The current Squeeze finish method accepts one model. Preserve the existing
    # Claude ledger across resumes. Report every model separately in the summary.
    claude = {m: v for m, v in totals.items() if m.startswith("claude-")}
    counters = {k: sum(v[k] for v in claude.values()) for k in FIELDS}
    counters["costUsd"] = round(counters["costUsd"], 6)
    if claude:
        counters["model"] = max(claude, key=lambda m: claude[m]["costUsd"])
    return counters, totals, projection([*calls.values(), *prior], refs, excluded)


def dollars(value):
    return f"${value:.2f}" if value is not None else "—"


def delivery(history, records, item, totals, prices=None):
    jobs = [j for j in history["jobs"] if j["name"] != "hub-report"
            and j["status"] not in ("skipped", "pending")]
    steps = [s for j in jobs for s in j.get("steps", [])]
    statuses = {"cancelled", "canceled"}
    cancelled = history["status"] in statuses or any(
        s["status"] in statuses or (s["status"] == "failed" and
        str(s.get("error", "")).strip().lower() in statuses) for s in [*jobs, *steps])
    state = records.get("outcome-state-" + item, {})
    sha = state.get("verifiedSha") or ""
    ready = (any(s["name"] == "require-pr-evidence" and s["status"] == "succeeded" for s in steps)
             and state.get("prReady") is True and state.get("state") == "pr-ready"
             and re.fullmatch("[0-9a-f]{40}", sha) and state.get("prHeadSha") == sha)
    result = "cancelled" if cancelled else "done" if ready else "failed"
    if not cancelled and (history["status"] in ("waiting", "suspended", "paused") or
                          any(j["status"] in ("waiting", "suspended", "paused") for j in jobs)):
        return None
    if (not cancelled and history["status"] == "running" and not ready
            and not any(j["status"] == "failed" for j in jobs)
            and not any(s["name"] == "require-pr-evidence" and s["status"] == "succeeded" for s in steps)):
        return None
    payload = dict(result=result, branch="factory/" + item, steps=[
        dict(label=j["name"].replace("-", " ").capitalize().replace("Pr ", "PR "),
             state="active" if j["status"] == "running" else "done", detail=j["status"]) for j in jobs])
    summary = [f'Factory run `{history["id"]}` started {history["startedAt"]}.']
    review = records.get("gemini-" + item + "-outcome-verifier", {})
    if result == "done":
        summary.append(f"Verified PR head `{sha}`.")
        if review.get("reviewedSha") == sha and review.get("needsRepair") is False and (
                review.get("aggregatedVerdict") or review.get("verdict")) == "approve":
            score = review.get("aggregatedScore") or review.get("score")
            summary.append("Outcome verifier approved" + (f" ({score}/10)." if score else "."))
            criteria = [c for c in history["inputs"].get("criteria", []) if isinstance(c, str)]
            if criteria:
                payload.update(outcomesMet=criteria, confidence="high" if (score or 0) >= 9 else "medium")
    summary.extend(["", "Cumulative workflow usage across attempts", "",
                    "| Model | Calls | Input | Output | Cache read | Cache write | Reported | Added estimate | Priced |",
                    "|---|---|---|---|---|---|---|---|---|"])
    for model, row in sorted(totals.items()):
        q = (prices or {}).get("models", {}).get(model, {})
        label = re.sub(r"[^a-zA-Z0-9_.:/-]", "_", model)[:100]
        values = [label, row["calls"], *(row[k] for k in FIELDS if k != "costUsd"),
                  dollars(row["costUsd"] if row["priced"] else None), dollars(q.get("estimatedUsd")),
                  f'{q.get("covered",row["priced"])}/{row["calls"]}']
        summary.append("| " + " | ".join(map(str, values)) + " |")
    if prices:
        for label, row in (("This workflow", prices["run"]),
                           ("Ticket including locally synced attempts", prices["ticket"])):
            summary.extend(["", f'{label} · {dollars(row["reportedUsd"])} reported · '
                            f'{dollars(row["estimatedUsd"])} added estimates · '
                            f'{dollars(row["equivalentUsd"])} API equivalent · '
                            f'{row["covered"]}/{row["calls"]} priced · {row["unpriced"]} unknown · '
                            f'{row["qualified"]} qualified estimates. '
                            f'Includes {row["supervisorTurns"]} linked supervisor turns '
                            f'({dollars(row["supervisorUsd"])}).'])
        summary.extend(["", "Supervisor coverage is " + prices["status"] + ". "
                        "Only directly linked turns are included at report time. "
                        + ("Price snapshot " + prices["catalogue"] if prices["catalogue"] else "No price catalogue available.")])
    else:
        summary.extend(["", "API estimates and supervisor coverage unavailable."])
    summary.extend(["", "API equivalents are indicative. The Squeeze single-model ledger tracks Claude workflow usage separately."])
    payload["summary"] = "\n".join(summary) + "\n\nMerge and release remain separate decisions."
    return payload


def attempt(base, ledger, history, result, counters):
    # A repeated report is not itself a resume. Only new delivery work or a changed
    # outcome advances the reference. Late telemetry can top up the same final result.
    def time(value):
        return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() if value else 0

    latest = max((time(j.get("completedAt")) for j in history["jobs"]
                  if j["name"] != "hub-report" and j["status"] in ("succeeded", "failed", "cancelled")),
                 default=0)
    remaining = counters.copy()
    for index in range(1, len(ledger) + 2):
        ref = base if index == 1 else f"{base}-r{index}"
        record = ledger.get(ref)
        if not record:
            if index <= len(ledger):
                raise ValueError("Missing previous Squeeze attempt")
            return ref, True, remaining
        status = record["status"]
        receipt = (record.get("receipt") or {}).get("state")
        if status == "running":
            if receipt not in (None, "running"):
                raise ValueError("Unexpected receipt on running Squeeze attempt")
            intent = (record.get("report") or {}).get("status")
            if index != len(ledger) or intent not in (None, "running", result):
                raise ValueError("Reconcile pending Squeeze finish before reporting another result")
            return ref, not receipt and intent in (None, "running"), remaining
        if status not in FINAL or FINAL[status] != receipt or not record.get("finishedAt"):
            raise ValueError("Unconfirmed Squeeze result")
        previous = remaining.copy()
        for key, field in FIELDS.items():
            remaining[key] -= record["usage"].get(field) or 0
            if key == "costUsd":
                remaining[key] = round(remaining[key], 6)
            if remaining[key] < 0:
                raise ValueError(f"Workflow {key} below acknowledged Squeeze usage")
        if index == len(ledger) and status == result and latest <= time(record["finishedAt"]):
            return ref, False, previous
    raise ValueError("Invalid Squeeze attempt sequence")


def report(project, run, issue, item, action, workflow, *_):
    if (not all(re.fullmatch("[a-zA-Z0-9_-]+", x) for x in (project, run, issue, item, workflow))
            or issue.lower() != item or action not in ("begin", "auto")):
        raise ValueError("Invalid reporter identity or operation")
    reporter, base = "squeeze-factory-" + project, "factory-deliver-" + run
    history = swamp("workflow", "history", "get", run)
    for key, value in dict(issueKey=issue, workItem=item, hubProject=project, hubWorkflow=workflow).items():
        if history["id"] != run or history["inputs"].get(key) != value:
            raise ValueError("Delivery identity mismatch")
    rows = query(f'modelName=="{reporter}" && name.startsWith("run-") && content.runId.startsWith("{base}")',
                 "content")
    ledger = {}
    for row in rows:
        if (not re.fullmatch(re.escape(base) + r"(?:-r[0-9]+)?", row["runId"])
                or row["issueKey"] != issue or row["workflow"] != workflow or row["kind"] != "build"
                or row["runId"] in ledger):
            raise ValueError("Conflicting Squeeze reference")
        ledger[row["runId"]] = row
    start = dict(runId=base, issueKey=issue, workflow=workflow, kind="build")
    if action == "begin":
        if not rows or (len(rows) == 1 and rows[0]["status"] == "running" and not rows[0].get("receipt")
                        and (rows[0].get("report") or {}).get("status") in (None, "running")):
            send(reporter, "reportHandStarted", start, "running")
        return
    receipts = query(f'tags.workflowRunId == "{run}" && version >= 0',
                     '{"call":name,"content":content,"version":version,"behavior":modelName,"at":createdAt}')
    records = {r["call"]: r["content"] for r in sorted(receipts,key=lambda x:x.get("version",0))
               if isinstance(r["content"], dict)}
    counters, totals, prices = usage(history, receipts)
    finish = delivery(history, records, item, totals, prices)
    if finish is None:
        return
    ref, register, delta = attempt(base, ledger, history, finish["result"], counters)
    if register:
        send(reporter, "reportHandStarted", dict(start, runId=ref), "running")
    if "model" in delta:
        finish.update(delta)
    send(reporter, "finish", dict(finish, runId=ref), FINAL[finish["result"]])


if __name__ == "__main__":
    try:
        if os.getenv("HUB_DRY_RUN") == "1":
            report(*sys.argv[1:])
        else:
            with open(".swamp/hub-report.lock", "a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                report(*sys.argv[1:])
    except (ValueError, OSError, sqlite3.Error, subprocess.TimeoutExpired, KeyError, TypeError) as error:
        print("Squeeze reporting failed:", error if type(error) is ValueError else type(error).__name__,
              file=sys.stderr)
        sys.exit(1)
