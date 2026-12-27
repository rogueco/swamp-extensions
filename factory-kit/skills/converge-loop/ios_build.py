"""Build a committed iOS project once for focused and final simulator tests."""
from concurrent.futures import ThreadPoolExecutor, wait
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import subprocess as sp
import sys
import tempfile
import time

import ios

HERE = Path(__file__).resolve().parent


def digest(products, *, source=False):
    hasher = hashlib.sha256()
    # Exclude only the checkout's Git metadata. Include ignored and generated inputs.
    paths = (file for entry in products.iterdir() if entry.name != ".git"
             for file in ([entry] if entry.is_symlink() or not entry.is_dir() else entry.rglob("*"))) if source else products.rglob("*")
    for file in sorted(paths):
        if file.is_symlink():
            if products not in file.resolve(strict=True).parents:
                raise ValueError(f"Link outside its folder: {file.relative_to(products)}")
            content = os.readlink(file)
        elif file.is_file():
            with file.open("rb") as stream:
                h = hashlib.sha256()
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    h.update(block)
            content = h.hexdigest()
        elif file.is_dir():
            continue
        else:
            raise ValueError("Unknown build product")
        hasher.update(json.dumps([str(file.relative_to(products)), file.lstat().st_mode, content]).encode())
    return hasher.hexdigest()


def products(cache):
    """The test plan built under `cache`, which must be the only one."""
    plans = list((cache / "derived/Build/Products").glob("*.xctestrun"))
    if len(plans) != 1:
        raise ValueError(f"Expected a single simulator test plan, found {len(plans)}")
    return plans[0]


def keep(cache, key):
    """Marks the finished build under `cache` as the one `key` describes.

    A checkout with a link that leads out of it, or nowhere, can't be compared later. Its build is used once.
    """
    plan = products(cache)
    built = digest(plan.parent)
    try:
        source = digest(cache / "src", source=True) if key.get("head") else None
    except (OSError, ValueError, RuntimeError) as error:
        print(f"Build not kept for the next check: {error}", file=sys.stderr)
    else:
        (cache / "receipt.json").write_text(json.dumps([key, built, source]))
    return plan


def intact(cache, key):
    """The test plan of the finished build under `cache`, or None if it isn't `key`'s or its products changed."""
    marker = cache / "receipt.json"
    if not marker.is_file() or marker.is_symlink():
        return None
    try:
        plan = products(cache)
        source = digest(cache / "src", source=True) if key.get("head") else None
        return plan if marker.read_text() == json.dumps([key, digest(plan.parent), source]) else None
    except (OSError, ValueError):
        return None


def kept(cache, key, env):
    """The test plan of an earlier build of exactly `key`, or None if there is none or anything in it changed.

    Tests may read the checkout they were compiled from, at `cache`/src, so that must still be `key`'s commit too.
    """
    plan = intact(cache, key)
    def git(*args):
        return sp.run(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=cache / "src", env=env,
                      check=True, capture_output=True, text=True, timeout=60).stdout.strip()
    try:
        if plan and git("rev-parse", "HEAD") == key["head"] and not git("status", "--porcelain", "--untracked-files=no"):
            return plan
    except (OSError, sp.SubprocessError):
        pass
    return None


def mirror(fresh, copy):
    """Makes `copy` hold exactly the files of `fresh`. One that is already the same isn't touched, so Xcode doesn't rebuild it."""
    def folder(path):
        return path.is_dir() and not path.is_symlink()
    def files(root):
        return {path.relative_to(root) for path in root.rglob("*") if not folder(path)}
    def content(path):
        return path.lstat().st_mode, os.readlink(path) if path.is_symlink() else path.read_bytes()
    old, new = files(copy), files(fresh)
    for name in old - new:
        (copy / name).unlink()
    for path in sorted(filter(folder, copy.rglob("*")), reverse=True):
        if not folder(fresh / path.relative_to(copy)):
            path.rmdir()
    for name in new:
        if name not in old or content(copy / name) != content(fresh / name):
            (copy / name).unlink(missing_ok=True)
            (copy / name).parent.mkdir(parents=True, exist_ok=True)
            shutil.copy(fresh / name, copy / name, follow_symlinks=False)


def build(cache, key, env):
    plan = kept(cache, key, env)
    if plan:
        return plan, True
    if cache.exists():
        shutil.rmtree(cache)
    cache.mkdir(mode=0o700)
    src = cache / "src"
    sp.run(["git", "clone", "--quiet", "--no-local", "--no-checkout", ".", src],
           check=True, env=env, timeout=120)
    sp.run(["git", "-c", "core.hooksPath=/dev/null", "checkout", "-q", "--detach", key["head"]],
           cwd=src, check=True, env=env, timeout=60)
    command = ["xcodebuild", "build-for-testing", "-quiet", "-project", key["project"], "-scheme",
               key["scheme"], "-configuration", "Debug", "-destination", "generic/platform=iOS Simulator",
               "-derivedDataPath", str(cache / "derived"), "ARCHS=" + key["arch"],
               "CODE_SIGN_IDENTITY=-", "CODE_SIGN_STYLE=Manual", "DEVELOPMENT_TEAM=",
               "PROVISIONING_PROFILE_SPECIFIER="]
    sp.run(command, cwd=src, env=env, timeout=600, check=True, stdout=sp.DEVNULL, stderr=sp.DEVNULL)
    return keep(cache, key), False


def partition(plan, target, runtime, kind, env, only, skip, phases, test_timeout):
    with tempfile.TemporaryDirectory() as directory:
        bundle = Path(directory) / "tests.xcresult"
        device = Path(directory) / "device"
        cmd = ios.test_command(plan, target, "{udid}", bundle, only, skip)
        # Capture the actual leased UDID outside the disposable result bundle.
        result = sp.run([sys.executable, "-I", HERE / "simulator.py", "run", "--device-type", kind,
                        "--runtime", runtime, "--timings", "--timeout", str(test_timeout), "--", "/bin/sh", "-c",
                        'printf %s "$FACTORY_SIMULATOR_UDID" > "$1" && shift && exec "$@" >/dev/null',
                        "run", device, *cmd], cwd=directory, env=env, stdout=sp.PIPE, stderr=sp.DEVNULL)
        code = result.returncode
        try:
            # bootstatus also writes progress to stdout, sometimes without a newline.
            measured = json.loads(result.stdout.rpartition(b"\nFACTORY_SIM_TIMES ")[2])
            for key in ("createSeconds", "bootSeconds", "testSeconds", "cleanupSeconds"):
                value = measured.get(key)
                if type(value) in (float, int) and 0 <= value < 86400 and math.isfinite(value):
                    phases[key] = value
        except (AttributeError, OSError, ValueError):
            pass
        def read(what):
            return json.loads(sp.check_output(["xcrun", "xcresulttool", "get", "test-results", what,
                                               "--path", bundle, "--compact"], env=env, timeout=60))
        if not bundle.exists():
            raise ValueError(f"Simulator produced no result bundle (status {code})")
        tests, summary = read("tests"), read("summary")
        found = ios.counts(tests, summary, device.read_text())
        if code or found["failed"] or found["skipped"]:
            for name in ios.failed_names(tests):
                print("Test Case '" + name + "' failed", file=sys.stderr)
            raise ValueError(f"Simulator status {code}, counts {found}")
        times = ios.observations(tests, only, skip)
        # The rest of testSeconds is installing and starting the app, and closing the bundle.
        phases["executionSeconds"] = round(sum(times.values()), 3)
        return found, times


def record(root, report):
    # Only keep the latest attempt. Timings never participate in verification.
    try:
        with tempfile.TemporaryDirectory(dir=root) as folder:
            path = Path(folder) / "times.json"
            path.write_text(json.dumps(report, allow_nan=False))
            path.replace(root / "last-run.json")
    except (OSError, ValueError):
        print("iOS timing unavailable", file=sys.stderr)


def verify(root, head, project, scheme, target, template, selected, split, repeat=1, *, test_timeout=900):
    """Runs the `selected` suites, or every test when there are none, on fresh simulators. Returns how many passed.

    `split` names suites that may run on a second or third simulator beside the rest. Those still declared
    are dealt out by the time each took in the last full run that passed.
    """
    start = time.monotonic()
    suite = r"(?:[A-Za-z_][A-Za-z0-9_]*/)*[A-Za-z_][A-Za-z0-9_]*Tests"
    if not 1 <= repeat <= 3 or any(not re.fullmatch(suite, name) for name in [*selected, *split]):
        raise ValueError("Invalid repetition or XCTest class")
    if type(test_timeout) is not int or not 1 <= test_timeout <= 86400:
        raise ValueError("Invalid iOS test timeout")
    def clean():
        if (sp.check_output(["git", "rev-parse", "HEAD"], text=True).strip() != head or
                sp.check_output(["git", "status", "--porcelain", "--untracked-files=normal"])):
            raise ValueError("Expected clean worktree at the gate commit")
    root = Path(root) / ".swamp/ios-tests"
    if root.resolve() != root or (root / "lane.lock").is_symlink():
        raise ValueError("Redirected iOS scratch directory")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    env = {k: v for k, v in os.environ.items() if k in {
        "HOME", "USER", "PATH", "LANG", "TMPDIR", "DEVELOPER_DIR", "LOGNAME"}}
    with (root / "lane.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        report = dict(head=head, passed=False, focused=bool(selected), repetitions=repeat,
                      lockWaitSeconds=round(time.monotonic() - start, 3), testTimeoutSeconds=test_timeout, runs=[])
        try:
            clean()
            runtime, kind = template
            key = dict(head=head, project=project, scheme=scheme, target=target, runtime=runtime,
                       arch=os.uname().machine, developer=env.get("DEVELOPER_DIR"),
                       xcode=sp.check_output(["xcodebuild", "-version"], env=env, text=True, timeout=20),
                       runner=hashlib.sha256(Path(__file__).read_bytes()).hexdigest())
            cache = root / "build"
            if cache.resolve() != cache:
                raise ValueError("Redirected iOS cache")
            building = time.monotonic()
            try:
                plan, reused = build(cache, key, env)
                report["reused"] = reused
            finally:
                report["buildSeconds"] = round(time.monotonic() - building, 3)
            history = root.parent / "ios-timings"
            missing = set(selected) - set(ios.declared(selected, cache / "src"))
            if missing:
                raise ValueError("No such test suite: " + ", ".join(sorted(missing)))
            split = [] if selected else ios.declared(split, cache / "src")
            spare = ios.capacity(root) if split else None
            split = ios.balance(ios.last_times(history), split, spare["simulators"]) if spare else []
            parts = ios.partitions(selected, split, True)
            report.update(devices=len(parts), parallel=spare)
            previous = None
            with ThreadPoolExecutor(max_workers=len(parts)) as pool:
                for iteration in range(1, repeat + 1):
                    run = dict(partitions=[{} for _ in parts])
                    report["runs"].append(run)
                    started = time.monotonic()
                    jobs = [pool.submit(partition, plan, target, runtime, kind, env, *part, phases, test_timeout)
                            for part, phases in zip(parts, run["partitions"])]
                    try:
                        counts, previous = ios.combine([job.result() for job in jobs], previous)
                        run["tests"] = counts["total"]
                    finally:
                        wait(jobs)
                        run["elapsedSeconds"] = round(time.monotonic() - started, 3)
                    ios.record(history, dict(
                        head=head, group="focused" if selected else "full", working=False,
                        build=report["buildSeconds"] if iteration == 1 else 0, elapsed=run["elapsedSeconds"],
                        devices=len(parts), iteration=iteration, counts=counts, tests=previous,
                        simulators=run["partitions"], parallel=spare))
            clean()
            if not selected:
                shutil.rmtree(cache)
            report["passed"] = True
        finally:
            report["totalSeconds"] = round(time.monotonic() - start, 3)
            record(root, report)
        print("FACTORY_IOS", json.dumps(report))
        return counts["passed"]
