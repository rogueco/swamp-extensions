#!/usr/bin/env -S deno run --allow-read --allow-write --allow-run=swamp,git
import { bindRollout, RolloutSettings } from "../extensions/behaviors/_lib/stacked.ts";
import { parseRolloutManifest } from "../extensions/behaviors/_lib/rollout.ts";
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
const stringMap = z.record(z.string(), z.string());
// Folders that the kit, Swamp or the controller's agents already use. macOS ignores case.
const reservedFolder =
  /^(integrations|factory|skills|extensions|workflows|behaviors|models|scripts|docs|formal|vaults|grants|scorecards|\.(git|swamp|agents|claude|kiro|cursor))$|^skills-r/i;
const workRoot = z.string()
  .regex(/^\.?\w[\w-]*(\.[\w-]+)*(\/\.?\w[\w-]*(\.[\w-]+)*){0,2}$/)
  .refine((path) => !reservedFolder.test(path.split("/")[0]));
const project = z.object({ name: text, defaultLane: defaultLane.default("guided") });
const target = z.object({
  name: text,
  project: text.optional(),
  kind: TargetKind.optional(),
  ...DestinationFields,
  stage5Gates: z.array(GateCommand.strict()).optional(),
  ticketOptions: stringMap.optional(),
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
    tickets: z.object({
      workRoot: workRoot.default("work"),
      instructions: text.optional(),
      source: z.string().regex(/^integrations\/[a-z0-9-]+\/[\w.-]+\.sh$/).optional(),
      options: stringMap.optional(),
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

/** The script that checks this target's tickets, if it has one. */
export function ticketSource(
  profile: z.infer<typeof Profile>,
  selected: { ticketOptions?: Record<string, string> },
) {
  return profile.schemaVersion === 2 && selected.ticketOptions
    ? profile.tickets?.source
    : undefined;
}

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
  const tickets = profile.schemaVersion === 2 ? profile.tickets : undefined;
  if (tickets && !/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw Error("The target name is also a folder name. Use letters, numbers, - and _");
  }
  if (
    ticketSource(profile, selected) && (!selected.project || !ticket.issueKey ||
      !/^[A-Z]+-[1-9]\d*$/.test(ticket.issueKey) ||
      ticket.issueKey.split("-")[0] !== selected.project ||
      ticket.workItem !== ticket.issueKey.toLowerCase())
  ) {
    throw Error("Use the ticket key and work item that match this target's project");
  }
  // For the ticket source and the lifecycle reporter. The kit never reads these values.
  const ticketContext = selected.ticketOptions
    ? { ...tickets?.options, ...selected.ticketOptions }
    : {};
  return {
    ...ticket,
    ticketBrief: [ticket.ticketBrief, tickets?.instructions].filter(Boolean).join("\n"),
    ...(Object.keys(ticketContext).length ? { ticketContext } : {}),
    ...options,
    longHelperTrial: !planning && options.auth === "cli" &&
      ["opus", "fable"].includes(options.driver) &&
      !!longHelperCacheTrial?.includes(ticket.workItem),
    lane: chosen,
    maxBudgetUsd: advisoryEquivalentUsd,
    project: tickets ? profile.project.name : selected.project ?? profile.project.name,
    sourcePath,
    kitSkillsDir,
    worktreeRoot: tickets ? resolve(root, tickets.workRoot, name) : resolve(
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
/** `factory deliver` cannot check a ticket source, claim a rollout ticket or find its parent. */
export async function refuseLauncherTicket(
  root: string,
  raw: unknown,
  name: string,
  ticket: Pick<z.infer<typeof Ticket>, "workItem" | "issueKey" | "lane">,
) {
  const profile = Profile.parse(raw);
  if (profile.schemaVersion !== 2) return;
  if (profile.targets.some((t) => t.name === name && ticketSource(profile, t))) {
    throw Error(
      "This target has a ticket source. Launch it with scripts/ticket.ts (deno task ticket)",
    );
  }
  if (!profile.rollout) return;
  const { manifest: file } = profile.rollout;
  const plan = await Deno.readTextFile(resolve(root, file)).catch((e) => {
    throw e instanceof Deno.errors.NotFound ? Error("Missing rollout file " + file) : e;
  });
  // Publication repeats this check. Fail before the ticket spends anything. Design Only never publishes.
  const mode = ticket.lane ?? profile.delivery.defaultLane ?? profile.project.defaultLane;
  if (mode !== "design-only") await bindRollout(root, raw, ticket.workItem);
  const { manifest } = parseRolloutManifest(plan);
  if (
    manifest.nodes.some((n) =>
      n.ticketRef &&
      (n.ticketRef === ticket.issueKey || n.ticketRef.toLowerCase() === ticket.workItem)
    )
  ) {
    throw Error(
      "This ticket is in the rollout. Launch it with scripts/ticket.ts (deno task ticket)",
    );
  }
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
    const root = await realPath(".");
    const raw = parse(await Deno.readTextFile("factory-kit.yaml")), profile = Profile.parse(raw);
    if (profile.schemaVersion === 1) {
      console.error(
        "Legacy profile. Using default CLI routing. Move role settings to delivery in schemaVersion 2.",
      );
    }
    const ticket = Ticket.parse(parse(await Deno.readTextFile(path)));
    // First, so a ticket that belongs to the launcher is told so whatever else is wrong with it.
    if (verb === "deliver") await refuseLauncherTicket(root, raw, name, ticket);
    const inputs = await deliveryInputs(root, raw, name, ticket);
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
      await Deno.stat(inputs.sourcePath);
      await Deno.stat(".swamp.yaml");
      await skillsDir(Deno.cwd());
      Deno.exit(await launchDelivery(inputs));
    }
  }
}
