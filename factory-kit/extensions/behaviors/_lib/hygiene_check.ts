import { z } from "npm:zod@4.3.6";

export const HygieneFinding = z.object({
  category: z.enum(["secret", "comment-hygiene", "scope-upgrade"]),
  severity: z.enum(["error", "warning", "info"]),
  code: z.string().min(1),
  message: z.string().min(1),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
});
export type HygieneFinding = z.infer<typeof HygieneFinding>;

export const HygieneCheckInput = z.object({
  addedLines: z.array(
    z.object({
      file: z.string().min(1),
      line: z.number().int().positive().optional(),
      text: z.string(),
    }),
  ),
  changedFiles: z.array(z.string()).default([]),
  // Deletions counted for sizing, after excluding dependency lockfiles.
  deletedLines: z.number().int().nonnegative().default(0),
  declaredComplexity: z.enum(["xs", "small", "medium", "large"]).default("medium"),
  maxCommentRatio: z.number().min(0).max(1).default(0.3),
});
export type HygieneCheckInput = z.infer<typeof HygieneCheckInput>;

export const HygieneCheckResult = z.object({
  passed: z.boolean(),
  secretFindings: z.number().int().nonnegative(),
  commentFindings: z.number().int().nonnegative(),
  scopeUpgradeRequired: z.boolean(),
  upgradedComplexity: z.enum(["xs", "small", "medium", "large"]),
  upgradedRequireTla: z.boolean(),
  findings: z.array(HygieneFinding),
});
export type HygieneCheckResult = z.infer<typeof HygieneCheckResult>;

const SECRET_PATTERNS: Array<{ code: string; label: string; regex: RegExp }> = [
  { code: "secret.stripe", label: "Stripe key", regex: /\b(?:sk|rk)_(?:live|test)_[a-z0-9]{16,}/i },
  {
    code: "secret.slack",
    label: "Slack credential",
    regex: /\b(?:xox[baprs]-|xapp-)[\w-]{12,}|hooks\.slack\.com\/services\/[\w/-]{12,}/i,
  },
  {
    code: "secret.google",
    label: "Google credential",
    regex: /\b(?:AIza[\w-]{30,}|ya29\.[\w.-]{20,}|GOCSPX-[\w-]{20,})/,
  },
  {
    code: "secret.database",
    label: "Database credential",
    regex:
      /\b(?!postgres(?:ql)?:\/\/postgres:postgres@(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/test(?=$|[\s"'`),;]))(?:postgres(?:ql)?|mysql|mariadb|rediss?|mongo(?:db)?(?:\+srv)?|mssql|amqps?):\/\/[^:\s/@]+:(?!\$\{[a-z_]\w*\}@)[^@\s]+@/i,
  },
  {
    code: "secret.fine-grained",
    label: "Fine-grained GitHub token",
    regex: /\bgithub_pat_[\w]{30,}/,
  },
  {
    code: "secret.private-key",
    label: "Private key block",
    regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
  { code: "secret.aws-key", label: "AWS access key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    code: "secret.github-token",
    label: "GitHub token",
    regex: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/,
  },
  {
    code: "secret.anthropic-key",
    label: "Anthropic API key",
    regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/,
  },
  {
    code: "secret.openai-key",
    label: "OpenAI API key",
    regex: /\bsk-(proj-)?[A-Za-z0-9_-]{32,}\b/,
  },
  {
    code: "secret.hardcoded-assignment",
    label: "Hardcoded secret/password literal",
    regex:
      /\b(api[_-]?key|client[_-]?secret|password|bearer[_-]?token)\s*[:=]\s*["'](?!(?:Enter your password|\$\{[a-z_]\w*\})["'])[^"'\r\n]{12,}["']/i,
  },
];

/** With `knownFormats`, skip the rule that guesses from a name such as `password`. */
export function hasSecret(text: string, knownFormats = false) {
  return SECRET_PATTERNS.some((p) =>
    !(knownFormats && p.code === "secret.hardcoded-assignment") && p.regex.test(text)
  );
}
const COMMENT_LINE = /^\s*(\/\/|#|\/\*|\*|--)/;
const TECHNICAL_STANDARD_PREFIX =
  /^(SHA|UTF|RFC|ISO|PKCS|ES|RS|HS|TLS|SSL|HTTP|WCAG|ARIA|OIDC|NIST|ANSI|IEEE|ASCII|BASE|HMAC|AES|ECDSA|ED)$/i;
const TICKET_REF_RE = /\b(([A-Z]{2,8})-\d+|PR\s*#\d+)\b/g;

function hasTicketReference(text: string): boolean {
  for (const match of text.matchAll(TICKET_REF_RE)) {
    const prefix = match[2];
    if (!prefix || !TECHNICAL_STANDARD_PREFIX.test(prefix)) {
      return true;
    }
  }
  return false;
}

const HISTORY_COMMENT_PATTERNS: Array<{ code: string; message: string; regex: RegExp }> = [
  {
    code: "comment.historical-narrative",
    message:
      "Check whether the workaround is still needed. Fix its cause or explain the current constraint.",
    regex:
      /\b(previously|(?<!\b(?:is|are|be|been|being) )used to|old behavio(u)?r|was changed from|temporary (hack|workaround)|kept for now|fine for now)\b/i,
  },
];

const LINT_SUPPRESSION_RE =
  /^(?:#pragma\s+warning\s+disable\b|#\[allow\()|(?:\/\/|\/\*+|^\*)\s*(?:@ts-ignore|@ts-expect-error|eslint-disable|nolint)\b/i;

function hasLintSuppression(line: string) {
  // A quoted directive can be a fixture. Preserve trailing comments after string literals.
  const unquoted = line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, " ");
  return LINT_SUPPRESSION_RE.test(unquoted);
}

const SENSITIVE_PATH_PATTERNS: Array<{ reason: string; regex: RegExp; triggersTla: boolean }> = [
  {
    reason: "database migration/schema",
    regex: /(^|\/)(migrations?|prisma|drizzle|sql)\//i,
    triggersTla: true,
  },
  {
    reason: "auth/security boundary",
    regex: /(^|\/)(auth|security|permissions?|oauth|session|crypto|token)(?=\/|[._-]|$)/i,
    triggersTla: true,
  },
  {
    reason: "event-driven outbox/projection/consumer",
    regex:
      /(^|\/)(outbox|projections?|consumers?|subscribers?|event_?store|event_?bus)(?=\/|[._-]|$)/i,
    triggersTla: true,
  },
  {
    reason: "formal lifecycle/state machine",
    regex: /(^|\/)(formal|lifecycle|state_machine)(?=\/|[._-]|$)/i,
    triggersTla: true,
  },
];

// Exclude generated dependency churn only from size thresholds. All content
// and all paths still go through the other review and security checks.
export function dependencyLockfile(file: string) {
  return /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|deno\.lock|Cargo\.lock|go\.sum|go\.work\.sum|composer\.lock|Gemfile\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|pdm\.lock|Podfile\.lock|Package\.resolved|packages\.lock\.json|gradle\.lockfile|pubspec\.lock|mix\.lock)$/i
    .test(file);
}
const PROSE_EXTENSION = /\.(?:md|markdown|rst|adoc)$/i;

/** Scan all added text for secrets. Comment findings are advisory. */
export function runHygieneCheck(raw: z.input<typeof HygieneCheckInput>): HygieneCheckResult {
  const input = HygieneCheckInput.parse(raw);
  const findings: HygieneFinding[] = [];

  let sourceCodeLines = 0;
  let sourceCommentLines = 0;

  for (const entry of input.addedLines) {
    for (const pat of SECRET_PATTERNS) {
      if (pat.regex.test(entry.text)) {
        findings.push({
          category: "secret",
          severity: "error",
          code: pat.code,
          message: `Potential ${pat.label} detected in added content.`,
          file: entry.file,
          line: entry.line,
        });
      }
    }

    if (PROSE_EXTENSION.test(entry.file) || /\.(?:txt|html)$/i.test(entry.file)) continue;
    const trimmed = entry.text.trim();
    if (!trimmed) continue;

    if (hasLintSuppression(trimmed)) {
      findings.push({
        category: "comment-hygiene",
        severity: "warning",
        code: "comment.lint-suppression",
        message: "Check the suppressed diagnostic and fix the underlying issue where possible.",
        file: entry.file,
        line: entry.line,
      });
    }

    if (COMMENT_LINE.test(trimmed)) {
      sourceCommentLines++;
      if (hasTicketReference(trimmed)) {
        findings.push({
          category: "comment-hygiene",
          severity: "warning",
          code: "comment.ticket-reference",
          message:
            "Keep ticket references in the commit or PR. Explain the current constraint here.",
          file: entry.file,
          line: entry.line,
        });
      }
      for (const pat of HISTORY_COMMENT_PATTERNS) {
        if (pat.regex.test(trimmed)) {
          findings.push({
            category: "comment-hygiene",
            severity: "warning",
            code: pat.code,
            message: pat.message,
            file: entry.file,
            line: entry.line,
          });
        }
      }
    } else {
      sourceCodeLines++;
    }
  }

  const totalSourceLines = sourceCodeLines + sourceCommentLines;
  if (totalSourceLines >= 20) {
    const ratio = sourceCommentLines / totalSourceLines;
    if (ratio > input.maxCommentRatio) {
      findings.push({
        category: "comment-hygiene",
        severity: "warning",
        code: "comment.bloat-ratio",
        message: `Added code is ${Math.round(ratio * 100)}% comments (threshold ${
          Math.round(input.maxCommentRatio * 100)
        }%). Review repeated narration and move general guidance to developer docs.`,
      });
    }
  }

  let scopeUpgradeRequired = false;
  let upgradedComplexity = input.declaredComplexity;
  let upgradedRequireTla = false;
  const fileCount = input.changedFiles.filter((path) => !dependencyLockfile(path)).length;
  const churn = input.addedLines.reduce(
    (total, l) => total + Number(!dependencyLockfile(l.file)),
    input.deletedLines,
  );
  if (
    (input.declaredComplexity === "xs" && (fileCount > 5 || churn > 150)) ||
    (input.declaredComplexity === "small" && (fileCount > 20 || churn > 750))
  ) {
    scopeUpgradeRequired = true;
    upgradedComplexity = "medium";
    findings.push({
      category: "scope-upgrade",
      severity: "info",
      code: "scope.diff-size",
      message: "Medium review required for " + fileCount + " files and " + churn +
        " changed lines.",
    });
  }

  for (const file of input.changedFiles) {
    if (PROSE_EXTENSION.test(file)) continue;
    for (const pat of SENSITIVE_PATH_PATTERNS) {
      if (pat.regex.test(file)) {
        if (pat.triggersTla) upgradedRequireTla = true;
        if (input.declaredComplexity === "xs") {
          scopeUpgradeRequired = true;
          upgradedComplexity = "medium";
          findings.push({
            category: "scope-upgrade",
            severity: "info",
            code: "scope.auto-upgraded",
            message:
              `Changed file "${file}" touches ${pat.reason}. Medium review coverage is required. Check the formal risk receipt.`,
            file,
          });
        }
        break;
      }
    }
  }

  const secretFindings = findings.filter((f) => f.category === "secret").length;
  const commentFindings = findings.filter((f) => f.category === "comment-hygiene").length;

  return {
    passed: secretFindings === 0,
    secretFindings,
    commentFindings,
    scopeUpgradeRequired,
    upgradedComplexity,
    upgradedRequireTla,
    findings,
  };
}
