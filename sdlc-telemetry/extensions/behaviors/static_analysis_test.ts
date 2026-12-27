import { assertEquals } from "@std/assert";
import { staticAnalysis } from "./_lib/static_analysis.ts";

Deno.test("analysis separates baseline, replays, reviewed findings and unavailable tools", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const put = async (i: number, phase: string, status: string, head = "a") => {
      const ended = Date.UTC(2026, 11, 1) + i;
      await Deno.writeTextFile(
        dir + "/" + ended + "-" + "0".repeat(32) + ".json",
        JSON.stringify({
          version: 1,
          ended,
          phase,
          project: "example",
          ticket: "A",
          head: head.repeat(40),
          checks: [{
            root: ".",
            tool: "domain",
            mode: "advise",
            files: 1,
            durationMs: 40,
            blocked: status === "blocked" ? 1 : 0,
            status,
            rules: status === "unavailable" ? [] : [{ rule: "import", mode: "block", count: 1 }],
          }],
        }),
      );
    };
    assertEquals((await staticAnalysis(dir)).dispositions, null);
    await put(1, "baseline", "complete");
    await put(2, "pre-review", "blocked");
    await put(3, "pre-review", "blocked");
    await put(4, "final", "complete");
    await put(5, "pre-review", "unavailable", "b");
    await put(6, "not-a-phase", "complete");
    await Deno.writeTextFile(
      dir + "/reviews.json",
      JSON.stringify({ "a": "false-positive", "b": "confirmed" }),
    );
    const report = await staticAnalysis(dir);
    assertEquals(report.baseline.length, 1);
    assertEquals(report.ignored, 1);
    assertEquals(report.blocked, 1);
    assertEquals(report.unavailable, 1);
    assertEquals(report.recurring[0].hits, 1);
    assertEquals(report.dispositions, { reviewed: 2, falsePositives: 1 });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
