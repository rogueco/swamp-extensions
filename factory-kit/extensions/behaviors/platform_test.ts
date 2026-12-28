import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { runCommand, windowsHelpers } from "./_lib/process.ts";
import {
  absolute,
  findPython,
  python,
  realPath,
  resolve,
  shellCommand,
  slashes,
  windows,
} from "./_lib/platform.ts";
import { runnerInputs } from "./_lib/gate_runner.ts";
import { targetFor } from "./_lib/verification_plan.ts";
import { processIds } from "../../scripts/coordination.ts";
import { installed } from "../../scripts/setup.ts";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
async function scratch(test: (dir: string) => Promise<void>) {
  const dir = await realPath(await Deno.makeTempDir({ prefix: "factory kit " }));
  try {
    await test(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("the budget runner carries the launcher's Windows helpers unchanged", async () => {
  const budget = await Deno.readTextFile("skills/formal-model/budget.py");
  assertStringIncludes(budget.replaceAll("\r\n", "\n"), 'r"""' + windowsHelpers + '"""');
});

Deno.test("process tables are read exactly and an unreadable one stops recovery", () => {
  assertEquals(processIds("    1\n  345\n", false), new Set([1, 345]));
  assertEquals(
    processIds(
      '"System Idle Process","0","Services","0","8 K"\r\n"a, b.exe","4120","Console","1","9,123 K"\r\n',
      true,
    ),
    new Set([0, 4120]),
  );
  const row = '"a.exe","4120","Console","1","9,123 K"\r\n';
  for (
    const [table, csv] of [
      ["", true],
      ["INFO: No tasks are running.", true],
      [row + '"b.exe","41', true],
      [row + "ERROR: truncated", true],
      ["", false],
      ["PID\n1", false],
    ]
  ) {
    assertThrows(() => processIds(table as string, csv as boolean), Error, "process list");
  }
});

Deno.test("paths keep one spelling, including in a folder with a space", () =>
  scratch(async (dir) => {
    assertEquals(dir.includes("\\"), false);
    assertEquals(resolve(dir, "../" + dir.split("/").at(-1)), dir);
    await Deno.mkdir(dir + "/a");
    assertEquals(await realPath(resolve(dir, "a")), dir + "/a");
  }));

Deno.test("commands keep their status, output and errors, and a missing tool reports 127", () =>
  scratch(async (dir) => {
    const [sh, ...args] = await shellCommand(
      `python3 -c 'print("from python")'; echo problem >&2; exit 19`,
    );
    const out = await runCommand(sh, args, dir);
    assertEquals([text(out.stdout).trim(), text(out.stderr).trim(), out.code], [
      "from python",
      "problem",
      19,
    ]);
    assertEquals((await runCommand("no-such-factory-tool", [], dir)).code, 127);
  }));

Deno.test("a check reaches the shell with its exact text", () =>
  scratch(async (dir) => {
    const [sh, ...args] = await shellCommand(
      String.raw`printf '%s|' 'a\\b' 'a\b' "c\"d" 'e\\"f' '\' '$x *' "$((1+1))" 'é' '/t:Build'`,
    );
    const out = await runCommand(sh, args, dir);
    assertEquals(
      text(out.stdout),
      String.raw`a\\b|a\b|c"d|e\\"f|\|$x *|2|é|/t:Build|`,
      text(out.stderr),
    );
    // A nested script finds the same interpreter.
    await Deno.writeTextFile(
      dir + "/nested.sh",
      "#!/bin/sh\npython3 -c 'import sys; print(sys.executable)'\n",
    );
    const [nested, ...rest] = await shellCommand("sh nested.sh && bash nested.sh");
    const inner = await runCommand(nested, rest, dir);
    const used = text(inner.stdout).trim().split(/\r?\n/).map(slashes);
    assertEquals([used.length, used[0]], [2, used[1]], text(inner.stderr));
    if (windows) assertEquals(used[0], await python());
  }));

Deno.test("a formal check that finishes reports its own status", () =>
  scratch(async (dir) => {
    assert((await runCommand("git", ["init", "-q"], dir)).success);
    const script = await realPath("skills/formal-model/budget.py");
    for (const status of [0, 12]) {
      const out = await runCommand(
        "python3",
        [script, crypto.randomUUID(), "60", "--", ...await shellCommand("echo hi; exit " + status)],
        dir,
        { budgeted: true, env: { FACTORY_BUDGET_SCOPE: "worktree" } },
      );
      assertEquals([out.code, text(out.stdout).trim()], [status, "hi"], text(out.stderr));
      assertEquals(text(out.stderr).includes("Fatal"), false);
    }
  }));

// A background descendant writes to a file until something ends it.
const beating = "while :; do echo x >> beat; sleep .1; done & wait";
const beats = (dir: string) => Deno.stat(dir + "/beat").then((f) => f.size, () => 0);
async function started(dir: string) {
  const deadline = Date.now() + 30_000;
  while (await beats(dir) < 4) {
    assert(Date.now() < deadline, "The command did not start");
    await new Promise((done) => setTimeout(done, 50));
  }
}
async function stopped(dir: string) {
  const size = await beats(dir);
  await new Promise((done) => setTimeout(done, 2000));
  assertEquals(await beats(dir), size, "A descendant is still running");
}

Deno.test("a timeout or cancellation ends every descendant of a running command", () =>
  scratch(async (dir) => {
    const controller = new AbortController();
    const [sh, ...args] = await shellCommand(beating);
    const pending = runCommand(sh, args, dir, { signal: controller.signal });
    pending.catch(() => {});
    await started(dir);
    const begun = Date.now();
    controller.abort();
    await assertRejects(() => pending);
    assert(Date.now() - begun < 10_000);
    await stopped(dir);
    await Deno.remove(dir + "/beat");
    assertEquals((await runCommand(sh, args, dir, { timeoutSeconds: 5 })).code, 124);
    assert(await beats(dir) > 0);
    await stopped(dir);
  }));

Deno.test("cancelling a formal check stops it and records the interruption", () =>
  scratch(async (dir) => {
    const git = await runCommand("git", ["init", "-q"], dir);
    assert(git.success, text(git.stderr));
    const id = crypto.randomUUID();
    const controller = new AbortController();
    const pending = runCommand(
      "python3",
      [
        await realPath("skills/formal-model/budget.py"),
        id,
        "60",
        "--",
        ...await shellCommand(beating),
      ],
      dir,
      { budgeted: true, signal: controller.signal, env: { FACTORY_BUDGET_SCOPE: "worktree" } },
    );
    pending.catch(() => {});
    await started(dir);
    const begun = Date.now();
    controller.abort();
    await assertRejects(() => pending);
    assert(Date.now() - begun < 10_000);
    const state = JSON.parse(await Deno.readTextFile(dir + "/.git/factory-formal-" + id + ".json"));
    assertEquals([state.running, state.attempts, state.timeouts], [false, 1, 0]);
    await stopped(dir);
  }));

Deno.test("an absolute Windows path names its drive or share", () => {
  for (
    const path of ["C:/kit/budget.py", "c:\\kit\\budget.py", "\\\\server\\kit", "//server/kit"]
  ) {
    assertEquals(absolute(path, true), true, path);
  }
  for (const path of ["/kit/budget.py", "\\kit\\budget.py", "C:kit", "kit", "///kit", ""]) {
    assertEquals(absolute(path, true), false, path);
  }
  if (!windows) assertEquals([absolute("/kit"), absolute("C:/kit")], [true, false]);
});

Deno.test("Windows approval covers a runner script however the command spells it", () => {
  const flagged = (file: string, command: string, onWindows = true) =>
    runnerInputs([file, "src/app.ts"], [command], onWindows).length === 1;
  for (
    const [file, command] of [
      ["Scripts/Check.sh", "true"],
      ["app/gradlew.bat", "true"],
      ["Ci/Check.sh", "bash ci/check.sh"],
      ["ci/run.ps1", String.raw`pwsh ci\\run.ps1`],
      ["ci/run.ps1", String.raw`pwsh -File "CI\Run.ps1"`],
      ["ci/run.ps1", "pwsh -c ./ci/run"],
      ["ci/verify.cmd", "ci/Verify.cmd"],
      ["ci/verify.cmd", String.raw`cmd //c 'ci\verify'`],
      ["build.bat", String.raw`cmd //c '.\build' test`],
      ["ci/verify.cmd", "ci/./Verify.cmd"],
      ["ci/verify.cmd", "cd ci && ./verify.cmd"],
    ]
  ) {
    assert(flagged(file, command), file + " in " + command);
    assertEquals(flagged(file, command, false), false, "POSIX: " + file + " in " + command);
  }
  // A build tool's verb is not a script name.
  assertEquals(flagged("build.cmd", "dotnet build"), false);
  assert(flagged("ci/run.sh", "sh ci/run.sh", false) && flagged("tools/a", "true", false));
});

Deno.test("Windows keeps a repository's registered checks when the folder case differs", () =>
  scratch(async (dir) => {
    await Deno.writeTextFile(
      dir + "/verification-registry.json",
      JSON.stringify({ targets: [{ repositories: ["orders-api"], ci: "go-race" }] }),
    );
    assertEquals((await targetFor(dir, "/repos/Orders-API", true))?.ci, "go-race");
    assertEquals((await targetFor(dir, "/repos/Orders-API.GIT", true))?.ci, "go-race");
    assertEquals(await targetFor(dir, "/repos/Orders-API", false), undefined);
  }));

Deno.test("interpreter discovery moves past a candidate that cannot run", async () => {
  assert(absolute(await findPython(["no-such-python", "git", "python3", "python"])) || !windows);
  await assertRejects(() => findPython(["no-such-python", "git"]), Error, "Install Python 3.10");
});

Deno.test({
  name: "Windows ignores programs planted in the checkout",
  ignore: !windows,
  fn: () =>
    scratch(async (dir) => {
      await Deno.copyFile(Deno.env.get("SYSTEMROOT") + "/System32/whoami.exe", dir + "/git.exe");
      const version = async (binary: string, args: string[], options = {}) => {
        const out = await runCommand(binary, args, dir, options);
        assertStringIncludes(text(out.stdout), "git version", text(out.stderr));
      };
      await version("git", ["--version"]);
      // A helper or a check that starts Git by name must not get the planted one either.
      const nested = "import subprocess; subprocess.run(['git', '--version'])";
      await version("python3", ["-I", "-c", nested]);
      const [sh, ...args] = await shellCommand("git --version");
      await version(sh, args);
      assert((await new Deno.Command("git", { args: ["init", "-q"], cwd: dir }).output()).success);
      await version("python3", [
        await realPath("skills/formal-model/budget.py"),
        crypto.randomUUID(),
        "60",
        "--",
        "python3",
        "-I",
        "-c",
        nested,
      ], { budgeted: true, env: { FACTORY_BUDGET_SCOPE: "worktree" } });
      // Git's bash runs the script, not the WSL launcher in System32.
      await version("python3", [
        await realPath("skills/formal-model/budget.py"),
        crypto.randomUUID(),
        "60",
        "--",
        "bash",
        "-c",
        String
          .raw`test 'a\\b' = "$(printf 'a\134\134b')" && uname -s | grep -q MINGW && git --version`,
      ], { budgeted: true, env: { FACTORY_BUDGET_SCOPE: "worktree" } });
      // A PATH folder inside the checkout is no more trustworthy than the checkout.
      const out = await runCommand("git", ["--version"], dir, { env: { PATH: dir } });
      assertEquals(out.code, 127);
      const env = { PATH: dir + ";" + Deno.env.get("PATH"), FACTORY_BUDGET_SCOPE: "worktree" };
      await version("git", ["--version"], { env });
      await version("python3", ["-I", "-c", nested], { env });
      await version(sh, args, { env });
    }),
});

Deno.test({
  name: "Windows runs a batch file that a check names with its folder",
  ignore: !windows,
  fn: () =>
    scratch(async (dir) => {
      await Deno.writeTextFile(dir + "/build.cmd", "@echo built %1\r\n@exit /b 3\r\n");
      const run = async (command: string) => {
        const [sh, ...args] = await shellCommand(command);
        const out = await runCommand(sh, args, dir);
        return [out.code, text(out.stdout).trim()];
      };
      assertEquals(await run(String.raw`cmd //c '.\build.cmd' app`), [3, "built app"]);
      assertEquals((await run("cmd //c build.cmd app"))[1], "");
    }),
});

Deno.test({
  name: "Windows refuses batch launchers, which would reinterpret prompt text",
  ignore: !windows,
  fn: () =>
    scratch(async (dir) => {
      await Deno.writeTextFile(dir + "/reviewer.cmd", "@echo ran\r\n");
      await Deno.mkdir(dir + "/work");
      for (
        const name of ["reviewer", "reviewer.cmd", dir + "/reviewer.cmd", dir + "/reviewer.CMD"]
      ) {
        const out = await runCommand(name, ["a & b"], dir + "/work", { env: { PATH: dir } });
        assertEquals([out.code, text(out.stdout)], [127, ""]);
        assertStringIncludes(text(out.stderr), "native .exe");
      }
    }),
});

Deno.test({
  name: "Windows finds a real interpreter behind the Store placeholder",
  ignore: !windows,
  fn: async () => {
    const path = await python();
    assertEquals(path.includes("\\"), false);
    assert((await Deno.stat(path)).isFile);
  },
});

const aliases = windows ? Deno.env.get("LOCALAPPDATA") + "/Microsoft/WindowsApps" : "";
function hasAlias() {
  try {
    return Boolean(aliases && Deno.lstatSync(aliases + "/python3.exe"));
  } catch {
    return false;
  }
}

Deno.test({
  name: "Windows readiness survives a Store alias, which cannot be opened",
  ignore: !hasAlias(),
  fn: async () => {
    await assertRejects(() => Deno.stat(aliases + "/python3.exe"));
    assertEquals(await installed("no-such-tool", aliases, "."), false);
    assertEquals(await installed("python3.exe", aliases, "."), false);
    assertEquals(await installed("git", Deno.env.get("PATH")!, "."), true);
  },
});

Deno.test({
  name: "Windows recovery reads the live process table",
  ignore: !windows,
  fn: async () => {
    const out = await new Deno.Command("tasklist", { args: ["/FO", "CSV", "/NH"] }).output();
    const live = processIds(text(out.stdout));
    assert(live.has(Deno.pid) && live.size > 10);
  },
});

Deno.test({
  name: "Windows discovery stays out of a junction that leaves the repository",
  ignore: !windows,
  fn: () =>
    scratch(async (dir) => {
      await Deno.mkdir(dir + "/repo");
      await Deno.mkdir(dir + "/other");
      await Deno.writeTextFile(dir + "/other/go.mod", "module other\n");
      await Deno.symlink(dir + "/other", dir + "/repo/linked", { type: "junction" });
      const discover = await realPath("skills/learn-repo/discover.py");
      const out = await runCommand("python3", ["-I", "-B", discover, dir + "/repo"], dir);
      assertEquals(JSON.parse(text(out.stdout)).scopes, []);
    }),
});
