import { z } from "npm:zod@4.3.6";

export const Verdict = z.enum(["pass", "fail", "unknown"]);
export type Verdict = z.infer<typeof Verdict>;

export const Rule = z.discriminatedUnion("op", [
  z.object({ op: z.literal("eq"), path: z.string(), value: z.unknown() }),
  z.object({ op: z.literal("in"), path: z.string(), values: z.array(z.unknown()) }),
  z.object({ op: z.literal("lte"), path: z.string(), value: z.number() }),
  z.object({ op: z.literal("gte"), path: z.string(), value: z.number() }),
  z.object({ op: z.literal("isTrue"), path: z.string() }),
  z.object({ op: z.literal("isFalse"), path: z.string() }),
]);
export type Rule = z.infer<typeof Rule>;

export const ScorecardCriterion = z.object({
  id: z.string().min(1),
  description: z.string().min(1),
  informational: z.boolean().default(false),
  when: Rule.optional(),
  rule: Rule,
});

export const Scorecard = z.object({
  id: z.string().min(1),
  version: z.number().int().positive(),
  criteria: z.array(ScorecardCriterion).min(1),
});
export type Scorecard = z.infer<typeof Scorecard>;

export const CriterionOutcome = z.object({
  id: z.string(),
  informational: z.boolean(),
  verdict: Verdict,
  observed: z.unknown(),
  skipped: z.boolean().default(false),
});
export type CriterionOutcome = z.infer<typeof CriterionOutcome>;

function readPath(obj: Record<string, unknown>, path: string): unknown {
  let cur: unknown = obj;
  for (const seg of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function evalRule(obj: Record<string, unknown>, rule: Rule): {
  verdict: Verdict;
  observed: unknown;
} {
  const observed = readPath(obj, rule.path);
  if (observed === undefined || observed === null) {
    return { verdict: "unknown", observed };
  }
  switch (rule.op) {
    case "eq":
      return { verdict: observed === rule.value ? "pass" : "fail", observed };
    case "in":
      return { verdict: rule.values.includes(observed) ? "pass" : "fail", observed };
    case "lte":
      return typeof observed === "number"
        ? { verdict: observed <= rule.value ? "pass" : "fail", observed }
        : { verdict: "unknown", observed };
    case "gte":
      return typeof observed === "number"
        ? { verdict: observed >= rule.value ? "pass" : "fail", observed }
        : { verdict: "unknown", observed };
    case "isTrue":
      return typeof observed === "boolean"
        ? { verdict: observed ? "pass" : "fail", observed }
        : { verdict: "unknown", observed };
    case "isFalse":
      return typeof observed === "boolean"
        ? { verdict: !observed ? "pass" : "fail", observed }
        : { verdict: "unknown", observed };
  }
}

/** Missing evidence stays unknown. Informational criteria do not affect the verdict. */
export function evaluateScorecard(
  record: Record<string, unknown>,
  rawCard: unknown,
) {
  const card = Scorecard.parse(rawCard);
  const outcomes: CriterionOutcome[] = [];

  for (const c of card.criteria) {
    if (c.when) {
      const pre = evalRule(record, c.when);
      if (pre.verdict !== "pass") {
        outcomes.push({
          id: c.id,
          informational: c.informational,
          verdict: "pass",
          observed: pre.observed,
          skipped: true,
        });
        continue;
      }
    }
    const res = evalRule(record, c.rule);
    outcomes.push({
      id: c.id,
      informational: c.informational,
      verdict: res.verdict,
      observed: res.observed,
      skipped: false,
    });
  }

  const scored = outcomes.filter((o) => !o.informational && !o.skipped);
  const passed = scored.filter((o) => o.verdict === "pass").length;
  const failed = scored.filter((o) => o.verdict === "fail").length;
  const unknown = scored.filter((o) => o.verdict === "unknown").length;

  const verdict: Verdict = failed > 0 ? "fail" : unknown > 0 ? "unknown" : "pass";

  return {
    scorecardId: card.id,
    scorecardVersion: card.version,
    verdict,
    score: { passed, failed, unknown, of: scored.length },
    criteria: outcomes,
  };
}

/** Merge overlapping intervals to count parallel work once. */
export function unionIntervalsMs(intervals: Array<[number, number]>): number {
  const valid = intervals
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0]);
  if (valid.length === 0) return 0;

  let total = 0;
  let [curStart, curEnd] = valid[0];
  for (let i = 1; i < valid.length; i++) {
    const [s, e] = valid[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  total += curEnd - curStart;
  return total;
}

export function medianWithUnknowns(values: Array<number | null | undefined>) {
  const known = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v))
    .sort((a, b) => a - b);
  const unknown = values.length - known.length;
  if (known.length === 0) {
    return { median: null, min: null, max: null, known: 0, unknown };
  }
  const mid = Math.floor(known.length / 2);
  const median = known.length % 2 === 1 ? known[mid] : (known[mid - 1] + known[mid]) / 2;
  return {
    median,
    min: known[0],
    max: known[known.length - 1],
    known: known.length,
    unknown,
  };
}
