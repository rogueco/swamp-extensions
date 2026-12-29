import { assertEquals, assertThrows } from "@std/assert";
import { activeStages, dashboardConfig, reflectStages, routeFactory } from "./factories.ts";
const args = [
  "--port",
  "8100",
  "--auto-sync",
  "--factory",
  "one",
  "--repo-dir",
  "/first",
  "--label",
  "One",
  "--watch-root",
  "/watch",
  "--claude-projects",
  "/logs",
  "--factory",
  "two",
  "--repo-dir",
  "/second",
  "--legacy-port",
  "8101",
];
Deno.test("factory scopes keep controller paths and watcher flags separate", () => {
  const { port, factories, projects } = dashboardConfig(args);
  assertEquals(port, 8100);
  assertEquals(projects, [{ name: "one", dbPath: "/first/.swamp/sdlc-telemetry.sqlite" }, {
    name: "two",
    dbPath: "/second/.swamp/sdlc-telemetry.sqlite",
  }]);
  assertEquals(factories[0].label, "One");
  assertEquals(factories[1].legacyPort, 8101);
  assertEquals(factories[1].args.includes("--watch-root"), false);
  assertEquals(factories[1].args.includes("--auto-sync"), true);
});
Deno.test("requests are scoped without mutable global selection; unknown factories fail closed", () => {
  const { factories } = dashboardConfig(args);
  const link = (path: string, fallback?: number) =>
    routeFactory(
      new URL(path, "http://127.0.0.1"),
      factories,
      fallback === undefined ? undefined : factories[fallback],
    );
  const post = link("/factory/two/api/sync?force=true");
  assertEquals(post?.factory.name, "two");
  assertEquals(post?.url.pathname, "/api/sync");
  assertEquals(post?.url.search, "?force=true");
  assertEquals(link("/factory/one/api/rollouts")?.factory.name, "one");
  assertEquals(link("/api/summary")?.factory.name, "one");
  assertEquals(link("/api/summary", 1)?.factory.name, "two");
  assertEquals(link("/factory/unknown/api/sync"), null);
  assertEquals(link("/factory/two%2Fother/api/sync"), null);
});
Deno.test("refuse missing, overlapping or ambiguous factory settings", () => {
  for (
    const flags of [
      ["--factory", "two", "--repo-dir", "/third"],
      ["--factory", "three", "--repo-dir", "/first"],
      [
        "--factory",
        "three",
        "--repo-dir",
        "/third",
        "--db",
        "/second/.swamp/sdlc-telemetry.sqlite",
      ],
      ["--factory", "three"],
      ["--factory", "../a", "--repo-dir", "/third"],
      ["--factory", "three", "--repo-dir", "/third", "--legacy-port", "8100"],
    ]
  ) {
    assertThrows(() => dashboardConfig([...args, ...flags]));
  }
  assertThrows(() => dashboardConfig(["--watch-root", "/shared", ...args]));
});
Deno.test("legacy portfolio alone grants no cross-controller access", () => {
  const { factories, projects } = dashboardConfig(["--db", "/a", "--projects", "a=/a,b=/b"]);
  assertEquals(projects.length, 2);
  assertEquals(factories.length, 1);
  assertEquals(factories[0].name, "a");
  assertEquals(factories[0].path, "/");
  assertEquals(routeFactory(new URL("http://127.0.0.1/factory/b/api/sync"), factories), null);
});

Deno.test("only a live design wait displays awaiting-design and a resumed matching run clears it", () => {
  const nodes = ["running", "merged", "awaiting-design"].map((status, i) => ({
    type: "ticket",
    status,
    workflowRunId: i === 2 ? "old" : "current",
  }));
  const run = { runId: "current", status: "suspended" };
  reflectStages(
    nodes,
    activeStages([run], { waits: [{ runId: "current", stepName: "design-approval" }] }),
  );
  assertEquals(nodes.map((n) => n.status), ["awaiting-design", "merged", "awaiting-design"]);
  reflectStages(nodes, activeStages([{ ...run, status: "running" }], null));
  assertEquals(nodes.map((n) => n.status), ["running", "merged", "awaiting-design"]);
  reflectStages(
    nodes,
    activeStages([run], { waits: [{ runId: "current", stepName: "destructive-approval" }] }),
  );
  assertEquals(nodes[0].status, "running");
});

Deno.test("standalone dashboards scope default and relative paths and show the second approval", () => {
  const args = ["--repo-dir", "/tmp/project"];
  assertEquals(
    dashboardConfig(args).factories[0].dbPath,
    "/tmp/project/.swamp/sdlc-telemetry.sqlite",
  );
  assertEquals(
    dashboardConfig([...args, "--db", "data.sqlite"]).factories[0].dbPath,
    "/tmp/project/data.sqlite",
  );
  assertEquals(
    activeStages([{ runId: "one", status: "waiting" }], {
      waits: [{ runId: "one", stepName: "revised-design-approval" }],
    }).get("one"),
    "awaiting-design",
  );
});
