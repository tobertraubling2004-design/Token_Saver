const IMPORTANT = /\b(error|errors|fail(?:ed|ure)?|exception|fatal|panic|traceback|critical|warn(?:ing)?|assert(?:ion)?|denied|refused|timeout|cannot|can't|undefined|segfault)\b/i;

/** Replace volatile parts (numbers, hex, timestamps, ids) so repeated messages group together. */
export function normalizeLine(line: string): string {
  return line
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<ts>')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '<time>')
    .replace(/0x[0-9a-f]+/gi, '<hex>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\d+/g, '<n>')
    .trim();
}

export interface Group {
  first: string;
  count: number;
  firstLine: number;
  important: boolean;
}

export interface DigestResult {
  text: string;
  totalLines: number;
  groups: number;
  important: number;
}

export function digest(input: string, maxLines: number): DigestResult {
  const lines = input.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && (lines[lines.length - 1] ?? '').trim() === '') lines.pop();
  const groups = new Map<string, Group>();
  lines.forEach((raw, i) => {
    if (raw.trim() === '') return;
    const key = normalizeLine(raw);
    const g = groups.get(key);
    if (g) g.count += 1;
    else groups.set(key, { first: raw.replace(/\x1b\[[0-9;]*m/g, '').trimEnd(), count: 1, firstLine: i + 1, important: IMPORTANT.test(raw) });
  });

  const all = [...groups.values()];
  const important = all.filter((g) => g.important);
  const headN = 4;
  const tailN = 6;
  const picked = new Set<Group>([...all.slice(0, headN), ...all.slice(-tailN)]);
  // Spend the remaining budget on important groups, most frequent first.
  const budget = Math.max(0, maxLines - picked.size - 2);
  for (const g of [...important].sort((a, b) => b.count - a.count || a.firstLine - b.firstLine).slice(0, budget)) picked.add(g);

  const index = new Map(all.map((g, i) => [g, i]));
  const ordered = [...picked].sort((a, b) => a.firstLine - b.firstLine).slice(0, maxLines);
  const out: string[] = [];
  let prev = -1;
  for (const g of ordered) {
    const at = index.get(g) as number;
    if (prev >= 0 && at > prev + 1) out.push('…'); // patterns left out here
    prev = at;
    const t = g.first.trim();
    const text = t.length > 200 ? `${t.slice(0, 200)}…` : t;
    out.push(`${g.firstLine}${g.count > 1 ? ` ×${g.count}` : ''} ${text}`);
  }
  const skipped = all.length - ordered.length;
  const summary = `${lines.length} lines, ${all.length} patterns, ${important.length} err/warn` + (skipped > 0 ? `, ${skipped} omitted` : '');
  return { text: `${summary}\n${out.join('\n')}`, totalLines: lines.length, groups: all.length, important: important.length };
}
