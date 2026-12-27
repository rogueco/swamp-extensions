import { assertEquals } from "@std/assert";
import { iosTimings } from "./_lib/ios_timings.ts";

Deno.test("iOS compares complete passing runs only and keeps failures and focus visible", async () => {
  const root = await Deno.makeTempDir();
  try {
    const write = async (
      n: number,
      group: string,
      failed: number,
      seconds: number,
      devices = 1,
    ) => {
      const ended = Date.UTC(2026, 11, n);
      await Deno.writeTextFile(
        root + "/" + ended + "-" + "a".repeat(32) + ".json",
        JSON.stringify({
          version: 1,
          ended,
          head: "0".repeat(40),
          group,
          working: true,
          build: 15,
          elapsed: 60,
          devices,
          iteration: 1,
          counts: { total: 2, passed: 2 - failed, failed, skipped: 0 },
          tests: { "Shell/first()": seconds, "Shell/next()": 1 },
        }),
      );
    };
    await write(1, "full", 0, 7);
    await write(2, "full", 0, 4, 3);
    await write(3, "full", 1, 44);
    await write(4, "focused", 0, 9);
    await write(5, "bad", 0, 10);
    await write(6, "full", 0, 44, 4);
    const data = await iosTimings(root, "2026-12");
    assertEquals(data?.ignored, 2);
    assertEquals(data?.recent.find((r) => r.devices === 3)?.counts.passed, 2);
    assertEquals(data?.recent.length, 4);
    assertEquals(data?.trend.length, 2);
    assertEquals(data?.slow[0], { name: "Shell/first()", seconds: 4, previous: 7 });
    assertEquals(data?.groups[0], { name: "Shell", seconds: 5, previous: 8 });
    assertEquals((await iosTimings(root, "2026-11"))?.recent, []);
    assertEquals(await iosTimings(root + "/absent", "2026-12"), null);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
