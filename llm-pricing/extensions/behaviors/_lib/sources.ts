import { z } from "npm:zod@4.3.6";
import { canonical, feedRule, key, matchScore, Quote, type Rates, Target } from "./pricing.ts";
export type Listing = Target & Quote;
type RecordValue = Record<string, unknown>;
const object = (v: unknown): v is RecordValue =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const fields = {
  input: "input_mtok",
  output: "output_mtok",
  cacheRead: "cache_read_mtok",
  cacheWrite: "cache_write_mtok",
  cacheWrite1h: "cache_write_1h_mtok",
  reasoning: "reasoning_mtok",
};
const providers = ["openai", "google", "anthropic"];
function priceSet(raw: unknown, day: string) {
  if (object(raw)) return { set: raw, effectiveDate: undefined };
  if (!Array.isArray(raw)) return;
  let best: { set: RecordValue; effectiveDate?: string } | undefined;
  for (const item of raw) {
    if (!object(item) || !object(item.prices)) continue;
    const constraint = item.constraint;
    if (
      constraint != null &&
      (!object(constraint) || Object.keys(constraint).some((k) => k !== "start_date"))
    ) continue;
    const start = object(constraint) ? constraint.start_date : undefined;
    if (
      start != null &&
      (typeof start !== "string" || !z.string().date().safeParse(start).success || start > day)
    ) continue;
    const effectiveDate = typeof start === "string" ? start : undefined;
    if (!best || (effectiveDate ?? "") > (best.effectiveDate ?? "")) {
      best = { set: item.prices, effectiveDate };
    }
  }
  return best;
}
function parseRates(set: RecordValue) {
  const rates: RecordValue = {};
  const tiers = new Map<number, RecordValue>();
  for (const [field, raw] of Object.entries(fields)) {
    const value = set[raw];
    if (value == null) continue;
    if (!object(value)) {
      rates[field] = value;
      continue;
    }
    rates[field] = value.base;
    if (!Array.isArray(value.tiers)) return;
    for (const tier of value.tiers) {
      if (!object(tier) || typeof tier.start !== "number") return;
      tiers.set(tier.start, { ...tiers.get(tier.start), [field]: tier.price });
    }
  }
  let current = rates;
  return {
    rates,
    tiers: [...tiers].sort(([a], [b]) => a - b).map(([above, changed]) => {
      current = { ...current, ...changed };
      return { above, rates: current };
    }),
  };
}

export function parseGenAI(raw: unknown, day: string): Listing[] {
  if (!Array.isArray(raw)) throw Error("Invalid genai-prices response");
  const result: Listing[] = [];
  for (const group of raw) {
    if (
      !object(group) || typeof group.id !== "string" || !providers.includes(group.id) ||
      !Array.isArray(group.models)
    ) continue;
    for (const model of group.models) {
      if (!object(model)) continue;
      const t = Target.safeParse({ provider: group.id, model: model.id });
      const chosen = priceSet(model.prices, day);
      if (!t.success || !chosen) continue;
      const q = Quote.safeParse({
        source: "genai-prices",
        match: feedRule(model.match),
        effectiveDate: chosen.effectiveDate,
        ...parseRates(chosen.set),
      });
      if (q.success) result.push({ ...canonical(t.data), ...q.data });
    }
  }
  if (providers.some((p) => !result.some((r) => r.provider === p))) {
    throw Error("Incomplete genai-prices catalogue");
  }
  return result;
}
function perMillion(value: unknown) {
  if (typeof value !== "string" || !/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) return;
  return Number((Number(value) * 1e6).toPrecision(14));
}
export function parseOpenRouter(raw: unknown): Listing[] {
  if (!object(raw) || !Array.isArray(raw.data)) throw Error("Invalid OpenRouter response");
  const result: Listing[] = [];
  for (const row of raw.data) {
    if (
      !object(row) || typeof row.id !== "string" || row.id.includes(":") || !object(row.pricing)
    ) continue;
    const [provider, ...rest] = row.id.split("/");
    if (!providers.includes(provider)) continue;
    const t = Target.safeParse({ provider, model: rest.join("/") });
    const p = row.pricing;
    const rates: Partial<Rates> = {
      input: perMillion(p.prompt),
      output: perMillion(p.completion),
      cacheRead: perMillion(p.input_cache_read),
      cacheWrite: perMillion(p.input_cache_write),
      reasoning: perMillion(p.internal_reasoning),
    };
    if (
      (!rates.input && !rates.output) || (perMillion(p.request) ?? 0) > 0 || Number(p.request) > 0
    ) continue;
    const q = Quote.safeParse({ source: "OpenRouter", rates });
    if (t.success && q.success) {
      const target = provider === "google" && t.data.model.startsWith("gemma-")
        ? { provider: "openrouter", model: row.id }
        : canonical(t.data);
      result.push({ ...target, ...q.data });
    }
  }
  if (!result.length) throw Error("No supported OpenRouter prices");
  return result;
}
export function combine(primary: Listing[], fallback: Listing[]) {
  const prices = new Map<string, Listing>();
  for (const item of [...primary, ...fallback]) {
    if (item.source === "OpenRouter" && primary.some((p) => matchScore(item, p, p.match) > 0)) {
      continue;
    }
    if (!prices.has(key(item))) prices.set(key(item), item);
  }
  return [...prices.values()].sort((a, b) => key(a).localeCompare(key(b)));
}

const endpoints = [
  "https://raw.githubusercontent.com/pydantic/genai-prices/main/prices/new_data/v2/data_slim.json",
  "https://openrouter.ai/api/v1/models",
];
export async function download(url: string, signal?: AbortSignal, request: typeof fetch = fetch) {
  const res = await request(url, {
    redirect: "error",
    signal: AbortSignal.any([AbortSignal.timeout(30000), ...(signal ? [signal] : [])]),
  });
  if (!res.ok || !res.body) throw Error("Pricing source returned HTTP " + res.status);
  const decoder = new TextDecoder();
  let bytes = 0, text = "";
  for await (const chunk of res.body) {
    bytes += chunk.length;
    if (bytes > 16 * 1024 * 1024) throw Error("Oversized price feed");
    text += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(text + decoder.decode()) as unknown;
}
export type Feed = { rows: Listing[]; fallbackError?: string };
export async function fetchListings(
  now: string,
  signal?: AbortSignal,
  request: typeof fetch = fetch,
): Promise<Feed> {
  const [primary, router] = await Promise.allSettled([
    download(endpoints[0], signal, request).then((v) => parseGenAI(v, now.slice(0, 10))),
    download(endpoints[1], signal, request).then(parseOpenRouter),
  ]);
  signal?.throwIfAborted();
  if (primary.status === "rejected") {
    throw Error("genai-prices refresh failed: " + String(primary.reason));
  }
  if (router.status === "rejected") {
    return {
      rows: combine(primary.value, []),
      fallbackError: "OpenRouter refresh failed: " + String(router.reason).slice(0, 200),
    };
  }
  return { rows: combine(primary.value, router.value) };
}
