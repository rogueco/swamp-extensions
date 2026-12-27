// Recognize migration calls separately from SQL so UI copy such as "drag and
// drop columns" does not become an owner decision.
const destructiveMigration =
  /\b(?:drop_?(?:table|column|database|schema|index|constraint|view|foreign|unique)s?(?:_?if_?exists)?|drop_?if_?exists|remove_?(?:column|field|index)|delete_?model|truncate_?table)\s*(?:\(|:\w|["'`])/i;

// Only exempt a complete single-key predicate. A WHERE in another statement,
// a subquery, OR condition or tautology does not bound the outer delete.
const keyedDelete =
  /^\s+(?:only\s+)?[\w$.]+(?:\s+(?:as\s+)?\w+)?\s+where\s+(?:\w+\.)?id\s*=\s*(?:\$\d+|[?]|%s|[:@]\w+|\d+|'[a-f0-9-]+')\s*(?=;|["'`]|$)/i;

export function destructiveChange(text: string) {
  if (destructiveMigration.test(text)) return true;
  // A SQL comment parser alone discards commands after --dbname or --execute.
  // Preserve long options for the first pass, then check split SQL keywords too.
  const source = text.replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/\bimport\s+(?:type\s+)?Delete\s+from\s+(?=["'])/gi, " ");
  const sql = source.replace(/--(?![\w-])[^\r\n]*/g, " ");
  return destructiveStatement(sql) ||
    (/--[\w-]/.test(source) && destructiveStatement(source.replace(/--[^\r\n]*/g, " ")));
}

function destructiveStatement(text: string) {
  const sql = text.replace(/\s+/g, " ");
  for (const match of sql.matchAll(/\bdelete\s+(?:\w+\s+)?from\b/gi)) {
    const tail = sql.slice(match.index! + match[0].length);
    if (!keyedDelete.test(tail)) return true;
  }
  const words = sql.replace(/["`\[\]]/g, " ").replace(/\s+/g, " ");
  return /\bdrop\s+(?:(?:temporary|temp|materialized)\s+)?(?:table|database|schema|column|view|partition|index|constraint)\b/i
    .test(words) ||
    /\bdrop\s+(?:the\s+)?[\w.]+\s+(?:tables?|databases?|schemas?|columns?|views?|partitions?|indexes?|constraints?)\b/i
      .test(words) ||
    /\balter\s+table\b[^;]*\bdrop\b/i.test(words) ||
    /\btruncate\s+(?:table\b|(?:only\s+)?[\w.]+(?=\s*(?:;|,|[)']|$|\b(?:restart|continue|cascade|restrict)\b)))/i
      .test(words) ||
    /\b(?:delete|erase|purge|wipe|remove)\s+(?:all|every)\s+(?:\w+\s+)?(?:rows?|records?|data)\b/i
      .test(words);
}
