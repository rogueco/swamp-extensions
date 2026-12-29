import { realPath } from "./platform.ts";
import { z } from "npm:zod@4.3.6";

const directory = z.string().min(1).max(512).refine((p) =>
  !p.includes("\\") && Array.from(p).every((c) => c.charCodeAt(0) >= 32) &&
  p.split("/").every((s) => s && s !== "." && s !== ".." && s.toLowerCase() !== ".git")
);
export const Scope = z.object({
  paths: z.array(directory).max(512).default([]),
  locks: z.array(z.string().regex(/^[\w:.-]{1,120}$/)).max(64).default([]),
  migration: z.object({
    directory,
    number: z.number().int().positive().safe().optional(),
    digits: z.number().int().min(1).max(16).optional(),
  }).strict().optional(),
}).strict();
export type Scope = z.infer<typeof Scope>;
export const Lease = z.object({
  id: z.uuid(),
  item: z.string(),
  repo: z.string(),
  source: z.string(),
  workflow: z.string(),
  at: z.string(),
  runId: z.uuid().optional(),
  runtimeDigest: z.string().optional(),
  launcherPid: z.number().int().positive().optional(),
  childPid: z.number().int().positive().optional(),
  restartPermit: z.object({
    parent: z.uuid(),
    head: z.string().regex(/^[0-9a-f]{40}$/),
    limit: z.number().int().min(1).max(3),
  }).optional(),
  resuming: z.boolean().optional(),
  scope: Scope,
  // The branch this delivery merges again if another ticket changes the same files.
  // Older runtimes cannot, so they have no base here.
  base: z.string().optional(),
  readOnly: z.boolean(),
});
export type Lease = z.infer<typeof Lease>;
export const Registry = z.object({
  leases: z.array(Lease),
  numbers: z.array(
    z.object({
      repo: z.string(),
      directory: z.string(),
      number: z.number().int(),
      item: z.string(),
    }),
  ),
});
export type Registry = z.infer<typeof Registry>;

export function fold(p: string) {
  return p.normalize("NFC").toLowerCase();
}
export function covers(a: string, b: string) {
  return fold(a) === fold(b) || fold(b).startsWith(fold(a) + "/");
}
export function conflict(a: Lease, b: Lease) {
  if (a.item === b.item) return "duplicate work item";
  if (a.readOnly || b.readOnly) return;
  const lock = a.scope.locks.find((l) => b.scope.locks.includes(l));
  if (lock) return "lock " + lock;
  if (a.repo !== b.repo) return;
  // Every ticket has its own worktree, so shared files cost a merge and never lose work.
  // An older runtime loses its reviews when the base moves. Keep the stricter rule for it.
  if (a.base && b.base) return;
  if (!a.scope.paths.length || !b.scope.paths.length) {
    return "older delivery without a file scope in the same repository";
  }
  const overlap = a.scope.paths.find((p) =>
    b.scope.paths.some((q) => covers(p, q) || covers(q, p))
  );
  if (overlap) return "overlapping path " + overlap;
}

export function migrationFile(path: string) {
  const match = /^(.*)\/(\d{1,16})(?:[_.-]|$)/.exec(path);
  if (match && Number.isSafeInteger(+match[2])) {
    return { directory: match[1], number: +match[2], digits: match[2].length };
  }
}
export function allocate(
  state: Registry,
  lease: Lease,
  files: string[],
  existing: string[],
  database: boolean,
  brief: string,
) {
  if (lease.readOnly) return;
  const explicit = lease.scope.migration;
  const tracked = files.map(migrationFile).filter((x) => !!x);
  const old = existing.map(migrationFile).filter((x) => !!x);
  const dirs = new Set(
    [...tracked, ...old].map((x) => x.directory).filter((d) => /(^|\/)migrations?$/i.test(d)),
  );
  if (!explicit && !database) return;
  if (!explicit && dirs.size > 1) throw Error("Specify coordination.migration.directory");
  const dir = explicit?.directory ?? [...dirs][0];
  if (!dir) return;
  const at = (d: string) => fold(d) === fold(dir);
  const base = tracked.filter((x) => at(x.directory));
  const reserved = state.numbers.filter((x) => x.repo === lease.repo && at(x.directory));
  const prior = reserved.find((x) => x.item === lease.item);
  const inherited = [...new Set(old.filter((x) => at(x.directory)).map((x) => x.number))];
  if (inherited.length > 1) throw Error("Restart contains several migration numbers");
  const hint = brief.match(/\bmigration[, ]+use number (\d{1,16})\b/i)?.[1];
  const fixed = [
    ...new Set(
      [explicit?.number, prior?.number, inherited[0], hint ? +hint : undefined].filter((x) =>
        x !== undefined
      ),
    ),
  ];
  if (fixed.length > 1) throw Error("Conflicting migration assignments");
  const number = fixed[0] ??
    Math.max(0, ...base.map((x) => x.number), ...reserved.map((x) => x.number)) + 1;
  if (
    !Number.isSafeInteger(number) || number < 1 || base.some((x) => x.number === number) ||
    reserved.some((x) => x.number === number && x.item !== lease.item)
  ) throw Error("Migration number unavailable in " + dir + ": " + number);
  if (!prior) state.numbers.push({ repo: lease.repo, directory: dir, number, item: lease.item });
  lease.scope.migration = {
    directory: dir,
    number,
    digits: explicit?.digits ?? base.at(-1)?.digits ?? 3,
  };
}

export async function checkScope(
  root: string,
  id: string,
  item: string,
  changes: string[],
  added: string[],
) {
  const state = Registry.parse(
    JSON.parse(await Deno.readTextFile(root + "/.swamp/factory-reservations.json")),
  );
  const lease = state.leases.find((l) => l.id === id && l.item === item && !l.readOnly);
  if (!lease) throw Error("Missing active delivery reservation");
  const { paths, migration } = lease.scope;
  for (const file of changes) {
    if (paths.length && !paths.some((p) => covers(p, file))) {
      throw Error("Change outside reserved paths: " + file);
    }
    if (!added.includes(file)) continue;
    const m = migrationFile(file);
    if (!m || (!/(^|\/)migrations?$/i.test(m.directory) && m.directory !== migration?.directory)) {
      continue;
    }
    if (!migration || m.directory !== migration.directory || m.number !== migration.number) {
      throw Error("Unreserved migration: " + file);
    }
  }
}

// The workflow binds the launcher's single-use reservation before any worktree or paid call.
export async function bindReservation(
  root: string,
  args: {
    reservationId: string;
    deliveryRunId: string;
    restartFrom?: string;
    restartHead?: string;
    restartLimit?: number;
    workItem: string;
    sourcePath: string;
    lane: string;
    kitSkillsDir: string;
  },
) {
  const id = z.uuid().parse(args.reservationId);
  const run = z.uuid().parse(args.deliveryRunId);
  const state = Registry.parse(
    JSON.parse(await Deno.readTextFile(root + "/.swamp/factory-reservations.json")),
  );
  const lease = state.leases.find((l) => l.id === id);
  const rev = lease?.workflow.match(/^factory-deliver-r([a-f0-9]{16})$/)?.[1];
  if (
    !lease || lease.item !== args.workItem || lease.source !== args.sourcePath ||
    lease.readOnly !== (args.lane === "design-only") ||
    (rev && args.kitSkillsDir !== await realPath(root) + "/skills-r" + rev)
  ) throw Error("Invalid delivery reservation");
  const permit = lease.restartPermit;
  if (permit || (args.lane === "full-delivery" && args.restartFrom)) {
    if (
      !permit || args.lane !== "full-delivery" || permit.parent !== args.restartFrom ||
      permit.head !== args.restartHead || permit.limit !== args.restartLimit
    ) throw Error("Restart requires fresh approval or a matching validated launcher reservation");
  }
  const path = root + "/.swamp/factory-launch-" + id;
  try {
    await Deno.writeTextFile(path, run, { createNew: true, mode: 0o600 });
  } catch (e) {
    if (!(e instanceof Deno.errors.AlreadyExists) || await Deno.readTextFile(path) !== run) {
      throw Error("Reservation is bound to another workflow");
    }
  }
}
