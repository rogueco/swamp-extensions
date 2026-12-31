import { z } from "npm:zod@4.3.6";

export const EffortLevel = z.enum(["low", "medium", "high", "xhigh"]);
export type EffortLevel = z.infer<typeof EffortLevel>;

export const Provider = z.enum(["anthropic", "openai", "google"]);
export type Provider = z.infer<typeof Provider>;

export const Reviewer = z.object({ provider: Provider, model: z.string().min(1) });
export type Reviewer = z.infer<typeof Reviewer>;

/** Everyone who may review each seat, in the order to ask them. */
export const ReviewOrder = z.object({
  ddd: z.array(Reviewer),
  security: z.array(Reviewer),
  engineering: z.array(Reviewer),
  outcome: z.array(Reviewer),
});
export type ReviewOrder = z.infer<typeof ReviewOrder>;

/**
 * The builder's company may be a seat's first choice. It may stand in for
 * someone else only on a change that does not need an outside reviewer.
 */
export function allowedReviewers(
  order: ReviewOrder,
  builder: string,
  outsideReview: boolean,
): ReviewOrder {
  const allowed = (seat: Reviewer[]) =>
    seat.filter((r, turn) => turn === 0 || !outsideReview || r.provider !== builder);
  return {
    ddd: allowed(order.ddd),
    security: allowed(order.security),
    engineering: allowed(order.engineering),
    outcome: allowed(order.outcome),
  };
}

/** Fixed wording only. A tool's own output can contain private text. */
export const Unavailable = Reviewer.extend({
  reason: z.enum([
    "not installed",
    "signed out",
    "out of usage",
    "model not available",
    "timed out",
    "stopped with an error",
    "no usable reply",
    "declined the review",
    "cannot open screenshots",
    "input too long",
  ]),
});
export type Unavailable = z.infer<typeof Unavailable>;

export const describeUnavailable = (list: Unavailable[]) =>
  list.map((u) => `${u.model} (${u.reason})`).join(", ");

/** A stand-in counts only after everyone ahead of it was unavailable. */
export function nextInTurn(
  order: Reviewer[],
  review: { provider: string; unavailable: Unavailable[] },
): boolean {
  const turn = order.findIndex((r) => r.provider === review.provider);
  return turn >= 0 &&
    order.slice(0, turn).every((r) => review.unavailable.some((u) => u.provider === r.provider));
}

export const RoleBinding = z.object({
  provider: Provider,
  model: z.string().min(1),
  effort: EffortLevel,
});
export type RoleBinding = z.infer<typeof RoleBinding>;

export const CouncilSeat = RoleBinding.extend({
  seat: z.string().min(1),
  lens: z.enum([
    "ddd",
    "security",
    "engineering",
    "pen-test",
    "performance",
    "accessibility-ux",
    "custom",
  ]),
});
export type CouncilSeat = z.infer<typeof CouncilSeat>;

export const TargetKind = z.enum(["backend", "frontend", "mobile", "fullstack", "infra"]);
export type TargetKind = z.infer<typeof TargetKind>;

export const SdlcMode = z.enum(["deliver", "audit", "pen-test"]);
export type SdlcMode = z.infer<typeof SdlcMode>;

export const DriverKey = z.enum(["opus", "fable", "sol", "astra", "neon"]);
export type DriverKey = z.infer<typeof DriverKey>;

export const Complexity = z.enum(["xs", "small", "medium", "large"]);
export type Complexity = z.infer<typeof Complexity>;

export const CouncilTier = z.enum(["default", "flagship"]);
export type CouncilTier = z.infer<typeof CouncilTier>;

export const ProviderModelPair = z.object({
  default: z.string().min(1),
  flagship: z.string().min(1),
});
export type ProviderModelPair = z.infer<typeof ProviderModelPair>;

export const ProviderCatalog = z.object({
  anthropic: ProviderModelPair,
  openai: ProviderModelPair,
  google: ProviderModelPair,
});
export type ProviderCatalog = z.infer<typeof ProviderCatalog>;

export const DEFAULT_PROVIDER_CATALOG: ProviderCatalog = {
  anthropic: { default: "claude-opus-5-6", flagship: "claude-fable-5-2" },
  openai: { default: "gpt-6.3-astra", flagship: "gpt-6.3-astra" },
  google: { default: "gemini-4-neon", flagship: "gemini-4-neon" },
};

export const CustomDriver = z.object({
  provider: Provider,
  model: z.string().min(1),
  leadEffort: EffortLevel.default("xhigh"),
});
export type CustomDriver = z.infer<typeof CustomDriver>;

function resolveDriver(
  driver: DriverKey | CustomDriver | undefined,
  catalog: ProviderCatalog,
): {
  key: string;
  provider: Provider;
  leadModel: string;
  fastModel: string;
  leadEffort: EffortLevel;
} {
  if (driver && typeof driver === "object") {
    const parsed = CustomDriver.parse(driver);
    return {
      key: `${parsed.provider}:${parsed.model}`,
      provider: parsed.provider,
      leadModel: parsed.model,
      fastModel: catalog[parsed.provider].default,
      leadEffort: parsed.leadEffort,
    };
  }
  const key = driver ?? "opus";
  switch (key) {
    case "opus":
      return {
        key,
        provider: "anthropic",
        leadModel: catalog.anthropic.default,
        fastModel: catalog.anthropic.default,
        leadEffort: "high",
      };
    case "fable":
      return {
        key,
        provider: "anthropic",
        leadModel: catalog.anthropic.flagship,
        fastModel: catalog.anthropic.default,
        leadEffort: "high",
      };
    case "sol":
      return {
        key,
        provider: "openai",
        leadModel: "gpt-6.2-sol",
        fastModel: "gpt-6.2-sol",
        leadEffort: "high",
      };
    case "astra":
      return {
        key,
        provider: "openai",
        leadModel: catalog.openai.flagship,
        fastModel: catalog.openai.default,
        leadEffort: "high",
      };
    case "neon":
      return {
        key,
        provider: "google",
        leadModel: catalog.google.default,
        fastModel: catalog.google.default,
        leadEffort: "high",
      };
  }
}

function pickOutcomeVerifier(
  driverProvider: Provider,
  availableProviders: Provider[],
  catalog: ProviderCatalog,
): { binding: RoleBinding; crossProvider: boolean; degradationNotice?: string } {
  const others = availableProviders.filter((p) => p !== driverProvider);
  if (others.length === 0) {
    return {
      binding: {
        provider: driverProvider,
        model: catalog[driverProvider].flagship,
        effort: "medium",
      },
      crossProvider: false,
      degradationNotice:
        `Only ${driverProvider} is available; falling back to same-provider outcome verification (no other provider quota available).`,
    };
  }
  const chosen = others.includes("google")
    ? "google"
    : others.includes("anthropic")
    ? "anthropic"
    : others[0];
  return {
    binding: { provider: chosen, model: catalog[chosen].flagship, effort: "medium" },
    crossProvider: true,
  };
}

/** Resolve role bindings and risk requirements from the caller’s preflight inputs. */
export function resolveOrchestration(input: {
  driver?: DriverKey | CustomDriver;
  providers?: Partial<ProviderCatalog>;
  councilTier?: CouncilTier;
  complexity?: Complexity;
  touchesDatabase?: boolean;
  orderingRisk?: boolean;
  sensitive?: boolean;
  useCouncil?: boolean;
  availableProviders?: Provider[];
  mode?: SdlcMode;
  targetKind?: TargetKind;
  defaultMaxRounds?: number;
  sensitiveMaxRounds?: number;
  minCouncilScore?: number;
  maxBudgetUsd?: number;
  reviewModel?: string;
}) {
  const catalog: ProviderCatalog = {
    anthropic: input.providers?.anthropic ?? DEFAULT_PROVIDER_CATALOG.anthropic,
    openai: input.providers?.openai ?? DEFAULT_PROVIDER_CATALOG.openai,
    google: input.providers?.google ?? DEFAULT_PROVIDER_CATALOG.google,
  };
  const councilTier = input.councilTier ?? "default";
  const driver = resolveDriver(input.driver, catalog);
  const complexity = input.complexity ?? "medium";
  const touchesDatabase = input.touchesDatabase ?? false;
  const sensitive = input.sensitive ?? false;
  const mode = input.mode ?? "deliver";
  const targetKind = input.targetKind ?? "backend";
  const availableProviders: Provider[] = input.availableProviders?.length
    ? Array.from(new Set([driver.provider, ...input.availableProviders]))
    : ["anthropic", "openai", "google"];

  const requireTla = touchesDatabase || sensitive || input.orderingRisk === true;
  const isXs = complexity === "xs" && !requireTla && mode === "deliver";
  const isUiTarget = targetKind === "frontend" || targetKind === "mobile" ||
    targetKind === "fullstack";
  const requireDesignNote = true;
  const requireOutcomeVerify = !isXs;
  const useCouncil = input.useCouncil ?? (
    complexity === "medium" || complexity === "large" || sensitive || mode !== "deliver"
  );

  const lead: RoleBinding = {
    provider: driver.provider,
    model: driver.leadModel,
    effort: isXs || (complexity === "small" && !requireTla) ? "medium" : driver.leadEffort,
  };
  const implementer: RoleBinding = {
    provider: driver.provider,
    model: driver.fastModel,
    effort: "low",
  };
  const explainer: RoleBinding = {
    provider: driver.provider,
    model: driver.fastModel,
    effort: "low",
  };

  const planAdversaries: CouncilSeat[] = isXs ? [] : [
    {
      seat: "plan-ddd",
      lens: "ddd",
      provider: driver.provider,
      model: driver.fastModel,
      effort: "medium",
    },
    {
      seat: "plan-security",
      lens: "security",
      provider: driver.provider,
      model: driver.fastModel,
      effort: "medium",
    },
    {
      seat: "plan-performance",
      lens: "performance",
      provider: driver.provider,
      model: driver.fastModel,
      effort: "medium",
    },
  ];

  if (!isXs && isUiTarget) {
    planAdversaries.push({
      seat: "plan-a11y-ux",
      lens: "accessibility-ux",
      provider: driver.provider,
      model: driver.fastModel,
      effort: "medium",
    });
  }

  let council: CouncilSeat[];
  if (isXs) {
    council = [
      {
        seat: isUiTarget ? "ui-a11y-review" : "quick-review",
        lens: isUiTarget ? "accessibility-ux" : "engineering",
        provider: driver.provider,
        model: driver.fastModel,
        effort: "medium",
      },
    ];
  } else if (useCouncil) {
    const fullSeats: CouncilSeat[] = [
      {
        seat: "ddd-architect",
        lens: "ddd",
        provider: "anthropic",
        model: catalog.anthropic[councilTier],
        effort: "high",
      },
      {
        seat: "security-adversary",
        lens: "security",
        provider: "openai",
        model: catalog.openai[councilTier],
        effort: "medium",
      },
      {
        seat: "engineering-lead",
        lens: "engineering",
        provider: "google",
        model: catalog.google[councilTier],
        effort: "medium",
      },
    ];
    council = fullSeats.map((seat) => {
      if (availableProviders.includes(seat.provider)) return seat;
      const fallback = availableProviders.find((p) => p !== driver.provider) ?? driver.provider;
      return { ...seat, provider: fallback, model: catalog[fallback][councilTier] };
    });
  } else {
    council = [
      {
        seat: "code-ddd",
        lens: "ddd",
        provider: driver.provider,
        model: driver.fastModel,
        effort: "medium",
      },
      {
        seat: "code-security",
        lens: "security",
        provider: driver.provider,
        model: driver.fastModel,
        effort: "medium",
      },
      {
        seat: "code-engineering",
        lens: "engineering",
        provider: driver.provider,
        model: driver.fastModel,
        effort: "medium",
      },
    ];
  }

  if (mode === "pen-test") {
    council.push({
      seat: "pen-tester",
      lens: "pen-test",
      provider: driver.provider,
      model: driver.leadModel,
      effort: "high",
    });
  }

  // Ask other companies first. The builder's own model, in a new session, comes last.
  const builder: Reviewer = { provider: implementer.provider, model: implementer.model };
  const inOrder = ({ provider, model }: Reviewer): Reviewer[] => [
    { provider, model },
    ...(["openai", "google", "anthropic"] as const)
      .filter((p) => p !== provider && p !== builder.provider && availableProviders.includes(p))
      .map((p) => ({ provider: p, model: catalog[p][councilTier] })),
    ...(provider === builder.provider ? [] : [builder]),
  ];
  const gemini = inOrder({
    provider: "google",
    model: input.reviewModel?.trim() || catalog.google.flagship,
  });
  const reviewers: ReviewOrder = {
    ddd: inOrder(council[0]),
    security: inOrder(
      council[1]?.provider === "openai"
        ? council[1]
        : { provider: "openai", model: catalog.openai.flagship },
    ),
    engineering: gemini,
    outcome: gemini,
  };

  const outcome = pickOutcomeVerifier(driver.provider, availableProviders, catalog);
  const maxRounds = sensitive ? (input.sensitiveMaxRounds ?? 5) : (input.defaultMaxRounds ?? 4);
  const distinctProviders = new Set(council.map((s) => s.provider)).size;

  const degradationNotices: string[] = [];
  if (useCouncil && distinctProviders < 3) {
    degradationNotices.push(
      `Council degraded from 3 to ${distinctProviders} available provider${
        distinctProviders === 1 ? "" : "s"
      } (${availableProviders.join(", ")}).`,
    );
  }
  if (outcome.degradationNotice) {
    degradationNotices.push(outcome.degradationNotice);
  }

  return {
    mode,
    targetKind,
    driver: driver.key,
    councilTier,
    complexity,
    touchesDatabase,
    requireDesignNote,
    requireOutcomeVerify,
    useCouncil,
    requireTla,
    lead,
    planAdversaries,
    implementer,
    explainer,
    outcomeVerifier: outcome.binding,
    crossProviderOutcome: outcome.crossProvider,
    degradationNotices,
    council,
    reviewers,
    distinctProviders,
    maxRounds,
    minCouncilScore: input.minCouncilScore ?? 8,
    maxBudgetUsd: input.maxBudgetUsd ?? 15,
    authority: "configuration-only" as const,
  };
}

export const FindingSeverity = z.enum(["critical", "high", "medium", "low"]);

export const CouncilFinding = z.object({
  id: z.string().min(1),
  severity: FindingSeverity,
  summary: z.string().min(1),
  resolved: z.boolean().default(false),
});

export const CouncilReviewEntry = z.object({
  seat: z.string().min(1),
  lens: z.string().min(1),
  model: z.string().min(1),
  effort: EffortLevel,
  score: z.number().min(1).max(10),
  verdict: z.enum(["approve", "revise"]),
  findings: z.array(CouncilFinding).default([]),
});
export type CouncilReviewEntry = z.infer<typeof CouncilReviewEntry>;

export const CouncilEvaluationInput = z.object({
  round: z.number().int().positive(),
  maxRounds: z.number().int().positive().default(4),
  minScore: z.number().min(1).max(10).default(8),
  reviews: z.array(CouncilReviewEntry).min(1),
});

export const CouncilDecision = z.enum(["converged", "iterate", "escalate"]);

export function evaluateCouncil(raw: z.input<typeof CouncilEvaluationInput>) {
  const input = CouncilEvaluationInput.parse(raw);

  const unresolved = input.reviews.flatMap((r) =>
    r.findings.filter((f) => !f.resolved).map((f) => ({ seat: r.seat, ...f }))
  );
  const unresolvedCritical = unresolved.filter((f) => f.severity === "critical").length;
  const unresolvedHigh = unresolved.filter((f) => f.severity === "high").length;
  const unresolvedMedium = unresolved.filter((f) => f.severity === "medium").length;
  const minObservedScore = Math.min(...input.reviews.map((r) => r.score));
  const allApproved = input.reviews.every((r) => r.verdict === "approve");

  const isClean = unresolvedCritical === 0 &&
    unresolvedHigh === 0 &&
    minObservedScore >= input.minScore &&
    allApproved;

  const decision: z.infer<typeof CouncilDecision> = isClean
    ? "converged"
    : input.round < input.maxRounds
    ? "iterate"
    : "escalate";

  const rows = [
    "| Seat | Lens | Model (Effort) | Score | Verdict | Open C/H/M |",
    "| --- | --- | --- | --- | --- | --- |",
    ...input.reviews.map((r) => {
      const open = r.findings.filter((f) => !f.resolved);
      const c = open.filter((f) => f.severity === "critical").length;
      const h = open.filter((f) => f.severity === "high").length;
      const m = open.filter((f) => f.severity === "medium").length;
      return `| ${r.seat} | ${r.lens} | ${r.model} (${r.effort}) | ${r.score}/10 | ${r.verdict} | ${c}/${h}/${m} |`;
    }),
  ];

  return {
    round: input.round,
    maxRounds: input.maxRounds,
    decision,
    unresolvedCritical,
    unresolvedHigh,
    unresolvedMedium,
    minObservedScore,
    summaryTableMarkdown: rows.join("\n"),
  };
}

export const CriterionJudgment = z.object({
  criterion: z.string().min(1),
  status: z.enum(["met", "unmet", "unclear"]),
  evidence: z.string().min(1),
});

export const OutcomeVerificationInput = z.object({
  implementerProvider: Provider,
  verifierProvider: Provider,
  verifierModel: z.string().min(1),
  allowSameProviderFallback: z.boolean().default(false),
  goalMet: z.boolean(),
  criteria: z.array(CriterionJudgment).min(1),
  outOfScopeViolations: z.array(z.string()).default([]),
  summary: z.string().min(1),
});

export function evaluateOutcomeVerification(raw: z.input<typeof OutcomeVerificationInput>) {
  const input = OutcomeVerificationInput.parse(raw);
  const crossProvider = input.verifierProvider !== input.implementerProvider;

  if (!crossProvider && !input.allowSameProviderFallback) {
    throw new Error(
      `Outcome verification must be cross-provider unless allowSameProviderFallback is explicitly set (verifier ${input.verifierProvider} matches implementer ${input.implementerProvider}).`,
    );
  }

  const metCount = input.criteria.filter((c) => c.status === "met").length;
  const unmetCount = input.criteria.filter((c) => c.status === "unmet").length;
  const unclearCount = input.criteria.filter((c) => c.status === "unclear").length;
  const passed = input.goalMet &&
    unmetCount === 0 &&
    unclearCount === 0 &&
    input.outOfScopeViolations.length === 0;

  return {
    passed,
    crossProvider,
    verifierProvider: input.verifierProvider,
    verifierModel: input.verifierModel,
    metCount,
    unmetCount,
    unclearCount,
    outOfScopeCount: input.outOfScopeViolations.length,
    summary: input.summary,
  };
}
