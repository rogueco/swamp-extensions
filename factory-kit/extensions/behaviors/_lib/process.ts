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
  // budget.py owns its own process group and must record interruptions.
  const child = new Deno.Command("python3", {
    args: options.budgeted
      ? args
      : ["-I", "-c", supervisor, String(timeoutSeconds), binary, ...args],
    cwd,
    env,
    clearEnv: options.clearEnv,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const cancel = () => {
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
  }
}
