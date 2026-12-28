import { isAbsolute, resolve as nativeResolve } from "node:path";

export const windows = Deno.build.os === "windows";

// Git, sh, Python and Windows itself all accept C:/a/b. Using that one spelling keeps
// path comparisons exact and stops sh from reading a backslash as an escape.
export const slashes = (path: string) => windows ? path.replaceAll("\\", "/") : path;
export const resolve = (...parts: string[]) => slashes(nativeResolve(...parts));
export const realPath = async (path: string) => slashes(await Deno.realPath(path));
export const absolute = (path: string) => isAbsolute(path);

const probe = "import sys; sys.version_info >= (3, 10) or sys.exit(1); print(sys.executable)";
let interpreter: Promise<string> | undefined;

async function findPython() {
  // Windows ships a python3.exe that only opens the Microsoft Store, so run each candidate.
  for (const name of ["python3", "python", "py"]) {
    try {
      const out = await new Deno.Command(name, {
        args: ["-I", "-c", probe],
        stdin: "null",
        stdout: "piped",
        stderr: "null",
      }).output();
      const path = new TextDecoder().decode(out.stdout).trim();
      if (out.success && isAbsolute(path)) return slashes(path);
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
  // Commands name python3. Point it, here and in nested scripts, at the interpreter found above.
  const found = "'" + (await python()).replaceAll("'", "'\\''") + "'";
  return [
    await shell(),
    "-c",
    "python3() { " + found + ' "$@"; }; export -f python3; ' + command,
  ];
}
