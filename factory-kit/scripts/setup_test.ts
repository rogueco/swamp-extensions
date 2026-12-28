import { realPath, resolve } from "../extensions/behaviors/_lib/platform.ts";
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { parse } from "jsr:@std/yaml@1.0.5";
import { join } from "node:path";
import { createProfile, doctor, exampleProfile, examples, inspect, requirements } from "./setup.ts";
import { deliveryInputs, Profile } from "./factory.ts";
import { checkTicket } from "../extensions/behaviors/_lib/writing_check.ts";

const brief = await Deno.readTextFile("docs/first-ticket.yaml");
const ticket = parse(brief) as Record<string, unknown>;
async function scratch(test: (root: string) => Promise<void>) {
  const root = await realPath(await Deno.makeTempDir());
  try {
    await test(root);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}
const yes = (q: string, value: string) => q.startsWith("Save") ? "yes" : value;

Deno.test("onboarding discovers six stacks and never invokes a candidate command", () =>
  scratch(async (root) => {
    const fixtures = {
      go: { "go.mod": "module fixture" },
      dotnet: { "App.csproj": "<Project />" },
      typescript: {
        "package.json": JSON.stringify({
          scripts: { "test:ci": "touch invoked", "postinstall": "touch invoked" },
        }),
      },
      python: { "pyproject.toml": "[project]" },
      ios: { "App.xcodeproj/project.pbxproj": "" },
      android: {
        "build.gradle.kts": 'plugins { id("com.android.application") }',
        "gradlew": "touch invoked",
      },
    };
    for (const [stack, files] of Object.entries(fixtures)) {
      const repo = join(root, stack);
      for (const [file, text] of Object.entries(files)) {
        const path = join(repo, file);
        await Deno.mkdir(join(path, ".."), { recursive: true });
        await Deno.writeTextFile(path, text);
      }
      const report = await inspect(Deno.cwd(), repo);
      assertEquals(report.stack, stack);
      assert(!JSON.stringify(report).includes("touch invoked"));
      if (stack === "android" || stack === "ios") assertEquals(report.suggestedTest, "");
      assert(examples[report.stack].test);
      await assertRejects(() => Deno.stat(join(repo, "invoked")), Deno.errors.NotFound);
    }
    const combined = await inspect(Deno.cwd(), root);
    assertEquals(combined.stack, "custom");
    assertEquals(combined.suggestedTest, "");
    assertEquals(combined.inventory.scopes.length, 6);
  }));

Deno.test("guided setup previews, validates, creates once and preserves local choices", () =>
  scratch(async (root) => {
    const file = join(root, "factory-kit.yaml");
    const repo = resolve(root, "source with spaces");
    await Deno.mkdir(repo);
    const write = (ask: typeof yes, test = examples.go.test as string) =>
      createProfile(root, repo, ask, "go", test);
    assertEquals(await write((_q, v) => v), false);
    await assertRejects(() => Deno.stat(file), Deno.errors.NotFound);
    await assertRejects(() => write(yes, ""), Error, "required test");
    await assertRejects(() =>
      write((q, v) => q.startsWith("Default mode") ? "full-delivery" : yes(q, v))
    );
    assert(await write((q, v) => q.startsWith("A required") ? examples.go.test! : yes(q, v), ""));
    const yaml = await Deno.readTextFile(file);
    const profile = Profile.parse(parse(yaml));
    const plan = await deliveryInputs(root, profile, "app", ticket);
    assertEquals(plan.sourcePath, repo);
    assertEquals(plan.lane, "guided");
    assertEquals(checkTicket(plan).findings, []);
    assertEquals(plan.gates[0].command, examples.go.test);
    await assertRejects(
      () => deliveryInputs(root, profile, "app", { ...ticket, lane: "full-delivery" }),
      Error,
      "Enable Full Delivery",
    );
    await assertRejects(() => write(yes), Error, "preserved");
    assertEquals(await Deno.readTextFile(file), yaml);
  }));

Deno.test("a competing profile creation cannot be overwritten during confirmation", () =>
  scratch(async (root) => {
    const file = join(root, "factory-kit.yaml");
    await assertRejects(() =>
      createProfile(
        root,
        root,
        (q, v) => {
          if (q.startsWith("Save")) Deno.writeTextFileSync(file, "local");
          return yes(q, v);
        },
        "python",
        examples.python.test,
      ), Deno.errors.AlreadyExists);
    assertEquals(await Deno.readTextFile(file), "local");
  }));

Deno.test("doctor checks requirements by driver, role, mode and actual mandatory gates", async () => {
  const profile = parse(await Deno.readTextFile("profile.example.yaml")) as Record<string, unknown>;
  const plan = await deliveryInputs("/controller", profile, "api", ticket);
  const tools = requirements(plan).tools;
  for (const expected of ["go", "gh", "claude", "codex", "agy"]) assert(tools.includes(expected));
  const design = await deliveryInputs(
    "/controller",
    { ...profile, delivery: { driver: "astra" } },
    "api",
    { ...ticket, lane: "design-only" },
  );
  assertEquals(requirements(design).tools, ["git", "python3", "swamp", "codex"]);
  const api = await deliveryInputs(
    "/controller",
    { ...profile, delivery: { auth: "apiKey" } },
    "api",
    { ...ticket, sensitive: true },
  );
  assert(!requirements(api).tools.includes("agy"));
  assert(requirements(api).tools.includes("java"));
});

Deno.test("doctor reports invalid tickets and unavailable tools without executing gates", () =>
  scratch(async (root) => {
    for (const file of ["formal-model/budget.py", "setup-factory/betterleaks.py"]) {
      const dest = join(root, "skills", file);
      await Deno.mkdir(join(dest, ".."), { recursive: true });
      await Deno.writeTextFile(dest, "");
    }
    const file = join(root, "ticket.yaml");
    await Deno.writeTextFile(file, JSON.stringify({ ...ticket, outOfScope: undefined }));
    await createProfile(root, root, yes, "python", "touch invoked");
    const report = await doctor(root, "app", file, "");
    const errors = report.problems.join(" ");
    assertStringIncludes(errors, "out of scope");
    assertStringIncludes(errors, "Missing executables");
    assertStringIncludes(errors, "Swamp controller");
    assertStringIncludes(report.manual.join(" "), "gate test");
    await assertRejects(() => Deno.stat(join(root, "invoked")), Deno.errors.NotFound);
    await Deno.writeTextFile(
      join(root, ".swamp.yaml"),
      "datastore: { format: 3 }\nserverAddress: https://example.invalid",
    );
    assertStringIncludes((await doctor(root, "app", file, "")).problems.join(" "), "server-side");
  }));

Deno.test("each stack example resolves the bundled ticket without enabling publication", async () => {
  const profile = Profile.parse(exampleProfile());
  assertEquals(profile.targets.length, 6);
  for (const target of profile.targets) {
    const plan = await deliveryInputs("/controller", profile, target.name, ticket);
    assertEquals(plan.lane, "guided");
    assertEquals(plan.gates.filter((g) => g.kind === "test" && g.required).length, 1);
  }
});
