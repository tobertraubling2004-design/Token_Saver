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

// ───────────────────────── test runner output ─────────────────────────

/** Summary lines of common runners: vitest/jest, mocha, pytest, go test, cargo test, unittest, rspec, phpunit, gdUnit/GUT. */
const SUMMARY =
  /^\s*(?:Tests?(?: Files)?:?\s+.*\b(?:passed|failed)\b|Test Suites:|\d+ (?:passing|failing|pending)\b|=+ .*\b(?:passed|failed|errors?)\b.* in [\d.]+s|(?:ok|FAIL)\s+\S+\s+[\d.]+s$|test result: |Ran \d+ tests? in |FAILED \(.*\)$|OK(?: \(.*\))?$|\d+ examples?, \d+ failures?|Tests: \d+, Assertions: |Totals?:?\s+.*\b(?:passed|failed)\b)/i;
/** Start of a failure report. */
const FAIL_START =
  /^\s*(?:FAIL\b|FAILED\b|×|✗|✕|✘|\d+\) |--- FAIL:|_{3,} .* _{3,}|E\s{2,}|ERROR:|thread '.*' panicked|failures:$|AssertionError|Error: |\[FAIL\]|not ok \d+)/;
const PASS = /^\s*(?:✓|✔|√|PASS\b|ok \d+|ok\s+\S+\s+[\d.]+s|test .* \.\.\. ok$|\S+::\S+ PASSED|\.+$)/;
const NOISE_FRAME = /^\s*(?:at .*(?:node_modules|node:internal)|❯ .*node_modules)/;

export function looksLikeTests(lines: string[]): boolean {
  return lines.some((l) => SUMMARY.test(l.replace(/\x1b\[[0-9;]*m/g, '')));
}

/** Keep failures (with up to 10 lines of detail each, minus library stack frames) and the summary; drop passes. */
export function testDigest(input: string, maxLines: number): DigestResult {
  const lines = input.replace(/\r\n/g, '\n').split('\n').map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').trimEnd());
  const out: string[] = [];
  const seen = new Set<string>();
  let failures = 0;
  let passes = 0;
  for (let i = 0; i < lines.length && out.length < maxLines; i++) {
    const l = lines[i] as string;
    if (PASS.test(l)) {
      passes += 1;
      continue;
    }
    if (!FAIL_START.test(l)) continue;
    const key = l.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    failures += 1;
    out.push(`${i + 1} ${l.trim().slice(0, 200)}`);
    let taken = 0;
    let blanks = 0;
    for (let j = i + 1; j < lines.length && taken < 10 && out.length < maxLines; j++) {
      const d = lines[j] as string;
      blanks = d.trim() === '' ? blanks + 1 : 0;
      if (blanks >= 2) break;
      if (PASS.test(d) || SUMMARY.test(d) || (FAIL_START.test(d) && !/^\s*(?:E\s{2,}|Error: |AssertionError)/.test(d))) break;
      if (d.trim() === '' || NOISE_FRAME.test(d)) continue;
      out.push(`  ${d.trim().slice(0, 200)}`);
      taken += 1;
      i = j;
    }
  }
  const summary = lines.filter((l) => SUMMARY.test(l)).map((l) => l.trim());
  const head = `test output: ${lines.length} lines, ${failures} failure blocks, ${passes} passing lines dropped`;
  const text = [head, ...out, ...(summary.length > 0 ? ['summary:', ...[...new Set(summary)].slice(-6)] : [])].join('\n');
  return { text, totalLines: lines.length, groups: failures, important: failures };
}

/** Test output gets the failure filter, everything else the pattern digest. */
export function smartDigest(input: string, maxLines: number): DigestResult {
  const lines = input.replace(/\r\n/g, '\n').split('\n');
  return looksLikeTests(lines) ? testDigest(input, maxLines) : digest(input, maxLines);
}
