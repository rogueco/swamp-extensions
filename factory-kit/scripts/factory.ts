#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run=swamp,git
import { RolloutSettings } from "../extensions/behaviors/_lib/stacked.ts";
import { Screenshots } from "../extensions/behaviors/_lib/review_images.ts";
import { Scope } from "../extensions/behaviors/_lib/reservations.ts";
import { launchDelivery } from "./coordination.ts";
import { skillsDir } from "../extensions/behaviors/_lib/kit_paths.ts";
import { parse } from "jsr:@std/yaml@1.0.5";
import { realPath, resolve } from "../extensions/behaviors/_lib/platform.ts";
import { z } from "npm:zod@4.3.6";
import { GateCommand } from "../extensions/behaviors/_lib/gate_runner.ts";
import { Provider, TargetKind } from "../extensions/behaviors/_lib/orchestration.ts";
import {
  earlyChecks,
  expandMatrix,
  orderingRisks,
  targetFor,
} from "../extensions/behaviors/_lib/verification_plan.ts";

const text = z.string().trim().min(1);
import {
  DestinationFields,
  githubRepository,
  Lane as lane,
  LanePolicies,
  manualRepository,
} from "../extensions/behaviors/_lib/delivery_modes.ts";
import { createHash } from "node:crypto";
import { checkTicket } from "../extensions/behaviors/_lib/writing_check.ts";
const defaultLane = lane.exclude(["full-delivery"]);
const driver = z.enum(["opus", "fable", "astra", "sol"]);
const project = z.object({ name: text, defaultLane: defaultLane.default("guided") });
const target = z.object({
  name: text,
  project: text.optional(),
  kind: TargetKind.optional(),
  ...DestinationFields,
  stage5Gates: z.array(GateCommand.strict()).optional(),

  squeeze: text.optional(),
  stackSkills: z.array(text).optional(),
  preferredDiagrams: z.array(text).optional(),
});
const config = z.object({
  lanes: LanePolicies.optional(),
  defaultLane: defaultLane.optional(),
  driver: driver.default("opus"),
  availableProviders: z.array(Provider).min(1).default(["anthropic", "openai", "google"]),
  auth: z.enum(["apiKey", "cli"]).default("cli"),
  formalBudgetSeconds: z.number().int().min(1).max(86400).default(1800),
  reviewModel: text.optional(),
  longHelperCacheTrial: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,62}$/)).optional(),
  advisoryEquivalentUsd: z.number().positive().default(20),
}).strict();
export const Profile = z.discriminatedUnion("schemaVersion", [
  z.object({
    schemaVersion: z.literal(2),
    project: project.strict(),
    delivery: config,
    squeeze: z.object({
      workflow: z.string().regex(/^[a-z0-9-]+$/),
      workRoot: z.enum(["work", ".workspaces/items"]),
      instructions: text.optional(),
    }).strict().optional(),
    rollout: RolloutSettings.optional(),
    targets: z.array(
      target.extend({
        kind: TargetKind,
        repoPath: text,
        stage5Gates: z.array(GateCommand.strict()).default([]),
      }).strict(),
    ).min(1),
    domain: z.unknown().optional(),
    writing: z.unknown().optional(),
    practices: z.unknown().optional(),
  }).strict(),
  z.object({
    schemaVersion: z.literal(1),
    project,
    lanes: z.object({ maxBudgetUsd: z.number().positive().optional() }).optional(),
    targets: z.array(
      target.extend({ checks: z.array(text).optional(), verificationProfile: text.optional() }),
    ),
  }),
]);
export const Ticket = z.object({
  workItem: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  goal: text,
  criteria: z.array(text).min(1),
  ticketBrief: text,
  screenshots: Screenshots.optional(),
  complexity: z.enum(["xs", "small", "medium", "large"]).default("medium"),
  lane: lane.optional(),
  issueKey: text.optional(),
  outOfScope: text.optional(),
  watchOutFor: text.optional(),
  appetite: text.optional(),
  orderingRisk: z.boolean().optional(),
  touchesDatabase: z.boolean().optional(),
  sensitive: z.boolean().optional(),
  designNoteMarkdown: text.optional(),
  ownerDecisions: text.optional(),
  coordination: Scope.optional(),
  testMatrix: text.optional(),
}).strict();

export function requiresFormalCheck(ticket: z.infer<typeof Ticket>) {
  return ticket.sensitive || ticket.orderingRisk || ticket.touchesDatabase ||
    orderingRisks([ticket.goal, ticket.watchOutFor, ...ticket.criteria].join(" ")).length > 0;
}

export function requiredProviders(
  ticket: z.infer<typeof Ticket>,
  chosen: string,
  driver: string,
  gates: z.infer<typeof GateCommand>[],
) {
  const planning = chosen === "design-only";
  const protectedReview = requiresFormalCheck(ticket) ||
    gates.some((g) => g.kind === "tla" && g.required);
  return planning ? [["sol", "astra"].includes(driver) ? "openai" : "anthropic"] : [
    ["sol", "astra"].includes(driver) ? "openai" : "anthropic",
    "google",
    ...(ticket.sensitive || ["medium", "large"].includes(ticket.complexity) ? ["anthropic"] : []),
    ...(chosen !== "full-delivery" && ticket.complexity === "xs" && !protectedReview
      ? []
      : ["openai"]),
  ] as const;
}

export async function deliveryInputs(root: string, raw: unknown, name: string, brief: unknown) {
  const profile = Profile.parse(raw), ticket = Ticket.parse(brief);
  const matches = profile.targets.filter((t) => t.name === name);
  if (matches.length !== 1) throw Error("Expected exactly one target named " + name);
  const selected = matches[0];
  const settings = profile.schemaVersion === 2
    ? profile.delivery
    : config.parse({ advisoryEquivalentUsd: profile.lanes?.maxBudgetUsd });
  const { advisoryEquivalentUsd, lanes, defaultLane: preferred, longHelperCacheTrial, ...options } =
    settings;
  const chosen = ticket.lane ?? preferred ?? profile.project.defaultLane;
  const planning = chosen === "design-only";
  if (chosen === "full-delivery") {
    if (!lanes?.["full-delivery"]?.publishPullRequest) {
      throw Error("Enable Full Delivery in the controller profile first");
    }
    githubRepository(selected.repositoryUrl ?? "");
  }
  if (chosen === "shaped" && !ticket.designNoteMarkdown) {
    throw Error("Supply the shaped design note");
  }
  const sourcePath = selected.repoPath ? resolve(root, selected.repoPath) : "";
  const kitSkillsDir = await skillsDir(root, false).catch((e) => {
    if (e instanceof Deno.errors.NotFound) return resolve(root, "skills");
    throw e;
  });
  const registry = await targetFor(resolve(root, "skills"), sourcePath);
  // A trusted fullTest provides the gate kind missing from legacy profiles.
  const checks = "checks" in selected ? selected.checks : undefined;
  const gates = planning ? [] : selected.stage5Gates ??
    (registry?.fullTest && checks?.length === 1 && checks[0] === registry.fullTest
      ? [GateCommand.parse({ id: "full-suite", kind: "test", command: registry.fullTest })]
      : undefined);
  if (!sourcePath || !gates) {
    throw Error(
      "Map " + name +
        " to a local repoPath and named stage5Gates before launch. Legacy checks or external verification profiles cannot establish test coverage automatically.",
    );
  }
  if (
    chosen === "full-delivery" &&
    profile.targets.filter((t) =>
        t.repoPath && resolve(root, t.repoPath) === sourcePath &&
        t.sourceRemote === selected.sourceRemote && t.baseBranch === selected.baseBranch
      ).length !== 1
  ) throw Error("Full Delivery requires a unique publication target");
  if (!planning && chosen !== "full-delivery") {
    manualRepository(root, profile.targets, {
      sourcePath,
      sourceRemote: selected.sourceRemote,
      sourceBase: selected.baseBranch,
    });
  }
  if (new Set(gates.map((g) => g.id)).size !== gates.length) throw Error("Duplicate gate IDs");
  if (!planning && !gates.some((g) => g.kind === "test" && g.required)) {
    throw Error("A mandatory test gate is required");
  }
  if (!planning) expandMatrix([...gates], registry, ticket.testMatrix);
  for (const p of requiredProviders(ticket, chosen, options.driver, gates)) {
    if (!options.availableProviders.includes(Provider.parse(p))) {
      throw Error("Missing provider " + p);
    }
  }
  const hub = profile.schemaVersion === 2 ? profile.squeeze : undefined;
  if (
    hub && selected.squeeze && (!selected.project || !/^[a-z0-9-]+$/.test(selected.squeeze) ||
      !/^[a-zA-Z0-9_-]+$/.test(name) || !ticket.issueKey ||
      !/^[A-Z]+-[1-9]\d*$/.test(ticket.issueKey) ||
      ticket.issueKey.split("-")[0] !== selected.project ||
      ticket.workItem !== ticket.issueKey.toLowerCase())
  ) {
    throw Error("Use the matching Squeeze key and work item");
  }
  return {
    ...ticket,
    ...(hub && selected.squeeze
      ? {
        hubProject: selected.squeeze,
        hubWorkflow: hub.workflow,
        ticketBrief: [ticket.ticketBrief, hub.instructions].filter(Boolean).join("\n"),
      }
      : {}),
    ...options,
    longHelperTrial: !planning && options.auth === "cli" &&
      ["opus", "fable"].includes(options.driver) &&
      !!longHelperCacheTrial?.includes(ticket.workItem),
    lane: chosen,
    maxBudgetUsd: advisoryEquivalentUsd,
    project: hub ? profile.project.name : selected.project ?? profile.project.name,
    sourcePath,
    kitSkillsDir,
    worktreeRoot: hub ? resolve(root, hub.workRoot, name) : resolve(
      root,
      "../.factory-worktrees",
      sourcePath.split("/").at(-1)! + "-" +
        createHash("sha256").update(JSON.stringify([root, sourcePath])).digest("hex").slice(
          0,
          20,
        ),
    ),
    targetKind: selected.kind ??
      (/(?:^|[-_])(?:ios|android|kotlin)$/.test(name) ? "mobile" : "backend"),
    sourceBase: selected.baseBranch,
    sourceRemote: selected.sourceRemote,
    gates,
  };
}
if (import.meta.main) {
  const argv = [...Deno.args];
  const consent = argv[0] === "deliver" && argv.at(-1) === "--confirm-spend";
  if (consent) argv.pop();
  const [verb, name, path, extra] = argv;
  if (verb === "targets" && Deno.args.length === 1) {
    const profile = Profile.parse(parse(await Deno.readTextFile("factory-kit.yaml")));
    console.log(JSON.stringify(profile.targets.map(({ name, repoPath }) => ({ name, repoPath }))));
  } else if (verb === "impact") {
    if (!name || !path) throw Error("Usage: factory impact REPOSITORY PATH [PATH ...]");
    const target = await targetFor(resolve("skills"), name);
    if (!target) throw Error("Repository missing from skills/verification-registry.json");
    const probes = earlyChecks(target, Deno.args.slice(2));
    console.log(JSON.stringify({ repository: name, probes, finalChecks: "unchanged" }, null, 2));
  } else if (verb === "schema") {
    console.log(
      JSON.stringify(
        {
          profile: z.toJSONSchema(Profile, { io: "input" }),
          ticket: z.toJSONSchema(Ticket.required({ outOfScope: true }), { io: "input" }),
        },
        null,
        2,
      ),
    );
  } else {
    if (!["plan", "deliver"].includes(verb) || !name || !path || argv.length > 4) {
      throw Error("Usage: factory plan|deliver TARGET TICKET.yaml, or factory schema");
    }
    const profile = parse(await Deno.readTextFile("factory-kit.yaml"));
    if (Profile.parse(profile).schemaVersion === 1) {
      console.error(
        "Legacy profile. Using default CLI routing. Move role settings to delivery in schemaVersion 2.",
      );
    }
    const inputs = await deliveryInputs(
      await realPath("."),
      profile,
      name,
      parse(await Deno.readTextFile(path)),
    );
    const errors = checkTicket(inputs).findings.filter((x) => x.severity === "error");
    if (errors.length) throw Error(errors.map((x) => x.code + " " + x.message).join("\n"));
    if (verb === "deliver") {
      if (!consent) {
        throw Error(
          "Plan first. Delivery spends credits before approval. Pass --confirm-spend to continue.",
        );
      }
      if (inputs.workItem === "first-help") {
        throw Error("Replace the sample ticket and choose your own workItem before delivery.");
      }
    }
    if (extra !== undefined && inputs.workItem !== extra) {
      throw Error("Ticket ID does not match workItem");
    }
    console.error(
      (verb === "plan" ? "Local plan only. " : "Starting paid or subscription work. ") +
        "Lane " + inputs.lane + ". USD " + inputs.maxBudgetUsd +
        " API equivalent is advisory. No spending cap is enforced. " +
        (inputs.lane === "full-delivery"
          ? "Verified publication is enabled."
          : "Publication is manual."),
    );
    if (verb === "plan") console.log(JSON.stringify(inputs, null, 2));
    else {
      if (
        Profile.parse(profile).schemaVersion === 2 && "hubProject" in inputs && inputs.hubProject
      ) throw Error("Use the Squeeze launcher for this target");
      await Deno.stat(inputs.sourcePath);
      await Deno.stat(".swamp.yaml");
      await skillsDir(Deno.cwd());
      Deno.exit(await launchDelivery(inputs));
    }
  }
}
