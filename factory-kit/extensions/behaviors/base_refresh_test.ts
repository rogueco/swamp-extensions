import { assertEquals, assertRejects } from "@std/assert";
import { refreshBase, reviewCoversBase, shared, sharedChanges } from "./_lib/base_refresh.ts";
import { runGates } from "./_lib/gate_runner.ts";

type Git = (cwd: string, ...args: string[]) => Promise<string>;
const lines = (first: string, last: string) =>
  [first, ...Array.from({ length: 12 }, (_, i) => "line " + i), last, ""].join("\n");

/** A remote, a clone and a ticket worktree. Another ticket merges through `land`. */
async function delivery(
  fn: (
    f: {
      source: string;
      tree: string;
      git: Git;
      land: (file: string, text: string) => Promise<void>;
    },
  ) => Promise<void>,
) {
  const root = await Deno.realPath(await Deno.makeTempDir());
  const git: Git = async (cwd, ...args) => {
    const out = await new Deno.Command("git", { cwd, args, stdout: "piped", stderr: "piped" })
      .output();
    if (!out.success) throw Error(args.join(" ") + ": " + new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout).trim();
  };
  const identify = async (cwd: string) => {
    await git(cwd, "config", "user.name", "Test");
    await git(cwd, "config", "user.email", "test@example.invalid");
    await git(cwd, "config", "commit.gpgSign", "false");
    await git(cwd, "config", "core.autocrlf", "false");
  };
  try {
    const remote = root + "/remote.git", other = root + "/other";
    const source = root + "/source", tree = root + "/tree";
    await git(root, "init", "-q", "--bare", "-b", "main", remote);
    await git(root, "clone", "-q", remote, other);
    await identify(other);
    await git(other, "checkout", "-qB", "main");
    await Deno.writeTextFile(other + "/shared.txt", lines("first", "last"));
    await Deno.writeTextFile(other + "/quiet.txt", "quiet\n");
    await git(other, "add", "-A");
    await git(other, "commit", "-qm", "base");
    await git(other, "push", "-q", "origin", "main");
    await git(root, "clone", "-q", remote, source);
    await identify(source);
    await git(source, "worktree", "add", "-qb", "factory/api-1", tree, "origin/main");
    await Deno.writeTextFile(tree + "/shared.txt", lines("ticket", "last"));
    await git(tree, "commit", "-qam", "ticket");
    const land = async (file: string, text: string) => {
      await Deno.writeTextFile(other + "/" + file, text);
      await git(other, "add", "-A");
      await git(other, "commit", "-qm", "another ticket");
      await git(other, "push", "-q", "origin", "main");
    };
    await fn({ source, tree, git, land });
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}
const args = (workingDir: string) => ({
  workItem: "api-1",
  workingDir,
  sourceBase: "main",
  sourceRemote: "origin",
});

Deno.test("shared paths ignore case and cover a file that became a folder", () => {
  assertEquals(shared(["src/A.ts", "b.ts"], ["src/a.ts"]), ["src/A.ts"]);
  assertEquals(shared(["src/a/index.ts"], ["src/a"]), ["src/a/index.ts"]);
  assertEquals(shared(["src/a"], ["src/a/index.ts"]), ["src/a"]);
  assertEquals(shared(["src/ab.ts"], ["src/a"]), []);
});

Deno.test("an unrelated merge leaves the ticket, its base and its reviews alone", () =>
  delivery(async ({ tree, git, land }) => {
    const head = await git(tree, "rev-parse", "HEAD");
    const reviewed = await git(tree, "rev-parse", "origin/main");
    await land("quiet.txt", "changed\n");
    const result = await refreshBase(args(tree), head);
    assertEquals([result.state, result.files, result.commitSha], ["current", [], head]);
    assertEquals(await git(tree, "rev-parse", "origin/main"), reviewed);
    assertEquals(await git(tree, "for-each-ref", "refs/factory"), "");
    // An ordinary fetch by anyone moves the tracking branch. The review still stands.
    await git(tree, "fetch", "-q", "origin");
    const current = await git(tree, "rev-parse", "origin/main");
    assertEquals(current === reviewed, false);
    assertEquals(await reviewCoversBase(tree, reviewed, current, head), true);
  }));

Deno.test("a merge to the same file is brought in, and an earlier review no longer counts", () =>
  delivery(async ({ tree, git, land }) => {
    const head = await git(tree, "rev-parse", "HEAD");
    const reviewed = await git(tree, "rev-parse", "origin/main");
    await land("shared.txt", lines("first", "other"));
    const result = await refreshBase(args(tree), head);
    assertEquals([result.state, result.files], ["merged", ["shared.txt"]]);
    assertEquals(await Deno.readTextFile(tree + "/shared.txt"), lines("ticket", "other"));
    assertEquals(await git(tree, "rev-parse", "HEAD"), result.commitSha);
    assertEquals(await git(tree, "rev-parse", "HEAD^1"), head);
    assertEquals(await git(tree, "rev-parse", "origin/main"), result.baseSha);
    assertEquals(await reviewCoversBase(tree, reviewed, result.baseSha!, head), false);
    assertEquals(await sharedChanges(tree, "origin/main", result.commitSha), []);
    // Only the ticket's own change is left to review.
    assertEquals(await git(tree, "diff", "--name-only", "origin/main...HEAD"), "shared.txt");
    assertEquals((await refreshBase(args(tree), result.commitSha)).state, "current");
  }));

Deno.test("a conflict restores the branch and fails a named, repairable check until it is resolved", () =>
  delivery(async ({ tree, git, land }) => {
    const head = await git(tree, "rev-parse", "HEAD");
    await land("shared.txt", lines("rival", "last"));
    const result = await refreshBase(args(tree), head);
    assertEquals([result.state, result.files, result.commitSha], [
      "conflict",
      ["shared.txt"],
      head,
    ]);
    assertEquals(await git(tree, "rev-parse", "HEAD"), head);
    assertEquals(await git(tree, "status", "--porcelain"), "");
    const check = async (requireCurrentBase: boolean) => {
      const report = await runGates({
        workItem: "api-1",
        workingDir: tree,
        diffBase: "origin/main",
        requireCurrentBase,
        gates: [{ id: "suite", kind: "test", command: "echo 'Tests: 2 passed, 2 total'" }],
      });
      return {
        failed: report.failedGates.map((g) => g.id),
        repairable: report.repairable,
        summary: report.summaryMarkdown,
      };
    };
    const failed = await check(true);
    assertEquals([failed.failed, failed.repairable], [["base-current"], true]);
    assertEquals(failed.summary.includes("Merge origin/main into this branch"), true);
    assertEquals(failed.summary.includes("shared.txt"), true);
    assertEquals((await check(false)).failed, []);
    await git(tree, "merge", "-q", "-X", "ours", "-m", "resolve", "origin/main");
    assertEquals((await check(true)).failed, []);
  }));

Deno.test("an unreachable remote keeps the work, and a rewritten base voids the review", () =>
  delivery(async ({ source, tree, git, land }) => {
    const head = await git(tree, "rev-parse", "HEAD");
    const reviewed = await git(tree, "rev-parse", "origin/main");
    await git(source, "checkout", "-q", "--detach");
    await git(source, "commit", "-q", "--amend", "--allow-empty", "-m", "rewritten");
    const rewritten = await git(source, "rev-parse", "HEAD");
    assertEquals(await reviewCoversBase(tree, reviewed, rewritten, head), false);
    await land("shared.txt", lines("first", "other"));
    await git(source, "remote", "set-url", "origin", source + "-missing");
    const result = await refreshBase(args(tree), head);
    assertEquals([result.state, result.commitSha], ["unchecked", head]);
    await assertRejects(() =>
      refreshBase({ ...args(tree), sourceRemote: "--upload-pack=x" }, head)
    );
    assertEquals(
      (await refreshBase({ ...args(tree), sourceBase: "--output=x" }, head)).state,
      "unchecked",
    );
  }));

Deno.test("a local-only repository merges its own target branch", () =>
  delivery(async ({ source, tree, git }) => {
    await Deno.writeTextFile(source + "/shared.txt", lines("first", "local"));
    await git(source, "commit", "-qam", "local change");
    const head = await git(tree, "rev-parse", "HEAD");
    const result = await refreshBase({ ...args(tree), sourceRemote: "." }, head);
    assertEquals([result.state, result.baseRef], ["merged", "main"]);
    assertEquals(await Deno.readTextFile(tree + "/shared.txt"), lines("ticket", "local"));
  }));
