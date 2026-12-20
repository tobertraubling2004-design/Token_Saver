import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fmtTokens, tokensFromChars, ToolError } from './fsutil.js';
import { statsDir } from './stats.js';

/**
 * Solution memory: finished solutions (code, commands, fixes, explanations) that Claude saved in an
 * earlier session, found again by keywords instead of being worked out and written a second time.
 * Stored as JSON outside the project: one file per project (keyed by its path) and one global file.
 */
export type Scope = 'project' | 'global';

export interface Entry {
  id: string;
  title: string;
  tags: string[];
  content: string;
  created: string;
  updated: string;
  uses: number;
}

interface StoreFile {
  version: 1;
  root?: string;
  entries: Entry[];
}

export const MAX_CONTENT = 20_000;
const MAX_ENTRIES = 500;

export function memoryDisabled(): boolean {
  return Boolean(process.env.TOKEN_SAVER_NO_MEMORY);
}

export function memoryDir(): string {
  return process.env.TOKEN_SAVER_MEMORY_DIR ?? path.join(statsDir(), 'memory');
}

export function storeFile(root: string, scope: Scope): string {
  if (scope === 'global') return path.join(memoryDir(), 'global.json');
  const slug = path.basename(root).replace(/[^\w.-]+/g, '_').slice(0, 40) || 'root';
  const hash = createHash('sha256').update(root).digest('hex').slice(0, 8);
  return path.join(memoryDir(), `${slug}-${hash}.json`);
}

function load(file: string): StoreFile {
  try {
    const f = JSON.parse(readFileSync(file, 'utf8')) as StoreFile;
    return Array.isArray(f.entries) ? f : { version: 1, entries: [] };
  } catch {
    return { version: 1, entries: [] };
  }
}

function save(file: string, f: StoreFile): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(f, null, 1));
  renameSync(tmp, file);
}

// ───────────────────────── search ─────────────────────────

const STOP = new Set(
  (
    'the a an and or of to in on for with is are be it this that how what why can do does i me my you we use using from by as at ' +
    'not no yes please want need make get set new add fix bitte und oder der die das ein eine einen einem einer ist sind wie was ' +
    'warum kann können ich mir mich du wir mit für von zu im in auf aus bei den dem des es nicht auch noch mal mach mache machen'
  ).split(' '),
);

/** Lower-case word stems; camelCase and snake_case are split, very short words and stop words dropped. */
export function terms(text: string): string[] {
  const out: string[] = [];
  const words = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  for (const w of words) {
    if (w.length < 2 || STOP.has(w)) continue;
    out.push(w.length > 5 ? w.replace(/(?:ungen|ung|ing|en|er|es|ed|s|e)$/, '') : w);
  }
  return out;
}

const matches = (q: string, t: string): boolean => q === t || (q.length >= 4 && t.length >= 4 && (t.startsWith(q) || q.startsWith(t)));

export interface Hit {
  entry: Entry;
  scope: Scope;
  score: number;
  /** Distinct query terms found in the entry, and how many of them in title or tags. */
  matched: number;
  inTitle: number;
}

/** Rank entries by keyword overlap: idf-weighted, title and tags count three times the content. */
export function rank(query: string, pool: Array<{ entry: Entry; scope: Scope }>): Hit[] {
  const q = [...new Set(terms(query))];
  if (q.length === 0) return [];
  const docs = pool.map((p) => ({ ...p, head: new Set(terms(`${p.entry.title} ${p.entry.tags.join(' ')}`)), body: new Set(terms(p.entry.content)) }));
  const has = (set: Set<string>, t: string): boolean => {
    if (set.has(t)) return true;
    for (const s of set) if (matches(t, s)) return true;
    return false;
  };
  const df = new Map(q.map((t) => [t, docs.filter((d) => has(d.head, t) || has(d.body, t)).length]));
  const hits: Hit[] = [];
  for (const d of docs) {
    let score = 0;
    let matched = 0;
    let inTitle = 0;
    for (const t of q) {
      const idf = Math.log(1 + (docs.length + 1) / ((df.get(t) ?? 0) + 0.5));
      const h = has(d.head, t);
      const b = has(d.body, t);
      if (h || b) matched += 1;
      if (h) inTitle += 1;
      score += idf * ((h ? 3 : 0) + (b ? 1 : 0));
    }
    if (matched > 0) hits.push({ entry: d.entry, scope: d.scope, score: score / Math.sqrt(q.length) + Math.log1p(d.entry.uses) * 0.1, matched, inTitle });
  }
  return hits.sort((a, b) => b.score - a.score);
}

// ───────────────────────── store ─────────────────────────

const SECRET = /(?:sk-ant-[\w-]{10,}|sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|AKIA[0-9A-Z]{16}|xox[abpr]-[\w-]{10,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;

export class Memory {
  constructor(private readonly root: string) {}

  private all(): Array<{ entry: Entry; scope: Scope }> {
    return (['project', 'global'] as const).flatMap((scope) => load(storeFile(this.root, scope)).entries.map((entry) => ({ entry, scope })));
  }

  private find(id: string): { file: string; store: StoreFile; index: number; scope: Scope } | undefined {
    for (const scope of ['project', 'global'] as const) {
      const file = storeFile(this.root, scope);
      const store = load(file);
      const index = store.entries.findIndex((e) => e.id === id);
      if (index >= 0) return { file, store, index, scope };
    }
    return undefined;
  }

  remember(input: { title: string; content: string; tags?: string[] | undefined; scope: Scope; id?: string | undefined }): string {
    if (SECRET.test(input.content) || SECRET.test(input.title)) throw new ToolError('Looks like it contains a secret (API key, token or private key). Replace it with a placeholder and save again.');
    if (input.content.length > MAX_CONTENT) throw new ToolError(`content is ${input.content.length} chars; max ${MAX_CONTENT}. Save the essential part only.`);
    const now = new Date().toISOString().slice(0, 10);
    const tags = [...new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 12);
    const existing = input.id ? this.find(input.id) : undefined;
    if (input.id && !existing) throw new ToolError(`No saved solution ${input.id}.`);
    const file = existing?.file ?? storeFile(this.root, input.scope);
    const store = existing?.store ?? load(file);
    if (input.scope === 'project') store.root = this.root;
    const sameTitle = existing ? existing.index : store.entries.findIndex((e) => e.title.toLowerCase() === input.title.toLowerCase());
    let entry: Entry;
    let verb: string;
    if (sameTitle >= 0) {
      const old = store.entries[sameTitle] as Entry;
      entry = { ...old, title: input.title, content: input.content, tags: tags.length ? tags : old.tags, updated: now };
      store.entries[sameTitle] = entry;
      verb = 'updated';
    } else {
      let id: string;
      do id = randomBytes(3).toString('hex');
      while (store.entries.some((e) => e.id === id));
      entry = { id, title: input.title, tags, content: input.content, created: now, updated: now, uses: 0 };
      store.entries.push(entry);
      verb = 'saved';
      if (store.entries.length > MAX_ENTRIES) {
        // Drop the least used, oldest entry.
        const victim = [...store.entries].sort((a, b) => a.uses - b.uses || a.updated.localeCompare(b.updated))[0] as Entry;
        store.entries = store.entries.filter((e) => e !== victim);
      }
    }
    save(file, store);
    // Similar entries already saved: worth merging instead of keeping near duplicates.
    const similar = rank(`${input.title} ${tags.join(' ')}`, this.all())
      .filter((h) => h.entry.id !== entry.id && h.inTitle >= 2)
      .slice(0, 3)
      .map((h) => `${h.entry.id} ${h.entry.title}`);
    return `${verb} ${entry.id} (${existing?.scope ?? input.scope}, ~${fmtTokens(tokensFromChars(entry.content.length))} tok): ${entry.title}${similar.length ? `\nsimilar: ${similar.join('; ')} (pass id to merge)` : ''}`;
  }

  forget(id: string): string {
    const f = this.find(id);
    if (!f) throw new ToolError(`No saved solution ${id}.`);
    const [gone] = f.store.entries.splice(f.index, 1);
    save(f.file, f.store);
    return `deleted ${id}: ${gone?.title ?? ''}`;
  }

  get(id: string): string {
    const f = this.find(id);
    if (!f) throw new ToolError(`No saved solution ${id}. Search with query instead.`);
    const e = f.store.entries[f.index] as Entry;
    e.uses += 1;
    save(f.file, f.store);
    return `${e.id} ${e.title} [${e.tags.join(', ')}] (${f.scope}, ${e.updated}, used ${e.uses}×)\n${e.content}`;
  }

  search(query: string | undefined, limit: number): string {
    const pool = this.all();
    if (pool.length === 0) return 'No saved solutions yet. After solving something reusable, save it with remember.';
    const line = (e: Entry, scope: Scope): string => {
      const first = e.content.split('\n').find((l) => l.trim()) ?? '';
      return `${e.id} ${e.title}${e.tags.length ? ` [${e.tags.join(',')}]` : ''} ~${fmtTokens(tokensFromChars(e.content.length))}${scope === 'global' ? ' G' : ''}${e.uses ? ` ${e.uses}×` : ''}\n  ${first.trim().slice(0, 100)}`;
    };
    if (!query) {
      const recent = [...pool].sort((a, b) => b.entry.uses - a.entry.uses || b.entry.updated.localeCompare(a.entry.updated)).slice(0, limit);
      return `${pool.length} saved (most used first):\n${recent.map((p) => line(p.entry, p.scope)).join('\n')}`;
    }
    const hits = rank(query, pool).slice(0, limit);
    if (hits.length === 0) return `No saved solution matches "${query}" (${pool.length} saved). Solve it, then remember it if it is reusable.`;
    return `${hits.length} of ${pool.length} saved; load one with recall id:\n${hits.map((h) => line(h.entry, h.scope)).join('\n')}`;
  }

  /** For the savings report. */
  summary(): string | undefined {
    const pool = this.all();
    if (pool.length === 0) return undefined;
    const reused = pool.filter((p) => p.entry.uses > 0);
    const tok = reused.reduce((s, p) => s + p.entry.uses * tokensFromChars(p.entry.content.length), 0);
    const proj = pool.filter((p) => p.scope === 'project').length;
    return `solution memory: ${proj} project + ${pool.length - proj} global saved; reused ${reused.reduce((s, p) => s + p.entry.uses, 0)}× (~${fmtTokens(tok)} tok of finished solutions not written again)`;
  }

  /** "N saved" note for the SessionStart hook, or undefined when the memory is empty. */
  countNote(): string | undefined {
    const pool = this.all();
    if (pool.length === 0) return undefined;
    const proj = pool.filter((p) => p.scope === 'project').length;
    return `${proj} saved for this project, ${pool.length - proj} global`;
  }

  /** Short hint for the UserPromptSubmit hook, or '' when nothing fits well. */
  hint(prompt: string): string {
    if (prompt.trim().length < 12) return '';
    const pool = this.all();
    if (pool.length === 0) return '';
    const good = rank(prompt, pool).filter((h) => h.inTitle >= 1 && h.matched >= 2).slice(0, 3);
    if (good.length === 0) return '';
    return `token-saver: saved solutions that may fit (load with the recall tool, id): ${good.map((h) => `${h.entry.id} "${h.entry.title}" ~${fmtTokens(tokensFromChars(h.entry.content.length))} tok`).join('; ')}`;
  }
}
