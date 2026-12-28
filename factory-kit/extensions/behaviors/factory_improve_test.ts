import { realPath } from "./_lib/platform.ts";
import { assertEquals, assertRejects } from "@std/assert";
import { model } from "./factory_improve.ts";
import { skillsDir } from "./_lib/kit_paths.ts";

async function fixture(fn: (root: string, script: string) => Promise<void>) {
  const root = await realPath(await Deno.makeTempDir());
  try {
    const skills = root + "/.agents/skills";
    await Deno.mkdir(skills + "/formal-model", { recursive: true });
    await Deno.writeTextFile(skills + "/formal-model/budget.py", "");
    await Deno.mkdir(skills + "/factory-improve");
    await Deno.writeTextFile(root + "/factory-improve.json", "{}");
    await fn(root, skills + "/factory-improve/improve.py");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("improvement runs inside the controller and retains only the aggregate summary", () =>
  fixture(async (repoDir, script) => {
    await Deno.writeTextFile(
      script,
      `import sys
from pathlib import Path
assert Path('factory-improve.json').is_file()
assert sys.argv[1:]==['run','--mode','scheduled']
print('{"collected":1,"analysed":1,"proposals":1,"errors":0,"private":"redact"}')
`,
    );
    const result = await model.methods.improve.execute({ mode: "scheduled" }, {
      repoDir,
      writeResource: (_s, _n, v) => Promise.resolve(v),
    });
    assertEquals(result.dataHandles, [{ collected: 1, analysed: 1, proposals: 1, errors: 0 }]);
  }));

Deno.test("failed and malformed collector output stays private and partial reports fail", () =>
  fixture(async (repoDir, script) => {
    const rows: unknown[] = [];
    const logs: unknown[] = [];
    const record = (message: string, fields: unknown) => {
      logs.push([message, fields]);
    };
    const run = () =>
      model.methods.improve.execute({ mode: "manual" }, {
        repoDir,
        logger: { info: record, error: record },
        writeResource: (_s, _n, v) => Promise.resolve(rows.push(v)),
      });
    for (
      const [code, message] of [["raise SystemExit('private')", "Improvement failed"], [
        "print('private')",
        "Invalid collector summary",
      ], [
        `print('{"collected":1,"analysed":0,"proposals":0,"errors":1}')`,
        "Some projects unavailable",
      ]]
    ) {
      await Deno.writeTextFile(script, code);
      const err = await assertRejects(run, Error, message);
      assertEquals(err.message.includes("private"), false);
    }
    assertEquals(logs.length, 6);
    assertEquals(logs.slice(-2), [["Starting {method}", { method: "improve" }], [
      "Failed {method}",
      { method: "improve" },
    ]]);
    assertEquals(rows, [{ collected: 1, analysed: 0, proposals: 0, errors: 1 }]);
    await Deno.remove(script);
    await Deno.symlink(repoDir + "/factory-improve.json", script);
    await assertRejects(run, Error, "redirected");
    await Deno.symlink(repoDir + "/.agents/skills", repoDir + "/skills");
    await assertRejects(() => skillsDir(repoDir), Error, "redirected");
  }));
