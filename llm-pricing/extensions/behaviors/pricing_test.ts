import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { estimate, key, lookup, Usage } from "./_lib/pricing.ts";
import {
  combine,
  download,
  fetchListings,
  type Listing,
  parseGenAI,
  parseOpenRouter,
} from "./_lib/sources.ts";
import { accept, dayMs, load, merge, status, sync } from "./_lib/store.ts";
import { behavior } from "./pricing.ts";

const first = "2026-12-01T00:00:00.000Z";
const next = "2026-12-02T00:00:00.000Z";
const base: Listing = {
  provider: "openai",
  model: "test-one",
  source: "genai-prices",
  rates: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  tiers: [],
};
const original = merge(null, [base], first);
const request = {
  inputTokens: 100000,
  outputTokens: 10000,
  cacheReadTokens: 500000,
  cacheWriteTokens: 0,
};
function changed(input: number): Listing {
  return { ...base, rates: { ...base.rates, input } };
}
const newer = merge(original, [changed(12)], next);

Deno.test("dated feed selects active prices and carries lower tier values forward", () => {
  const models = [{
    id: "sample",
    prices: [
      { prices: { input_mtok: 1, output_mtok: 2 } },
      { constraint: { start_date: "2026-12-10" }, prices: { input_mtok: 10, output_mtok: 20 } },
      {
        constraint: { start_date: "2026-12-02" },
        prices: {
          input_mtok: { base: 3, tiers: [{ start: 10, price: 5 }] },
          output_mtok: { base: 4, tiers: [{ start: 20, price: 8 }] },
        },
      },
    ],
  }];
  const rows = parseGenAI(
    ["google", "openai", "anthropic"].map((id) => ({ id, models })),
    "2026-12-02",
  );
  assertEquals(rows.length, 3);
  assertEquals(rows[0].effectiveDate, "2026-12-02");
  assertEquals(rows[0].rates, { input: 3, output: 4 });
  assertEquals(rows[0].tiers[1].rates, { input: 5, output: 8 });
  assertThrows(() => parseGenAI([], "2026-12-02"));
});

Deno.test("OpenRouter uses per-token strings, skips variable prices and preserves zero", () => {
  const pricing = { prompt: "0.000005", completion: "0", input_cache_read: "1e-7" };
  const items = parseOpenRouter({
    data: [
      { id: "anthropic/claude-test-1.2", pricing },
      { id: "openai/test-one", pricing },
      { id: "google/test:free", pricing },
      { id: "google/variable", pricing: { ...pricing, prompt: "-1" } },
      { id: "openai/bad", pricing: { ...pricing, prompt: "" } },
    ],
  });
  assertEquals(items.length, 2);
  assertEquals(items[0].model, "claude-test-1-2");
  assertEquals(items[0].rates.input, 5);
  assertEquals(items[0].rates.output, 0);
  assertEquals(items[0].rates.cacheRead, 0.1);
  assertEquals(combine([base], items).find((r) => key(r) === key(base)), base);
  assertThrows(() => parseOpenRouter({ data: [] }));
});

Deno.test("model keys are provider scoped and unknown names never prefix-match", () => {
  const t = { ...base, provider: "google", model: "gemini-test" };
  const catalogue = merge(null, [t, base], first);
  assertEquals(
    lookup(catalogue, { provider: "gemini", model: "models/gemini-test-high" })?.model,
    t.model,
  );
  assertEquals(
    lookup(catalogue, { provider: "codex", model: "openai/test-one" })?.model,
    base.model,
  );
  assertEquals(lookup(catalogue, { ...base, model: "test-one-mini" }), null);
  assertEquals(lookup(catalogue, { ...base, provider: "google" }), null);
});

Deno.test("USD estimate uses disjoint token buckets and rejects missing rates", () => {
  const e = estimate(original, base, request);
  assertEquals(e.estimatedCostUsd, 1.4);
  assertEquals(e.coverage, "complete");
  assertEquals(estimate(original, base, { inputTokens: 1, outputTokens: 0 }).coverage, "qualified");
  assertEquals(
    estimate(original, base, { ...request, additionalReasoningTokens: 1 }).estimatedCostUsd,
    1.40004,
  );
  assertEquals(
    estimate(original, base, { ...request, cacheWrite1hTokens: 1 }).estimatedCostUsd,
    null,
  );
  assertEquals(estimate(original, base, { inputTokens: 0, outputTokens: 0 }).estimatedCostUsd, 0);
  for (const inputTokens of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assertThrows(() => Usage.parse({ inputTokens, outputTokens: 0 }));
  }
});

Deno.test("request context, not session totals, selects tiers and distinguishes one hour writes", () => {
  const rates = { ...base.rates, cacheWrite1h: 16, reasoning: 4 };
  const c = merge(null, [{
    ...base,
    rates,
    tiers: [{ above: 100, rates: { ...rates, input: 16 } }],
  }], first);
  const u = { ...request, cacheWrite1hTokens: 100000, additionalReasoningTokens: 100000 };
  assertEquals(estimate(c, base, u).coverage, "qualified");
  assertEquals(estimate(c, base, { ...u, contextTokens: 100 }).estimatedCostUsd, 3.4);
  assertEquals(estimate(c, base, { ...u, contextTokens: 101 }).estimatedCostUsd, 4.2);
});

Deno.test("time travel stays stable, 50 percent moves are accepted, earlier estimates opt in", () => {
  assertEquals(lookup(newer, base, first)?.price.rates.input, 8);
  assertEquals(lookup(newer, base, next)?.price.rates.input, 12);
  assertEquals(lookup(newer, base, "2026-11-01T00:00:00Z"), null);
  assertEquals(lookup(newer, base, "2026-11-01T00:00:00Z", true)?.price.rates.input, 8);
  assertEquals(status(original, Date.parse(first) + dayMs + 1).stale, false);
  assertEquals(status(original, Date.parse(first) + dayMs + 7200001).stale, true);
  assertEquals(status(null).available, false);
});

Deno.test("large changes, lost rates, source changes and altered tiers wait for review", () => {
  for (
    const row of [changed(12.1), { ...base, rates: { input: 8, output: 40 } }, {
      ...base,
      source: "OpenRouter" as const,
    }, { ...base, tiers: [{ above: 200, rates: base.rates }] }]
  ) {
    const c = merge(original, [row], next);
    assertEquals(status(c).pending.length, 1);
    assertEquals(lookup(c, base)?.price.rates.input, 8);
    assertEquals(lookup(c, base)?.confirmedAt, first);
  }
  assertEquals(status(original).pending.length, 0);
});

Deno.test("minor delisting retains last price, mass removal fails closed", () => {
  const rows = ["a", "b", "c", "d"].map((model) => ({ ...base, model }));
  const c = merge(null, rows, first);
  const partial = merge(c, rows.slice(1), next);
  assertEquals(status(partial).unlisted, 1);
  assertEquals(estimate(partial, rows[0], request).coverage, "qualified");
  assertThrows(() => merge(c, rows.slice(2), next));
});

async function isolated(fn: (dir: string) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  try {
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
Deno.test("daily guard and failed downloads preserve the complete previous file", () =>
  isolated(async (dir) => {
    const init = await sync(dir, false, () => Promise.resolve([base]));
    const fail = () => Promise.reject(Error("offline"));
    assertEquals((await sync(dir, false, fail)).updated, false);
    await assertRejects(() => sync(dir, true, fail), Error, "offline");
    assertEquals((await load(dir))?.revision, init.revision);
  }));

Deno.test("a changed proposal invalidates the prior review ID and only the current ID works", () =>
  isolated(async (dir) => {
    const now = new Date(Date.now() - 3000).toISOString();
    const proposed = merge(original, [changed(16)], new Date(Date.now() - 4000).toISOString());
    const changedAgain = merge(proposed, [changed(20)], now);
    await Deno.writeTextFile(dir + "/catalogue.json", JSON.stringify(changedAgain));
    await assertRejects(() => accept(dir, base, status(proposed).pending[0].id));
    await accept(dir, base, status(changedAgain).pending[0].id);
    const saved = await load(dir);
    assert(saved);
    assertEquals(status(saved).pending, []);
    assertEquals(lookup(saved, base)?.price.rates.input, 20);
    assertEquals(lookup(saved, base, now)?.price.rates.input, 20);
    assert(lookup(saved, base)?.price.acceptedAt);

    assertEquals(lookup(saved, base, first)?.price.rates.input, 8);
  }));

Deno.test("compare returns an independent result for each requested target", () =>
  isolated(async (dir) => {
    await sync(dir, false, () => Promise.resolve([base]));
    const ctx = {
      repoDir: dir,
      globalArgs: { directory: dir },
      writeResource: (_s: string, _n: string, v: unknown) => Promise.resolve(v),
    };
    const output = await behavior.methods.compare.execute({
      ...request,
      targets: [base, { ...base, model: "absent" }],
    }, ctx);
    const report = output.dataHandles[0] as {
      estimates: Array<{ estimatedCostUsd: number | null }>;
    };
    assertEquals(report.estimates.map((v) => v.estimatedCostUsd), [1.4, null]);
  }));

// Trimmed from the public genai-prices v2 response on 2026-12-21.
const sample = [
  {
    id: "anthropic",
    models: [{
      id: "claude-opus-4-0",
      match: { or: [{ starts_with: "claude-opus-4-0" }, { equals: "claude-opus-4-20250514" }] },
      prices: { input_mtok: 15, output_mtok: 75 },
    }],
  },
  {
    id: "openai",
    models: [{
      id: "gpt-4o",
      match: { or: [{ equals: "gpt-4o" }, { equals: "gpt-4o-2024-08-06" }] },
      prices: { input_mtok: 2.5, output_mtok: 10 },
    }, {
      id: "gpt-6.3-astra",
      match: { regex: String.raw`^gpt-6\.3-astra-\d{8}$` },
      prices: { input_mtok: 8, output_mtok: 40 },
    }],
  },
  {
    id: "google",
    models: [{
      id: "gemini-3.8-flash",
      match: {
        or: [{
          and: [{ starts_with: "gemini-3.8-flash" }, { regex: "^(?!.*-[tT][tT][sS](?:$|-))" }],
        }, { equals: "gemini-flash-latest" }],
      },
      prices: { input_mtok: 0.75, output_mtok: 3.75 },
    }],
  },
];
const listings = parseGenAI(sample, "2026-12-21");
Deno.test("feed aliases, date patterns and exclusions resolve without gateway duplicates", () => {
  const pricing = { prompt: "0.000005", completion: "0.000020" };
  const fill = parseOpenRouter({
    data: [{ id: "openai/gpt-4o-2024-08-06", pricing }, {
      id: "google/lyria-4",
      pricing: { prompt: "0", completion: "0", request: "0.1" },
    }, { id: "google/gemma-4-31b-it", pricing }],
  });
  const c = merge(null, combine(listings, fill), first);
  assertEquals(Object.keys(c.entries).length, listings.length + 1);
  for (
    const [provider, model, expected] of [
      ["anthropic", "claude-opus-4-20250514", "claude-opus-4-0"],
      ["openai", "gpt-4o-2024-08-06", "gpt-4o"],
      ["openai", "gpt-6.3-astra-20260101", "gpt-6.3-astra"],
      ["google", "gemini-flash-latest", "gemini-3.8-flash"],
      ["google", "gemini-3.8-flash-preview", "gemini-3.8-flash"],
      ["openrouter", "google/gemma-4-31b-it", "google/gemma-4-31b-it"],
    ]
  ) {
    assertEquals(lookup(c, { provider, model })?.model, expected);
  }
  for (const model of ["gemini-3.8-flash-tts", "lyria-4", "gemma-4-31b-it"]) {
    assertEquals(lookup(c, { provider: "google", model }), null);
  }
});

Deno.test("mass delisting requires the exact reviewed names, preserves history", () => {
  const a = [base, { ...base, model: "other" }, { ...base, model: "third" }];
  const c = merge(null, a, first);
  assertThrows(() => merge(c, a.slice(1), next));
  assertThrows(() => merge(c, a.slice(1), next, ["openai/other"]));
  const confirmed = merge(c, a.slice(1), next, [key(base)]);
  assertEquals(status(confirmed).unlisted, 1);
  assertEquals(lookup(confirmed, base, first)?.price.rates.input, 8);
});
Deno.test("optional feed failure keeps fallback prices and refreshes the primary", async () => {
  const mock = (input: RequestInfo | URL) =>
    Promise.resolve(
      String(input).includes("openrouter")
        ? new Response("", { status: 503 })
        : Response.json(sample),
    );
  const data = await fetchListings(first, undefined, mock);
  assert(data.fallbackError?.includes("OpenRouter"));
  const old = merge(null, [{ ...base, source: "OpenRouter" }], first);
  const c = merge(old, data.rows, next, [], data.fallbackError);
  assertEquals(c.entries[key(base)].confirmedAt, first);
  assertEquals(c.entries[key(base)].listed, true);
  assertEquals(c.entries[key(listings[0])].confirmedAt, next);
  await assertRejects(
    () => fetchListings(next, undefined, () => Promise.resolve(new Response("", { status: 502 }))),
    Error,
    "genai-prices",
  );
});
Deno.test("download propagates cancellation and refuses oversized bodies", async () => {
  const signal = AbortSignal.abort();
  await assertRejects(() =>
    download("https://example.com", signal, (_input, init) => {
      assert(init?.signal?.aborted);
      init.signal.throwIfAborted();
      return Promise.resolve(Response.json([]));
    })
  );
  await assertRejects(
    () =>
      download(
        "https://example.com",
        undefined,
        () => Promise.resolve(new Response(new Uint8Array(16 * 1024 * 1024 + 1))),
      ),
    Error,
    "Oversized",
  );
});
Deno.test("relative paths use the repository, Swamp data can restore a missing local snapshot", () =>
  isolated(async (repoDir) => {
    const records = new Map<string, Record<string, unknown>>();
    const ctx = {
      repoDir,
      globalArgs: { directory: "prices" },
      writeResource: (_s: string, n: string, value: unknown) => {
        records.set(n, value as Record<string, unknown>);
        return Promise.resolve(n);
      },
      readResource: (n: string) => Promise.resolve(records.get(n) ?? null),
    };
    const t = { provider: "google", model: "gemini-example" };
    const c = merge(null, [{ ...base, ...t }], new Date().toISOString());
    records.set("price-catalogue", {
      lastSync: c.lastSync,
      revision: c.revision,
      catalogueJson: JSON.stringify(c),
    });
    const methods = behavior.methods;
    await methods.sync.execute({}, ctx);
    assertEquals((await load(repoDir + "/prices"))?.revision, c.revision);
    assertEquals((await methods.sync.execute({}, ctx)).dataHandles, []);
    await methods.status.execute({}, ctx);
    assertEquals(records.get("status")?.models, 1);
    await methods.lookup.execute(t, ctx);
    assert(records.get("lookup")?.match);
    await methods.history.execute({ ...t, model: t.model + "-high" }, ctx);
    assert(records.get("history")?.entry);
    await methods.estimate.execute({ ...t, ...request }, ctx);
    assertEquals(records.get("estimate")?.estimatedCostUsd, 1.4);
    await assertRejects(
      () => methods.accept.execute({ ...t, id: crypto.randomUUID() }, ctx),
      Error,
      "No matching",
    );
  }));

Deno.test("a large family substitution is held and exact historical rates survive relisting", () => {
  const prefix: Listing = { ...base, match: { op: "starts_with", value: base.model } };
  const prior = { ...changed(19), model: "test-one-old" };
  const others = [prefix, { ...base, model: "two" }, { ...base, model: "three" }];
  const snapshot = merge(null, [...others, prior], first);
  const current = merge(snapshot, others, next);
  assertEquals(lookup(current, prior, first)?.model, prior.model);
  assertEquals(lookup(current, prior, first)?.price.rates.input, 19);
  assertEquals(lookup(current, prior, next)?.price.rates.input, 19);
  assertEquals(lookup(current, prior, next)?.pending, true);
  assertEquals(lookup(current, prior, next), lookup(current, prior));
  const third = "2026-12-03T00:00:00.000Z";
  const relisted = merge(current, [prior, ...others], third);
  assertEquals(lookup(relisted, prior, next)?.price.rates.input, 19);
  assertEquals(lookup(relisted, prior, third)?.price.rates.input, 19);
  assertEquals(lookup(relisted, prior, first)?.listed, true);
  assertEquals(lookup(relisted, prior, third)?.pending, false);
});

Deno.test("a primary family never hides a held exact gateway rate or rewrites earlier warnings", () => {
  const old: Listing = { ...base, model: "test-one-special", source: "OpenRouter" };
  const snapshot = merge(null, [old], first);
  const primary: Listing = { ...old, source: "genai-prices", rates: { input: 16, output: 40 } };
  const family: Listing = { ...changed(4), match: { op: "starts_with", value: "test-one" } };
  const c = merge(snapshot, [family, primary], next, [], "unavailable");
  assertEquals(lookup(c, old)?.price.rates.input, 8);
  assertEquals(lookup(c, old, next)?.pending, true);
  assertEquals(lookup(c, old, first)?.pending, false);
  const before = estimate(snapshot, old, request, first),
    then = estimate(c, old, request, first),
    held = estimate(c, old, request, next);
  assert("warnings" in then && "warnings" in before && "warnings" in held);
  assertEquals(then.warnings, before.warnings);
  assert(held.warnings.some((w) => w.includes("refresh failed")));
});

Deno.test("withdrawal during a gateway outage closes a primary hold without rewriting past estimates", () => {
  const old: Listing = { ...base, source: "OpenRouter" };
  const other = { ...base, model: "other" };
  const listed = merge(null, [old, other], first);
  const pending = merge(listed, [changed(18), other], next, [], "unavailable");
  const third = "2026-12-03T00:00:00.000Z";
  const withdrawn = merge(pending, [other], third, [], "unavailable");
  assertEquals(status(withdrawn).pending, []);
  assertEquals(lookup(withdrawn, old)?.listed, true);
  const recovered = merge(withdrawn, [old, other], "2026-12-04T00:00:00.000Z");
  assertEquals(estimate(recovered, old, request, next), estimate(pending, old, request, next));
  assertEquals(lookup(recovered, old, third)?.pending, false);
  assertEquals(lookup(recovered, other, next)?.confirmedAt, next);
});

Deno.test("an outage cannot reset an OpenRouter proposal over a primary price", () =>
  isolated(async (dir) => {
    const gateway: Listing = { ...changed(19), source: "OpenRouter" };
    const other = { ...base, model: "other" };
    const at = (offset: number) => new Date(Date.now() - offset).toISOString();
    const primary = merge(null, [base, other], at(6000));
    const proposed = merge(primary, [gateway, other], at(5000));
    const pending = proposed.entries[key(base)].pending!;
    const outage = merge(proposed, [other], at(4000), [], "offline");
    assert(outage.entries[key(base)].listed);
    assertEquals(outage.entries[key(base)].pending, pending);
    await Deno.writeTextFile(dir + "/catalogue.json", JSON.stringify(outage));
    await assertRejects(() => accept(dir, base, pending.id), Error, "not refreshed");
    const restored = merge(outage, [gateway, other], at(2000));
    assertEquals(restored.entries[key(base)].pending?.id, pending.id);
    await Deno.writeTextFile(dir + "/catalogue.json", JSON.stringify(restored));
    await accept(dir, base, pending.id);
    const saved = (await load(dir))!;
    assertEquals(saved.entries[key(base)].versions.at(-1)?.observedAt, pending.firstSeenAt);
    assertEquals(lookup(saved, base, outage.lastSync)?.price.rates.input, 19);
    assert(saved.entries[key(base)].listed);
  }));

Deno.test("recovered feeds cannot silently substitute a primary family for an existing exact gateway price", () => {
  const router: Listing = { ...base, source: "OpenRouter", model: "test-one-20261201" };
  const family: Listing = { ...changed(28), match: { op: "starts_with", value: "test-one-" } };
  const other = { ...base, model: "other" };
  const c = merge(null, [router, other], first);
  const outage = merge(c, [family, other], next, [], "offline");
  const recovered = merge(outage, combine([family, other], [router]), "2026-12-03T00:00:00.000Z");
  assertEquals(lookup(recovered, router)?.price.source, "OpenRouter");
  assertEquals(lookup(recovered, router)?.pending, true);
  assertEquals(recovered.entries[key(router)].pending?.rates.input, 28);
  assertEquals(recovered.entries[key(router)].listed, true);
});

Deno.test("a confirmed primary family keeps its first observation across a gateway outage", () =>
  isolated(async (dir) => {
    const gateway: Listing = { ...base, model: "test-one-specific", source: "OpenRouter" };
    const primary: Listing = { ...changed(24), match: { op: "starts_with", value: "test-one-" } };
    const at = (delay: number) => new Date(Date.now() - delay).toISOString();
    const first = merge(null, [gateway], at(8000));
    const proposed = merge(first, combine([primary], [gateway]), at(6500));
    const held = proposed.entries[key(gateway)].pending!;
    const offline = merge(proposed, [primary], at(5100), [], "offline");
    const again = merge(offline, [primary], at(3800), [], "offline");
    const restored = merge(again, combine([primary], [gateway]), at(2000));
    for (const c of [offline, again, restored]) {
      assertEquals(c.entries[key(gateway)].pending?.id, held.id);
      assertEquals(c.entries[key(gateway)].pending?.firstSeenAt, proposed.lastSync);
      assertEquals(c.entries[key(gateway)].pending?.lastSeenAt, c.lastSync);
      assertEquals(lookup(c, gateway)?.price.rates.input, 8);
    }
    await Deno.writeTextFile(dir + "/catalogue.json", JSON.stringify(restored));
    await accept(dir, gateway, held.id);
    const saved = (await load(dir))!;
    assertEquals(lookup(saved, gateway, first.lastSync)?.price.rates.input, 8);
    for (const c of [proposed, offline, again, restored]) {
      assertEquals(lookup(saved, gateway, c.lastSync)?.price.rates.input, 24);
    }
  }));

Deno.test("a new exact ID inherits family approval before any price jump or source change", () =>
  isolated(async (dir) => {
    const family: Listing = { ...base, match: { op: "starts_with", value: "test-one-" } };
    const model = "test-one-20261220";
    const fresh = { ...changed(28), model };
    const date = new Date(Date.now() - 5000).toISOString();
    const old = merge(null, [family], new Date(Date.now() - 10000).toISOString());
    for (const row of [fresh, { ...base, model, source: "OpenRouter" as const }]) {
      const c = merge(old, [row, { ...base, model: "other" }], date, [key(base)]);
      assertEquals(lookup(c, row)?.price.rates.input, 8);
      assertEquals(lookup(c, row)?.pending, true);
      assertEquals(lookup(c, row, old.lastSync)?.model, family.model);
      assertEquals(c.entries[key(row)].versions[0].match, undefined);
    }
    const held = merge(old, [family, fresh], date);
    await Deno.writeTextFile(dir + "/catalogue.json", JSON.stringify(held));
    await accept(dir, fresh, held.entries[key(fresh)].pending!.id);
    const saved = (await load(dir))!;
    assertEquals(lookup(saved, fresh, date)?.price.rates.input, 28);
    assertEquals(lookup(saved, fresh, old.lastSync)?.price.rates.input, 8);
  }));

Deno.test("gateway recovery compares against the last known rate of a delisted family", () => {
  const others = ["one", "two", "three"].map((model) => ({ ...base, model }));
  const family = { ...base, match: { op: "starts_with" as const, value: "test-one-" } };
  const row = { ...changed(28), model: "test-one-special", source: "OpenRouter" as const };
  const first = merge(null, [family, ...others], "2026-01-01T00:00:00Z");
  const outage = merge(first, others, "2026-01-02T00:00:00Z", [], "offline");
  const back = merge(outage, [row, ...others], "2026-01-03T00:00:00Z");
  assertEquals(lookup(back, row)?.price.rates.input, 8);
  assertEquals(back.entries[key(row)].pending?.source, "OpenRouter");
  assertEquals(lookup(back, row, outage.lastSync)?.price.rates.input, 8);
});

Deno.test("a returning exact listing must clear the price used during the gap", () => {
  const others = ["one", "two", "three"].map((model) => ({ ...base, model }));
  const family = { ...base, match: { op: "starts_with" as const, value: "test-one-" } };
  const row = { ...changed(20), model: "test-one-special", source: "OpenRouter" as const };
  const first = merge(null, [row, ...others], "2026-01-01T00:00:00Z");
  const gone = merge(first, others, "2026-01-02T00:00:00Z");
  const primary = merge(gone, [family, ...others], "2026-01-03T00:00:00Z");
  const outage = merge(primary, others, "2026-01-04T00:00:00Z", [], "offline");
  const back = merge(
    outage,
    [{ ...changed(28), model: row.model, source: row.source }, ...others],
    "2026-01-05T00:00:00Z",
  );
  assertEquals(lookup(back, row, first.lastSync)?.price.rates.input, 20);
  assertEquals(lookup(back, row, outage.lastSync)?.price.rates.input, 8);
  assertEquals(lookup(back, row)?.price.rates.input, 8);
  assertEquals(back.entries[key(row)].pending?.rates.input, 28);
});

Deno.test("historical resolution follows delisting time before provider or exact precedence", () => {
  const others = ["one", "two", "three"].map((model) => ({ ...base, model }));
  const family = { ...base, match: { op: "starts_with" as const, value: "test-one-" } };
  const model = "test-one-special";
  const date = (n: number) => "2026-01-0" + n + "T00:00:00Z";
  for (const source of ["genai-prices", "OpenRouter"] as const) {
    const exact = { ...changed(20), model, source };
    const first = merge(null, [exact, ...others], date(1));
    const gone = merge(first, others, date(2));
    const primary = merge(gone, [family, ...others], date(3));
    const offline = merge(primary, others, date(4), [], "offline");
    const back = merge(offline, [{ ...changed(28), model, source }, ...others], date(5));
    for (const d of [3, 4, 5]) assertEquals(lookup(back, exact, date(d))?.price.rates.input, 8);
    assertEquals(back.entries[key(exact)].pending?.rates.input, 28);
    const held = merge(first, [family, ...others], date(2));
    const withdrawn = merge(held, [exact, ...others], date(3));
    const lost = merge(withdrawn, others, date(4));
    assertEquals(lookup(lost, exact)?.price.rates.input, 20);
    const restored = merge(lost, [exact, ...others], date(5));
    assertEquals(lookup(restored, exact)?.price.rates.input, 20);
    assertEquals(restored.entries[key(exact)].pending, undefined);
  }
  for (const start of [2, 20]) {
    const exact = { ...changed(start), model };
    const first = merge(null, [exact, ...others], date(1));
    const primary = merge(merge(first, others, date(2)), [family, ...others], date(3));
    const near = merge(primary, [family, { ...changed(7), model }, ...others], date(4));
    assertEquals(lookup(near, exact)?.price.rates.input, 7);
    assertEquals(lookup(near, exact, date(3))?.price.rates.input, 8);
    assertEquals(near.entries[key(exact)].pending, undefined);
  }
});
