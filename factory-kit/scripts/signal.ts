#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run=swamp,git

import { relay } from "./coordination.ts";

const [decision, note = "", ...rest] = Deno.args;
if (!["approve", "revise", "reject"].includes(decision)) {
  console.error(
    'Usage: signal.ts <approve|revise|reject> "<note>" --digest <approved digest> --wait <wait ID> [--repo-dir <path>]',
  );
  Deno.exit(2);
}

function flag(name: string, fallback: string) {
  const idx = rest.indexOf(name);
  return idx >= 0 && rest[idx + 1] ? rest[idx + 1] : fallback;
}

const repoDir = flag("--repo-dir", Deno.cwd());
const digest = flag("--digest", "");
const wait = flag("--wait", "");
if (!wait || wait.startsWith("-") || !/^[a-f0-9]{64}$/.test(digest)) {
  console.error("Supply --wait for this delivery and --digest from the reviewed design.");
  Deno.exit(2);
}
if (rest.length !== (rest.includes("--repo-dir") ? 6 : 4) || !note.trim()) {
  throw Error("Supply one reviewed wait, digest and decision note.");
}
Deno.chdir(repoDir);
Deno.exit(await relay(wait, digest, decision, note));
