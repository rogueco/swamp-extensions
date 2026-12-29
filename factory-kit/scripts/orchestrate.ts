#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run --allow-env
import { DatabaseSync } from "node:sqlite";
import { finishedDeliveries, locked } from "./coordination.ts";
import {
  computeDispatchPlan,
  computeWaves,
  DEFAULT_MAX_ACTIVE_LEADS,
  type NodeRuntimeState,
  type NodeStatus,
  NodeStatusSchema,
  parseRolloutManifest,
  type RolloutManifest,
} from "../extensions/behaviors/_lib/rollout.ts";

const ROLLOUT_SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS rollouts (
  name TEXT PRIMARY KEY,
  description TEXT,
  manifest_path TEXT,
  max_active_leads INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_ACTIVE_LEADS},
  max_batch_usd REAL NOT NULL DEFAULT 150,
  max_stack_depth INTEGER NOT NULL DEFAULT 2,
  paused INTEGER NOT NULL DEFAULT 0,
  manifest_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rollout_archives (
  rollout_name TEXT NOT NULL REFERENCES rollouts(name),
  archived_at TEXT NOT NULL,
  note TEXT NOT NULL,
  restored_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_current_archive ON rollout_archives(rollout_name)
  WHERE restored_at IS NULL;

CREATE TABLE IF NOT EXISTS rollout_nodes (
  rollout_name TEXT NOT NULL REFERENCES rollouts(name) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  title TEXT NOT NULL,
  node_type TEXT NOT NULL,
  target TEXT,
  wave INTEGER NOT NULL DEFAULT 0,
  depends_on_json TEXT NOT NULL DEFAULT '[]',
  locks_json TEXT NOT NULL DEFAULT '[]',
  stack_on TEXT,
  unlock_on TEXT NOT NULL DEFAULT 'merged',
  complexity TEXT,
  lane TEXT,
  driver TEXT,
  require_tla INTEGER NOT NULL DEFAULT 0,
  ticket_ref TEXT,
  screenshots_json TEXT NOT NULL DEFAULT '[]',
  checklist_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'queued',
  workflow_run_id TEXT,
  work_item TEXT,
  branch TEXT,
  pr_url TEXT,
  cost_usd REAL NOT NULL DEFAULT 0,
  gate_note TEXT,
  error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (rollout_name, node_id)
);

CREATE TABLE IF NOT EXISTS rollout_attempts (
  rollout_name TEXT NOT NULL, node_id TEXT NOT NULL, reservation_id TEXT UNIQUE NOT NULL,
  PRIMARY KEY (rollout_name,node_id),
  FOREIGN KEY(rollout_name,node_id) REFERENCES rollout_nodes(rollout_name,node_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_rollout_nodes_wave ON rollout_nodes(rollout_name, wave);
`;

function parseFlags(
  args: string[],
): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

export function openDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(ROLLOUT_SCHEMA_SQL);
  return db;
}

// A read-only dry run can open a database from before archiving was introduced.
function hasArchives(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rollout_archives'")
    .get();
}
function archiveRecord(db: DatabaseSync, name: string) {
  if (!hasArchives(db)) return;
  return db.prepare(
    "SELECT archived_at AS archivedAt,note FROM rollout_archives WHERE rollout_name=? AND restored_at IS NULL",
  ).get(name);
}

function checkOpen(db: DatabaseSync, name: string) {
  if (archiveRecord(db, name)) {
    throw Error("Rollout is archived. Restore it before making changes.");
  }
}

export function listPlans(db: DatabaseSync, archived = false) {
  const history = hasArchives(db)
    ? "SELECT * FROM rollout_archives WHERE restored_at IS NULL"
    : "SELECT NULL rollout_name,NULL archived_at,NULL note WHERE 0";
  return db.prepare(`SELECT name,paused,updated_at AS updatedAt,archived_at AS archivedAt,note
    FROM rollouts LEFT JOIN (${history}) ON rollout_name=name
    WHERE (archived_at IS NOT NULL)=? ORDER BY updated_at DESC,name`).all(+archived)
    .map(({ name, paused, updatedAt, archivedAt, note }) => ({
      name,
      paused: !!paused,
      updatedAt,
      archivedAt,
      note,
    }));
}

function outstanding(db: DatabaseSync, name: string) {
  return db.prepare(
    `SELECT n.node_id AS node,n.work_item AS item,n.workflow_run_id AS runId,a.reservation_id AS reservation
    FROM rollout_nodes n LEFT JOIN rollout_attempts a USING(rollout_name,node_id)
    WHERE n.rollout_name=? AND n.status IN ('running','awaiting-design') ORDER BY n.node_id`,
  ).all(name);
}

type Action = "archive" | "restore" | "pause" | "resume";
export function changePlan(db: DatabaseSync, name: string, cmd: Action, options: {
  note?: string;
  dryRun?: boolean;
  finished?: Awaited<ReturnType<typeof finishedDeliveries>>;
} = {}) {
  if (!name.trim()) throw Error("--rollout <name> is required");
  db.exec(options.dryRun ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const plan = db.prepare("SELECT 1 FROM rollouts WHERE name=?").get(name);
    if (!plan) throw Error("Unknown rollout: " + name);
    if (cmd === "restore") {
      if (!archiveRecord(db, name)) throw Error("Only archived plans can be restored");
    } else checkOpen(db, name);
    const paused = cmd !== "resume";
    const archived = cmd === "archive";
    const verified: string[] = [];
    if (archived) {
      for (const row of outstanding(db, name)) {
        const matches = options.finished?.filter((r) =>
          r.item && r.item === row.item &&
          (row.runId || row.reservation) && (!row.runId || r.runId === row.runId) &&
          (!row.reservation || r.reservation === row.reservation)
        );
        if (matches?.length !== 1) {
          throw Error("Cannot archive. Check the active or unverified delivery for " + row.node);
        }
        verified.push(matches[0].runId);
      }
    }
    const at = new Date().toISOString();
    if (!options.dryRun) {
      if (archived) {
        db.prepare("INSERT INTO rollout_archives(rollout_name,archived_at,note) VALUES(?,?,?)").run(
          name,
          at,
          options.note?.trim() ?? "",
        );
      } else if (cmd === "restore") {
        db.prepare(
          "UPDATE rollout_archives SET restored_at=? WHERE rollout_name=? AND restored_at IS NULL",
        ).run(at, name);
      }
      db.prepare("UPDATE rollouts SET paused=?,updated_at=? WHERE name=?").run(+paused, at, name);
    }
    db.exec("COMMIT");
    return {
      ok: true,
      rollout: name,
      action: cmd,
      paused,
      archived,
      dryRun: !!options.dryRun,
      verifiedFinishedRuns: verified,
    };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function syncManifestToDb(
  db: DatabaseSync,
  manifest: RolloutManifest,
  manifestPath: string,
): void {
  const now = new Date().toISOString();
  const waves = computeWaves(manifest);

  db.exec("BEGIN IMMEDIATE");
  try {
    checkOpen(db, manifest.name);
    const existing = db.prepare(
      "SELECT paused, created_at,manifest_json FROM rollouts WHERE name = ?",
    ).get(
      manifest.name,
    ) as { paused: number; created_at: string; manifest_json: string } | undefined;

    if (existing) {
      // An approval is for the plan the owner saw, including the upstream dependency graph.
      if (
        existing.manifest_json !== JSON.stringify(manifest) &&
        db.prepare(
          "SELECT 1 FROM rollout_nodes WHERE rollout_name=? AND status IN ('gate-passed','gate-waiting')",
        ).get(manifest.name)
      ) {
        throw Error(
          "Approval requirements are frozen. Use a new rollout name and obtain fresh gate approvals.",
        );
      }
      const old = db.prepare(
        "SELECT node_id,node_type,target,ticket_ref,status FROM rollout_nodes WHERE rollout_name=?",
      ).all(manifest.name);
      for (const row of old) {
        const next = manifest.nodes.find((n) => n.id === row.node_id);
        if (
          !next || next.type !== row.node_type || (next.target ?? null) !== row.target ||
          (row.status !== "queued" && (next.ticketRef ?? null) !== row.ticket_ref)
        ) {
          throw Error("Use a new rollout name when replacing recorded nodes");
        }
      }
    }
    db.prepare(`
      INSERT INTO rollouts (
        name, description, manifest_path, max_active_leads, max_batch_usd,
        max_stack_depth, paused, manifest_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        description = excluded.description,
        manifest_path = excluded.manifest_path,
        max_active_leads = excluded.max_active_leads,
        max_batch_usd = excluded.max_batch_usd,
        max_stack_depth = excluded.max_stack_depth,
        manifest_json = excluded.manifest_json,
        updated_at = excluded.updated_at
    `).run(
      manifest.name,
      manifest.description ?? null,
      manifestPath,
      manifest.budget.maxActiveLeads,
      manifest.budget.maxBatchUsd,
      manifest.budget.maxStackDepth,
      existing?.paused ?? 0,
      JSON.stringify(manifest),
      existing?.created_at ?? now,
      now,
    );

    const upsertNode = db.prepare(`
      INSERT INTO rollout_nodes (
        rollout_name, node_id, title, node_type, target, wave,
        depends_on_json, locks_json, stack_on, unlock_on,
        complexity, lane, driver, require_tla, ticket_ref,
        screenshots_json, checklist_json, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)
      ON CONFLICT(rollout_name, node_id) DO UPDATE SET
        title = excluded.title,
        node_type = excluded.node_type,
        target = excluded.target,
        wave = excluded.wave,
        depends_on_json = excluded.depends_on_json,
        locks_json = excluded.locks_json,
        stack_on = excluded.stack_on,
        unlock_on = excluded.unlock_on,
        complexity = excluded.complexity,
        lane = excluded.lane,
        driver = excluded.driver,
        require_tla = excluded.require_tla,
        ticket_ref = excluded.ticket_ref,
        screenshots_json = excluded.screenshots_json,
        checklist_json = excluded.checklist_json,
        updated_at = excluded.updated_at
    `);

    for (const node of manifest.nodes) {
      upsertNode.run(
        manifest.name,
        node.id,
        node.title ?? node.id,
        node.type,
        node.target ?? null,
        waves.get(node.id) ?? 0,
        JSON.stringify(node.dependsOn),
        JSON.stringify(node.locks),
        node.stackOn ?? null,
        node.unlockOn ?? (node.stackOn ? "pr-ready" : manifest.defaults.unlockOn),
        node.complexity ?? manifest.defaults.complexity,
        node.lane ?? manifest.defaults.lane,
        node.driver ?? manifest.defaults.driver,
        node.tla ? 1 : 0,
        node.ticketRef ?? null,
        JSON.stringify(node.screenshots),
        JSON.stringify(node.checklist),
        now,
      );
    }

    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function loadNodeStates(
  db: DatabaseSync,
  rolloutName: string,
): Map<string, NodeRuntimeState> {
  const rows = db.prepare(`
    SELECT node_id, status, workflow_run_id, work_item, branch, pr_url,
           cost_usd, gate_note, error, updated_at
    FROM rollout_nodes
    WHERE rollout_name = ?
  `).all(rolloutName) as Array<{
    node_id: string;
    status: NodeStatus;
    workflow_run_id: string | null;
    work_item: string | null;
    branch: string | null;
    pr_url: string | null;
    cost_usd: number;
    gate_note: string | null;
    error: string | null;
    updated_at: string;
  }>;

  const map = new Map<string, NodeRuntimeState>();
  for (const r of rows) {
    map.set(r.node_id, {
      id: r.node_id,
      status: r.status,
      workflowRunId: r.workflow_run_id,
      workItem: r.work_item,
      branch: r.branch,
      prUrl: r.pr_url,
      costUsd: r.cost_usd ?? 0,
      gateNote: r.gate_note,
      error: r.error,
      updatedAt: r.updated_at,
    });
  }
  return map;
}

async function readSnapshot(path: string) {
  try {
    await Deno.stat(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return openDb(":memory:");
    throw e;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rollouts'").get()) {
    return db;
  }
  db.close();
  return openDb(":memory:");
}

export function claim(
  db: DatabaseSync,
  manifest: RolloutManifest,
  ticket: string,
  target: string,
  lane: string,
  driver: string,
  complexity: string,
  risk: boolean,
  restart?: { restartFrom: string; restartHead: string; project: string },
  reservationId?: string,
  verifiedParentBranch?: string,
) {
  db.exec("BEGIN IMMEDIATE");
  try {
    checkOpen(db, manifest.name);
    const current = db.prepare("SELECT manifest_json, paused FROM rollouts WHERE name=?").get(
      manifest.name,
    );
    if (!current || current.manifest_json !== JSON.stringify(manifest)) {
      throw Error("Initialise the reviewed rollout manifest first");
    }
    if (restart) {
      const work = ticket.toLowerCase();
      const history =
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get()
          ? db.prepare(
            "SELECT SUM(known_cost_usd) AS spend FROM runs WHERE project=? AND work_item=?",
          ).get(restart.project, work)
          : undefined;
      const updated = db.prepare(`UPDATE rollout_nodes SET status='queued', error=NULL,
        cost_usd=MAX(cost_usd,?)
        WHERE rollout_name=? AND ticket_ref=? AND target=? AND work_item=? AND workflow_run_id=?
        AND branch=? AND pr_url IS NULL AND status IN ('running','awaiting-design','failed','blocked')`)
        .run(
          Number(history?.spend ?? 0),
          manifest.name,
          ticket,
          target,
          work,
          restart.restartFrom,
          "factory/" + work,
        );
      if (updated.changes !== 1) throw Error("Rollout does not match the stopped ticket");
      db.exec(
        "CREATE TABLE IF NOT EXISTS factory_restarts (previous_run TEXT PRIMARY KEY, head TEXT NOT NULL, claimed_at TEXT NOT NULL)",
      );
      db.prepare("INSERT INTO factory_restarts VALUES(?,?,?)").run(
        restart.restartFrom,
        restart.restartHead,
        new Date().toISOString(),
      );
    }
    const plan = computeDispatchPlan(manifest, loadNodeStates(db, manifest.name), {
      paused: !!current.paused,
    });
    const matches = plan.ticketsToDispatch.filter((t) =>
      t.node.ticketRef === ticket && t.node.target === target
    );
    const item = matches[0];
    const recovery = restart && item?.lane === "full-delivery" && lane === "guided";
    if (
      matches.length !== 1 || (item.lane !== lane && !recovery) || item.driver !== driver ||
      item.complexity !== complexity || (item.node.tla && !risk) ||
      ((item.node.stackOn || verifiedParentBranch) && verifiedParentBranch !== item.baseBranch)
    ) {
      throw Error("Ticket is ineligible or conflicts with the rollout plan");
    }
    const result = db.prepare(
      "UPDATE rollout_nodes SET status='running',work_item=?,updated_at=?,workflow_run_id=NULL,branch=? WHERE rollout_name=? AND node_id=? AND status IN ('queued','ready')",
    ).run(
      ticket.toLowerCase(),
      new Date().toISOString(),
      "factory/" + ticket.toLowerCase(),
      manifest.name,
      item.node.id,
    );
    if (result.changes !== 1) throw Error("Ticket already claimed");
    db.prepare("DELETE FROM rollout_attempts WHERE rollout_name=? AND node_id=?").run(
      manifest.name,
      item.node.id,
    );
    if (reservationId) {
      db.prepare("INSERT INTO rollout_attempts VALUES(?,?,?)").run(
        manifest.name,
        item.node.id,
        reservationId,
      );
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

async function main() {
  const { positional, flags } = parseFlags(Deno.args);
  const cmd = positional[0];
  const dbPath = String(flags.db ?? ".swamp/sdlc-telemetry.sqlite");

  if (!cmd || cmd === "help" || flags.help) {
    console.log(
      "Usage: orchestrate.ts <init|list|status|tick|gate|mark|pause|resume|archive|restore> [--archived] [--dry-run] [--note text] [--manifest file] [--rollout name] [--db sqlite]",
    );
    Deno.exit(0);
  }

  if (flags["dry-run"] && !["tick", "archive", "restore"].includes(cmd)) {
    throw Error("Use --dry-run with tick, archive or restore");
  }
  if (cmd === "archive" || cmd === "restore") {
    const allowed = ["rollout", "db", "dry-run", ...(cmd === "archive" ? ["note"] : [])];
    if (
      Object.keys(flags).some((k) =>
        !allowed.includes(k) || (k === "dry-run" ? flags[k] !== true : typeof flags[k] !== "string")
      ) ||
      Deno.args.filter((arg) => arg === "--rollout").length !== 1
    ) throw Error("Use " + cmd + " --rollout <name> [--dry-run]");
  }
  const dry = Boolean(flags["dry-run"]) || cmd === "list" || cmd === "status";
  const db = dry ? await readSnapshot(dbPath) : openDb(dbPath);
  try {
    if (cmd === "list") {
      console.log(JSON.stringify(listPlans(db, !!flags.archived), null, 2));
      return;
    }
    if (cmd === "archive" || cmd === "restore" || cmd === "pause" || cmd === "resume") {
      if (typeof flags.rollout !== "string" || positional.length !== 1) {
        throw Error("Specify one --rollout <name>");
      }
      const name = flags.rollout;
      const note = typeof flags.note === "string" ? flags.note : undefined;
      const apply = async () => {
        const finished = cmd === "archive" && outstanding(db, name).length
          ? await finishedDeliveries()
          : [];
        return changePlan(db, name, cmd, { note, dryRun: dry, finished });
      };
      // Serialize history checks with launches and resumes. Standalone plans use SQLite only.
      let controller = false;
      try {
        controller = Deno.statSync(".swamp").isDirectory;
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      }
      const result = cmd === "archive" && controller ? await locked(apply) : await apply();
      console.log(JSON.stringify(result));
      return;
    }
    if (cmd === "init") {
      const manifestPath = String(flags.manifest ?? "");
      if (!manifestPath) throw new Error("--manifest <rollout.yaml> is required");
      const raw = await Deno.readTextFile(manifestPath);
      const { manifest, validation } = parseRolloutManifest(raw);
      if (!validation.ok) {
        console.error("Invalid rollout DAG:\n- " + validation.errors.join("\n- "));
        Deno.exit(1);
      }
      syncManifestToDb(db, manifest, manifestPath);
      console.log(
        JSON.stringify({
          ok: true,
          rollout: manifest.name,
          nodes: manifest.nodes.length,
          maxActiveLeads: manifest.budget.maxActiveLeads,
          maxBatchUsd: manifest.budget.maxBatchUsd,
        }),
      );
      return;
    }

    if (cmd === "status") {
      const name = String(flags.rollout ?? "");
      if (!name) throw new Error("--rollout <name> is required");
      const rollout = db.prepare("SELECT * FROM rollouts WHERE name = ?").get(name) as
        | { paused: number; manifest_json: string }
        | undefined;
      if (!rollout) throw new Error(`Rollout '${name}' not found`);
      const manifest = JSON.parse(rollout.manifest_json) as RolloutManifest;
      const states = loadNodeStates(db, name);
      const plan = computeDispatchPlan(manifest, states, { paused: rollout.paused === 1 });
      const archived = archiveRecord(db, name);
      console.log(
        JSON.stringify(
          {
            rollout: name,
            ...plan,
            archived: !!archived,
            ...archived,
            ...(archived
              ? {
                activeLeads: 0,
                heldLocks: {},
                gatesToOpen: [],
                ticketsToDispatch: [],
                blockedByLocks: [],
              }
              : {}),
          },
          null,
          2,
        ),
      );
      return;
    }

    if (cmd === "gate") {
      const sub = positional[1];
      const nodeId = positional[2];
      const name = String(flags.rollout ?? "");
      if (sub !== "pass" || !nodeId || !name) {
        throw new Error("Usage: orchestrate.ts gate pass <nodeId> --rollout <name> --db <sqlite>");
      }
      const note = typeof flags.note === "string" ? flags.note.trim() : "";
      if (!note) throw Error("Record owner approval with --note");
      db.exec("BEGIN IMMEDIATE");
      checkOpen(db, name);
      const row = db.prepare("SELECT manifest_json,paused FROM rollouts WHERE name=?").get(name);
      if (!row || row.paused) throw Error("Unknown or paused rollout");
      const states = loadNodeStates(db, name);
      if (states.get(nodeId)?.status !== "gate-waiting") throw Error("Gate is not waiting");
      states.delete(nodeId);
      if (
        !computeDispatchPlan(JSON.parse(String(row.manifest_json)), states).gatesToOpen.some((g) =>
          g.id === nodeId
        )
      ) throw Error("Gate dependencies are incomplete");
      const res = db.prepare(`
        UPDATE rollout_nodes
        SET status = 'gate-passed', gate_note = ?, updated_at = ?
        WHERE rollout_name = ? AND node_id = ? AND node_type = 'gate'
      `).run(note, new Date().toISOString(), name, nodeId);
      if (res.changes === 0) {
        throw new Error(`Gate node '${nodeId}' not found in rollout '${name}'`);
      }
      db.exec("COMMIT");
      console.log(JSON.stringify({ ok: true, rollout: name, gate: nodeId, status: "gate-passed" }));
      return;
    }

    if (cmd === "mark") {
      const nodeId = positional[1];
      const nextStatus = NodeStatusSchema.parse(positional[2]);
      const name = String(flags.rollout ?? "");
      if (!nodeId || !name) {
        throw new Error(
          "Usage: orchestrate.ts mark <nodeId> <status> --rollout <name> --db <sqlite>",
        );
      }
      if (nextStatus.startsWith("gate-") || nextStatus === "ready") {
        throw Error("Use gate pass, tick or the launcher");
      }
      const prUrl = typeof flags["pr-url"] === "string" ? flags["pr-url"] : null;
      const branch = typeof flags.branch === "string" ? flags.branch : null;
      const cost = typeof flags.cost === "string" && flags.cost.trim() ? Number(flags.cost) : null;
      if ("cost" in flags && (cost === null || !Number.isFinite(cost) || cost < 0)) {
        throw Error("--cost requires a finite nonnegative amount");
      }

      db.exec("BEGIN IMMEDIATE");
      checkOpen(db, name);
      if (nextStatus === "running") {
        const row = db.prepare("SELECT manifest_json,paused FROM rollouts WHERE name=?").get(name);
        if (
          !row ||
          !computeDispatchPlan(JSON.parse(String(row.manifest_json)), loadNodeStates(db, name), {
            paused: !!row.paused,
          }).ticketsToDispatch.some((t) => t.node.id === nodeId)
        ) throw Error("Node is not eligible for dispatch");
      }
      const marked = db.prepare(`
        UPDATE rollout_nodes
        SET status = ?,
            pr_url = COALESCE(?, pr_url),
            branch = COALESCE(?, branch),
            cost_usd = COALESCE(?, cost_usd),
            updated_at = ?
        WHERE rollout_name = ? AND node_id = ? AND node_type='ticket'
          AND ((?='running' AND status IN ('queued','ready')) OR
          (?<>'running' AND status IN ('running','awaiting-design','pr-ready','failed','blocked')))
      `).run(
        nextStatus,
        prUrl,
        branch,
        cost,
        new Date().toISOString(),
        name,
        nodeId,
        nextStatus,
        nextStatus,
      );
      if (marked.changes === 0) {
        throw Error("Invalid node or transition for " + nodeId + " in " + name);
      }
      if (nextStatus === "queued" || nextStatus === "running") {
        db.prepare("DELETE FROM rollout_attempts WHERE rollout_name=? AND node_id=?").run(
          name,
          nodeId,
        );
        db.prepare(
          "UPDATE rollout_nodes SET workflow_run_id=NULL WHERE rollout_name=? AND node_id=?",
        ).run(name, nodeId);
      }
      db.exec("COMMIT");
      console.log(JSON.stringify({ ok: true, rollout: name, node: nodeId, status: nextStatus }));
      return;
    }

    if (cmd === "tick") {
      const manifestPath = String(flags.manifest ?? "");
      const dryRun = Boolean(flags["dry-run"]);
      if (!manifestPath) throw new Error("--manifest <rollout.yaml> is required");
      const raw = await Deno.readTextFile(manifestPath);
      const { manifest, validation } = parseRolloutManifest(raw);
      if (!validation.ok) {
        console.error("Invalid rollout DAG:\n- " + validation.errors.join("\n- "));
        Deno.exit(1);
      }
      if (!dryRun) syncManifestToDb(db, manifest, manifestPath);

      if (!dryRun) db.exec("BEGIN IMMEDIATE");
      checkOpen(db, manifest.name);
      const rolloutRow = db.prepare("SELECT paused FROM rollouts WHERE name = ?").get(
        manifest.name,
      ) as { paused: number };
      const states = loadNodeStates(db, manifest.name);
      const plan = computeDispatchPlan(manifest, states, { paused: rolloutRow?.paused === 1 });
      const now = new Date().toISOString();

      for (const gate of plan.gatesToOpen) {
        if (!dryRun) {
          db.prepare(`
            UPDATE rollout_nodes SET status = 'gate-waiting', updated_at = ?
            WHERE rollout_name = ? AND node_id = ?
          `).run(now, manifest.name, gate.id);
        }
      }

      const ready: string[] = [];
      for (const item of plan.ticketsToDispatch) {
        if (!dryRun) {
          db.prepare(`
            UPDATE rollout_nodes SET status = 'ready', updated_at = ?
            WHERE rollout_name = ? AND node_id = ?
          `).run(now, manifest.name, item.node.id);
        }
        ready.push(item.node.id);
      }

      if (!dryRun) db.exec("COMMIT");
      console.log(
        JSON.stringify(
          {
            ok: true,
            dryRun,
            rollout: manifest.name,
            activeLeads: plan.activeLeads,
            maxActiveLeads: plan.maxActiveLeads,
            totalSpentUsd: plan.totalSpentUsd,
            maxBatchUsd: plan.maxBatchUsd,
            gatesOpened: plan.gatesToOpen.map((g) => g.id),
            unboundTickets: plan.unboundTickets,
            readyToDispatch: ready,
            blockedByLocks: plan.blockedByLocks,
          },
          null,
          2,
        ),
      );
      return;
    }

    throw new Error(`Unknown subcommand: ${cmd}`);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Rollout command failed");
    Deno.exit(1);
  }
}
