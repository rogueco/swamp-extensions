"""Charge foreground formal checks to one per-worktree delivery budget."""
import argparse
import json
import os
import re
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import time
import uuid

WINDOWS = os.name == "nt"
if WINDOWS:
    import ctypes
    from ctypes import wintypes
    import msvcrt
    # Never start Git, Java or another tool from the checkout, here or in the check.
    os.environ["NoDefaultCurrentDirectoryInExePath"] = "1"
else:
    import fcntl

# Windows only. The same text as windowsHelpers in process.ts.
WINDOWS_HELPERS = r"""
import ctypes, os, subprocess, sys
from ctypes import wintypes

def join_job():
    class Basic(ctypes.Structure):
        _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64),
                    ("flags", wintypes.DWORD), ("min_set", ctypes.c_size_t),
                    ("max_set", ctypes.c_size_t), ("processes", wintypes.DWORD),
                    ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD),
                    ("scheduling", wintypes.DWORD)]
    class Extended(ctypes.Structure):
        _fields_ = [("basic", Basic), ("io", ctypes.c_uint64 * 6), ("memory", ctypes.c_size_t * 4)]
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateJobObjectW.restype = wintypes.HANDLE
    kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
    kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    limits = Extended()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    job = kernel.CreateJobObjectW(None, None)
    if not (job and kernel.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits))
            and kernel.AssignProcessToJobObject(job, kernel.GetCurrentProcess())):
        raise ctypes.WinError(ctypes.get_last_error())
    return job  # The handle is not inheritable, so only this process keeps the job open.

def in_checkout(path):
    here = os.path.normcase(os.path.realpath(os.getcwd()))
    for spelling in (os.path.abspath(path), os.path.realpath(path)):
        try:
            if os.path.commonpath([os.path.normcase(spelling), here]) == here:
                return True
        except ValueError:
            pass  # Another drive.
    return False

def trusted_path():
    # The working directory holds the change under test. Never take a tool from it.
    folders = [f.strip('"') for f in os.environ.get("PATH", "").split(os.pathsep)]
    return os.pathsep.join(f for f in folders if os.path.isabs(f) and not in_checkout(f))

def locate(name):
    if os.path.isabs(name):
        # cmd.exe would interpret prompt text passed to a .cmd or .bat launcher.
        if name.lower().endswith(".exe"):
            return name
    elif os.path.basename(name) == name:
        for folder in trusted_path().split(os.pathsep):
            path = os.path.join(folder, name if name.lower().endswith(".exe") else name + ".exe")
            if os.path.isfile(path) and not in_checkout(path):
                return path
    raise OSError("Cannot find a native .exe for " + name + " on PATH outside the checkout.")
"""


def try_lock(file):
    if not WINDOWS:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return
    file.seek(0)
    try:
        msvcrt.locking(file.fileno(), msvcrt.LK_NBLCK, 1)
    except PermissionError as exc:
        raise BlockingIOError from exc


def input_closed():
    """Whether the launcher has closed the pipe it holds open, which asks this run to stop."""
    peek = ctypes.WinDLL("kernel32").PeekNamedPipe
    return not peek(wintypes.HANDLE(msvcrt.get_osfhandle(0)), None, 0, None, None, None)


def launch(command, env):
    if not WINDOWS:
        return subprocess.Popen(command, start_new_session=True, env=env)
    if command[0] == "python3":
        command = [sys.executable, *command[1:]]  # Not the Microsoft Store placeholder.
    elif command[0] in {"sh", "bash"}:
        # Git's own shell. The bash.exe in System32 starts WSL instead.
        git = Path(subprocess.check_output(["git", "--exec-path"], encoding="utf-8").strip())
        # It also reads \\ in an argument as \, except before a quote.
        command = [str(git.parents[2] / "bin" / (command[0] + ".exe")),
                   *(re.sub(r'\\+(?![\\"]|$)', lambda run: run[0] * 2, arg) for arg in command[1:])]
    # The child joins its own job before it starts the check. Killing it ends the whole tree.
    # Input stays with this process, where closing it means stop.
    runner = WINDOWS_HELPERS + """
job = join_job()
try:
    status = subprocess.call([locate(sys.argv[1]), *sys.argv[2:]])
except OSError as e:
    print(e, file=sys.stderr)
    status = 127
sys.exit(status - 2**32 if status >= 2**31 else status)
"""
    return subprocess.Popen([sys.executable, "-I", "-c", runner, *command], env=env,
                            stdin=subprocess.DEVNULL)


def end_tree(proc):
    if WINDOWS:
        if proc.poll() is None:
            proc.kill()
        return
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError:
        # macOS can deny a final group signal after the child exits.
        if proc.poll() is None:
            raise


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
    if WINDOWS:
        # If this process is itself terminated, end everything it started.
        helpers = {}
        exec(WINDOWS_HELPERS, helpers)
        job = helpers["join_job"]()  # noqa: F841 - closing the handle ends the job
        os.environ["PATH"] = helpers["trusted_path"]()
    git = subprocess.check_output(["git", "rev-parse", "--absolute-git-dir"], encoding="utf-8").strip()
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
            try_lock(lock)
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

        for name in ("SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"):
            if hasattr(signal, name):
                signal.signal(getattr(signal, name), interrupt)
        watched = os.environ.pop("FACTORY_STOP_ON_INPUT_CLOSE", None) and WINDOWS

        # The supervisor owns scratch because SIGKILL bypasses child EXIT traps.
        # Windows can hold a killed program's files open for a moment.
        lenient = dict(ignore_cleanup_errors=True) if WINDOWS else {}
        with tempfile.TemporaryDirectory(prefix="factory-formal-", **lenient) as scratch:
            env = dict(os.environ, FACTORY_FORMAL_REMAINING_MS=str(remaining),
                       TMPDIR=scratch, TMP=scratch, TEMP=scratch)
            state["running"] = True
            state["attempts"] += 1
            save()
            start = time.monotonic()
            deadline = start + remaining / 1000
            code = 127
            try:
                proc = launch(args.command, env)
                try:
                    while not cancelled and time.monotonic() < deadline:
                        if watched and input_closed():
                            cancelled = signal.SIGTERM
                            continue
                        try:
                            code = proc.wait(timeout=max(0, min(.2, deadline - time.monotonic())))
                            break
                        except subprocess.TimeoutExpired:
                            continue
                    else:
                        code = 128 + cancelled if cancelled else 124
                finally:
                    # Reap this command's group before removing its state.
                    end_tree(proc)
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
        if WINDOWS and code >= 2**31:
            return code - 2**32
        return code if code >= 0 else 128 - code


if __name__ == "__main__":
    sys.exit(run())
