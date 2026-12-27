import { z } from "npm:zod@4.3.6";

export const FindingSeverity = z.enum(["error", "warning"]);
export type FindingSeverity = z.infer<typeof FindingSeverity>;

export const CheckFinding = z.object({
  code: z.string().min(1),
  severity: FindingSeverity,
  message: z.string().min(1),
  location: z.string().optional(),
});
export type CheckFinding = z.infer<typeof CheckFinding>;

export const CheckResult = z.object({
  passed: z.boolean(),
  findings: z.array(CheckFinding),
  stats: z.record(z.string(), z.number()),
});
export type CheckResult = z.infer<typeof CheckResult>;

export const TicketInput = z.object({
  goal: z.string(),
  criteria: z.array(z.string()),
  outOfScope: z.string().default(""),
  watchOutFor: z.string().default(""),
  appetite: z.string().default(""),
  maxCriteria: z.number().int().positive().default(20),
  maxCriterionChars: z.number().int().positive().default(200),
});
export type TicketInput = z.infer<typeof TicketInput>;

const EARS_TRIGGER = /^(When|While|If)\s+.+,\s+.+[.!?]?$/i;
const UBIQUITOUS = /^[A-Z][^.!?]+[.!?]?$/;

function sentenceCount(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return trimmed
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean).length;
}

export function checkTicket(raw: z.input<typeof TicketInput>): CheckResult {
  const input = TicketInput.parse(raw);
  const findings: CheckFinding[] = [];

  const goalTrimmed = input.goal.trim();
  const goalSentences = sentenceCount(goalTrimmed);
  if (!goalTrimmed) {
    findings.push({
      code: "ticket.goal.missing",
      severity: "error",
      message: "Goal is required (Minto: answer first, one sentence).",
    });
  } else if (goalSentences > 1) {
    findings.push({
      code: "ticket.goal.too-long",
      severity: "warning",
      message: `Goal has ${goalSentences} sentences; keep it to one crisp sentence.`,
    });
  }

  if (input.criteria.length === 0) {
    findings.push({
      code: "ticket.criteria.empty",
      severity: "error",
      message: "At least one EARS criterion is required.",
    });
  }
  if (input.criteria.length > input.maxCriteria) {
    findings.push({
      code: "ticket.criteria.too-many",
      severity: "error",
      message: `Ticket has ${input.criteria.length} criteria; maximum is ${input.maxCriteria}.`,
    });
  }

  const groups: string[] = [];
  const seenCriteria = new Set<string>();
  let lastGroup: string | null = null;
  const closedGroups = new Set<string>();

  for (let i = 0; i < input.criteria.length; i++) {
    const line = input.criteria[i];
    const loc = `criteria[${i}]`;

    if (/[\r\n]/.test(line)) {
      findings.push({
        code: "ticket.criterion.multiline",
        severity: "error",
        message: "Each criterion must fit on a single line.",
        location: loc,
      });
    }

    if (line.length > input.maxCriterionChars) {
      findings.push({
        code: "ticket.criterion.too-long",
        severity: "error",
        message: `Criterion is ${line.length} chars (max ${input.maxCriterionChars}).`,
        location: loc,
      });
    }

    const normalized = line.trim().toLowerCase();
    if (seenCriteria.has(normalized)) {
      findings.push({
        code: "ticket.criterion.duplicate",
        severity: "error",
        message: "Duplicate criterion.",
        location: loc,
      });
    }
    seenCriteria.add(normalized);

    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0 || !line.slice(0, colonIdx).trim()) {
      findings.push({
        code: "ticket.criterion.missing-group",
        severity: "error",
        message: "Criterion must start with `<Group>: <EARS sentence>`.",
        location: loc,
      });
      continue;
    }

    const group = line.slice(0, colonIdx).trim();
    const body = line.slice(colonIdx + 1).trim();

    if (group !== lastGroup) {
      if (closedGroups.has(group)) {
        findings.push({
          code: "ticket.group.split",
          severity: "warning",
          message: `Criteria for group "${group}" are not contiguous.`,
          location: loc,
        });
      }
      if (lastGroup !== null) closedGroups.add(lastGroup);
      if (!groups.includes(group)) groups.push(group);
      lastGroup = group;
    }

    if (!body || (!EARS_TRIGGER.test(body) && !UBIQUITOUS.test(body))) {
      findings.push({
        code: "ticket.criterion.ears",
        severity: "warning",
        message:
          "Criterion should follow an EARS pattern (`When ...`, `While ...`, `If ...`, or a declarative always-true statement).",
        location: loc,
      });
    }
  }

  if (groups.length > 0 && (groups.length < 1 || groups.length > 4)) {
    findings.push({
      code: "ticket.groups.count",
      severity: "warning",
      message:
        `Ticket has ${groups.length} groups; Minto recommends 2 to 4 named groups (1 is fine for tiny tickets).`,
    });
  }

  if (!input.outOfScope.trim()) {
    findings.push({
      code: "ticket.out-of-scope.missing",
      severity: "error",
      message: "Shape Up `Not doing` (out of scope) is required.",
    });
  }
  if (!input.watchOutFor.trim()) {
    findings.push({
      code: "ticket.watch-out-for.missing",
      severity: "warning",
      message: "Shape Up `Watch out for` (rabbit holes) is missing.",
    });
  }
  if (!input.appetite.trim()) {
    findings.push({
      code: "ticket.appetite.missing",
      severity: "warning",
      message: "Shape Up `Appetite` is missing.",
    });
  }

  const errorCount = findings.filter((f) => f.severity === "error").length;
  return {
    passed: errorCount === 0,
    findings,
    stats: {
      criteriaCount: input.criteria.length,
      groupCount: groups.length,
      errorCount,
      warningCount: findings.length - errorCount,
    },
  };
}

export const DesignNoteInput = z.object({
  markdown: z.string(),
  ticketGroups: z.array(z.string()).default([]),
  requireDdd: z.boolean().default(true),
});
export type DesignNoteInput = z.infer<typeof DesignNoteInput>;

/** Preserve structured requirements even when the supplied Markdown is abbreviated. */
export function ticketCoverage(criteria: string[], brief: string) {
  const ticketGroups = [...new Set(criteria.map((c) => c.split(":")[0].trim()).filter(Boolean))];
  const missing = criteria.filter((c) => !brief.includes(c.trim()));
  const criteriaSupplement = missing.length
    ? "\n\nAcceptance criteria from the ticket\n" + missing.map((c) => "- " + c).join("\n")
    : "";
  return { ticketGroups, criteriaSupplement };
}

export function uncoveredGroups(markdown: string, groups: string[]) {
  const lower = markdown.toLowerCase();
  return groups.filter((group) => !lower.includes(group.toLowerCase()));
}

export function checkDesignNote(raw: z.input<typeof DesignNoteInput>): CheckResult {
  const input = DesignNoteInput.parse(raw);
  const findings: CheckFinding[] = [];
  const text = input.markdown.trim();

  if (!text) {
    return {
      passed: false,
      findings: [
        {
          code: "design.empty",
          severity: "error",
          message: "Design note is empty.",
        },
      ],
      stats: { errorCount: 1, warningCount: 0, charCount: 0 },
    };
  }

  const lines = text.split(/\r?\n/);
  const firstParagraphLines: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      if (firstParagraphLines.length > 0) break;
      continue;
    }
    if (t.startsWith("#")) continue;
    firstParagraphLines.push(t);
  }
  const topSentences = sentenceCount(firstParagraphLines.join(" "));
  if (topSentences === 0) {
    findings.push({
      code: "design.top.missing",
      severity: "error",
      message: "Design note must open with an answer-first summary (Minto).",
    });
  } else if (topSentences > 4) {
    findings.push({
      code: "design.top.too-long",
      severity: "warning",
      message: `Opening summary has ${topSentences} sentences; aim for 1-3 crisp sentences.`,
    });
  }

  if (!/needs from you\s*:/i.test(text)) {
    findings.push({
      code: "design.needs-from-you.missing",
      severity: "error",
      message: "Include a `Needs from you:` line near the top (even if `none`).",
    });
  }

  for (const group of uncoveredGroups(text, input.ticketGroups)) {
    findings.push({
      code: "design.group.uncovered",
      severity: "error",
      message: `Ticket group "${group}" is not addressed in the design note.`,
    });
  }

  if (input.requireDdd) {
    const hasDddHeading = /^##+\s+.*(domain|ddd|bounded context|aggregate)/im.test(text);
    if (!hasDddHeading) {
      findings.push({
        code: "design.ddd.missing",
        severity: "error",
        message:
          "Include a Domain Design section (bounded context, aggregates/invariants, value objects, or why domain state is unchanged).",
      });
    }
  }

  if (!/^##+\s+.*(blast radius|risk|what could go wrong)/im.test(text)) {
    findings.push({
      code: "design.risks.missing",
      severity: "warning",
      message: "Include a Blast Radius / What Could Go Wrong section.",
    });
  }

  const errorCount = findings.filter((f) => f.severity === "error").length;
  return {
    passed: errorCount === 0,
    findings,
    stats: {
      charCount: text.length,
      errorCount,
      warningCount: findings.length - errorCount,
    },
  };
}
