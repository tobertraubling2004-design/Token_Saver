import { promises as fs } from 'node:fs';
import path from 'node:path';
import { digest } from './digest.js';
import { clip, fmtTokens, IGNORED_DIRS, isBinaryName, MAX_SEARCH_BYTES, readText, resolveInside, ToolError, tokensFromChars, walk } from './fsutil.js';
import { jsonShape } from './jsonshape.js';
import { blockEnd, outline, supportsOutline } from './outline.js';

const splitLines = (t: string): string[] => t.replace(/\r\n/g, '\n').split('\n');
const tok = (chars: number): number => tokensFromChars(chars);

/** Footer that makes the saving visible. */
function saved(outChars: number, fullChars: number): string {
  const o = tok(outChars);
  const f = tok(fullChars);
  if (f <= o) return `\n≈${fmtTokens(o)} tokens`;
  return `\n≈${fmtTokens(o)} tokens (full file ≈${fmtTokens(f)}, saved ${Math.round((1 - o / f) * 100)}%)`;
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
  if (!stat.isDirectory()) throw new ToolError(`${start.rel} is a file. Use file_outline.`);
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
        lines.push(`${indent}${k.name}/  ≈${fmtTokens(k.tokens)} tok, ${k.files} files`);
        if (depth + 1 < input.depth) render(k, indent + '  ', depth + 1);
      } else {
        lines.push(`${indent}${k.name}  ≈${fmtTokens(k.tokens)}`);
      }
    }
    if (kids.length > shown.length) {
      const rest = kids.slice(shown.length);
      lines.push(`${indent}… +${rest.length} more (≈${fmtTokens(rest.reduce((s, k) => s + k.tokens, 0))} tok)`);
    }
  };
  render(top, '', 0);
  const head = `${top.name === '.' ? path.basename(root) : top.name}/  ≈${fmtTokens(top.tokens)} tokens total, ${top.files} text files`;
  const ignored = `(ignored: ${[...IGNORED_DIRS].slice(0, 6).join(', ')}, …; binaries skipped)`;
  return [head, ...lines, ignored].join('\n');
}

// ───────────────────────── file_outline ─────────────────────────

export async function fileOutline(root: string, input: { path: string }): Promise<string> {
  const f = await resolveInside(root, input.path);
  const text = await readText(f.abs, f.rel);
  const lines = splitLines(text);
  const header = `${f.rel}: ${lines.length} lines, ≈${fmtTokens(tok(text.length))} tokens`;
  if (!supportsOutline(f.rel)) {
    return `${header}\nNo outline support for this file type. Use read_slice (first lines) or search_compact.`;
  }
  const syms = outline(f.rel, lines);
  if (syms.length === 0) return `${header}\nNo declarations found.`;
  const body = syms.map((s) => `${String(s.line).padStart(5)}  ${s.sig}`).join('\n');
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
  return `${f.rel} lines ${input.startLine}-${end} of ${lines.length}\n${body}${note}${saved(body.length, text.length)}`;
}

export async function readSymbol(root: string, input: { path: string; symbol: string; maxLines: number }): Promise<string> {
  const f = await resolveInside(root, input.path);
  const text = await readText(f.abs, f.rel);
  const lines = splitLines(text);
  const syms = outline(f.rel, lines);
  const wanted = input.symbol.toLowerCase();
  const exact = syms.filter((s) => s.name.toLowerCase() === wanted || s.name.toLowerCase().endsWith(`::${wanted}`));
  const matches = exact.length > 0 ? exact : syms.filter((s) => s.name.toLowerCase().includes(wanted));
  if (matches.length === 0) {
    const near = syms.slice(0, 15).map((s) => s.name).join(', ');
    throw new ToolError(`Symbol "${input.symbol}" not found in ${f.rel}.${near ? ` Known symbols: ${near}${syms.length > 15 ? ', …' : ''}` : ''}`);
  }
  const parts: string[] = [];
  let outChars = 0;
  for (const m of matches.slice(0, 3)) {
    const end = Math.min(blockEnd(f.rel, lines, m.line, input.maxLines), m.line + input.maxLines - 1);
    const body = numbered(lines.slice(m.line - 1, end), m.line);
    outChars += body.length;
    parts.push(`${f.rel} ${m.kind} ${m.name} (lines ${m.line}-${end})\n${body}`);
  }
  const more = matches.length > 3 ? `\n[${matches.length - 3} more match(es): ${matches.slice(3, 8).map((s) => `${s.name}@${s.line}`).join(', ')}]` : '';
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
  let total = 0;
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
    if (out.length >= input.maxResults * (1 + 2 * input.context)) continue;
    out.push(`${f.rel}  (${hits.length})`);
    let lastShown = -1;
    for (const h of hits) {
      if (out.length >= input.maxResults * (1 + 2 * input.context) + filesWithHits) break;
      const from = Math.max(h - input.context, lastShown + 1);
      const to = Math.min(h + input.context, lines.length - 1);
      for (let i = from; i <= to; i++) out.push(`  ${i + 1}${i === h ? ':' : '-'} ${clip((lines[i] ?? '').trim(), 160)}`);
      lastShown = to;
    }
  }
  if (total === 0) return `No matches for "${input.query}" in ${scanned} file(s).`;
  const shown = out.filter((l) => /^ {2}\d+:/.test(l)).length;
  return `${total} match(es) in ${filesWithHits} file(s) (${scanned} scanned)${shown < total ? `, showing ${shown}` : ''}\n${out.join('\n')}`;
}

// ───────────────────────── digest_log ─────────────────────────

export async function digestLog(root: string, input: { path?: string | undefined; text?: string | undefined; maxLines: number }): Promise<string> {
  if (!input.path && !input.text) throw new ToolError('Provide either "path" or "text".');
  let source = input.text ?? '';
  if (input.path) {
    const f = await resolveInside(root, input.path);
    source = await readText(f.abs, f.rel);
  }
  const d = digest(source, input.maxLines);
  return d.text + saved(d.text.length, source.length);
}

// ───────────────────────── json_shape ─────────────────────────

export async function jsonShapeTool(root: string, input: { path: string }): Promise<string> {
  const f = await resolveInside(root, input.path);
  const text = await readText(f.abs, f.rel);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // JSON Lines fallback
    const rows = splitLines(text).filter((l) => l.trim() !== '');
    try {
      value = rows.slice(0, 200).map((l) => JSON.parse(l));
    } catch {
      throw new ToolError(`${f.rel} is not valid JSON or JSON Lines.`);
    }
  }
  const body = jsonShape(value);
  return `${f.rel} (${Math.round(text.length / 1024)} KB)\n${body}${saved(body.length, text.length)}`;
}

// ───────────────────────── estimate_tokens ─────────────────────────

export async function estimateTokens(root: string, input: { paths: string[]; top: number }): Promise<string> {
  const rows: Array<{ rel: string; tokens: number }> = [];
  for (const p of input.paths) {
    const r = await resolveInside(root, p);
    const stat = await fs.stat(r.abs);
    if (stat.isDirectory()) {
      for await (const f of walk(r.abs, root)) rows.push({ rel: f.rel, tokens: tok(f.size) });
    } else {
      rows.push({ rel: r.rel, tokens: tok(stat.size) });
    }
  }
  const total = rows.reduce((s, r) => s + r.tokens, 0);
  const top = [...rows].sort((a, b) => b.tokens - a.tokens).slice(0, input.top);
  return [`${rows.length} file(s), ≈${fmtTokens(total)} tokens if read completely (estimate, ~3.7 chars/token)`, ...top.map((r) => `  ≈${fmtTokens(r.tokens).padStart(6)}  ${r.rel}`)].join('\n');
}
