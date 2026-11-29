import { promises as fs } from 'node:fs';
import path from 'node:path';
import { smartDigest } from './digest.js';
import { clip, fmtTokens, MAX_BIG_BYTES, isBinaryName, MAX_SEARCH_BYTES, readText, resolveInside, ToolError, tokensFromChars, walk } from './fsutil.js';
import { parseAllDocuments } from 'yaml';
import { csvShape } from './csv.js';
import { compactDiff, gitDiff } from './diff.js';
import { jsonShape } from './jsonshape.js';
import { blockEnd, outline, supportsOutline } from './outline.js';

const splitLines = (t: string): string[] => t.replace(/\r\n/g, '\n').split('\n');
const tok = (chars: number): number => tokensFromChars(chars);

/** One short footer that makes the saving visible. TOKEN_SAVER_QUIET=1 drops it. */
function saved(outChars: number, fullChars: number): string {
  if (process.env.TOKEN_SAVER_QUIET) return '';
  const o = tok(outChars);
  const f = tok(fullChars);
  if (f <= o) return '';
  return `\n[-${Math.round((1 - o / f) * 100)}%: ~${fmtTokens(o)} of ${fmtTokens(f)} tok]`;
}

// ───────────────────────── project_map ─────────────────────────

interface Node {
  name: string;
  isDir: boolean;
  tokens: number;
  files: number;
  children: Map<string, Node>;
}

export async function projectMap(root: string, input: { path?: string | undefined; depth: number; maxPerDir: number }): Promise<string> {
  const start = await resolveInside(root, input.path);
  const stat = await fs.stat(start.abs);
  if (!stat.isDirectory()) return `${start.rel} ~${fmtTokens(tok(stat.size))} tok`;
  const top: Node = { name: start.rel, isDir: true, tokens: 0, files: 0, children: new Map() };
  for await (const f of walk(start.abs, root)) {
    const parts = path.relative(start.abs, f.abs).split(path.sep);
    let node = top;
    const t = tok(f.size);
    node.tokens += t;
    node.files += 1;
    parts.forEach((part, i) => {
      const isDir = i < parts.length - 1;
      let child = node.children.get(part);
      if (!child) {
        child = { name: part, isDir, tokens: 0, files: 0, children: new Map() };
        node.children.set(part, child);
      }
      child.tokens += t;
      child.files += 1;
      node = child;
    });
  }
  const lines: string[] = [];
  const render = (n: Node, indent: string, depth: number): void => {
    const kids = [...n.children.values()].sort((a, b) => Number(b.isDir) - Number(a.isDir) || b.tokens - a.tokens || a.name.localeCompare(b.name));
    const shown = kids.slice(0, input.maxPerDir);
    for (const k of shown) {
      if (k.isDir) {
        lines.push(`${indent}${k.name}/ ${fmtTokens(k.tokens)} ${k.files}f`);
        if (depth + 1 < input.depth) render(k, indent + ' ', depth + 1);
      } else {
        lines.push(`${indent}${k.name} ${fmtTokens(k.tokens)}`);
      }
    }
    if (kids.length > shown.length) {
      const rest = kids.slice(shown.length);
      lines.push(`${indent}+${rest.length} more ${fmtTokens(rest.reduce((s, k) => s + k.tokens, 0))}`);
    }
  };
  render(top, '', 0);
  const head = `${top.name === '.' ? path.basename(root) : top.name}/ ~${fmtTokens(top.tokens)} tok ${top.files}f (numbers = tokens to read)`;
  return [head, ...lines].join('\n');
}

// ───────────────────────── file_outline ─────────────────────────

export async function fileOutline(root: string, input: { path: string }): Promise<string> {
  const f = await resolveInside(root, input.path);
  const text = await readText(f.abs, f.rel);
  const lines = splitLines(text);
  const header = `${f.rel} ${lines.length}L ~${fmtTokens(tok(text.length))} tok`;
  if (!supportsOutline(f.rel)) return `${header}\nno outline for this type; use search_compact or read_slice`;
  const syms = outline(f.rel, lines);
  if (syms.length === 0) return `${header}\nno declarations`;
  // Markdown: show what each section costs to read, so Claude can read only the part it needs.
  const isMd = /\.mdx?$/i.test(f.rel);
  const cost = (i: number): string => {
    if (!isMd) return '';
    const end = (syms[i + 1]?.line ?? lines.length + 1) - 1;
    return ` ~${fmtTokens(tok(lines.slice((syms[i] as { line: number }).line, end).join('\n').length))}`;
  };
  const body = syms.map((s, i) => `${s.line} ${s.sig}${cost(i)}`).join('\n');
  return `${header}\n${body}${saved(body.length, text.length)}`;
}

// ───────────────────────── read_slice / read_symbol ─────────────────────────

const MAX_SLICE = 400;

function numbered(lines: string[], from: number): string {
  return lines.map((l, i) => `${from + i}|${clip(l)}`).join('\n');
}

export async function readSlice(root: string, input: { path: string; startLine: number; endLine: number }): Promise<string> {
  const f = await resolveInside(root, input.path);
  const text = await readText(f.abs, f.rel);
  const lines = splitLines(text);
  if (input.startLine > lines.length) throw new ToolError(`${f.rel} has only ${lines.length} lines.`);
  const end = Math.min(input.endLine, lines.length, input.startLine + MAX_SLICE - 1);
  if (end < input.startLine) throw new ToolError('endLine must be >= startLine.');
  const body = numbered(lines.slice(input.startLine - 1, end), input.startLine);
  const note = end < input.endLine && end < lines.length ? `\n[capped at ${MAX_SLICE} lines; continue at ${end + 1}]` : '';
  return `${f.rel} ${input.startLine}-${end}/${lines.length}\n${body}${note}${saved(body.length, text.length)}`;
}

export async function readSymbol(root: string, input: { path: string; symbol: string; maxLines: number }): Promise<string> {
  const f = await resolveInside(root, input.path);
  const text = await readText(f.abs, f.rel);
  const lines = splitLines(text);
  const syms = outline(f.rel, lines);
  const wanted = input.symbol.toLowerCase();
  const exact = syms.filter((s) => s.name.toLowerCase() === wanted || s.name.toLowerCase().endsWith(`::${wanted}`) || s.name.toLowerCase().endsWith(`.${wanted}`));
  const matches = exact.length > 0 ? exact : syms.filter((s) => s.name.toLowerCase().includes(wanted));
  if (matches.length === 0) {
    const near = syms.slice(0, 15).map((s) => s.name).join(', ');
    throw new ToolError(`"${input.symbol}" not in ${f.rel}.${near ? ` Symbols: ${near}${syms.length > 15 ? ', …' : ''}` : ''}`);
  }
  const parts: string[] = [];
  let outChars = 0;
  for (const m of matches.slice(0, 3)) {
    const end = Math.min(blockEnd(f.rel, lines, m.line, input.maxLines), m.line + input.maxLines - 1);
    const body = numbered(lines.slice(m.line - 1, end), m.line);
    outChars += body.length;
    parts.push(`${f.rel} ${m.name} ${m.line}-${end}\n${body}`);
  }
  const more = matches.length > 3 ? `\n[+${matches.length - 3}: ${matches.slice(3, 8).map((s) => `${s.name}@${s.line}`).join(', ')}]` : '';
  return parts.join('\n\n') + more + saved(outChars, text.length);
}

// ───────────────────────── search_compact ─────────────────────────

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function globToRegExp(glob: string): RegExp {
  const re = glob
    .split('/')
    .map((seg) => seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*'))
    .join('/');
  return new RegExp(glob.includes('/') ? `^${re}$` : `(^|/)${re}$`, 'i');
}

/** Clip a long line to a window around the match instead of its start. */
function clipAround(line: string, re: RegExp, max = 160): string {
  const t = line.trim();
  if (t.length <= max) return t;
  const at = Math.max(0, t.search(re));
  const from = Math.max(0, Math.min(at - 40, t.length - max));
  return `${from > 0 ? '…' : ''}${t.slice(from, from + max)}${from + max < t.length ? '…' : ''}`;
}

/** Hits shown per file, so one noisy file cannot use up the whole budget. */
const PER_FILE = 8;

export async function searchCompact(
  root: string,
  input: { query: string; path?: string | undefined; regex: boolean; caseSensitive: boolean; glob?: string | undefined; maxResults: number; context: number },
): Promise<string> {
  const start = await resolveInside(root, input.path);
  let re: RegExp;
  try {
    re = new RegExp(input.regex ? input.query : escapeRe(input.query), input.caseSensitive ? '' : 'i');
  } catch (e) {
    throw new ToolError(`Invalid regular expression: ${e instanceof Error ? e.message : String(e)}`);
  }
  const globRe = input.glob ? globToRegExp(input.glob) : undefined;
  const stat = await fs.stat(start.abs);
  const files: AsyncIterable<{ abs: string; rel: string; size: number }> = stat.isDirectory()
    ? walk(start.abs, root)
    : (async function* () {
        yield { abs: start.abs, rel: start.rel, size: stat.size };
      })();

  const out: string[] = [];
  const unshown: string[] = [];
  let total = 0;
  let shown = 0;
  let filesWithHits = 0;
  let scanned = 0;
  for await (const f of files) {
    if (globRe && !globRe.test(f.rel)) continue;
    if (f.size > MAX_SEARCH_BYTES || isBinaryName(f.rel)) continue;
    let text: string;
    try {
      const buf = await fs.readFile(f.abs);
      if (buf.subarray(0, 4096).includes(0)) continue;
      text = buf.toString('utf8');
    } catch {
      continue;
    }
    scanned += 1;
    const lines = splitLines(text);
    const hits: number[] = [];
    lines.forEach((l, i) => {
      if (re.test(l)) hits.push(i);
    });
    if (hits.length === 0) continue;
    filesWithHits += 1;
    total += hits.length;
    const room = Math.min(PER_FILE, input.maxResults - shown);
    if (room <= 0) {
      unshown.push(`${f.rel}(${hits.length})`);
      continue;
    }
    out.push(hits.length > room ? `${f.rel} (${room}/${hits.length})` : `${f.rel}${hits.length > 1 ? ` (${hits.length})` : ''}`);
    let lastShown = -1;
    for (const h of hits.slice(0, room)) {
      const from = Math.max(h - input.context, lastShown + 1);
      const to = Math.min(h + input.context, lines.length - 1);
      for (let i = from; i <= to; i++) out.push(`${i + 1}${i === h ? ':' : '-'} ${clipAround(lines[i] ?? '', re)}`);
      lastShown = to;
      shown += 1;
    }
  }
  if (total === 0) return `no matches (${scanned} files)`;
  const head = `${total} hits, ${filesWithHits} files${shown < total ? `, ${shown} shown` : ''}`;
  const tail = unshown.length > 0 ? `\nalso: ${unshown.slice(0, 15).join(' ')}${unshown.length > 15 ? ` +${unshown.length - 15} files` : ''}` : '';
  return `${head}\n${out.join('\n')}${tail}`;
}

// ───────────────────────── digest_log ─────────────────────────

export async function digestLog(root: string, input: { path?: string | undefined; text?: string | undefined; maxLines: number }): Promise<string> {
  if (!input.path && !input.text) throw new ToolError('Provide "path" (preferred) or "text".');
  let source = input.text ?? '';
  if (input.path) {
    const f = await resolveInside(root, input.path);
    source = await readText(f.abs, f.rel, MAX_BIG_BYTES);
  }
  const d = smartDigest(source, input.maxLines);
  return d.text + saved(d.text.length, source.length);
}

// ───────────────────────── data_shape ─────────────────────────

export async function dataShape(root: string, input: { path: string }): Promise<string> {
  const f = await resolveInside(root, input.path);
  const text = await readText(f.abs, f.rel, MAX_BIG_BYTES);
  const ext = path.extname(f.rel).toLowerCase();
  let body: string;
  if (ext === '.csv' || ext === '.tsv') body = csvShape(text, ext);
  else if (ext === '.md' || ext === '.mdx') return fileOutline(root, input);
  else if (ext === '.yaml' || ext === '.yml') {
    let docs: unknown[];
    try {
      docs = parseAllDocuments(text, { prettyErrors: false }).map((d) => d.toJS({ maxAliasCount: 1000 }));
    } catch (e) {
      throw new ToolError(`${f.rel} is not valid YAML: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    }
    body = jsonShape(docs.length === 1 ? docs[0] : docs);
  } else {
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      // JSON Lines fallback
      const rows = splitLines(text).filter((l) => l.trim() !== '');
      try {
        value = rows.slice(0, 200).map((l) => JSON.parse(l));
      } catch {
        throw new ToolError(`${f.rel}: not JSON/JSONL/YAML/CSV.`);
      }
    }
    body = jsonShape(value);
  }
  return `${f.rel} ~${fmtTokens(tok(text.length))} tok\n${body}${saved(body.length, text.length)}`;
}

/** @deprecated kept for the benchmark against 1.x */
export const jsonShapeTool = dataShape;

// ───────────────────────── callers ─────────────────────────

/** Call sites of a function/method across the project, each with the function it sits in. */
export async function callers(root: string, input: { symbol: string; path?: string | undefined; glob?: string | undefined; maxResults: number }): Promise<string> {
  const name = input.symbol.replace(/^.*(?:::|\.)/, '');
  if (!/^[\w$]+$/.test(name)) throw new ToolError('symbol must be an identifier');
  const call = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}\\s*(?:<[^<>()]*>)?\\s*\\(`);
  const start = await resolveInside(root, input.path);
  const globRe = input.glob ? globToRegExp(input.glob) : undefined;
  const stat = await fs.stat(start.abs);
  const files = stat.isDirectory() ? walk(start.abs, root) : (async function* () { yield { abs: start.abs, rel: start.rel, size: stat.size }; })();
  const out: string[] = [];
  const definedIn: string[] = [];
  let total = 0;
  let fileCount = 0;
  for await (const f of files) {
    if ((globRe && !globRe.test(f.rel)) || f.size > MAX_SEARCH_BYTES || !supportsOutline(f.rel) || f.rel.endsWith('.md')) continue;
    let text: string;
    try {
      text = await fs.readFile(f.abs, 'utf8');
    } catch {
      continue;
    }
    if (!text.includes(name)) continue;
    const lines = splitLines(text);
    const hits = lines.flatMap((l, i) => (call.test(l) && !/^\s*(?:\/\/|#|\*)/.test(l) ? [i + 1] : []));
    if (hits.length === 0) continue;
    const syms = outline(f.rel, lines);
    const defs = new Set(syms.filter((s) => s.name === name || s.name.endsWith(`::${name}`) || s.name.endsWith(`.${name}`)).map((s) => s.line));
    const calls = hits.filter((h) => !defs.has(h));
    if (defs.size > 0) definedIn.push(`${f.rel}:${[...defs].join(',')}`);
    if (calls.length === 0) continue;
    fileCount += 1;
    total += calls.length;
    for (const h of calls) {
      if (out.length >= input.maxResults) break;
      // Innermost enclosing symbol: the last one starting before the hit whose block reaches it.
      let encl: string | undefined;
      for (const s of syms) {
        if (s.line > h) break;
        if (s.kind !== 'h1' && blockEnd(f.rel, lines, s.line, 2000) >= h) encl = s.name;
      }
      out.push(`${f.rel}:${h}${encl ? ` ${encl}` : ''}: ${clip((lines[h - 1] ?? '').trim(), 100)}`);
    }
  }
  const head = `${name}: ${total} call sites in ${fileCount} files${out.length < total ? `, ${out.length} shown` : ''}${definedIn.length > 0 ? `; defined ${definedIn.slice(0, 5).join(' ')}` : ''}`;
  return total === 0 ? `${head}\n(no calls found; try search_compact for other references)` : `${head}\n${out.join('\n')}`;
}

// ───────────────────────── git_diff ─────────────────────────

export async function gitDiffTool(root: string, input: { ref?: string | undefined; path?: string | undefined; staged: boolean; stat: boolean; maxLines: number }): Promise<{ text: string; raw: number }> {
  const rel = input.path ? (await resolveInside(root, input.path)).rel : undefined;
  const raw = await gitDiff(root, { ref: input.ref, path: rel, staged: input.staged });
  return { text: compactDiff(raw, { stat: input.stat, maxLines: input.maxLines }), raw: raw.length };
}
