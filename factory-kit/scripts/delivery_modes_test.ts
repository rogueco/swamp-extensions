import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { parse } from "jsr:@std/yaml@1.0.5";
import {
  authorizeDesign,
  classifyDesign,
  githubRepository,
  LanePolicies,
} from "../extensions/behaviors/_lib/delivery_modes.ts";
import {
  ownerRestart,
  publicationTarget,
  publishVerified,
} from "../extensions/behaviors/_lib/publication.ts";
import { deliveryInputs } from "./factory.ts";
const note = (category: string) =>
  "Needs from you: none.\nFactory decisions: " +
  JSON.stringify([{ category, recommendation: "Keep name", reason: "Compatibility" }]);
Deno.test("routine choices have recorded authority. Material or ambiguous plans require an owner", () => {
  for (const mode of ["full-delivery", "delegated", "direct"] as const) {
    assertEquals(authorizeDesign(mode, note("tests"), "recommended").authority, "factory");
    for (
      const category of [
        "budget",
        "other",
        "acceptance",
        "destructive-migration",
        "paid-infrastructure",
      ]
    ) {
      assertThrows(() => authorizeDesign(mode, note(category), "recommended"));
      if (mode === "full-delivery") {
        assertThrows(() => authorizeDesign(mode, note(category), "approve"));
      } else assertEquals(authorizeDesign(mode, note(category), "approve").authority, "owner");
    }
    for (const category of ["weaken-security", "weaken-verification", "unknown"]) {
      assertThrows(() => authorizeDesign(mode, note(category), "approve"));
    }
    assertEquals(classifyDesign(mode, "Needs from you: none").needsApproval, true);
    assertEquals(
      classifyDesign(mode, note("naming") + "\nNeeds from you: change?").needsApproval,
      true,
    );
  }
  for (const mode of ["design-gate", "guided", "shaped", "design-only"] as const) {
    assertThrows(() => authorizeDesign(mode, note("naming"), "recommended"));
  }
  assertThrows(() => authorizeDesign("design-only", note("tests"), "approve"));
});
Deno.test("only the controller can let Full Delivery restart without the owner", async () => {
  const root = await Deno.makeTempDir(), id = crypto.randomUUID();
  const save = (policy: Record<string, unknown>) =>
    Deno.writeTextFile(
      root + "/factory-kit.yaml",
      JSON.stringify({
        schemaVersion: 2,
        delivery: { lanes: { "full-delivery": { publishPullRequest: true, ...policy } } },
        targets: [],
      }),
    );
  try {
    for (const policy of [{}, { maxRestarts: 0 }]) {
      await save(policy);
      assertEquals(await ownerRestart(root, "full-delivery", id), true);
    }
    await save({ maxRestarts: 3 });
    assertEquals(await ownerRestart(root, "full-delivery", id), false);
    assertEquals(await ownerRestart(root, "full-delivery", ""), false);
    assertEquals(await ownerRestart(undefined, "full-delivery", id), true);
    for (const lane of ["guided", "delegated", "direct", "shaped", undefined] as const) {
      assertEquals(await ownerRestart(root, lane, id), true);
    }
    for (const maxRestarts of [4, -1, 1.5, "3"]) {
      assertThrows(() =>
        LanePolicies.parse({ "full-delivery": { publishPullRequest: true, maxRestarts } })
      );
      await save({ maxRestarts });
      await assertRejects(() => ownerRestart(root, "full-delivery", id));
    }
    assertThrows(() => LanePolicies.parse({ guided: { maxRestarts: 3 } }));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
  // Allowing the restart never covers a material choice or an in-run revision.
  const revision = note("tests") + "\nRevised from design " + "a".repeat(64);
  assertEquals(
    authorizeDesign("full-delivery", note("review-fix"), "recommended").authority,
    "factory",
  );
  assertThrows(() => authorizeDesign("full-delivery", note("review-fix"), "recommended", true));
  for (const text of [note("acceptance"), note("budget"), revision]) {
    assertThrows(() => authorizeDesign("full-delivery", text, "recommended"));
  }
});
Deno.test("guard tests are routine unless the plan has an unresolved owner decision", () => {
  const plan = note("tests").replace(
    "Keep name",
    "Guard the existing screen before and after and catch a deliberate regression",
  );
  const conflict = plan.replace(
    "none.",
    "Owner explicitly requires baseline failure for this guard.",
  );
  for (const mode of ["delegated", "full-delivery"] as const) {
    assertEquals(authorizeDesign(mode, plan, "recommended").authority, "factory");
    assertThrows(() => authorizeDesign(mode, conflict, "recommended"));
    assertThrows(() => authorizeDesign(mode, conflict, "revise"));
    if (mode === "full-delivery") assertThrows(() => authorizeDesign(mode, conflict, "approve"));
    else assertEquals(authorizeDesign(mode, conflict, "approve").authority, "owner");
  }
});
Deno.test("automatic publication is never implicit, even on a trusted target", async () => {
  const root = await Deno.makeTempDir();
  const ticket = { workItem: "abc", goal: "Test", criteria: ["A"], ticketBrief: "Test" };
  const raw = parse(await Deno.readTextFile("profile.example.yaml")) as {
    targets: { repositoryUrl?: string }[];
    delivery: { lanes: { "full-delivery": { publishPullRequest: boolean } }; defaultLane: string };
  };
  try {
    const full = { ...ticket, lane: "full-delivery" };
    await assertRejects(() => deliveryInputs(root, raw, "api", full));
    raw.delivery.lanes["full-delivery"].publishPullRequest = true;
    await assertRejects(() => deliveryInputs(root, raw, "api", full));
    raw.targets[0].repositoryUrl = "git@github.com:example/app.git";
    const input = await deliveryInputs(root, raw, "api", full);
    assertEquals((await deliveryInputs(root, raw, "api", ticket)).lane, "guided");
    await Deno.writeTextFile(root + "/factory-kit.yaml", JSON.stringify(raw));
    const bound = { ...input, publicationGates: input.gates };
    assertEquals((await publicationTarget(root, bound)).repo, "example/app");
    await assertRejects(() => publicationTarget(root, { ...bound, publicationGates: [] }));
    await assertRejects(() => publicationTarget(root, { ...bound, sourceBase: "other" }));
    const duplicate = {
      ...raw.targets[0],
      name: "other",
      repoPath: input.sourcePath + " ",
      sourceRemote: input.sourceRemote + " ",
      baseBranch: input.sourceBase + " ",
      repositoryUrl: " https://github.com/example/two ",
    };
    const ambiguous = { ...raw, targets: [...raw.targets, duplicate] };
    await Deno.writeTextFile(root + "/factory-kit.yaml", JSON.stringify(ambiguous));
    await assertRejects(() => publicationTarget(root, bound), Error, "unique target");
    await assertRejects(
      () => deliveryInputs(root, ambiguous, "other", full),
      Error,
      "unique publication target",
    );
    raw.delivery.defaultLane = "full-delivery";
    await assertRejects(() => deliveryInputs(root, raw, "api", ticket));
    for (
      const url of [
        "git@other:example/app",
        "https://github.com/x/y\nhttps://github.com/z/w",
        "https://github.com/../tree",
      ]
    ) assertThrows(() => githubRepository(url));
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
Deno.test("publication refuses wrong origins, bases, ambiguous PRs and unverified objects before writing", async () => {
  const repo = "example/app", sha = "a".repeat(40);
  const p = {
    repo,
    source: "/primary",
    base: "main",
    cwd: "/snapshot",
    sha,
    remote: "origin",
    title: "title",
    body: "body",
    workItem: "abc",
  };
  const pr = {
    number: 2,
    state: "open",
    head: { ref: "factory/abc", repo: { full_name: repo }, sha },
    base: { ref: "other", repo: { full_name: repo } },
  };
  for (const scenario of ["bad-push", "wrong-base", "ambiguous", "lookup-error", "invalid-sha"]) {
    let writes = 0;
    await assertRejects(() =>
      publishVerified({ ...p, sha: scenario === "invalid-sha" ? "HEAD" : sha }, (bin, args) => {
        if (args[0] === "push" || args.includes("POST")) writes++;
        if (bin === "gh") {
          if (scenario === "lookup-error") throw Error("offline");
          return Promise.resolve(JSON.stringify(scenario === "ambiguous" ? [pr, pr] : [pr]));
        }
        return Promise.resolve(
          args[0] === "branch" ? "factory/abc" : args[0] === "remote"
            ? "https://github.com/" +
              (args.includes("--push") && scenario === "bad-push" ? "other/app" : repo)
            : "/git",
        );
      })
    );
    assertEquals(writes, 0);
  }
});

Deno.test("ticket preflight and delivery offer identical modes and safe defaults", async () => {
  const { Lane } = await import("../extensions/behaviors/_lib/delivery_modes.ts");
  const { RolloutNodeSpecSchema, RolloutManifestSchema } = await import(
    "../extensions/behaviors/_lib/rollout.ts"
  );
  const expectedDefault = "guided";
  assertEquals(RolloutManifestSchema.shape.defaults.parse({}).lane, expectedDefault);
  assertEquals(RolloutManifestSchema.shape.defaults.parse(undefined).lane, expectedDefault);
  for (const workflow of ["deliver", "preflight"]) {
    const raw = parse(
      await Deno.readTextFile("workflows/workflow-factory-" + workflow + ".yaml"),
    ) as { inputs: { properties: { lane: { enum: string[]; default: string } } } };
    assertEquals(raw.inputs.properties.lane.enum.toSorted(), Lane.options.toSorted());
    assertEquals(raw.inputs.properties.lane.default, expectedDefault);
  }
  for (const lane of Lane.options) {
    assertEquals(RolloutNodeSpecSchema.parse({ id: "a", lane }).lane, lane);
  }
  assertThrows(() => RolloutManifestSchema.shape.defaults.parse({ lane: "full-delivery" }));
});

Deno.test("decision formatting is flexible but destructive actions cannot self-authorize", () => {
  const raw = note("tests").replace("Keep name", "Drop the customers table and all rows");
  for (const mode of ["full-delivery", "delegated"] as const) {
    assertEquals(classifyDesign(mode, raw).needsApproval, true);
    assertThrows(() => authorizeDesign(mode, raw, "recommended"));
    const formatted =
      note("tests").replace("Keep name", "Keep [quoted] name").split("Factory decisions: ")[1];
    for (
      const wrapped of [
        formatted,
        "```json\n" + formatted + "\n```",
        JSON.stringify(JSON.parse(formatted), null, 2),
      ]
    ) {
      const parsed = authorizeDesign(
        mode,
        "Needs from you: none\nFactory decisions:\n" + wrapped,
        "recommended",
      );
      assertEquals(parsed.decisions[0].recommendation, "Keep [quoted] name");
    }
    assertThrows(() => authorizeDesign(mode, note("tests") + " unexpected", "recommended"));
  }
});
Deno.test("PR confirmation permits stale reads, never writes again and stops after 30s", async () => {
  const { confirmPublishedHead } = await import("../extensions/behaviors/_lib/publication.ts");
  let elapsed = 0, calls = 0;
  const wait = (ms: number) => {
    elapsed += ms;
    return Promise.resolve();
  };
  const read = () => Promise.resolve({ prHeadSha: ++calls > 2 ? "verified" : "old" });
  assertEquals(
    (await confirmPublishedHead(read, "verified", undefined, wait)).prHeadSha,
    "verified",
  );
  assertEquals(calls, 3);
  elapsed = 0;
  await assertRejects(() =>
    confirmPublishedHead(() => Promise.resolve(undefined), "verified", undefined, wait)
  );
  assertEquals(elapsed, 30000);
  const c = new AbortController();
  c.abort();
  await assertRejects(() => confirmPublishedHead(read, "verified", c.signal, wait));
  assertEquals(calls, 3);
});
Deno.test("secret detection covers provider tokens and connection strings without emitting credential text", async () => {
  const { hasSecret } = await import("../extensions/behaviors/_lib/hygiene_check.ts");
  const { scanText } = await import("../extensions/behaviors/_lib/secret_scan.ts");
  const dummy = "aB9".repeat(15);
  for (
    const value of [
      "sk_live_",
      "rk_test_",
      "xoxb-",
      "AIza",
      "github_pat_",
      "ghp_",
      "GOCSPX-",
      "sk-ant-",
      "AKIA" + "A".repeat(16) + " ",
      "postgres://app:" + dummy + "@localhost/",
      "mongodb+srv://admin:" + dummy + "@example.test/",
    ]
  ) {
    assertEquals(hasSecret(value + dummy), true, value.slice(0, 3));
    const e = await assertRejects(() => scanText(value + dummy, "PR description"));
    assertEquals(String(e).includes(dummy), false);
  }
  assertEquals(hasSecret('password: "Enter your password"'), false);
});

Deno.test("destructive SQL detection covers migration APIs, not presentation text or bound ID deletes", async () => {
  const { destructiveChange } = await import("../extensions/behaviors/_lib/content_safety.ts");
  for (
    const text of [
      'className="truncate text-sm"',
      "drag and drop columns",
      'import Delete from "./Delete"',
      "import type Delete from 'icons'",
      'import { Delete as Remove } from "icons";',
      "import Delete from 'icons'; const text = 'ok';",
      "DELETE FROM logs WHERE id = $1;",
      'cursor.execute("DELETE FROM tasks WHERE id = %s", [id])',
      "delete from app.people AS p where p.id = :person",
      "delete from tasks where id = ?",
      "create_table :messages",
      "op.add_column('users', column)",
    ]
  ) assertEquals(destructiveChange(text), false, text);
  for (
    const text of [
      "drop_table :customers",
      "drop_table(:users, if_exists: true)",
      "op.drop_column('users', 'key')",
      "migrations.RemoveField(model_name='customer', name='email')",
      "await knex.schema.dropTableIfExists('items')",
      "Schema::dropIfExists('accounts');",
      "remove_column :customers, :billing",
      "migrations.DeleteModel(name='User')",
      'psql --dbname=prod -c "DROP TABLE customers"',
      'mysql --host prod --execute="TRUNCATE TABLE customers"',
      'psql --dbname=prod --command="DELETE FROM customers"',
      'import Delete from "icons"; db.exec("DELETE FROM customers");',
      "DROP -- migrate later\ntable customers;",
      "drop /* archived */ table users",
      "Alter table users DROP COLUMN address",
      "TRUNCATE TABLE users",
      "truncate public.users;",
      'db.execute("TRUNCATE users")',
      "DELETE FROM entries",
      "delete from users where 1=1",
      "delete from jobs where id = $1 OR true",
      "DELETE FROM accounts; DELETE FROM logs WHERE id = $1",
      "Drop the customers table and all rows",
    ]
  ) assertEquals(destructiveChange(text), true, text);
});
Deno.test("local test fixtures and exact environment references do not hide adjacent credentials", async () => {
  const { hasSecret, runHygieneCheck } = await import(
    "../extensions/behaviors/_lib/hygiene_check.ts"
  );
  const placeholder = "$" + "{DB_PASSWORD}";
  const local = "postgres://postgres:postgres@localhost:5432/test";
  const safe = [
    local,
    "postgresql://postgres:postgres@127.0.0.1/test",
    'password: "' + placeholder + '"',
    "postgres://user:" + placeholder + "@db.internal:5432/app",
  ];
  const unsafe = [
    local.replace("localhost", "localhost.example.org"),
    local.replace("/test", "/production"),
    local.replace("postgres@", "real-password@"),
    local.replace("/test", "/test?host=example.com"),
    local + "\\npostgres://app:actual-secret@db.example.org/prod",
    "postgres://user:" + placeholder + "abc@db.example.org/app",
    'password: "$' + '{DB_PASSWORD:-default-secret}"',
    'password: "' + placeholder + 'extra"',
  ];
  for (const text of [...safe, ...unsafe]) {
    const expected = unsafe.includes(text);
    assertEquals(hasSecret(text), expected, text);
    assertEquals(
      runHygieneCheck({ addedLines: [{ file: "settings.ts", text }] }).passed,
      !expected,
      text,
    );
  }
});
Deno.test("history scan keeps messages, filenames and added lines that resemble patch headers", async () => {
  const { outgoingText } = await import("../extensions/behaviors/_lib/secret_scan.ts");
  const log =
    "\0-message\n@@ content\0\ndiff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+++added\n\0next\0\ndiff --git a/x b/x\n@@ -1 +0,0 @@\n---removed";
  assertEquals(outgoingText(log), "-message\n@@ content\nx\n++added\nnext");
  assertThrows(() => outgoingText("unexpected input"));
});

Deno.test("review scan keeps paths and added lines that resemble patch headers", async () => {
  const { newPatchText } = await import("../extensions/behaviors/_lib/secret_scan.ts");
  const patch = [
    "diff --git a/x b/y",
    "rename to y",
    "--- a/x",
    "+++ b/y",
    "@@ -1,3 +1,4 @@ func inherited()",
    " context",
    "-removed",
    "--- removed",
    "+++ added",
    "+@@ added",
    "+diff --git added",
    "\\ No newline at end of file",
    "diff --git a/z b/z",
    "+++ b/z",
  ].join("\n");
  assertEquals(newPatchText(patch).split("\n"), [
    "diff --git a/x b/y",
    "rename to y",
    "--- a/x",
    "+++ b/y",
    "++ added",
    "@@ added",
    "diff --git added",
    "\\ No newline at end of file",
    "diff --git a/z b/z",
    "+++ b/z",
  ]);
  assertEquals(newPatchText("not a patch\n-kept"), "not a patch\n-kept");
});

Deno.test("review scan blocks known credential formats on lines the change removes", async () => {
  const { scanReview } = await import("../extensions/behaviors/_lib/secret_scan.ts");
  const patch = (line: string) => "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n" + line;
  const guess = "password" + ' = "' + "correct-horse-" + 'battery"';
  const formats = [
    "npm_" + "abc7FghA9p8dzyX1WQ2eV9bk82wg7zvaAh04",
    "sk_live_" + "a".repeat(24),
    "https://admin:" + "kT9vQ2xR7m" + "Wz4LpB8n" + "@" + "db.internal/app",
    "-----BEGIN " + "PRIVATE KEY-----",
  ];
  const events: unknown[] = [];
  const ctx = {
    writeResource: (_: string, __: string, value: unknown) => Promise.resolve(events.push(value)),
  };
  await scanReview("Review", patch("-" + guess), "fixture", undefined, ctx, "test", "council");
  assertEquals(events.map((v) => (v as { status: string }).status), ["clean"]);
  await Promise.all([
    ...formats.flatMap((key) => ["-", " ", "+"].map((mark) => patch(mark + key))),
    patch("+" + guess),
  ].map((text) =>
    assertRejects(() => scanReview("Review", text, "fixture"), Error, "credential in fixture", text)
  ));
  await assertRejects(
    () => scanReview(guess, patch("-old"), "fixture"),
    Error,
    "credential in fixture",
  );
});

Deno.test("Betterleaks records redacted outcomes and cannot be suppressed inline", async () => {
  const { scanText } = await import("../extensions/behaviors/_lib/secret_scan.ts");
  const logs: unknown[] = [];
  const ctx = {
    writeResource: (_s: string, _n: string, v: unknown) => {
      logs.push(v);
      return Promise.resolve({});
    },
  };
  const local = "postgres://postgres:postgres@localhost:5432/test";
  const key = "npm_" + "abc7FghA9p8dzyX1WQ2eV9bk82wg7zvaAh04";
  await scanText(local, "fixture", undefined, ctx, "test", "pre-review");
  for (const marker of ["betterleaks:allow", "gitleaks:allow"]) {
    const e = await assertRejects(
      () =>
        scanText(local + " " + key + " # " + marker, "fixture", undefined, ctx, "test", "final"),
      Error,
      "Betterleaks found",
    );
    assertEquals(String(e).includes(key), false);
  }
  assertEquals(JSON.stringify(logs).includes(key), false);
  assertEquals(logs.map((v) => (v as { status: string }).status), ["clean", "finding", "finding"]);
});

Deno.test("a password variable passed under its own name does not hide a real value", async () => {
  const { scanText } = await import("../extensions/behaviors/_lib/secret_scan.ts");
  const call = (rest: string) => "try await store.open(path: path, " + rest + ")";
  const field = "password: ";
  const value = '"' + "kT9vQ2" + "xR7mWz4LpB8n" + '"';
  const key = "npm_" + "abc7FghA9p8dzyX1WQ2eV9bk82wg7zvaAh04";
  const safe = [call(field + "password, readOnly: true"), call(field + "password")];
  const unsafe = [
    call(field + value + ", readOnly: true"),
    call(field + "password, " + field + value),
    call(field + "password, key: " + key),
    call(field + "storedSecretValue, readOnly: true"),
    field + "password",
  ];
  await Promise.all([
    ...safe.map((text) => scanText(text, "fixture")),
    ...unsafe.map((text) =>
      assertRejects(() => scanText(text, "fixture"), Error, "credential in fixture", text)
    ),
  ]);
});

Deno.test("only an unambiguous final escalation clearance permits further work", async () => {
  const { requireNoEscalation: check } = await import(
    "../extensions/behaviors/_lib/delivery_modes.ts"
  );
  check("Tests passed.\r\nEscalation: none\r\n");
  check("No FACTORY_ESCALATION_REQUIRED items\nEscalation: none");
  for (
    const s of [
      "",
      "Done",
      "Escalation: required",
      "Escalation: none\nPS: one more thing",
      "Escalation: none\nEscalation: none",
      "**Escalation: required**\nEscalation: none",
      "Status: FACTORY_ESCALATION_REQUIRED\nEscalation: none",
      "__FACTORY_ESCALATION_REQUIRED__\nEscalation: none",
      "Escalation: none?",
      "- Escalation: none",
      "Escalation: unknown",
    ]
  ) assertThrows(() => check(s), Error, undefined, s);
});
