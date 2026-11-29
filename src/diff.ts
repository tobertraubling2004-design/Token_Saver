import { execFile } from 'node:child_process';
import { ToolError } from './fsutil.js';

/** Files whose diffs are noise: listed with their counts, body skipped. */
const NOISE = /(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock|uv\.lock|go\.sum)$|\.(?:min\.(?:js|css)|map|snap|svg)$/i;

interface Hunk {
  where: string; // enclosing function from the hunk header
  line: number; // first new-side line
  lines: string[]; // only +/- lines
}

interface FileDiff {
  path: string;
  add: number;
  del: number;
  binary: boolean;
  status: string; // '', 'new', 'deleted', 'renamed from x'
  hunks: Hunk[];
}

export function parseDiff(raw: string): FileDiff[] {
  const files: FileDiff[] = [];
  let cur: FileDiff | undefined;
  let hunk: Hunk | undefined;
  for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = / b\/(.+)$/.exec(line);
      cur = { path: m?.[1] ?? line.slice(11), add: 0, del: 0, binary: false, status: '', hunks: [] };
      files.push(cur);
      hunk = undefined;
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('@@')) {
      const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(line);
      hunk = { where: (m?.[2] ?? '').trim(), line: Number(m?.[1] ?? 0), lines: [] };
      cur.hunks.push(hunk);
    } else if (hunk && line.startsWith('+') && !line.startsWith('+++ ')) {
      cur.add += 1;
      hunk.lines.push(line);
    } else if (hunk && line.startsWith('-') && !line.startsWith('--- ')) {
      cur.del += 1;
      hunk.lines.push(line);
    } else if (line.startsWith('new file')) cur.status = 'new';
    else if (line.startsWith('deleted file')) cur.status = 'deleted';
    else if (line.startsWith('rename from ')) cur.status = `renamed from ${line.slice(12)}`;
    else if (line.startsWith('Binary files')) cur.binary = true;
  }
  return files;
}

const clip = (s: string, max = 150): string => (s.length > max ? `${s.slice(0, max)}…` : s);

/**
 * Compact diff: per file `path +a -d`, per hunk the enclosing function and only the changed lines
 * (no context), long hunks shortened, noise files counted only. `stat` = file list only.
 */
export function compactDiff(raw: string, opts: { stat?: boolean; maxLines?: number } = {}): string {
  const files = parseDiff(raw);
  if (files.length === 0) return 'no changes';
  const max = opts.maxLines ?? 200;
  const add = files.reduce((s, f) => s + f.add, 0);
  const del = files.reduce((s, f) => s + f.del, 0);
  const out = [`${files.length} files +${add} -${del}`];
  let budget = max;
  const skipped: string[] = [];
  for (const f of files) {
    const head = `${f.path} +${f.add} -${f.del}${f.status ? ` (${f.status})` : ''}${f.binary ? ' (binary)' : ''}`;
    if (opts.stat || f.binary || NOISE.test(f.path)) {
      out.push(opts.stat ? head : `${head} [body skipped]`);
      continue;
    }
    if (budget <= 0) {
      skipped.push(`${f.path} +${f.add} -${f.del}`);
      continue;
    }
    out.push(head);
    for (const h of f.hunks) {
      if (budget <= 0) {
        out.push(`… more hunks`);
        break;
      }
      out.push(`@${h.line}${h.where ? ` ${clip(h.where, 80)}` : ''}`);
      const show = h.lines.length > 16 ? [...h.lines.slice(0, 10), `… ${h.lines.length - 14} more changed lines`, ...h.lines.slice(-4)] : h.lines;
      for (const l of show) out.push(clip(l));
      budget -= show.length + 1;
    }
  }
  if (skipped.length > 0) out.push(`not shown (budget): ${skipped.join(', ')}`);
  return out.join('\n');
}

/** Only refs/ranges like HEAD~2, main...feature, v1.0..HEAD, a1b2c3; never options. */
const REF = /^(?!-)[\w./~^@{}-]+(?:\.\.\.?[\w./~^@{}-]+)?$/;

/** Runs `git diff` read-only (no shell). Default: working tree + staged vs HEAD. */
export function gitDiff(root: string, input: { ref?: string | undefined; path?: string | undefined; staged?: boolean }): Promise<string> {
  if (input.ref && !REF.test(input.ref)) throw new ToolError(`Invalid ref: ${input.ref}`);
  const args = ['-C', root, '--no-pager', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--find-renames'];
  if (input.staged) args.push('--cached');
  else args.push(input.ref ?? 'HEAD');
  args.push('--');
  if (input.path) args.push(input.path);
  return new Promise((resolve, reject) => {
    execFile('git', args, { maxBuffer: 64 * 1024 * 1024, timeout: 20_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }, (err, stdout, stderr) => {
      if (err) reject(new ToolError(`git diff failed: ${(stderr || err.message).trim().split('\n')[0]}`));
      else resolve(stdout);
    });
  });
}
