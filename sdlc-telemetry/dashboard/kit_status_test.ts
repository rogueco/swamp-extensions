import { kitStatus, referenceVersion } from "./kit_status.ts";
import { join } from "node:path";
import { strictEqual as equal } from "node:assert";

Deno.test("Portfolio distinguishes upgrades, local settings, missing files and managed drift", async () => {
  const root = await Deno.makeTempDir();
  try {
    const db = join(root, ".swamp", "db");
    const path = join(root, "manifest.yaml");
    const local = join(root, "factory", "kit-local.json");
    await Deno.mkdir(join(root, "factory"));
    const check = async (ref = "1.10") => await kitStatus(db, ref);
    equal((await check()).status, "Unverified");
    await Deno.writeTextFile(path, 'version: "1.10"\n');
    equal(await referenceVersion(path), "1.10");
    const sha = async (p: string) =>
      Buffer.from(await crypto.subtle.digest("SHA-256", await Deno.readFile(p)))
        .toString("hex");
    await Deno.writeTextFile(local, "{}");
    const lock = {
      version: "1.10",
      files: { "manifest.yaml": await sha(path) },
      policyHash: await sha(local),
    };
    await Deno.writeTextFile(
      join(root, "factory/kit.lock.json"),
      JSON.stringify(lock),
    );
    await Deno.writeTextFile(join(root, "factory-kit.yaml"), "local settings");
    equal((await check()).status, "Current");
    equal((await check("1.9")).status, "Ahead");
    equal((await check("1.11")).status, "Behind");
    equal((await kitStatus(db, null)).status, "Reference unavailable");
    await Deno.writeTextFile(local, "changed");
    equal((await check()).status, "Review settings");
    await Deno.writeTextFile(path, "changed");
    equal((await check()).drift[0], "manifest.yaml");
    await Deno.remove(path);
    equal((await check()).status, "Drift");
    await Deno.symlink(local, path);
    equal((await check()).status, "Drift");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
import { Buffer } from "node:buffer";
