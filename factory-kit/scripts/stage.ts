#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run=swamp,deno
/** Prepare a clean, disposable release directory. Never update an existing installation. */
import { parse, stringify } from "jsr:@std/yaml@1.0.5";
import { dirname, join, posix, resolve } from "node:path";
const root = await Deno.realPath(join(import.meta.dirname!, ".."));
const manifest = parse(await Deno.readTextFile(join(root, "manifest.yaml"))) as {
  skills: string[];
  workflows: string[];
  behaviors: string[];
  additionalFiles: string[];
};
const [path, ...extra] = Deno.args;
if (!path || extra.length) throw Error("Usage: deno task stage /absolute/path/to/new-directory");
const dest = resolve(path);
await Deno.mkdir(dest, { mode: 0o700 });
const init = await new Deno.Command("swamp", {
  cwd: dest,
  args: ["repo", "init", "--tool", "none", "--no-vault", "--no-telemetry", "--json"],
  stdout: "null",
  stderr: "inherit",
}).output();
if (!init.success) throw Error("Could not initialise release staging");
async function copy(rel: string, to = rel) {
  const src = resolve(root, rel);
  const dst = resolve(dest, to);
  if (
    !src.startsWith(root + "/") || !(await Deno.lstat(src)).isFile ||
    await Deno.realPath(src) !== src || !dst.startsWith(dest + "/")
  ) {
    throw Error("Unsafe or missing release file: " + rel);
  }
  await Deno.mkdir(dirname(dst), { recursive: true });
  await Deno.copyFile(src, dst);
}
for (const name of ["manifest.yaml", "deno.json", "deno.lock", ...manifest.additionalFiles]) {
  await copy(name);
}
for (const name of manifest.workflows) await copy("workflows/" + name);
for (const name of manifest.behaviors) {
  await copy("extensions/behaviors/" + name);
  await copy("extensions/behaviors/" + name.replace(/\.ts$/, "_test.ts"));
}
for await (const entry of Deno.readDir(join(root, "extensions/behaviors/_lib"))) {
  if (entry.name.endsWith(".ts")) await copy("extensions/behaviors/_lib/" + entry.name);
}

// Package only known assets. Never copy a controller's analysis profiles or local evidence.
const assets: Record<string, string[]> = {
  "setup-factory": [
    "betterleaks.py",
    "factory.py",
    "sample.py",
    "squeeze.json",
    "hub-report-run.sh",
    "hub_report.py",
    "price_reader.ts",
    "accounting.ts",
    "usage.ts",
  ],
  "converge-loop": [
    "simulator.py",
    "ios.py",
    "ios_build.py",
    "cache-trial/.claude/agents/factory-long-analysis.md",
  ],
  "formal-model": ["budget.py", "tlc.py"],
  "factory-improve": [
    "advisor.py",
    "analyse.swift",
    "checks.py",
    "evidence.py",
    "improve.py",
    "schedule.py",
    "tick.sh",
  ],
  "learn-repo": [
    "ANALYSIS.md",
    "analysis.py",
    "discover.py",
    "domain.go",
    "install-analysis.py",
    "web-lint.cjs",
    "web/package-lock.json",
    "web/package.json",
  ],
};
for (const skill of manifest.skills) {
  for (const file of ["SKILL.md", ...(assets[skill] ?? [])]) {
    const rel = "skills/" + skill + "/" + file;
    await copy(rel, ".claude/" + rel);
  }
}
for (
  const name of [
    "DeliveryLifecycle.tla",
    "Main.cfg",
    "check.sh",
    "check-mutations.sh",
    "mutations.txt",
  ]
) {
  await copy(
    "formal/delivery-lifecycle/" + name,
    ".claude/skills/formal-model/delivery-lifecycle/" + name,
  );
}

// Swamp includes only modules imported by behaviors in models/. Rollout
// belongs to the optional launchers, so ship its own copy alongside them.
const rollout = "scripts/rollout.ts";
await copy("extensions/behaviors/_lib/rollout.ts", rollout);
await Deno.writeTextFile(
  join(dest, rollout),
  (await Deno.readTextFile(join(dest, rollout))).replace(
    'from "./delivery_modes.ts"',
    'from "../../models/_lib/delivery_modes.ts"',
  ),
);
manifest.additionalFiles.push(rollout);
await Deno.writeTextFile(join(dest, "manifest.yaml"), stringify(manifest));

// Keep relative links between bundled files. Source-only paths are hosted
// separately from files/ in the installed layout.
for (const doc of manifest.additionalFiles.filter((f) => f.endsWith(".md"))) {
  const path = join(dest, doc);
  const content = (await Deno.readTextFile(path)).replace(
    /(\]\()([^\s)#]+)(?=[)#])/g,
    (match, prefix, link) => {
      if (/^[a-z]+:/.test(link)) return match;
      const target = posix.join(posix.dirname(doc), link);
      if (manifest.additionalFiles.includes(target)) return match;
      return prefix + "https://github.com/rogueco/swamp-extensions/blob/main/factory-kit/" + target;
    },
  );
  await Deno.writeTextFile(path, content);
}

// Pulled extensions keep additional files under files/ and their modules under models/.
const launchers = [
  "scripts/factory.ts",
  "scripts/setup.ts",
  "scripts/orchestrate.ts",
  "scripts/squeeze.ts",
  "scripts/coordination.ts",
];
for (const file of launchers) {
  const launcher = join(dest, file);
  const script = await Deno.readTextFile(launcher);
  if (!script.includes("../extensions/behaviors/_lib/")) {
    throw Error("Check the installed launcher imports");
  }
  await Deno.writeTextFile(
    launcher,
    script.replaceAll("../extensions/behaviors/_lib/rollout.ts", "./rollout.ts").replaceAll(
      "../extensions/behaviors/_lib/",
      "../../models/_lib/",
    ),
  );
}
// Shorter import paths can change how the staged launcher wraps at the configured width.
const format = await new Deno.Command(Deno.execPath(), {
  cwd: dest,
  args: ["fmt", ...launchers, rollout],
  stdout: "null",
  stderr: "inherit",
}).output();
if (!format.success) throw Error("Could not format the installed launcher");
console.log(dest);
