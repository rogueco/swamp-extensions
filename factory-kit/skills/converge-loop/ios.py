"""Resource-aware XCTest partitions, result validation and advisory timings shared by iOS runners."""
from collections import Counter
from contextlib import contextmanager
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time
import uuid


class ReportError(ValueError):
    """The result bundle is unreadable or contradicts itself or the exit status."""


OUTCOME = {"Passed": "passed", "Failed": "failed", "Skipped": "skipped", "Expected Failure": "passed"}


def _cases(tests):
    """Every Test Case node of `xcresulttool get test-results tests`, with its suite path."""
    if not isinstance(tests, dict) or not isinstance(tests.get("testNodes"), list):
        raise ReportError("Result bundle has no testNodes list")
    found = []

    def walk(node, suites):
        if not isinstance(node, dict):
            raise ReportError("Malformed test node")
        kind, name = node.get("nodeType"), node.get("name")
        if kind == "Test Case":
            found.append((node, suites))
            return
        children = node.get("children", [])
        if not isinstance(children, list):
            raise ReportError("Malformed test node children")
        if kind == "Test Suite" and isinstance(name, str):
            suites = suites + [name]
        for child in children:
            walk(child, suites)

    for node in tests["testNodes"]:
        walk(node, [])
    return found


def counts(tests, summary, device):
    """One outcome per test case, from the bundle's test tree, checked against its summary.

    `device` is the UDID of the simulator the runner created: a bundle that ran anywhere
    else, or on more than one device, is refused.
    """
    devices = tests.get("devices") if isinstance(tests, dict) else None
    if not isinstance(devices, list) or [d.get("deviceId") if isinstance(d, dict) else None for d in devices] != [device]:
        raise ReportError("Result bundle did not run on exactly the simulator created for this run")
    found = {"passed": 0, "failed": 0, "skipped": 0}
    expected_failures = 0
    for node, _ in _cases(tests):
        result = node.get("result")
        if result not in OUTCOME:
            raise ReportError(f"Unknown test result {result!r}")
        found[OUTCOME[result]] += 1
        expected_failures += result == "Expected Failure"
    total = sum(found.values())
    if total == 0:
        raise ReportError("No test case ran")
    if not isinstance(summary, dict):
        raise ReportError("Result bundle summary is not an object")
    stated = {key: summary.get(key) for key in ("totalTestCount", "passedTests", "failedTests", "skippedTests", "expectedFailures")}
    counted = {"totalTestCount": total, "passedTests": found["passed"] - expected_failures, "failedTests": found["failed"],
               "skippedTests": found["skipped"], "expectedFailures": expected_failures}
    if stated != counted:
        raise ReportError(f"Result bundle summary {stated} disagrees with its test tree {counted}")
    return {"total": total, **found}


def verdict(found, exit_status):
    """0 or 1 for a run whose counts and xcodebuild exit status tell the same story."""
    if (exit_status == 0) != (found["failed"] == 0):
        raise ReportError(f"Result bundle counts {found['failed']} failed tests but xcodebuild exited {exit_status}")
    return 0 if found["failed"] == 0 else 1


def failed_names(tests):
    """The identifier of every failed case, with a parameterised one's argument labels."""
    names = [node.get("nodeIdentifier") for node, _ in _cases(tests) if node.get("result") == "Failed"]
    return [name for name in names if isinstance(name, str) and re.fullmatch(r"(?:\w+/)+\w+\((?:\w+:)*\)", name)]


def capacity(root, most=3):
    """What this Mac has spare, how many `simulators` it can run side by side, and in `refused` why not one more.

    Over a hosted run a simulator keeps about 1.4 cores busy, hence two idle ones for each. The load average is
    only noted: it also counts work that waits, and stays high for minutes after a burst such as our own build.
    """
    def read(*cmd):
        return subprocess.check_output(cmd, timeout=20, text=True).strip()
    try:
        cores = os.cpu_count() or 1
        idle = re.search(r"([0-9.]+)% idle", read("top", "-l", "2", "-s", "5", "-n", "0").split("CPU usage:")[-1])
        found = dict(cores=cores, load=round(os.getloadavg()[0], 1),
                     idlePercent=float(idle[1]), memoryGB=int(read("sysctl", "-n", "hw.memsize")) // 2**30,
                     freeMemoryPercent=int(read("memory_pressure", "-Q").split()[-1].rstrip("%")),
                     freeDiskGB=round(shutil.disk_usage(root).free / 2**30, 1))
    except (TypeError, ValueError, IndexError, OSError, subprocess.SubprocessError) as error:
        return dict(simulators=1, refused=[f"this Mac could not be measured ({type(error).__name__})"])

    idle = round(found["idlePercent"] * cores / 100, 1)
    def against(count):
        needs = [(cores >= 4 * count, f"{cores} cores, needs {4 * count}"),
                 (idle >= 2 * count, f"{idle:g} cores idle, needs {2 * count}"),
                 (found["memoryGB"] >= 16 * count, f"{found['memoryGB']} GB memory, needs {16 * count}"),
                 (found["freeMemoryPercent"] >= 10 * count, f"{found['freeMemoryPercent']}% memory free, needs {10 * count}%"),
                 (found["freeDiskGB"] > 10 * count, f"{found['freeDiskGB']:g} GB disk free, needs over {10 * count}")]
        return [reason for met, reason in needs if not met]
    count = 1
    while count < most and not against(count + 1):
        count += 1
    return dict(found, simulators=count, refused=against(count + 1) if count < most else [])


def room(root):
    """Whether two simulators can run side by side."""
    return capacity(root)["simulators"] > 1


def matches(name, suites):
    return any(name.startswith(suite + "/") or name == suite for suite in suites)


def seconds(case):
    """How long a case took. The bundle gives a parameterised case the mean of its arguments, so those are added up."""
    runs = [node for node in case.get("children") or [] if isinstance(node, dict) and node.get("nodeType") == "Arguments"]
    took = [run.get("durationInSeconds", 0) for run in runs or [case]]
    if any(type(value) not in (int, float) or not math.isfinite(value) or value < 0 for value in took):
        raise ReportError("Invalid test duration")
    return sum(took)


def observations(tests, only, skip):
    rows = {}
    for node, _ in _cases(tests):
        name = node.get("nodeIdentifier")
        if not name or name in rows or (only and not matches(name, only)) or matches(name, skip):
            raise ReportError(f"Unexpected or repeated test identifier {name!r}")
        rows[name] = round(seconds(node), 4)
    if any(not any(matches(name, [suite]) for name in rows) for suite in only):
        raise ReportError("A requested suite ran no tests")
    return rows


def combine(parts, previous=None):
    counts, times = Counter(), {}
    for found, rows in parts:
        if not rows or times.keys() & rows.keys() or len(rows) != found["total"]:
            raise ReportError("Empty, incomplete or overlapping test partition")
        counts.update(found)
        times.update(rows)
    if previous is not None and previous.keys() != times.keys():
        raise ReportError("Test identifiers changed across repetitions")
    return dict(counts), times


def declared(suites, root):
    """Those of `suites` whose type some source file under `root` declares. A renamed one then runs with the rest."""
    types = set()
    for file in Path(root).rglob("*"):
        if file.suffix in (".swift", ".m", ".mm") and file.is_file():
            types.update(re.findall(r"(?:\b(?:struct|class|actor|enum)|@implementation)\s+(\w+)", file.read_text(errors="replace")))
    return [suite for suite in suites if suite.rpartition("/")[2] in types]


def balance(times, suites, shards=2):
    """Deals `suites` out so partitions finish together, longest first, by the time each took before.

    Returns the lists for all partitions but the last. That one runs every test no list names,
    so it starts with the time of everything outside `suites`, and a new suite always runs there.
    Until there are times, the others share `suites` evenly.
    """
    taken = {suite: sum(took for name, took in times.items() if matches(name, [suite])) for suite in suites}
    loads = [0.0] * (shards - 1) + [sum(times.values()) - sum(taken.values()) if times else math.inf]
    lists = [[] for _ in loads]
    for suite in sorted(suites, key=lambda suite: (-taken[suite], suite)):
        lightest = min(range(shards), key=lambda n: (loads[n], len(lists[n])))
        loads[lightest] += taken[suite]
        lists[lightest].append(suite)
    return [sorted(names) for names in lists[:-1] if names]


def partitions(selected, split, parallel):
    """(only, skip) for each simulator: together the `selected` suites, or every test when there are none.

    In parallel, `split` names the suites of one partition, or is a list of such lists, and the last partition
    runs whatever they leave out.
    """
    scope = sorted(set(selected))
    if not parallel or not split:
        return [(scope, [])]
    named = [split] if isinstance(split[0], str) else split
    return [(suites, []) for suites in named] + [(scope, [suite for suites in named for suite in suites])]


def test_command(plan, target, device, bundle, only, skip):
    return [
        "xcodebuild", "test-without-building", "-xctestrun", str(plan), "-destination", f"id={device}",
        *([f"-only-testing:{target}/{suite}" for suite in only] or [f"-only-testing:{target}"]),
        *[f"-skip-testing:{target}/{suite}" for suite in skip],
        "-resultBundlePath", str(bundle), "-collect-test-diagnostics", "never", "-parallel-testing-enabled", "NO",
    ]


@contextmanager
def timed(phases, name):
    """Adds the seconds the block takes to `phases`[`name`], also when it raises."""
    start = time.monotonic()
    try:
        yield
    finally:
        phases[name] = round(phases.get(name, 0) + time.monotonic() - start, 3)


# Timing receipts are advice. They place suites on simulators and feed the dashboard; no result depends on one.
RECEIPT = re.compile(r"\d{13}-[0-9a-f]{32}(?:-unfinished)?\.json")


def record(directory, row, keep=200):
    """Writes one timing receipt and drops the oldest past `keep`. A run without `counts` is named unfinished."""
    try:
        directory = Path(directory)
        directory.mkdir(parents=True, exist_ok=True)
        row = {"version": 1, "ended": int(time.time() * 1000), **row}
        path = directory / f"{row['ended']}-{uuid.uuid4().hex}{'' if row.get('counts') else '-unfinished'}.json"
        temp = path.with_suffix(".tmp")
        temp.write_text(json.dumps(row, allow_nan=False))
        temp.replace(path)
        for old in sorted(file for file in directory.iterdir() if RECEIPT.fullmatch(file.name))[:-keep]:
            old.unlink(missing_ok=True)
        return path
    except (OSError, TypeError, ValueError) as error:
        print(f"iOS timing not recorded: {type(error).__name__}", file=sys.stderr)


def last_times(directory):
    """Each test's time in the newest full run that passed, or {} without a readable one."""
    try:
        files = sorted((file for file in Path(directory).iterdir() if RECEIPT.fullmatch(file.name)), reverse=True)
    except OSError:
        return {}
    for file in files:
        try:
            row = json.loads(file.read_text())
            times, found = row["tests"], row["counts"]
            if row["group"] == "full" and found["passed"] == found["total"] == len(times) and all(
                    type(took) in (int, float) and math.isfinite(took) and took >= 0 for took in times.values()):
                return times
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            continue
    return {}
