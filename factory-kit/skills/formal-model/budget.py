"""Charge foreground formal checks to one per-worktree delivery budget (POSIX)."""
import argparse
import fcntl
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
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
        path = directory / "tlc.ok"
        if not path.is_symlink():
            path.touch(mode=0o600)
    except OSError as exc:
        print(f"Cleanup timestamp unavailable: {exc}", file=sys.stderr)


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("budget", type=uuid.UUID)
    parser.add_argument("seconds", type=int)
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if not 1 <= args.seconds <= 86400 or not args.command:
        parser.error("supply 1 to 86400 seconds and a foreground command")
    if os.environ.get("FACTORY_FORMAL_REMAINING_MS"):
        sys.exit("Nested formal budgets are forbidden. Use the current delivery allowance.")
    git = subprocess.check_output(["git", "rev-parse", "--absolute-git-dir"], text=True).strip()
    controller = Path(__file__).resolve().parents[2]
    if controller.name in {".agents", ".claude", ".kiro", ".cursor"}:
        controller = controller.parent
    # Standalone gates can run from a checkout that happens to be a Swamp repo.
    # An exploratory check without a gate context uses its installed controller.
    installed = (controller / ".swamp.yaml").is_file()
    scope = os.environ.pop("FACTORY_BUDGET_SCOPE", "controller" if installed else "worktree")
    if scope not in {"controller", "worktree"} or (scope == "controller" and not installed):
        sys.exit("Invalid formal budget scope or missing controller")
    store = Path(git)
    if scope == "controller":
        store = controller / ".swamp/factory-evidence"
        store.mkdir(mode=0o700, parents=True, exist_ok=True)
        if store.resolve() != store:
            sys.exit("Refusing redirected evidence storage")
    path = store / f"factory-formal-{args.budget}.json"
    with path.with_suffix(".lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("A formal check is running. Run one check at a time.")
        limit = args.seconds * 1000
        state = json.loads(path.read_text()) if path.exists() else dict(
            limitMs=limit, usedMs=0, attempts=0, timeouts=0, exhausted=False, running=False)
        if state["limitMs"] != limit or state["running"]:
            sys.exit("Budget changed or a previous check was interrupted. Inspect before proceeding.")
        remaining = limit - state["usedMs"]
        if remaining <= 0:
            print("Formal verification budget exhausted", file=sys.stderr)
            return 124

        def save():
            temp = path.with_suffix(".tmp")
            with temp.open("x") as output:
                json.dump(state, output)
            temp.replace(path)

        cancelled = None

        def interrupt(sig, _frame):
            nonlocal cancelled
            cancelled = sig

        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, interrupt)

        # The supervisor owns scratch because SIGKILL bypasses child EXIT traps.
        with tempfile.TemporaryDirectory(prefix="factory-formal-") as scratch:
            env = dict(os.environ, FACTORY_FORMAL_REMAINING_MS=str(remaining),
                       TMPDIR=scratch, TMP=scratch, TEMP=scratch)
            state["running"] = True
            state["attempts"] += 1
            save()
            start = time.monotonic()
            deadline = start + remaining / 1000
            code = 127
            try:
                proc = subprocess.Popen(args.command, start_new_session=True, env=env)
                try:
                    while not cancelled and time.monotonic() < deadline:
                        try:
                            code = proc.wait(timeout=max(0, min(.2, deadline - time.monotonic())))
                            break
                        except subprocess.TimeoutExpired:
                            continue
                    else:
                        code = 128 + cancelled if cancelled else 124
                finally:
                    # Reap this command's group before removing its state.
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    except PermissionError:
                        # macOS can deny a final group signal after the child exits.
                        if proc.poll() is None:
                            raise
                    proc.wait()
            finally:
                elapsed = max(1, round(1000 * (time.monotonic() - start)))
                if elapsed > remaining and not cancelled:
                    code = 124
                state["usedMs"] += min(remaining, elapsed)
                state["timeouts"] += int(code == 124)
                state["exhausted"] = state["usedMs"] >= limit
                state["running"] = False
                save()
        if scope == "controller":
            note_cleanup(controller)
        if cancelled:
            return 128 + cancelled
        print(f'Formal budget {state["usedMs"]}/{limit} ms used', file=sys.stderr)
        return code if code >= 0 else 128 - code


if __name__ == "__main__":
    sys.exit(run())
