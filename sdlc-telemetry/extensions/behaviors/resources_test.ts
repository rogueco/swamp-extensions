import { assertEquals } from "@std/assert";
import { controller, inventory, scratch } from "../../dashboard/resources.ts";

Deno.test("machine inventory counts only factory names and preserves missing sizes", () => {
  const data = inventory({
    devices: {
      ios: [
        { name: "Personal phone", state: "Booted", dataPathSize: 100 },
        { name: "factory-ios", state: "Shutdown", dataPathSize: 20 },
        { name: "custom-ios-probe", state: "Booted" },
      ],
    },
  }, ["custom-ios-"]);
  assertEquals([data.total, data.devices.length, data.bytes, data.booted, data.unknown], [
    3,
    2,
    20,
    1,
    1,
  ]);
});
Deno.test("scratch scan recognises managed and legacy TLC directories and skips symlinks", async () => {
  const base = await Deno.makeTempDir();
  try {
    for (
      const path of [
        "factory-formal-case",
        "tmp.example/states/26-12-18-09-44-56",
        "tmp.unrelated/states/other",
        "person",
      ]
    ) {
      await Deno.mkdir(base + "/" + path, { recursive: true });
      await Deno.writeTextFile(base + "/" + path + "/sample", "content");
    }
    await Deno.symlink(base + "/person", base + "/factory-tlc-other");
    const report = await scratch(base, Date.now() + 90000000);
    assertEquals([report.count, report.old, report.partial], [2, 2, false]);
    assertEquals(report.folders.map((f) => f.name).sort(), [
      "factory-formal-case",
      "tmp.example/states",
    ]);
    assertEquals(report.folders.reduce((n, f) => n + f.bytes, 0), report.bytes);
    assertEquals(report.folders.every((f) => f.old && f.modified != null && f.modified > 0), true);
    assertEquals((await scratch(base, Date.now())).folders.some((f) => f.old), false);
    assertEquals((await scratch(base, Date.now(), 1)).partial, true);
    assertEquals(await Deno.readTextFile(base + "/person/sample"), "content");
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("old simulator records identify an expected name without opening private records", async () => {
  const base = await Deno.makeTempDir();
  try {
    const dir = base + "/factory-simulators";
    await Deno.mkdir(dir);
    const key = "a".repeat(32);
    const file = dir + "/" + key + ".json";
    await Deno.writeTextFile(file, "private information");
    await Deno.writeTextFile(dir + "/unrelated.json", "unrelated");
    await Deno.symlink(file, dir + "/" + "b".repeat(32) + ".json");
    const result = await controller(
      { name: "Example", dbPath: base + "/usage.sqlite" },
      Date.now() + 90_000_000,
    );
    assertEquals([result.old, result.receipts, result.records.length], [1, 1, 1]);
    assertEquals(result.records[0].device, "factory-kit-" + key);
    assertEquals(result.records[0].old, true);
    assertEquals(JSON.stringify(result).includes("private information"), false);
    assertEquals(await Deno.readTextFile(file), "private information");
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});
