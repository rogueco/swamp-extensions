import { assertEquals } from "@std/assert";
import { runInNewContext } from "node:vm";
import { guard, renderHelpers } from "./privacy.ts";
import { dashboardConfig, routeFactory } from "./factories.ts";

Deno.test("both controller layouts restrict writes to same-origin Sync", () => {
  for (const args of [[], ["--factory", "web", "--repo-dir", "/tmp/controller"]]) {
    const { factories, port } = dashboardConfig(args);
    const host = "127.0.0.1:" + port, origin = "http://" + host;
    const request = (path: string, headers: Record<string, string> = {}, method = "POST") => {
      const url = new URL(origin + factories[0].path + "api/" + path);
      const route = routeFactory(url, factories)!;
      return guard(
        new Request(url, {
          method,
          headers: { host, origin, "x-dashboard-sync": "1", ...headers },
        }),
        route.url.pathname,
        port,
      )?.status ?? 200;
    };
    for (
      const path of [
        "signal",
        "rollouts/example/gate",
        "rollouts/example/pause",
        "rollouts/example/node-status",
      ]
    ) assertEquals(request(path), 405);
    assertEquals(request("sync"), 200);
    assertEquals(request("sync", { origin: "https://example.com" }), 403);
    assertEquals(request("sync", { "x-dashboard-sync": "" }), 403);
    assertEquals(request("summary", { host: "example.com" }, "GET"), 403);
    assertEquals(request("summary", {}, "GET"), 200);
  }
});

Deno.test("template data is encoded once and only HTTPS PR links survive", () => {
  const { htmlData } = runInNewContext(renderHelpers + ";({htmlData})", { URL });
  const input = {
    title: "<example> & ' \"",
    nodes: [{ prUrl: "data:text/plain,example" }, { prUrl: "https://example.org/pull/1?a=b&c=d" }],
  };
  const output = htmlData(input);
  assertEquals(output.title, "&lt;example&gt; &amp; &#39; &quot;");
  assertEquals(output.nodes[0].prUrl, "");
  assertEquals(output.nodes[1].prUrl, "https://example.org/pull/1?a=b&amp;c=d");
  assertEquals(input.title.startsWith("<"), true);
});

Deno.test("a private dashboard requires its launch credential for reads and sync", () => {
  const host = "127.0.0.1:8100";
  const origin = "http://" + host;
  const password = crypto.randomUUID();
  for (const method of ["POST", "GET"]) {
    const path = method === "POST" ? "/api/sync" : "/api/summary";
    const request = (authorization: string) =>
      new Request(origin + path, {
        method,
        headers: { host, origin, "x-dashboard-sync": "1", authorization },
      });
    assertEquals(guard(request(""), path, 8100, password)?.status, 401);
    assertEquals(
      guard(request("Basic " + btoa("factory:wrong")), path, 8100, password)?.status,
      401,
    );
    assertEquals(
      guard(request("Basic " + btoa("factory:" + password)), path, 8100, password),
      null,
    );
  }
});
