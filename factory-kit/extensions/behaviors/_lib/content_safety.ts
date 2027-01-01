// Recognize migration calls separately from SQL so UI copy such as "drag and
// drop columns" does not become an owner decision.
const destructiveMigration =
  /\b(?:drop_?(?:table|column|database|schema|index|constraint|view|foreign|unique)s?(?:_?if_?exists)?|drop_?if_?exists|remove_?(?:column|field|index)|delete_?model|truncate_?table)\s*(?:\(|:\w|["'`])/gi;

// Only exempt a complete single-key predicate. A WHERE in another statement,
// a subquery, OR condition or tautology does not bound the outer delete.
const keyedDelete =
  /^\s+(?:only\s+)?[\w$.]+(?:\s+(?:as\s+)?\w+)?\s+where\s+(?:\w+\.)?id\s*=\s*(?:\$\d+|[?]|%s|[:@]\w+|\d+|'[a-f0-9-]+')\s*(?=;|["'`]|$)/i;

const destructiveWords = [
  /\bdrop\s+(?:(?:temporary|temp|materialized)\s+)?(?:table|database|schema|column|view|partition|index|constraint)\b/gi,
  /\bdrop\s+(?:the\s+)?[\w.]+\s+(?:tables?|databases?|schemas?|columns?|views?|partitions?|indexes?|constraints?)\b/gi,
  /\balter\s+table\b[^;]*\bdrop\b/gi,
  /\btruncate\s+(?:table\b|(?:only\s+)?[\w.]+(?=\s*(?:;|,|[)']|$|\b(?:restart|continue|cascade|restrict)\b)))/gi,
  /\b(?:delete|erase|purge|wipe|remove)\s+(?:all|every)\s+(?:\w+\s+)?(?:rows?|records?|data)\b/gi,
];

type Span = { start: number; end: number };

const spans = (text: string, pattern: RegExp): Span[] =>
  [...text.matchAll(pattern)].map((m) => ({ start: m.index, end: m.index + m[0].length }));

// Blanking text instead of cutting it keeps every match at its place in the file.
const blank = (text: string) => text.replace(/[^\n]/g, " ");

export function destructiveChange(text: string) {
  return destructiveSpans(text).length > 0;
}

function destructiveSpans(text: string) {
  // A SQL comment parser alone discards commands after --dbname or --execute.
  // Preserve long options for the first pass, then check split SQL keywords too.
  const source = text.replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/\bimport\s+(?:type\s+)?Delete\s+from\s+(?=["'])/gi, blank);
  const found = [
    ...spans(text, destructiveMigration),
    ...statementSpans(source.replace(/--(?![\w-])[^\r\n]*/g, blank)),
    ...(/--[\w-]/.test(source) ? statementSpans(source.replace(/--[^\r\n]*/g, blank)) : []),
  ];
  const longest = new Map<number, number>();
  for (const { start, end } of found) longest.set(start, Math.max(end, longest.get(start) ?? 0));
  return [...longest].map(([start, end]) => ({ start, end }));
}

function statementSpans(sql: string) {
  const words = sql.replace(/["`\[\]]/g, " ");
  return [
    ...spans(sql, /\bdelete\s+(?:\w+\s+)?from\b/gi)
      .filter(({ end }) => !keyedDelete.test(sql.slice(end))),
    ...destructiveWords.flatMap((pattern) => spans(words, pattern)),
  ];
}

const container =
  /^\s*(?:(?:export|default|public|private|protected|internal|abstract|final|sealed|static|partial|open|data|pub|declare|@\w+)\s+)*(?:class|struct|interface|extension|impl|module|namespace|actor|trait|enum|object|protocol)\b/;
const indent = (line: string) => line.search(/\S/);

// The whole function around a line, found by indentation. A class is not a function.
function enclosing(lines: string[], line: number) {
  let first = line, last = line;
  for (let i = line - 1; i >= 0 && indent(lines[first]) > 0; i--) {
    if (!lines[i].trim() || indent(lines[i]) >= indent(lines[first])) continue;
    if (container.test(lines[i])) break;
    first = i;
  }
  if (first === line) return { first, last };
  const inside = (text: string) => !text.trim() || indent(text) > indent(lines[first]);
  while (last < lines.length - 1 && inside(lines[last + 1])) last++;
  if (/^\s*(?:[)}\]]|end\b)/.test(lines[last + 1] ?? "")) last++;
  return { first, last };
}

// Each destructive statement with the lines that decide what it does: all of the statement
// and the function that runs it, and everything beside them up to a blank line.
function statementsInContext(lines: string[]) {
  const text = lines.join("\n");
  const starts = [0];
  for (const line of lines) starts.push(starts.at(-1)! + line.length + 1);
  const lineAt = (offset: number) => starts.findLastIndex((start) => start <= offset);
  return destructiveSpans(text).map(({ start, end }) => {
    let top = lineAt(start);
    while (top > 0 && lines[top - 1].trim()) top--;
    // SQL inside a string ends with the string. Other SQL ends at a semicolon.
    const lead = text.slice(starts[top], start);
    const quote = ["`", '"', "'"].find((mark) => lead.split(mark).length % 2 === 0);
    const open = start ? text.lastIndexOf(quote ?? ";", start - 1) : -1;
    const close = text.indexOf(quote ?? ";", end);
    const around = enclosing(lines, lineAt(quote ? open : start));
    let first = Math.min(top, around.first, open < 0 ? 0 : lineAt(open));
    let last = Math.max(lineAt(end - 1), around.last, close < 0 ? lines.length - 1 : lineAt(close));
    while (first > 0 && lines[first - 1].trim()) first--;
    while (last < lines.length - 1 && lines[last + 1].trim()) last++;
    return { first, last, text: lines.slice(first, last + 1).join("\n") };
  });
}

// Takes one file of a whole-file diff. A statement is old only if the file already had it with
// the same lines around it, and the change left those lines where they were.
export function destructiveDiff(rows: string[]) {
  const before: string[] = [], after: string[] = [], added = new Set<number>();
  for (const row of rows) {
    if (row.startsWith("+")) added.add(after.length);
    if (/^[ -]/.test(row)) before.push(row.slice(1));
    if (/^[ +]/.test(row)) after.push(row.slice(1));
  }
  const statements = statementsInContext(after);
  const old = statements.length ? statementsInContext(before).map((s) => s.text) : [];
  const changed = statements.some(({ first, last, text }) => {
    for (let line = first; line <= last; line++) if (added.has(line)) return true;
    const match = old.indexOf(text);
    if (match < 0) return true;
    old.splice(match, 1);
    return false;
  });
  return { present: statements.length > 0, changed };
}
