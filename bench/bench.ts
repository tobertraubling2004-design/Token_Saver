/**
 * Measures real output sizes: what Claude Code's built-in tools would put into the context
 * versus what token-saver returns, on real repositories, logs and JSON files.
 *
 *   npm run bench -- --repos <dir...> [--logs <file...>] [--json <file...>] [--v1 <dist dir>]
 *
 * Tokens are counted with the o200k BPE tokenizer (gpt-tokenizer) as a stand-in: Claude's tokenizer
 * is not public, so absolute numbers differ, but the ratios are what matter here.
 * Baselines are deliberately conservative (cheaper than the real built-in output):
 *   Read  = "<n>\t<line>" per line, first 2000 lines, at most 25k tokens (the Read tool's limits)
 *   Grep  = `rg -n` output, case-sensitive literal, first 250 lines (Grep's default head_limit)
 *   Bash  = raw output, at most 30,000 characters (Claude Code truncates Bash output there)
 *   git   = `git diff` with default context, as Bash output (same 30,000 cap)
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { encode } from 'gpt-tokenizer';
import * as v2 from '../src/tools.js';
import { outline, supportsOutline } from '../src/outline.js';
import { walk } from '../src/fsutil.js';

type Tools = typeof v2;
const argv = process.argv.slice(2);
const list = (flag: string): string[] => {
  const i = argv.indexOf(flag);
  if (i < 0) return [];
  const out: string[] = [];
  for (let j = i + 1; j < argv.length && !argv[j]!.startsWith('--'); j++) out.push(argv[j]!);
  return out;
};
const repos = list('--repos').map((p) => realpathSync(p));
const logs = list('--logs').map((p) => realpathSync(p));
const jsons = [...list('--json'), ...list('--data')].map((p) => realpathSync(p));
const tests = list('--tests').map((p) => realpathSync(p));
const v1Dir = list('--v1')[0];
const v1: Tools | undefined = v1Dir ? await import(path.resolve(v1Dir, 'tools.js')) : undefined;

const T = (s: string): number => encode(s).length;
const readBaseline = (text: string): number => {
  const lines = text.replace(/\r\n/g, '\n').split('\n').slice(0, 2000);
  return Math.min(25_000, T(lines.map((l, i) => `${i + 1}\t${l.slice(0, 2000)}`).join('\n')));
};

interface Row { scenario: string; n: number; base: number; v1?: number; v2: number }
const rows: Row[] = [];
const misses = { v1: 0, v2: 0, gdOutline1: 0, gdOutline2: 0, gdFiles: 0 };
const add = (scenario: string, base: number, newT: number, oldT?: number): void => {
  let r = rows.find((x) => x.scenario === scenario);
  if (!r) rows.push((r = { scenario, n: 0, base: 0, v2: 0, ...(v1 ? { v1: 0 } : {}) }));
  r.n += 1;
  r.base += base;
  r.v2 += newT;
  if (r.v1 !== undefined && oldT !== undefined) r.v1 += oldT;
};
const safe = async (f: () => Promise<string>): Promise<string> => {
  try {
    return await f();
  } catch (e) {
    return String(e);
  }
};

for (const root of repos) {
  const name = path.basename(root);
  // Source files with >= 150 lines and at least one function: sample up to 40 evenly.
  const candidates: Array<{ rel: string; sym: string; lines: number }> = [];
  for await (const f of walk(root, root)) {
    if (!supportsOutline(f.rel) || f.rel.endsWith('.md') || f.size > 400_000) continue;
    const text = readFileSync(f.abs, 'utf8');
    const lines = text.split('\n');
    if (lines.length < 150) continue;
    const fns = outline(f.rel, lines).filter((s) => s.kind === 'function' || s.kind === 'method');
    if (fns.length === 0) continue;
    candidates.push({ rel: f.rel, sym: fns[Math.floor(fns.length / 2)]!.name, lines: lines.length });
  }
  const step = Math.max(1, candidates.length / 40);
  const sample = Array.from({ length: Math.min(40, candidates.length) }, (_, i) => candidates[Math.floor(i * step)]!);
  for (const c of sample) {
    const text = readFileSync(path.join(root, c.rel), 'utf8');
    const base = readBaseline(text);
    const o2 = T(await v2.fileOutline(root, { path: c.rel }));
    const r2 = await safe(() => v2.readSymbol(root, { path: c.rel, symbol: c.sym, maxLines: 120 }));
    const s2 = T(r2);
    if (/not (?:found )?in /.test(r2)) misses.v2 += 1;
    const o1 = v1 ? T(await v1.fileOutline(root, { path: c.rel })) : undefined;
    const r1 = v1 ? await safe(() => v1.readSymbol(root, { path: c.rel, symbol: c.sym, maxLines: 120 })) : '';
    const s1 = v1 ? T(r1) : undefined;
    if (v1 && /not found in /.test(r1)) misses.v1 += 1;
    add(`Understand a file (outline vs Read)`, base, o2, o1);
    add(`Read one function (outline + read_symbol vs Read)`, base, o2 + s2, o1 !== undefined ? o1 + s1! : undefined);
    // Honest edit path: Claude Code's Edit needs a prior Read, so add a Read of just that range.
    add(`Edit one function (outline + read_symbol + partial Read)`, base, o2 + 2 * s2, o1 !== undefined ? o1 + 2 * s1! : undefined);
  }
  // Search: 10 symbol names as literal, case-sensitive queries.
  for (const c of sample.slice(0, 10)) {
    let rg = '';
    try {
      rg = execFileSync('rg', ['-n', '-F', '--', c.sym, root], { encoding: 'utf8', maxBuffer: 64 << 20 });
    } catch (e) {
      rg = (e as { stdout?: string }).stdout ?? '';
    }
    const base = T(rg.split('\n').slice(0, 250).join('\n').replaceAll(`${root}/`, ''));
    const q = { query: c.sym, regex: false, caseSensitive: true, maxResults: 30, context: 0 };
    add(`Search a symbol (search_compact vs Grep)`, base, T(await v2.searchCompact(root, q)), v1 ? T(await v1.searchCompact(root, q)) : undefined);
  }
  // Callers: who calls these functions, vs a Grep for `name(`.
  for (const c of sample.slice(0, 10)) {
    const name = c.sym.replace(/^.*(?:::|\.)/, '');
    if (!/^[\w$]+$/.test(name)) continue;
    let rg = '';
    try {
      rg = execFileSync('rg', ['-n', '--', `\\b${name}\\s*\\(`, root], { encoding: 'utf8', maxBuffer: 64 << 20 });
    } catch (e) {
      rg = (e as { stdout?: string }).stdout ?? '';
    }
    const base = T(rg.split('\n').slice(0, 250).join('\n').replaceAll(`${root}/`, ''));
    add(`Find callers (callers vs Grep)`, base, T(await v2.callers(root, { symbol: name, maxResults: 40 })));
  }
  // Review the last commits: compact diff vs plain git diff.
  for (let i = 0; i < 10; i++) {
    let raw = '';
    try {
      raw = execFileSync('git', ['-C', root, 'diff', `HEAD~${i + 1}`, `HEAD~${i}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
    } catch {
      break;
    }
    if (raw.trim() === '') continue;
    const r = await v2.gitDiffTool(root, { ref: `HEAD~${i + 1}..HEAD~${i}`, staged: false, stat: false, maxLines: 200 });
    add(`Review a commit (git_diff vs git diff)`, T(raw.slice(0, 30_000)), T(r.text));
  }
  // Re-reading an unchanged file: the cache answers with one line.
  for (const c of sample) {
    const text = readFileSync(path.join(root, c.rel), 'utf8');
    add(`Re-read an unchanged file (cache vs Read)`, readBaseline(text), T(`${c.rel}: unchanged since your last file_outline call. Call again for the full text.`));
  }
  console.error(`${name}: ${candidates.length} candidate files, ${sample.length} sampled`);
}

for (const file of logs) {
  const text = readFileSync(file, 'utf8');
  const base = T(text.slice(0, 30_000));
  const root = path.dirname(file);
  const p = path.basename(file);
  add(`Log / command output (digest vs Bash)`, base, T(await v2.digestLog(root, { path: p, maxLines: 60 })), v1 ? T(await v1.digestLog(root, { path: p, maxLines: 60 })) : undefined);
}

for (const file of tests) {
  const text = readFileSync(file, 'utf8');
  add(`Test output (digest vs Bash)`, T(text.slice(0, 30_000)), T(await v2.digestLog(path.dirname(file), { path: path.basename(file), maxLines: 60 })));
}

for (const file of jsons) {
  const text = readFileSync(file, 'utf8');
  const root = path.dirname(file);
  const p = path.basename(file);
  add(`Data structure: JSON/YAML/CSV (data_shape vs Read)`, readBaseline(text), T(await v2.jsonShapeTool(root, { path: p })), v1 ? T(await safe(() => v1.jsonShapeTool(root, { path: p }))) : undefined);
}

const pct = (a: number, b: number): string => `${Math.round((1 - a / b) * 100)}%`;
const k = (n: number): string => (n >= 10_000 ? `${Math.round(n / 1000)}k` : n.toLocaleString('en'));
console.log(`| Scenario | Cases | Built-in tools | token-saver${v1 ? ' 1.0' : ''}${v1 ? ' | token-saver 1.1' : ''} | Saved |`);
console.log(`| --- | ---: | ---: | ---: |${v1 ? ' ---: |' : ''} ---: |`);
let tb = 0;
let tn = 0;
for (const r of rows) {
  tb += r.base;
  tn += r.v2;
  console.log(`| ${r.scenario} | ${r.n} | ${k(r.base)} | ${v1 ? `${k(r.v1!)} | ` : ''}${k(r.v2)} | **${pct(r.v2, r.base)}** |`);
}
console.log(`\nread_symbol could not find the function: ${v1 ? `1.0 in ${misses.v1}, ` : ''}1.1 in ${misses.v2} of ${rows[1]?.n ?? 0} cases.`);
