#!/usr/bin/env python3
"""Offline Factory Improvement workflow and owner tools. Run from the Swamp repository."""
import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
import fcntl
import json
import os
from pathlib import Path
import sqlite3
import re
import subprocess
import sys
import tempfile

import advisor
import checks
import evidence

HOME = Path(".swamp/factory-improve")
CONFIG = Path("factory-improve.json")
STATE = HOME / "state.json"


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as tmp:
        tmp.write(value if isinstance(value, str) else json.dumps(value, indent=2, sort_keys=True))
        tmp.flush()
        os.fsync(tmp.fileno())
    os.replace(tmp.name, path)


def iso(dt):
    return dt.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def before(now, days):
    return iso(datetime.fromisoformat(now.replace("Z", "+00:00")) - timedelta(days=days))


def settings(cfg, project):
    options = dict(windowDays=90, collectHours=24, analysisDays=7, tickets=10, minimum=3,
                   advisoryTickets=10, maxProposals=5)
    for key in options:
        value = project.get(key, cfg.get(key, options[key]))
        if type(value) is not int or value < 1:
            raise ValueError("Invalid cadence or minimum")
        options[key] = value
    return options


def due(project, s, opt, now):
    if (s.get("collected", "") <= before(now, opt["collectHours"]/24) or
            s.get("pending") and s.get("analysed", "") <= before(now, opt["analysisDays"])):
        return True
    done = evidence.completed(project, before(now, opt["windowDays"]))
    return len(done - set(s.get("seen", []))) >= opt["tickets"]


def counts(rows, field):
    return dict(Counter(item for _, item in sorted({(r["ticket"], k) for r in rows for k in r[field] or []})))


def snapshot(s, observations, now, opt, force=False):
    since = before(now, opt["windowDays"])
    history = s.setdefault("records", {})
    known_before = set(s.get("analysedRows", []))
    for rid, row in observations.items():
        # Preserve known failures across gaps in retained evidence.
        old = history.get(rid)
        if old:
            for key in ("topics", "gates", "ops"):
                if old[key] is not None:
                    row[key] = sorted(set(row[key] or []) | set(old[key]))
            if row["code"] is None:
                row["code"] = old["code"]
        history[rid] = row
    s["records"] = {k: v for k, v in history.items() if v["end"] >= since}
    rows = list(s["records"].values())
    done = {r["ticket"] for r in rows if r["done"]}
    s["collected"] = now
    s["error"] = False
    s["pending"] = len(done - set(s.get("seen", [])))
    # A record ageing out of the rolling window is not new evidence.
    digests = {advisor.fingerprint([r["ticket"], r["end"], r["topics"], r["ops"],
                                    r["gates"], r["code"]]) for r in rows}
    changed = bool(digests - known_before)
    if rows and changed and (force or s["pending"] >= opt["tickets"] or
                             s.get("analysed", "") <= before(now, opt["analysisDays"])):
        s.update(analysedRows=sorted(digests), analysed=now, seen=sorted(done), pending=0)
        return True
    return False


def transition(rule, stage, now, reason):
    rule["stage"] = stage
    rule["events"].append(dict(at=now, stage=stage, reason=reason))


def corroborated(ids, rows):
    topics = {evidence.PROXIES[k][0] for k in ids if k in evidence.PROXIES}
    return checks.replay(ids, [r for r in rows if topics <= set(r["topics"])])[1]


def propose(s, opt, cfg, state, persist, now):
    rows = list(s["records"].values())
    rules = s.setdefault("rules", {})
    options = {}
    for k in checks.CATALOG:
        hits = corroborated([k], rows)
        if len(hits) >= opt["minimum"] and k not in rules:
            options[k] = len(hits)
    topics = counts(rows, "topics")
    selected, status = advisor.choose(options, topics, cfg, state, persist, now)
    s["provider"] = status
    # If replay cannot support a conjunction, validate each model-selected detector independently.
    singles = [[k] for ids in selected for k in ids]
    choices = selected + singles + [[k] for k in sorted(options, key=lambda k: (-options[k], k))]
    added = 0
    covered = set()
    for ids in choices:
        key = "+".join(ids)
        if key in rules or covered.intersection(ids):
            continue
        known, hits = checks.replay(ids, rows)
        if len(corroborated(ids, rows)) < opt["minimum"]:
            continue
        checks.fixtures(ids)
        rule = dict(ids=ids, created=now, historyKnown=len(known), historyHits=len(hits),
                    origin="Model" if ids in selected + singles else "Template", events=[], labels={}, shadow={},
                    baseline=sorted({r["ticket"] for r in rows}), baselineHits=sorted(hits))
        transition(rule, "Proposed", now, "Fixtures and historical replay passed")
        transition(rule, "Advisory", now, "Offline observation only")
        rules[key] = rule
        covered.update(ids)
        added += 1
        if added >= opt["maxProposals"]:
            break


def observe(rule, rows):
    if rule["stage"] == "Retired":
        return
    later = [r for r in rows if r["done"] and r["end"] > rule["created"]
             and r["ticket"] not in rule["baseline"]]
    known, hits = checks.replay(rule["ids"], later)
    for ticket in known:
        rule["shadow"][ticket] = rule["shadow"].get(ticket, False) or ticket in hits


def metrics(rule, opt):
    sample = len(rule["shadow"])
    hits = sum(rule["shadow"].values())
    labels = Counter(v["label"] for v in rule["labels"].values())
    confirmed, false = labels["confirmed"], labels["false"]
    ready = sample >= opt["advisoryTickets"] and hits > 0 and hits == confirmed
    if rule["stage"] == "Retired":
        rec = "Retired by owner"
    elif false:
        rec = "Revise or retire after false positives"
    elif sample >= opt["advisoryTickets"] and not hits:
        rec = "Review for retirement. No matches in the sample."
    elif hits > confirmed:
        rec = "Inspect unclassified matches"
    elif ready and rule["stage"] == "Advisory":
        rec = "Ready for owner review"
    elif rule["stage"] == "Mandatory":
        rec = "Review continued effectiveness"
    else:
        rec = "Continue observing"
    savings = [v["avoidedUSD"] for v in rule["labels"].values() if "avoidedUSD" in v]
    return dict(sample=sample, hits=hits, confirmed=confirmed, false=false, eligible=ready,
                target=opt["advisoryTickets"], avoidedUSD=sum(savings) if savings else None,
                recommendation=rec, stage=rule["stage"], origin=rule["origin"],
                historyHits=rule["historyHits"], historyKnown=rule["historyKnown"])


def publish(cfg, state, now):
    reports = []
    for p in cfg["projects"]:
        name = p["name"]
        s = state["projects"].get(name, {})
        rows = list(s.get("records", {}).values())
        opt = settings(cfg, p)
        summaries = []
        for key, rule in s.get("rules", {}).items():
            observe(rule, rows)
            ids = rule["ids"]
            scope = "Project"
            if "unchecked-crash" in ids:
                scope = "Swift lane"
            elif checks.source(ids) == "gates":
                scope = "Factory Kit candidate"
            summary = dict(id=key, title=checks.title(ids), action=checks.advice(ids), scope=scope,
                           created=rule["created"], **metrics(rule, opt))
            summaries.append(summary)
            dest = HOME / "proposals" / name / key
            write(dest / "rule.json", dict(ids=ids, stage=rule["stage"], project=name))
            write(dest / "fixtures.json", checks.fixtures(ids))
            write(dest / "PR.md", checks.draft(rule, summary))
            write(dest / "review.json", {k: rule[k] for k in ("baselineHits", "shadow", "labels", "events")})
        status = s.get("provider", "Awaiting evidence")
        if status == "No eligible checks" and summaries:
            status = "No new eligible checks"
        reports.append(dict(name=name, collected=s.get("collected"), analysed=s.get("analysed"),
            error=s.get("error", False), provider=status,
            pending=s.get("pending", 0), settings=opt, rules=summaries, topics=counts(rows, "topics"),
            operations=counts(rows, "ops"), gates=counts(rows, "gates"),
            code={k: n for k, n in counts(rows, "code").items() if k not in evidence.PROXIES},
            research=[dict(topic=topic, title=checks.title([k]), matches=len(checks.replay([k], rows)[1]),
                           support=len(corroborated([k], rows))) for k, (topic, _, _) in evidence.PROXIES.items()
                      if counts(rows, "topics").get(topic, 0) >= opt["minimum"]],
            tickets=len({r["ticket"] for r in rows if r["done"]}), runs=len(rows),
            replays=sum(r["code"] is not None for r in rows),
            **{k: round(sum(r[k] for r in rows), 2) for k in
               ("reviews", "cost", "priced", "seconds", "activeSeconds", "gateRecords", "reviewRecords")}))
    shared = []
    for field in ("topics", "operations", "gates", "code"):
        patterns = {}
        for rep in reports:
            if not rep["error"]:
                for k, n in rep[field].items():
                    patterns.setdefault(k, {})[rep["name"]] = n
        for k, support in patterns.items():
            if len(support) > 1 and sum(support.values()) >= cfg.get("minimum", 3):
                shared.append(dict(category=field, pattern=k, support=support))
    write(STATE, state)
    write(HOME / "summary.json", dict(version=1, updated=now, projects=reports, shared=shared,
          monthlyUSD=cfg.get("monthlyUSD", 25), **advisor.totals(state, now)))


def decide(args, cfg, state, now):
    p = next(p for p in cfg["projects"] if p["name"] == args.project)
    rule = state["projects"][args.project]["rules"][args.rule]
    if not args.reason.strip():
        raise ValueError("Owner justification required")
    if args.action in ("confirmed", "false"):
        if not rule["shadow"].get(args.ticket):
            raise ValueError("Expected a recorded shadow hit")
        entry = dict(label=args.action, at=now, reason=args.reason)
        if args.avoided is not None:
            if args.action != "confirmed" or not 0 <= args.avoided < float("inf"):
                raise ValueError("Invalid avoided cost")
            entry["avoidedUSD"] = args.avoided
        rule["labels"][args.ticket] = entry
    else:
        if args.action == "Mandatory":
            if rule["stage"] != "Advisory" or not metrics(rule, settings(cfg, p))["eligible"]:
                raise ValueError("Insufficient reviewed shadow evidence")
        if args.action == "Reviewed" and rule["stage"] != "Mandatory":
            raise ValueError("Review follows owner approval")
        if rule["stage"] == "Retired":
            raise ValueError("Already retired")
        transition(rule, args.action, now, args.reason)


def run(cfg, state, now, mode):
    result = dict(collected=0, analysed=0, errors=0, proposals=0)
    for p in cfg["projects"]:
        opt = settings(cfg, p)
        s = state["projects"].setdefault(p["name"], {})
        try:
            if mode == "scheduled" and not due(p, s, opt, now):
                continue
            rows = evidence.collect(p, before(now, opt["windowDays"]))
        except (OSError, ValueError, subprocess.SubprocessError, sqlite3.Error, KeyError, TypeError):
            s["error"] = True
            result["errors"] += 1
            continue
        analyse = snapshot(s, rows, now, opt, mode == "manual")
        result["collected"] += 1
        if analyse:
            result["analysed"] += 1
            previous = len(s.get("rules", {}))
            propose(s, opt, cfg, state, lambda: write(STATE, state), now)
            result["proposals"] += len(s["rules"]) - previous
    publish(cfg, state, now)
    return result


def main():
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    start = sub.add_parser("run")
    start.add_argument("--mode", choices=("manual", "scheduled"), default="manual")
    sub.add_parser("due")
    owner = sub.add_parser("decide")
    owner.add_argument("project")
    owner.add_argument("rule")
    owner.add_argument("action", choices=("confirmed", "false", "Mandatory", "Reviewed", "Retired"))
    owner.add_argument("--ticket")
    owner.add_argument("--avoided", type=float)
    owner.add_argument("--reason", required=True)
    test = sub.add_parser("check")
    test.add_argument("rule", type=Path)
    test.add_argument("sample", type=Path)
    test.add_argument("--enforce", action="store_true")
    args = parser.parse_args()
    if args.cmd == "check":
        rule = json.loads(args.rule.read_text())
        hit = checks.check(rule["ids"], json.loads(args.sample.read_text()))
        print(json.dumps(dict(match=hit)))
        return int(args.enforce and rule["stage"] in ("Mandatory", "Reviewed") and hit)
    local = HOME / "config.json"
    if CONFIG.exists() and local.exists():
        raise ValueError("Conflicting local and controller improvement policies")
    cfg = json.loads((local if local.exists() else CONFIG).read_text())
    if local.exists() and cfg.get("provider") != "off":
        raise ValueError("CLI improvement configuration must be offline")
    names = [p["name"] for p in cfg["projects"]]
    if not names or len(set(names)) != len(names) or not all(re.fullmatch("[a-z0-9-]{1,48}", n) for n in names):
        raise ValueError("Use unique, safe project names")
    os.umask(0o077)
    HOME.mkdir(parents=True, exist_ok=True)
    with (HOME / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        now = iso(datetime.now(timezone.utc))
        state = json.loads(STATE.read_text()) if STATE.exists() else {"projects": {}}
        if args.cmd == "due":
            for p in cfg["projects"]:
                try:
                    if due(p, state["projects"].get(p["name"], {}), settings(cfg, p), now):
                        return 0
                except (OSError, ValueError, subprocess.SubprocessError, sqlite3.Error, KeyError, TypeError):
                    return 0
            return 3
        if args.cmd == "decide":
            decide(args, cfg, state, now)
            publish(cfg, state, now)
        else:
            print(json.dumps(run(cfg, state, now, args.mode)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
