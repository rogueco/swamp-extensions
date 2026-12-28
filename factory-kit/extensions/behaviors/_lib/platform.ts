import { isAbsolute, resolve as nativeResolve } from "node:path";

export const windows = Deno.build.os === "windows";

// Git, sh, Python and Windows itself all accept C:/a/b. Using that one spelling keeps
// path comparisons exact and stops sh from reading a backslash as an escape.
export const slashes = (path: string) => windows ? path.replaceAll("\\", "/") : path;
export const resolve = (...parts: string[]) => slashes(nativeResolve(...parts));
export const realPath = async (path: string) => slashes(await Deno.realPath(path));
// On Windows \\a and /a still depend on the current drive, so they are not absolute.
export const absolute = (path: string, onWindows = windows) =>
  onWindows ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(path) : isAbsolute(path);

const probe = "import sys; sys.version_info >= (3, 10) or sys.exit(1); print(sys.executable)";
let interpreter: Promise<string> | undefined;

export async function findPython(names = ["python3", "python", "py"]) {
  // Windows ships a python3.exe that only opens the Microsoft Store, so run each candidate.
  for (const name of names) {
    try {
      const out = await new Deno.Command(name, {
        args: ["-I", "-X", "utf8", "-c", probe],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
        signal: AbortSignal.timeout(20_000),
      }).output();
      const path = new TextDecoder().decode(out.stdout).trim();
      // Do not stat the path. Windows refuses that for a working Microsoft Store Python.
      if (out.success && absolute(path)) return slashes(path);
    } catch (e) {
      if (
        !(e instanceof Deno.errors.NotFound || e instanceof Deno.errors.PermissionDenied ||
          e instanceof Deno.errors.NotCapable)
      ) throw e;
    }
  }
  throw Error("Install Python 3.10 or later. The Microsoft Store placeholder cannot run checks.");
}

/** The Python that runs the kit's helpers. */
export async function python() {
  if (!windows) return "python3";
  interpreter ??= findPython();
  try {
    return await interpreter;
  } catch (e) {
    interpreter = undefined;
    throw e;
  }
}

let posixShell: Promise<string> | undefined;

async function findShell() {
  const out = await new Deno.Command("git", {
    args: ["--exec-path"],
    stdin: "null",
    stdout: "piped",
    stderr: "null",
    signal: AbortSignal.timeout(20_000),
  }).output();
  // Git for Windows reports ROOT/mingw64/libexec/git-core. WSL's bash.exe is not a substitute.
  const root = resolve(new TextDecoder().decode(out.stdout).trim(), "../../..");
  const path = root + "/bin/sh.exe";
  try {
    if (out.success && (await Deno.stat(path)).isFile) return path;
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  throw Error("Install Git for Windows. Its sh.exe runs the configured checks.");
}

/** The POSIX shell that runs configured checks. */
export async function shell() {
  if (!windows) return "sh";
  posixShell ??= findShell();
  try {
    return await posixShell;
  } catch (e) {
    posixShell = undefined;
    throw e;
  }
}

/** Arguments that run one configured check through sh. */
export async function shellCommand(command: string) {
  if (!windows) return ["sh", "-c", command];
  // Commands name python3. Point it, here and in nested shell scripts, at the interpreter found above.
  const found = "'" + (await python()).replaceAll("'", "'\\''") + "'";
  return [
    await shell(),
    "-c",
    // Git's sh reads \\ in an argument as \. Python already doubles any that precede a quote.
    "python3() { " + found + ' "$@"; }; export -f python3; ' +
    command.replace(/\\+(?![\\"]|$)/g, "$&$&"),
  ];
}
