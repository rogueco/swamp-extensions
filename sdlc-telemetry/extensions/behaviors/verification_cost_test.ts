import { DatabaseSync } from "node:sqlite";
import { strict as assert } from "node:assert";
import { saveVerification, verificationReport } from "./_lib/verification_cost.ts";

Deno.test("all gate attempts are imported once, with failures separate from confirmed defects and repetition", () => {
  const db = new DatabaseSync(":memory:");
  try {
    const runs = [{ runId: "r", inputs: { workItem: "demo-101" } }];
    const make = (
      version: number,
      exitCode: number,
      phase = "pre-review",
      id = "impact-app",
      commitSha = "a".repeat(40),
    ) => ({
      name: (phase === "final" ? "gates-" : "pre-gates-") + "demo-101",
      run: "r",
      model: "factory-kit-delivery-demo-101",
      createdAt: "2026-12-01T00:00:" + String(version).padStart(2, "0") + "Z",
      version,
      content: {
        commitSha,
        phase,
        receipts: [{
          id,
          commitSha,
          command: "private path",
          durationMs: 5000,
          kind: "test",
          exitCode,
          testCount: 2,
          ...(id === "impact-app" ? { selection: { category: "focused" } } : {}),
          ...(exitCode === 124 ? { diagnostics: { failureKind: "infrastructure" } } : {}),
        }],
      },
    });
    const batch = [
      make(1, 1),
      make(2, 1),
      make(3, 0),
      make(4, 0),
      make(5, 0, "final"),
      make(6, 0, "pre-review", "impact-app", "b".repeat(40)),
      make(7, 124),
      make(8, 0, "final", "matrix-device-1"),
      make(9, 0, "final", "matrix-device-2"),
      { ...make(10, 0), run: "unrelated" },
      { ...make(11, 0), model: "other" },
      make(12, 0, "final", "suite"),
    ];
    saveVerification(db, batch, runs);
    saveVerification(db, batch, runs);
    const report = verificationReport(db, "2026-12");
    assert.equal(report.failures.length, 3);
    const focus = report.groups.find((g) => g.category === "focused")!;
    assert.equal(focus.checks, 7);
    assert.equal(focus.ms, 35000);
    assert.equal(focus.infra, 1);
    assert.equal(focus.untriaged, 2);
    assert.equal(focus.repeats, 1);
    assert.equal(
      report.groups.find((g) => g.category === "matrix")!.repeats,
      0,
    );
    assert.equal(verificationReport(db, "2026-11").groups.length, 0);
    assert.equal(verificationReport(db, "2026-12", null).invalidLedger, true);
    const marked = verificationReport(
      db,
      "2026-12",
      Object.fromEntries(report.failures.map((f) => [f.id, "DEMO-101"])),
    );
    assert.equal(marked.groups[0].confirmed, 1);
    assert.equal(marked.groups[0].untriaged, 0);
    assert(!JSON.stringify(marked).includes("private path"));
    assert(
      !JSON.stringify(db.prepare("SELECT * FROM verification_checks").all())
        .includes("private path"),
    );
  } finally {
    db.close();
  }
});
