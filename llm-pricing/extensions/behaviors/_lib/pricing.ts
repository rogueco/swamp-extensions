// Public catalogue v1 reader and calculator. No network or Swamp runtime required.
import { z } from "npm:zod@4.3.6";

const Count = z.number().int().nonnegative();
const Rate = z.number().nonnegative().lt(1_000_000);
const Time = z.string().datetime();
export const Target = z.object({
  provider: z.string().trim().regex(/^[\w.-]{1,80}$/),
  model: z.string().trim().regex(/^[\w./:@-]{1,200}$/),
});
export type Target = z.infer<typeof Target>;
export const Usage = z.object({
  inputTokens: Count,
  outputTokens: Count,
  cacheReadTokens: Count.nullish(),
  cacheWriteTokens: Count.nullish(),
  cacheWrite1hTokens: Count.optional(),
  additionalReasoningTokens: Count.optional(),
  contextTokens: Count.optional(),
});
export type Usage = z.infer<typeof Usage>;
export const Rates = z.object({
  input: Rate,
  output: Rate,
  cacheRead: Rate.optional(),
  cacheWrite: Rate.optional(),
  cacheWrite1h: Rate.optional(),
  reasoning: Rate.optional(),
});
export type Rates = z.infer<typeof Rates>;
export const staleAfterMs = 26 * 3600000;

// The feeds are untrusted input. Accept only the bounded model/date grammar and
// the explicit TTS exclusion used by genai-prices. Never execute arbitrary regexes.
function regexMatch(pattern: string, id: string) {
  if (pattern === "^(?!.*-[tT][tT][sS](?:$|-))") return !/-tts(?:$|-)/i.test(id);
  if (!/^\^(?:[\w-]|\\\.|\[-@\]|\\d(?:\{[1-8]\})?){1,120}\$?$/.test(pattern)) return false;
  return new RegExp(pattern, "i").test(id);
}
export type Rule = { op: "or" | "and"; rules: Rule[] } | {
  op: "equals" | "starts_with" | "contains" | "ends_with" | "regex";
  value: string;
};
const RuleSchema: z.ZodType<Rule> = z.lazy(() =>
  z.union([
    z.object({ op: z.enum(["or", "and"]), rules: z.array(RuleSchema).min(1).max(100) }),
    z.object({
      op: z.enum(["equals", "starts_with", "contains", "ends_with", "regex"]),
      value: z.string().min(1).max(250),
    }),
  ])
);
export function feedRule(raw: unknown, depth = 0): Rule | undefined {
  if (depth > 6 || !raw || typeof raw !== "object" || Object.keys(raw).length !== 1) return;
  const [op, x] = Object.entries(raw)[0];
  if ((op === "and" || op === "or") && Array.isArray(x)) {
    const rules = x.map((v) => feedRule(v, depth + 1));
    if (!rules.length || rules.length > 100 || !rules.every((v) => v != null)) return;
    return { op, rules };
  }
  const item = RuleSchema.safeParse({ op, value: x });
  if (item.success) return item.data;
}
function score(rule: Rule, id: string): number {
  if ("rules" in rule) {
    const scores = rule.rules.map((r) => score(r, id));
    if (rule.op === "and" && scores.includes(0)) return 0;
    return Math.max(...scores);
  }
  const val = rule.value.toLowerCase();
  switch (rule.op) {
    case "equals":
      return id === val ? 5000 : 0;
    case "regex":
      return regexMatch(rule.value, id) ? 3000 + val.length : 0;
    case "starts_with":
      return id.startsWith(val) ? 2000 + val.length : 0;
    case "ends_with":
      return id.endsWith(val) ? 1500 + val.length : 0;
    case "contains":
      return id.includes(val) ? 1000 + val.length : 0;
  }
}
export function matchScore(t: Target, candidate: Target, rule?: Rule) {
  if (candidate.provider !== t.provider) return 0;
  if (t.model === candidate.model) return 10000;
  return rule ? score(rule, t.model) : 0;
}
export const Quote = z.object({
  match: RuleSchema.optional(),
  source: z.enum(["genai-prices", "OpenRouter"]),
  effectiveDate: z.string().date().optional(),
  rates: Rates,
  tiers: z.array(z.object({ above: Count, rates: Rates })).default([]),
});
export type Quote = z.infer<typeof Quote>;
const Revision = Quote.extend({ observedAt: Time, acceptedAt: Time.optional() });
const Interval = z.object({ from: Time, until: Time });
function during(periods: z.infer<typeof Interval>[] | undefined, at: number) {
  return periods?.some((p) => Date.parse(p.from) <= at && at < Date.parse(p.until)) ?? false;
}
const Entry = Target.extend({
  confirmations: z.array(Time).optional(),
  pastHolds: z.array(Interval).optional(),
  confirmedAt: Time,
  listed: z.boolean(),
  listingChanges: z.array(z.object({ at: Time, listed: z.boolean() })).optional(),
  versions: z.array(Revision).min(1),
  pending: Quote.extend({
    id: z.string().uuid(),
    lastSeenAt: Time.optional(),
    firstSeenAt: Time.optional(),
  }).optional(),
});
export type Entry = z.infer<typeof Entry>;
export const Catalogue = z.object({
  schemaVersion: z.literal(1),
  unit: z.literal("USD per million tokens"),
  firstSync: Time,
  lastSync: Time,
  revision: z.string().uuid(),
  fallbackError: z.string().optional(),
  fallbackSince: Time.optional(),
  pastOutages: z.array(Interval).optional(),
  modifiedAt: Time.optional(),
  entries: z.record(z.string(), Entry),
});
export type Catalogue = z.infer<typeof Catalogue>;

export function canonical(t: Target): Target {
  let provider = t.provider.toLowerCase();
  if (provider === "claude") provider = "anthropic";
  if (provider === "codex") provider = "openai";
  if (provider === "gemini") provider = "google";
  let model = t.model.toLowerCase();
  if (model.startsWith(provider + "/")) model = model.slice(provider.length + 1);
  if (provider === "anthropic" && model.startsWith("claude-")) model = model.replaceAll(".", "-");
  if (provider === "google") model = model.replace(/^models\//, "");
  return { provider, model };
}
export function key(t: Target) {
  const { provider, model } = canonical(t);
  return provider + "/" + model;
}

function version(c: Catalogue, entry: Entry, time: number, allowBaseline: boolean) {
  const first = entry.versions[0];
  if (allowBaseline && time < Date.parse(c.firstSync) && first.observedAt === c.firstSync) {
    return first;
  }
  return entry.versions.findLast((v) => Date.parse(v.observedAt) <= time);
}
function listedAt(c: Catalogue, entry: Entry, time: number) {
  if (time >= Date.parse(c.lastSync)) return entry.listed;
  // Pre-history catalogues can only establish absence at the latest snapshot.
  return entry.listingChanges?.findLast((change) => Date.parse(change.at) <= time)?.listed ?? true;
}

export function resolveEntry(c: Catalogue, target: Target, time = Infinity, allowBaseline = false) {
  const t = canonical(target);
  const exact = c.entries[key(t)];
  const known = exact && version(c, exact, time, allowBaseline);
  if (known && listedAt(c, exact, time)) {
    return exact;
  }
  let best = 0, latest = -Infinity, found: Entry | undefined;
  for (const candidate of Object.values(c.entries)) {
    if (candidate.provider !== t.provider) continue;
    const v = version(c, candidate, time, allowBaseline);
    if (!v) continue;
    const n = matchScore(t, candidate, v.match);
    if (!n) continue;
    // Among withdrawn prices, use the most recently applicable listing.
    // If several disappeared together, use the same precedence as when active.
    const until = listedAt(c, candidate, time) ? Infinity : Date.parse(
      candidate.listingChanges?.findLast((x) => !x.listed && Date.parse(x.at) <= time)?.at ??
        c.lastSync,
    );
    if (until < latest) continue;
    if (until > latest) {
      best = 0;
      latest = until;
    }
    const weight = n + (candidate === exact ? 50000 : 0) +
      (v.source === "genai-prices" ? 11000 : 0);
    if (weight === best) found = undefined;
    if (weight > best) {
      best = weight;
      found = candidate;
    }
  }
  if (best > 0) return found;
  if (t.provider === "google" && /^gemini-.+-(high|medium|low)$/.test(t.model)) {
    return resolveEntry(
      c,
      { ...t, model: t.model.replace(/-(high|medium|low)$/, "") },
      time,
      allowBaseline,
    );
  }
  return undefined;
}

export function lookup(c: Catalogue, target: Target, asOf?: string, allowBaseline = false) {
  const time = asOf == null ? Infinity : Date.parse(asOf);
  const entry = resolveEntry(c, target, time, allowBaseline);
  if (!entry) return null;
  const price = version(c, entry, time, allowBaseline);
  const baseline = time < Date.parse(c.firstSync);
  if (!price || (asOf && price.effectiveDate && asOf.slice(0, 10) < price.effectiveDate)) {
    return null;
  }
  if (
    price.source === "OpenRouter" && (!price.rates.input && !price.rates.output ||
      (entry.provider === "google" && entry.model.startsWith("gemma-")))
  ) return null;
  return {
    model: entry.model,
    provider: entry.provider,
    price,
    baseline,
    listed: listedAt(c, entry, time),
    pending: during(entry.pastHolds, time) ||
      (!!entry.pending && time >= Date.parse(entry.pending.firstSeenAt ?? c.lastSync)),
    confirmedAt: Date.parse(entry.confirmedAt) <= time
      ? entry.confirmedAt
      : entry.confirmations?.findLast((t) =>
        Date.parse(t) <= time && Date.parse(t) >= Date.parse(price.observedAt)
      ) ?? price.observedAt,
  };
}

export function estimate(
  c: Catalogue,
  target: Target,
  usage: Usage,
  asOf?: string,
  allowBaseline = false,
) {
  const match = lookup(c, target, asOf, allowBaseline);
  const missing = (reason: string) => ({
    ...canonical(target),
    coverage: "unavailable" as const,
    estimatedCostUsd: null,
    reason,
  });
  if (!match) return missing("No matching price at the requested time");
  const { price, baseline, listed, pending, confirmedAt, provider, model } = match;
  const warnings: string[] = [];
  if (baseline) warnings.push("First available snapshot applied retrospectively");
  if (!listed) warnings.push("Last known rate for unlisted model");
  if (pending) warnings.push("Previous rate retained during review");
  const tier = price.tiers.findLast((t) =>
    usage.contextTokens != null && usage.contextTokens > t.above
  );
  if (price.tiers.length && usage.contextTokens == null) {
    warnings.push("Base rate used without request context length");
  }
  const rates = tier?.rates ?? price.rates;
  if (usage.cacheReadTokens == null && rates.cacheRead != null) {
    warnings.push("Cache reads unreported");
  }
  if (usage.cacheWriteTokens == null && rates.cacheWrite != null) {
    warnings.push("Cache writes unreported");
  }
  if (
    (usage.cacheWriteTokens ?? 0) > 0 && usage.cacheWrite1hTokens == null &&
    rates.cacheWrite1h != null
  ) warnings.push("Unsplit writes priced at the short rate");
  if ((usage.additionalReasoningTokens ?? 0) > 0 && rates.reasoning == null) {
    warnings.push("Additional reasoning estimated at the output rate");
  }
  if (price.source === "OpenRouter") warnings.push("OpenRouter gateway rate");
  if (
    price.source === "OpenRouter" && (during(c.pastOutages, asOf ? Date.parse(asOf) : Infinity) ||
      (c.fallbackError &&
        (asOf === undefined || Date.parse(asOf) >= Date.parse(c.fallbackSince ?? c.lastSync))))
  ) {
    warnings.push("Last known gateway rates, refresh failed");
  }
  const quantities: Rates = {
    input: usage.inputTokens,
    output: usage.outputTokens,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
    cacheWrite1h: usage.cacheWrite1hTokens ?? 0,
    reasoning: usage.additionalReasoningTokens ?? 0,
  };
  const breakdown: Rates = { input: 0, output: 0 };
  let total = 0;
  for (const k of Object.keys(quantities) as (keyof Rates)[]) {
    const amount = quantities[k] ?? 0;
    if (amount === 0) continue;
    const rate = rates[k] ?? (k === "reasoning" ? rates.output : undefined);
    if (rate == null) return missing("Missing " + k + " rate");
    breakdown[k] = amount * rate / 1e6;
    total += amount * rate;
  }
  return {
    provider,
    model,
    estimatedCostUsd: total / 1e6,
    breakdown,
    source: price.source,
    priceDate: price.observedAt,
    effectiveDate: price.effectiveDate,
    confirmedAt,
    tierAbove: tier?.above ?? null,
    warnings,
    coverage: warnings.length ? "qualified" as const : "complete" as const,
  };
}
