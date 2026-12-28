import { resolve, slashes } from "./platform.ts";
import { destructiveChange } from "./content_safety.ts";
import { z } from "npm:zod@4.3.6";

// All launch and publication paths must select the same normalized checkout.
const destinationText = z.string().trim().min(1);
export const DestinationFields = {
  repoPath: destinationText.optional(),
  repositoryUrl: destinationText.optional(),
  sourceRemote: destinationText.default("origin"),
  baseBranch: destinationText.default("main"),
};
export const Mode = z.enum(["guided", "delegated", "full-delivery", "design-only"]);
export const Lane = z.enum([...Mode.options, "direct", "design-gate", "shaped"]);
export type Lane = z.infer<typeof Lane>;
export function modeFor(lane: Lane) {
  if (lane === "direct") return "delegated";
  if (lane === "design-gate" || lane === "shaped") return "guided";
  return lane;
}

// Profiles can opt in to publication. Other boundaries cannot be relaxed.
const manual = { publishPullRequest: z.literal(false).optional() };
const recommended = {
  designApproval: z.literal("recommended").optional(),
  escalateMaterialDecisions: z.literal(true).optional(),
};
export const LanePolicies = z.object({
  guided: z.object({ ...manual, designApproval: z.literal("owner").optional() }).strict()
    .optional(),
  delegated: z.object({ ...manual, ...recommended }).strict().optional(),
  "full-delivery": z.object({
    ...recommended,
    publishPullRequest: z.boolean(),
    // Unattended restarts allowed for each ticket. Zero or absent keeps every restart with the owner.
    maxRestarts: z.number().int().min(0).max(3).optional(),
    merge: z.literal(false).optional(),
    deploy: z.literal(false).optional(),
  }).strict().optional(),
  "design-only": z.object({ ...manual, implementation: z.literal(false).optional() }).strict()
    .optional(),
}).strict();

const routine = ["implementation", "naming", "tests", "compatible-design", "review-fix"] as const;
const material = [
  "acceptance",
  "paid-infrastructure",
  "destructive-migration",
  "budget",
  "other",
] as const;
const prohibited = ["weaken-security", "weaken-verification"] as const;
const decision = z.object({
  category: z.enum([...routine, ...material, ...prohibited]),
  recommendation: z.string().trim().min(1),
  reason: z.string().trim().min(1),
}).strict();
export const DecisionRecord = z.object({
  mode: Mode,
  authority: z.enum(["owner", "factory", "design-only"]),
  needsApproval: z.boolean(),
  decisions: z.array(decision),
  escalation: z.string(),
});

export class DecisionFormatError extends Error {}

/** `restart` means a restart that still needs the owner. See ownerRestart. */
export function classifyDesign(
  lane: Lane,
  markdown: string,
  restart = false,
): z.infer<typeof DecisionRecord> {
  const mode = modeFor(lane);
  const lines = markdown.split(/\r?\n/);
  const blocks = Array.from(markdown.matchAll(/^[ \t]*Factory decisions[ \t]*:/gmi));
  const needs = lines.filter((l) => /needs from you\s*:/i.test(l));
  const decisions: z.infer<typeof decision>[] = [];
  for (const block of blocks) {
    const raw = markdown.slice(block.index! + block[0].length).trimStart().replace(
      /^```(?:json)?\s*/i,
      "",
    );
    // Only a single complete JSON array is accepted. Brackets in strings are data.
    let quoted = false, escape = false, depth = 0, end = -1;
    for (let i = 0; i < raw.length && raw[0] === "["; i++) {
      const c = raw[i];
      if (escape) {
        escape = false;
        continue;
      }
      if (quoted && c === "\\") {
        escape = true;
        continue;
      }
      if (c === '"') quoted = !quoted;
      if (!quoted && c === "[") depth++;
      if (!quoted && c === "]" && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    try {
      if (end < 0 || !/^([ \t]*```)?[ \t]*(?:\r?\n|$)/.test(raw.slice(end))) throw Error();
      decisions.push(...z.array(decision).min(1).parse(JSON.parse(raw.slice(0, end))));
    } catch {
      throw new DecisionFormatError(
        "Invalid Factory decisions. Supply one JSON array of category, recommendation and reason.",
      );
    }
  }
  if (decisions.some((d) => prohibited.some((x) => x === d.category))) {
    throw Error("Weakening security or verification is prohibited");
  }
  const reasons = decisions.filter((d) => material.some((x) => x === d.category)).map((d) =>
    d.category
  );
  const escalation = destructiveChange(markdown)
    ? "Destructive operation requires owner review"
    : reasons.length
    ? reasons.join(", ")
    : needs.length !== 1 ||
        !/^needs from you\s*:\s*none\.?$/i.test(needs[0].replace(/[*_]/g, "").trim())
    ? "Open owner decision"
    : blocks.length !== 1
    ? "Unclassified recommendations"
    : "";
  const revised = /^Revised from design [a-f0-9]{64}$/m.test(markdown);
  const needsApproval = mode !== "design-only" &&
    (mode === "guided" || restart || revised || !!escalation);
  return {
    mode,
    decisions,
    escalation,
    needsApproval,
    authority: mode === "design-only" ? "design-only" : needsApproval ? "owner" : "factory",
  };
}

export function authorizeDesign(lane: Lane, markdown: string, decision: string, restart = false) {
  const record = classifyDesign(lane, markdown, restart);
  if (record.mode === "full-delivery" && record.needsApproval) {
    throw Error("Full Delivery cannot substitute for an owner decision");
  }
  if (
    record.authority === "design-only" ||
    decision !== (record.needsApproval ? "approve" : "recommended")
  ) {
    throw Error("Owner approval of this saved design is required or implementation is disabled");
  }
  return record;
}
export function githubRepository(url: string) {
  const repo = url.match(
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i,
  )?.[1];
  if (!repo || repo.split("/").some((p) => p === "." || p === "..")) {
    throw Error("Full Delivery requires an explicit GitHub repositoryUrl");
  }
  return repo.toLowerCase();
}

/** A missing, truncated or contradictory writer response cannot authorise progress. */
export function requireNoEscalation(report: string) {
  const lines = report.trimEnd().split(/\r?\n/);
  const legacy = lines.some((line) =>
    /FACTORY_ESCALATION_REQUIRED/i.test(line) &&
    !/^\s*No FACTORY_ESCALATION_REQUIRED items\.?\s*$/i.test(line)
  );
  const last = lines.pop();
  if (last === "Escalation: required" || legacy) {
    throw Error(
      "Material decision reported. Review the recommendation and approve a revised design before continuing.",
    );
  }
  if (last !== "Escalation: none" || lines.some((line) => /\bescalation\s*:/i.test(line))) {
    throw Error(
      "Missing or ambiguous decision status. End the response with exactly one plain line of Escalation: none or Escalation: required.",
    );
  }
}

// Guided and Delegated support legacy profiles and multiple lanes for a single checkout.
export function manualRepository(
  root: string,
  targets: ReadonlyArray<
    { repoPath?: string; sourceRemote?: string; baseBranch?: string; repositoryUrl?: string }
  >,
  target: { sourcePath?: string; sourceRemote?: string; sourceBase?: string },
) {
  const matches = targets.filter((t) =>
    t.repoPath && resolve(root, t.repoPath) === slashes(target.sourcePath ?? "") &&
    (t.sourceRemote ?? "origin") === (target.sourceRemote ?? "origin") &&
    (t.baseBranch ?? "main") === (target.sourceBase ?? "main")
  );
  if (!matches.length) throw Error("No matching manual publication target");
  const repositories = new Set(
    matches.flatMap((t) => t.repositoryUrl ? [githubRepository(t.repositoryUrl)] : []),
  );
  if (repositories.size > 1) {
    throw Error("Conflicting GitHub repositories for this checkout, remote and base");
  }
  return [...repositories][0];
}
