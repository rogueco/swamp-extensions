import { z } from "npm:zod@4.3.6";

export const DiagramKind = z.enum(["sequence", "state", "flow", "domain"]);
export type DiagramKind = z.infer<typeof DiagramKind>;

export const NoDiagramReason = z.enum([
  "copy-only",
  "config-value-only",
  "test-only",
  "rename-only",
  "single-expression-fix",
]);

export const DiagramNode = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,23}$/),
  label: z.string().trim().min(1).max(60),
  path: z.string().trim().optional(),
});

export const DiagramEdge = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  label: z.string().trim().min(1).max(60),
});

export const ExplainerSpec = z.object({
  kind: z.enum([...DiagramKind.options, "none"]),
  noDiagramReason: NoDiagramReason.nullable().optional(),
  nodes: z.array(DiagramNode).max(12).default([]),
  edges: z.array(DiagramEdge).max(16).default([]),
  lines: z.array(z.string().trim().min(1).max(240)).max(5).default([]),
});
export type ExplainerSpec = z.infer<typeof ExplainerSpec>;

function sanitizeLabel(text: string): string {
  return text
    .replaceAll('"', "'")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("<", "(")
    .replaceAll(">", ")")
    .replaceAll(";", ",")
    .trim();
}

/** Return a reason when the optional diagram cannot be rendered. */
export function renderMermaidSection(raw: unknown): {
  markdown: string | null;
  reason?: string;
} {
  const parsed = ExplainerSpec.safeParse(raw);
  if (!parsed.success) {
    return {
      markdown: null,
      reason: `invalid explainer spec: ${parsed.error.issues[0]?.message ?? "parse error"}`,
    };
  }

  const spec = parsed.data;
  if (spec.kind === "none") {
    return {
      markdown: null,
      reason: spec.noDiagramReason ?? "none",
    };
  }

  if (spec.nodes.length === 0 || spec.edges.length === 0) {
    return {
      markdown: null,
      reason: "diagram requires at least one node and one edge",
    };
  }

  const nodeIds = new Set(spec.nodes.map((n) => n.id));
  for (const edge of spec.edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      return {
        markdown: null,
        reason: `edge references unknown node (${edge.from} -> ${edge.to})`,
      };
    }
  }

  const diagramLines: string[] = [];
  if (spec.kind === "sequence") {
    diagramLines.push("sequenceDiagram");
    for (const node of spec.nodes) {
      diagramLines.push(`  participant ${node.id} as ${sanitizeLabel(node.label)}`);
    }
    for (const edge of spec.edges) {
      diagramLines.push(`  ${edge.from}->>${edge.to}: ${sanitizeLabel(edge.label)}`);
    }
  } else if (spec.kind === "state") {
    diagramLines.push("stateDiagram-v2");
    for (const node of spec.nodes) {
      diagramLines.push(`  state "${sanitizeLabel(node.label)}" as ${node.id}`);
    }
    for (const edge of spec.edges) {
      diagramLines.push(`  ${edge.from} --> ${edge.to}: ${sanitizeLabel(edge.label)}`);
    }
  } else {
    diagramLines.push(spec.kind === "domain" ? "flowchart TD" : "flowchart LR");
    for (const node of spec.nodes) {
      diagramLines.push(`  ${node.id}["${sanitizeLabel(node.label)}"]`);
    }
    for (const edge of spec.edges) {
      diagramLines.push(`  ${edge.from} -->|"${sanitizeLabel(edge.label)}"| ${edge.to}`);
    }
  }

  const parts = [
    "## How it works",
    "",
    "_Generated from the reviewed diff._",
    "",
    "```mermaid",
    ...diagramLines,
    "```",
  ];

  if (spec.lines.length > 0) {
    parts.push("");
    for (const line of spec.lines) {
      parts.push(`- ${line}`);
    }
  }

  return { markdown: parts.join("\n") };
}
