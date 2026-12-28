import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { runCommand, windowsHelpers } from "./_lib/process.ts";
import { python, realPath, resolve, shellCommand, windows } from "./_lib/platform.ts";
import { processIds } from "../../scripts/coordination.ts";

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
  for (
    const [table, csv] of [["", true], ["INFO: No tasks are running.", true], ["PID\n1", false]]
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

Deno.test("cancelling a formal check stops it and records the interruption", () =>
  scratch(async (dir) => {
    const git = await runCommand("git", ["init", "-q"], dir);
    assert(git.success, text(git.stderr));
    const id = crypto.randomUUID();
    const ledger = dir + "/.git/factory-formal-" + id + ".json";
    const controller = new AbortController();
    const pending = runCommand(
      "python3",
      [
        await realPath("skills/formal-model/budget.py"),
        id,
        "60",
        "--",
        ...await shellCommand("touch started; sleep 50; touch finished"),
      ],
      dir,
      { budgeted: true, signal: controller.signal, env: { FACTORY_BUDGET_SCOPE: "worktree" } },
    );
    pending.catch(() => {});
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (await Deno.stat(dir + "/started").then(() => true, () => false)) break;
      await new Promise((done) => setTimeout(done, 50));
    }
    controller.abort();
    await assertRejects(() => pending);
    const state = JSON.parse(await Deno.readTextFile(ledger));
    assertEquals([state.running, state.attempts, state.timeouts], [false, 1, 0]);
    assertEquals(await Deno.stat(dir + "/finished").then(() => true, () => false), false);
  }));

Deno.test({
  name: "Windows ignores programs planted in the checkout",
  ignore: !windows,
  fn: () =>
    scratch(async (dir) => {
      await Deno.copyFile(Deno.env.get("SYSTEMROOT") + "/System32/whoami.exe", dir + "/git.exe");
      const out = await runCommand("git", ["--version"], dir);
      assertStringIncludes(text(out.stdout), "git version");
    }),
});

Deno.test({
  name: "Windows refuses batch launchers, which would reinterpret prompt text",
  ignore: !windows,
  fn: () =>
    scratch(async (dir) => {
      await Deno.writeTextFile(dir + "/reviewer.cmd", "@echo ran\r\n");
      const out = await runCommand("reviewer", ["a & b"], dir, { env: { PATH: dir } });
      assertEquals([out.code, text(out.stdout)], [127, ""]);
      assertStringIncludes(text(out.stderr), "native Windows executable");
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
