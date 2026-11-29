import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isIgnored, parseIgnore, type IgnoreRule } from './ignore.js';

/** Error whose message is safe to show to the model. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

/** Directories that almost never contain source worth reading (incl. Unreal/Unity build output). */
export const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', '.venv', 'venv', '__pycache__', '.next', '.cache',
  'coverage', '.idea', '.vs', '.vscode', 'obj', 'Intermediate', 'Binaries', 'Saved', 'DerivedDataCache', 'Library', 'Temp', 'Logs',
]);

const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.psd', '.tga', '.dds', '.hdr', '.exr', '.pdf', '.zip', '.gz', '.7z', '.rar',
  '.tar', '.exe', '.dll', '.so', '.dylib', '.lib', '.a', '.o', '.obj', '.pdb', '.bin', '.uasset', '.umap', '.mp3', '.wav', '.ogg',
  '.mp4', '.mov', '.avi', '.ttf', '.otf', '.woff', '.woff2', '.fbx', '.blend', '.glb', '.wasm', '.class', '.jar', '.sqlite', '.db',
]);

/** Generated text that is never worth reading or searching (still readable when named directly). */
const NOISE_FILES = new Set(['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock', 'poetry.lock', 'composer.lock', 'Gemfile.lock', 'uv.lock', 'go.sum']);
const isNoise = (name: string): boolean => NOISE_FILES.has(name) || /\.(?:min\.(?:js|css)|map|import)$/i.test(name);

export const MAX_READ_BYTES = 2 * 1024 * 1024;
/** json_shape and digest_log exist for big files, so they may read more. */
export const MAX_BIG_BYTES = 64 * 1024 * 1024;
export const MAX_SEARCH_BYTES = 1024 * 1024;

/** Rough token estimate (~3.7 characters per token for mixed code and prose). */
export function tokensFromChars(chars: number): number {
  return Math.ceil(chars / 3.7);
}

export function fmtTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n);
}

export function isBinaryName(name: string): boolean {
  return BINARY_EXT.has(path.extname(name).toLowerCase());
}

export interface Resolved {
  abs: string;
  rel: string;
}

const toPosix = (p: string): string => p.split(path.sep).join('/');

/** Resolve `input` (relative to root or absolute) and make sure it stays inside root, symlinks included. */
export async function resolveInside(root: string, input: string | undefined): Promise<Resolved> {
  const target = path.resolve(root, input ?? '.');
  let real: string;
  try {
    real = await fs.realpath(target);
  } catch {
    throw new ToolError(`Path not found: ${input ?? '.'}`);
  }
  const rel = path.relative(root, real);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new ToolError(`Path is outside the allowed root (${toPosix(root)}).`);
  }
  return { abs: real, rel: toPosix(rel) || '.' };
}

export async function readText(abs: string, rel: string, maxBytes = MAX_READ_BYTES): Promise<string> {
  const info = await fs.stat(abs);
  if (info.isDirectory()) throw new ToolError(`${rel} is a directory. Use project_map.`);
  if (info.size > maxBytes) {
    throw new ToolError(`${rel} is too large (${Math.round(info.size / 1024)} KB). Use search_compact or digest_log.`);
  }
  const buf = await fs.readFile(abs);
  if (buf.subarray(0, 4096).includes(0)) throw new ToolError(`${rel} looks like a binary file.`);
  const text = buf.toString('utf8');
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export interface FileEntry {
  abs: string;
  rel: string;
  size: number;
}

async function loadIgnore(dirAbs: string, base: string): Promise<IgnoreRule[]> {
  if (process.env.TOKEN_SAVER_NO_GITIGNORE) return [];
  try {
    return parseIgnore(await fs.readFile(path.join(dirAbs, '.gitignore'), 'utf8'), base);
  } catch {
    return [];
  }
}

/** Walk a directory tree, skipping ignored dirs, .gitignore matches, symlinks and binaries. */
export async function* walk(startAbs: string, root: string, maxFiles = 20000): AsyncGenerator<FileEntry> {
  // .gitignore files between root and start apply too.
  let inherited: IgnoreRule[] = [];
  const startRel = toPosix(path.relative(root, startAbs));
  let cur = root;
  for (const part of ['', ...(startRel ? startRel.split('/') : [])].slice(0, -1)) {
    if (part) cur = path.join(cur, part);
    inherited = inherited.concat(await loadIgnore(cur, toPosix(path.relative(root, cur))));
  }
  let count = 0;
  const stack: Array<{ dir: string; rules: IgnoreRule[] }> = [{ dir: startAbs, rules: inherited }];
  while (stack.length > 0 && count < maxFiles) {
    const { dir, rules: parentRules } = stack.pop() as { dir: string; rules: IgnoreRule[] };
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const rules = parentRules.concat(await loadIgnore(dir, toPosix(path.relative(root, dir))));
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const dirs: string[] = [];
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      const rel = toPosix(path.relative(root, abs));
      if (e.isDirectory()) {
        if (!IGNORED_DIRS.has(e.name) && !isIgnored(rules, rel, true)) dirs.push(abs);
      } else if (e.isFile() && !isBinaryName(e.name) && !isNoise(e.name) && !isIgnored(rules, rel, false)) {
        try {
          const { size } = await fs.stat(abs);
          yield { abs, rel, size };
          if (++count >= maxFiles) return;
        } catch {
          /* vanished */
        }
      }
    }
    for (const d of dirs.reverse()) stack.push({ dir: d, rules });
  }
}

/** Shorten very long lines (minified code, base64 ...). */
export function clip(line: string, max = 240): string {
  return line.length > max ? `${line.slice(0, max)}…(+${line.length - max} chars)` : line;
}
