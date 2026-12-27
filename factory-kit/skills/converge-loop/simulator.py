"""Run an iOS check on a disposable simulator owned by this controller."""
import argparse
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time
import uuid


def note_cleanup(controller):
    """Best-effort timestamp for the read-only dashboard. No test output or device IDs."""
    try:
        if not (controller / ".swamp.yaml").is_file():
            return
        directory = controller / ".swamp/factory-cleanup"
        if directory.resolve() != directory:
            return
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = directory / "simulator.ok"
        if not path.is_symlink():
            path.touch(mode=0o600)
    except OSError as exc:
        print(f"Cleanup timestamp unavailable: {exc}", file=sys.stderr)


def simctl(*args, timeout=60, **options):
    return subprocess.check_output(
        ["/usr/bin/xcrun", "simctl", *args], text=True, timeout=timeout,
        stdin=subprocess.DEVNULL, **options).strip()


def identity(record, prefix):
    """The recorded device as CoreSimulator lists it, or None. A record without a UDID finds it by its unique name."""
    device = str(uuid.UUID(record["udid"])).upper() if "udid" in record else None
    expected = prefix + uuid.UUID(record["token"]).hex
    inventory = json.loads(simctl("list", "devices", "--json"))["devices"]
    matches = [(runtime, item) for runtime, items in inventory.items() for item in items
               if (item["udid"].upper() == device if device else item["name"] == expected)]
    if not matches:
        return None
    runtime, item = matches[0]
    if (len(matches) != 1 or item["name"] != expected or runtime != record["runtime"]
            or item.get("deviceTypeIdentifier") != record["deviceType"]):
        raise ValueError("Device identity no longer matches the lease")
    return item


def release(record, *, recovery=False, prefix="factory-kit-"):
    """Delete a recorded device. Returns whether it is confirmed gone."""
    item = identity(record, prefix)
    if item is None:
        # CoreSimulator can still finish a device after its request was cut off.
        return "udid" in record or time.time() > record["awaited"]
    device = str(uuid.UUID(item["udid"])).upper()
    record = dict(record, udid=device)
    if item["state"] != "Shutdown":
        if recovery:
            return False
        simctl("shutdown", device, timeout=60)
        item = identity(record, prefix)
        if item is None:
            return True
        if item["state"] != "Shutdown":
            return False
    simctl("delete", device, timeout=60)
    return identity(record, prefix) is None


def discard(path, record, prefix):
    """Release a device and then drop its record, which stays until the device is confirmed gone."""
    try:
        gone = release(record, prefix=prefix)
    except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        print(f"Simulator cleanup failed: {exc}", file=sys.stderr)
        return False
    if gone:
        path.unlink()
    return gone


def cut_off(error):
    """Whether a request ended early, by a time limit or a signal. CoreSimulator can then still finish the device."""
    while error is not None:
        if isinstance(error, subprocess.TimeoutExpired) or not isinstance(error, Exception):
            return True
        error = error.__context__
    return False


def claim(receipt, path, record, prefix, make):
    """Record a device before asking `make` for it, then add its UDID.

    If the check is killed in between, the record still finds the device. Its name holds the record's random token.
    """
    def save():
        # The record only grows, so writing over it leaves nothing of the old one.
        receipt.seek(0)
        json.dump(record, receipt)
        receipt.flush()
        os.fsync(receipt.fileno())

    record["awaited"] = time.time() + 300
    try:
        save()
        record["udid"] = str(uuid.UUID(make(prefix + record["token"]))).upper()
        save()
    except BaseException as exc:
        if not cut_off(exc):
            record["awaited"] = 0
        if not discard(path, record, prefix):
            print(f"Simulator cleanup pending for {prefix}{record['token']}: {path}", file=sys.stderr)
        raise


@contextmanager
def lease(root, kind, runtime, make, prefix="factory-kit-"):
    """Keep the receipt locked from creation through confirmed deletion."""
    if root.resolve() != root:
        raise ValueError("Redirected lease directory")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    token = uuid.uuid4().hex
    path = root / (token + ".json")
    with open(path, "x", opener=lambda p, flags: os.open(p, flags, 0o600)) as receipt:
        fcntl.flock(receipt, fcntl.LOCK_EX)
        record = dict(token=token, runtime=runtime, deviceType=kind)
        claim(receipt, path, record, prefix, make)
        try:
            yield record["udid"]
        finally:
            if not discard(path, record, prefix):
                raise OSError(f"Could not confirm simulator removal: {path}")


def recover(root, apply, *, prefix='factory-kit-', shutdown_only=True):
    """Only unlocked receipts for shutdown devices qualify for recovery."""
    if root.resolve() != root:
        raise ValueError("Redirected lease directory")
    removed = 0
    for path in sorted(root.glob("*.json")):
        if path.is_symlink() or not path.is_file():
            continue
        try:
            with path.open() as receipt:
                fcntl.flock(receipt, fcntl.LOCK_EX | fcntl.LOCK_NB)
                record = json.load(receipt)
                if path.stem != record["token"]:
                    continue
                print("Outstanding simulator", record.get("udid", prefix + record["token"]), path, file=sys.stderr)
                if apply and release(record, recovery=shutdown_only, prefix=prefix):
                    path.unlink()
                    removed += 1
                    note_cleanup(root.parents[1])
        except BlockingIOError:
            continue
        except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
            print(f"Cannot reconcile {path}: {exc}", file=sys.stderr)


    return removed


READY = "factory-ready-"
TEMPLATES = Path.home() / "Library/Caches/factory-kit/ready-simulators"


def templates(kind, runtime):
    for path in TEMPLATES.glob("*.json"):
        if not path.is_file() or path.is_symlink():
            continue
        try:
            record = json.loads(path.read_text())
            if (record["token"] == path.stem and record["deviceType"] == kind
                    and record["runtime"] == runtime):
                yield path, record
        except (OSError, ValueError, KeyError, TypeError):
            continue


def ready(device_type, runtime):
    """Clone only a shut-down device with its original ownership and use metadata."""
    for _, record in templates(device_type, runtime):
        try:
            item = identity(record, READY)
            if not item or item["state"] != "Shutdown" or item.get("lastUsedAt") != record["used"]:
                continue
            found = json.loads(simctl("list", "--json"))
            build = next(item["buildversion"] for item in found["runtimes"] if item["identifier"] == runtime)
            if record["build"] == build:
                return record["udid"]
        except (ValueError, KeyError, TypeError, AttributeError):
            # A stale device record must not hide a valid replacement.
            continue
        except (OSError, StopIteration, subprocess.SubprocessError):
            return None
    return None


def new(name, device_type, runtime):
    """A simulator nothing was ever installed on: a clone of the ready one, which starts sooner, or else a new one.

    The command gets its own session. A signal to the caller's group would end the command but not the making
    of the simulator, and nobody would know there was one to delete.
    """
    source = ready(device_type, runtime)
    if source:
        return simctl("clone", source, name, timeout=60, start_new_session=True)
    return simctl("create", name, device_type, runtime, start_new_session=True)


def cpu_seconds(device):
    """CPU time used so far by everything running in a started simulator."""
    rows = [line.split(None, 3) for line in subprocess.check_output(
        ["ps", "-axo", "pid=,ppid=,time=,command="], text=True, errors="replace").splitlines()]
    found, more = set(), {row[0] for row in rows if "launchd_sim" in row[3] and device in row[3]}
    while more:
        found |= more
        more = {row[0] for row in rows if row[1] in found} - found
    return sum(float(part) * 60 ** power for row in rows if row[0] in found
               for power, part in enumerate(reversed(row[2].replace("-", ":").split(":"))))


def settle(device, limit=300):
    """Waits until the simulator has used under a fifth of a core for 15 seconds, for up to `limit` seconds."""
    deadline, last, quiet = time.monotonic() + limit, cpu_seconds(device), 0
    while quiet < 3 and time.monotonic() < deadline:
        time.sleep(5)
        now = cpu_seconds(device)
        quiet, last = quiet + 1 if now - last < 1 else 0, now


def prepare(device_type, runtime):
    """Makes the ready simulator unless there is one, and deletes any it replaces. Returns whether it made one."""
    if TEMPLATES.resolve() != TEMPLATES:
        raise ValueError("Redirected simulator records")
    TEMPLATES.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (TEMPLATES / "prepare.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if ready(device_type, runtime):
            return False
        old = list(templates(device_type, runtime))
        token = uuid.uuid4().hex
        record = dict(token=token, runtime=runtime, deviceType=device_type)
        path = TEMPLATES / (token + ".json")
        with path.open("x") as receipt:
            claim(receipt, path, record, READY, lambda name: simctl(
                "create", name, device_type, runtime, start_new_session=True))
        device = record["udid"]
        try:
            simctl("bootstatus", device, "-b", timeout=300)
            settle(device)
            booted = identity(record, READY)["lastUsedAt"]
            simctl("shutdown", device, timeout=60)
            # CoreSimulator can report Shutdown several seconds before it
            # writes lastUsedAt. Recording the boot time prevents reuse.
            deadline = time.monotonic() + 20
            while True:
                item = identity(record, READY)
                if not item or item["state"] != "Shutdown":
                    raise OSError("Prepared simulator is not shut down")
                record["used"] = item["lastUsedAt"]
                if record["used"] != booted or time.monotonic() >= deadline:
                    break
                time.sleep(1)
            found = json.loads(simctl("list", "--json"))
            record["build"] = next(r["buildversion"] for r in found["runtimes"] if r["identifier"] == runtime)
            with path.open("r+") as receipt:
                json.dump(record, receipt)
            if ready(device_type, runtime) != device:
                raise OSError("Prepared simulator could not be verified")
        except BaseException:
            discard(path, record, READY)
            raise
        for receipt, previous in old:
            try:
                # One without a last use was left by a killed preparation, and none can be running now.
                if release(previous, recovery="used" in previous, prefix=READY):
                    receipt.unlink()
            except (OSError, ValueError, KeyError, subprocess.SubprocessError) as exc:
                print(f"Retained previous template: {exc}", file=sys.stderr)
        return True


def execute(command, device, timeout, cancelled):
    args = [part.replace("{udid}", device) for part in command]
    env = dict(os.environ, FACTORY_SIMULATOR_UDID=device)
    proc = subprocess.Popen(args, env=env, start_new_session=True)
    deadline = time.monotonic() + timeout
    try:
        while not cancelled and time.monotonic() < deadline:
            try:
                code = proc.wait(timeout=.2)
                return code if code >= 0 else 128 - code
            except subprocess.TimeoutExpired:
                pass
        return 128 + cancelled[0] if cancelled else 124
    finally:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            # macOS can deny a final group signal after the child exits.
            if proc.poll() is None:
                raise
        proc.wait()


def timed(phases, name, action, *args, **kwargs):
    start = time.monotonic()
    try:
        return action(*args, **kwargs)
    finally:
        phases[name] = round(time.monotonic() - start, 3)


def run(root, device_type, runtime, command, timeout, cancelled, phases=None):
    phases = {} if phases is None else phases
    token = uuid.uuid4().hex
    path = root / (token + ".json")
    with open(path, "x", opener=lambda p, flags: os.open(p, flags, 0o600)) as receipt:
        fcntl.flock(receipt, fcntl.LOCK_EX)
        record = dict(token=token, runtime=runtime, deviceType=device_type)
        timed(phases, "createSeconds", claim, receipt, path, record, "factory-kit-",
              lambda name: new(name, device_type, runtime))
        device, cleaned = record["udid"], False
        try:
            # Use the same interruptible session for boot and the test command.
            if not cancelled:
                boot = timed(phases, "bootSeconds", execute,
                             ["/usr/bin/xcrun", "simctl", "bootstatus", device, "-b"], device, 180, cancelled)
                if boot:
                    return boot
            code = 128 + cancelled[0] if cancelled else timed(
                phases, "testSeconds", execute, command, device, timeout, cancelled)
        finally:
            cleaned = timed(phases, "cleanupSeconds", discard, path, record, "factory-kit-")
            if cleaned:
                note_cleanup(root.parents[1])
            else:
                print(f"Simulator cleanup pending for {device}: {path}", file=sys.stderr)
        return code or (0 if cleaned else 125)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("status")
    actions.add_parser("cleanup")
    making = actions.add_parser("prepare", help="Start a simulator once and keep it for checks to clone")
    check = actions.add_parser("run")
    for action in (making, check):
        action.add_argument("--device-type", required=True)
        action.add_argument("--runtime", required=True)
    check.add_argument("--timings", action="store_true", help="Print phase durations as JSON")
    check.add_argument("--timeout", type=int, default=1800)
    check.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    controller = Path(__file__).resolve().parents[2]
    if controller.name in {".agents", ".claude", ".kiro", ".cursor"}:
        controller = controller.parent
    root = controller / ".swamp/factory-simulators"
    if root.resolve() != root:
        parser.error("Refusing redirected simulator records")
    if args.action in ("status", "cleanup"):
        recover(root, args.action == "cleanup")
        return 0
    if not args.runtime.startswith("com.apple.CoreSimulator.SimRuntime.iOS-") or not (
            args.device_type.startswith("com.apple.CoreSimulator.SimDeviceType.")):
        parser.error("Use exact CoreSimulator runtime and device type identifiers")
    if args.action == "prepare":
        for sig in (signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, lambda number, _: sys.exit(128 + number))
        print("Ready simulator made" if prepare(args.device_type, args.runtime) else "There is already a ready simulator")
        return 0
    command = args.command[1:] if args.command[:1] == ["--"] else args.command
    if not command or args.timeout < 1 or not any("{udid}" in part for part in command):
        parser.error("Pass a foreground test command with a {udid} destination and positive timeout")
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    cancelled = []
    for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(sig, lambda number, _: cancelled.append(number))
    phases = {}
    try:
        status = run(root, args.device_type, args.runtime, command, args.timeout, cancelled, phases)
    finally:
        if args.timings:
            print("\nFACTORY_SIM_TIMES " + json.dumps(phases))
    return 128 + cancelled[0] if cancelled else status


if __name__ == "__main__":
    sys.exit(main())
