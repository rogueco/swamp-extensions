import { assertEquals, assertThrows } from "@std/assert";
import { parseRolloutManifest } from "../extensions/behaviors/_lib/rollout.ts";
import { changePlan, claim, listPlans, openDb, syncManifestToDb } from "./orchestrate.ts";

const { manifest } = parseRolloutManifest(`
name: release
targets: {service: {repoPath: ../api}}
nodes:
  - {id: check, target: service, ticketRef: EX-1}
  - {id: decision, type: gate, dependsOn: [check]}
`);

Deno.test("retirement preserves the plan, prevents launches and restores paused", () => {
  const db = openDb(":memory:");
  try {
    assertThrows(() => changePlan(db, "missing", "archive"), Error, "Unknown");
    syncManifestToDb(db, manifest, "release.yaml");
    db.exec(
      "UPDATE rollout_nodes SET status='gate-waiting',gate_note='Keep' WHERE node_type='gate'",
    );
    const state = () => db.prepare("SELECT * FROM rollout_nodes ORDER BY node_id").all();
    const before = state();
    changePlan(db, "release", "archive", { dryRun: true });
    assertEquals(listPlans(db).length, 1);
    assertEquals(listPlans(db, true).length, 0);
    changePlan(db, "release", "archive", { note: "Replaced" });
    assertEquals(listPlans(db), []);
    assertEquals(listPlans(db, true)[0].note, "Replaced");
    const start = () => claim(db, manifest, "EX-1", "service", "guided", "opus", "medium", false);
    assertThrows(start, Error, "archived");
    assertThrows(() => syncManifestToDb(db, manifest, "release.yaml"), Error, "archived");
    for (const action of ["resume", "pause", "archive"] as const) {
      assertThrows(() => changePlan(db, "release", action), Error, "archived");
    }
    changePlan(db, "release", "restore", { dryRun: true });
    assertEquals(listPlans(db), []);
    changePlan(db, "release", "restore");
    assertEquals(listPlans(db)[0].paused, true);
    assertEquals(listPlans(db, true), []);
    assertEquals(state(), before);
    assertThrows(start, Error, "ineligible");
    assertThrows(() => changePlan(db, "release", "restore"));
    changePlan(db, "release", "archive");
    assertEquals(db.prepare("SELECT COUNT(*) total FROM rollout_archives").get()?.total, 2);
    changePlan(db, "release", "restore");
    changePlan(db, "release", "resume");
    start();
  } finally {
    db.close();
  }
});

Deno.test("a stale running entry needs exact terminal evidence, including its reservation", () => {
  const db = openDb(":memory:");
  try {
    syncManifestToDb(db, manifest, "release.yaml");
    claim(db, manifest, "EX-1", "service", "guided", "opus", "medium", false, undefined, "a");
    const done = { runId: "first", reservation: "a", item: "ex-1" };
    db.exec("UPDATE rollout_nodes SET workflow_run_id='first' WHERE node_id='check'");
    for (
      const finished of [[], [{ ...done, item: "other" }], [{ ...done, runId: "later" }], [{
        ...done,
        reservation: "other",
      }], [done, done]]
    ) {
      assertThrows(() => changePlan(db, "release", "archive", { finished }), Error, "unverified");
      assertEquals(listPlans(db)[0].paused, false);
    }
    db.exec("UPDATE rollout_nodes SET status='awaiting-design' WHERE node_id='check'");
    assertThrows(() => changePlan(db, "release", "archive"), Error, "unverified");
    const result = changePlan(db, "release", "archive", { finished: [done] });
    assertEquals(result.verifiedFinishedRuns, ["first"]);
    assertEquals(
      db.prepare("SELECT status FROM rollout_nodes WHERE node_id='check'").get()?.status,
      "awaiting-design",
    );
  } finally {
    db.close();
  }
});
