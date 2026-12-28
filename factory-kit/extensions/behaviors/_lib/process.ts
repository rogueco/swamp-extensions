import { python, shell, windows } from "./platform.ts";

// Give each command its own POSIX session so a timeout also stops its workers.
export const supervisor = String.raw`
import os, signal, subprocess, sys, time
cancelled = []
for sig in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
    signal.signal(sig, lambda number, _: cancelled.append(number))
try:
    p = subprocess.Popen(sys.argv[2:], start_new_session=True)
except OSError as e:
    print(e, file=sys.stderr)
    sys.exit(127)
deadline = time.monotonic() + float(sys.argv[1])
try:
    while not cancelled and time.monotonic() < deadline:
        try:
            status = p.wait(timeout=max(0, min(.2, deadline - time.monotonic())))
            sys.exit(status if status >= 0 else 128-status)
        except subprocess.TimeoutExpired:
            pass
    # Allow foreground runners to release devices and locks before escalation.
    if not cancelled:
        print("Factory command timed out", file=sys.stderr)
    try:
        os.killpg(p.pid, signal.SIGTERM)
        # A shell may exit before its child has finished the cleanup handler.
        grace = time.monotonic() + 50
        p.wait(timeout=50)
        while time.monotonic() < grace:
            try:
                os.killpg(p.pid, 0)
            except PermissionError:
                # macOS can briefly deny probes as the group is reaped.
                pass
            time.sleep(.05)
    except (ProcessLookupError, subprocess.TimeoutExpired):
        pass
    sys.exit(128 + cancelled[0] if cancelled else 124)
finally:
    try: os.killpg(p.pid, signal.SIGKILL)
    # macOS may deny a final signal to a reaped child. Preserve its exit status.
    except (ProcessLookupError, PermissionError): pass
    p.wait()
`;

// Windows has no process groups or signals. A job object ends everything in it when its
// last handle closes, including when this supervisor is itself terminated. budget.py
// carries the same text because it also runs without this file.
export const windowsHelpers = String.raw`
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
`;

export const windowsSupervisor = windowsHelpers + String.raw`
job = join_job()
os.environ["PATH"] = trusted_path()
try:
    p = subprocess.Popen([locate(sys.argv[2]), *sys.argv[3:]],
                         stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr)
except OSError as e:
    print(e, file=sys.stderr)
    sys.exit(127)
try:
    status = p.wait(timeout=float(sys.argv[1]))
except subprocess.TimeoutExpired:
    print("Factory command timed out", file=sys.stderr)
    status = 124
# Leaving closes the job and ends whatever the command left running.
sys.exit(status - 2**32 if status >= 2**31 else status)
`;

export async function runCommand(binary: string, args: string[], cwd: string, options: {
  timeoutSeconds?: number;
  signal?: AbortSignal;
  stdin?: string;
  env?: Record<string, string>;
  clearEnv?: boolean;
  budgeted?: boolean;
} = {}) {
  const { signal, stdin, env, timeoutSeconds = 600 } = options;
  signal?.throwIfAborted();
  const runner = await python();
  const tool = binary === "python3" ? runner : binary === "sh" ? await shell() : binary;
  // budget.py owns its own process group and must record interruptions. Windows cannot
  // signal it, so closing its input is the request to stop.
  const stopByInput = windows && !!options.budgeted;
  signal?.throwIfAborted();
  const child = new Deno.Command(runner, {
    args: options.budgeted ? args : [
      "-I",
      "-c",
      windows ? windowsSupervisor : supervisor,
      String(timeoutSeconds),
      tool,
      ...args,
    ],
    cwd,
    env: windows
      ? {
        ...env,
        // Without this, programs that the command starts by name can come from the checkout.
        NoDefaultCurrentDirectoryInExePath: "1",
        ...(stopByInput ? { FACTORY_STOP_ON_INPUT_CLOSE: "1" } : {}),
      }
      : env,
    clearEnv: options.clearEnv,
    stdin: stdin === undefined && !stopByInput ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const cancel = () => {
    if (stopByInput) {
      child.stdin.close().catch(() => {});
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    const output = child.output();
    if (stdin !== undefined) {
      const writer = child.stdin.getWriter();
      try {
        await writer.write(new TextEncoder().encode(stdin));
        await writer.close();
      } catch (e) {
        if ((await output).success) throw e;
      }
    }
    const result = await output;
    signal?.throwIfAborted();
    return result;
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (stopByInput) await child.stdin.close().catch(() => {});
  }
}
