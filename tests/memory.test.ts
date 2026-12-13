import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Memory, rank, storeFile, terms } from '../src/memory.js';
import { createServer } from '../src/server.js';

const memDir = mkdtempSync(path.join(tmpdir(), 'tsm-mem-'));
process.env.TOKEN_SAVER_MEMORY_DIR = memDir;
const proj = realpathSync(mkdtempSync(path.join(tmpdir(), 'tsm-proj-')));
const other = realpathSync(mkdtempSync(path.join(tmpdir(), 'tsm-other-')));
let client: Client;
const call = async (name: string, args: Record<string, unknown>) => {
  const res = await client.callTool({ name, arguments: args });
  return { isError: Boolean(res.isError), text: (res.content as Array<{ text: string }>).map((c) => c.text).join('\n') };
};
const idOf = (text: string): string => /^(?:saved|updated) ([0-9a-f]{6})/.exec(text)![1]!;

const DEBOUNCE = `function debounce(fn, ms) {\n  let t;\n  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };\n}`;

beforeAll(async () => {
  const server = createServer(proj);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(s), client.connect(c)]);
});

afterAll(async () => {
  await client.close();
  for (const d of [memDir, proj, other]) rmSync(d, { recursive: true, force: true });
});

describe('terms and rank', () => {
  it('splits code identifiers, drops stop words and matches word forms', () => {
    expect(terms('How to debounceInput in React_hooks?')).toEqual(['debounc', 'input', 'react', 'hooks']);
    expect(terms('Speichern der Einstellungen')).toEqual(['speichern', 'einstell']);
    const e = (title: string, content = '') => ({ entry: { id: title, title, tags: [], content, created: '', updated: '', uses: 0 }, scope: 'project' as const });
    const hits = rank('godot save game settings', [e('Save game settings to user:// in Godot'), e('Docker compose for postgres', 'save volume'), e('Unrelated')]);
    expect(hits.map((h) => h.entry.id)).toEqual(['Save game settings to user:// in Godot', 'Docker compose for postgres']);
    expect(hits[0]!.inTitle).toBe(4);
  });
});

describe('remember / recall tools', () => {
  it('saves, finds by keywords, loads in full and counts uses', async () => {
    const saved = await call('remember', { title: 'Debounce a function in JavaScript', content: DEBOUNCE, tags: ['js', 'Timer'] });
    expect(saved.isError).toBe(false);
    expect(saved.text).toMatch(/^saved [0-9a-f]{6} \(project, ~\d+ tok\): Debounce/);
    const id = idOf(saved.text);
    await call('remember', { title: 'Retry fetch with exponential backoff', content: 'async function retry(f, n = 5) { /* ... */ }', tags: ['js', 'network'], scope: 'global' });

    const found = await call('recall', { query: 'debounce input handler' });
    expect(found.text.split('\n')[1]).toContain(`${id} Debounce a function in JavaScript [js,timer]`);
    expect(found.text).not.toContain('clearTimeout(t)'); // the list stays short
    expect(found.text).not.toContain('Retry');

    const full = await call('recall', { id });
    expect(full.text).toContain('clearTimeout(t)');
    expect(full.text).toContain('used 1×');
    expect((await call('savings', {})).text).toContain('solution memory: 1 project + 1 global saved; reused 1×');
  });

  it('updates by title or id instead of duplicating, and deletes', async () => {
    const a = await call('remember', { title: 'Parse CSV with quotes', content: 'v1' });
    const id = idOf(a.text);
    const b = await call('remember', { title: 'parse csv with quotes', content: 'v2' });
    expect(b.text).toMatch(new RegExp(`^updated ${id}`));
    expect((await call('recall', { id })).text).toContain('\nv2');
    expect((await call('remember', { id, title: 'Parse CSV with quoted fields', content: 'v3' })).text).toMatch(/^updated/);
    expect((await call('remember', { id, delete: true })).text).toBe(`deleted ${id}: Parse CSV with quoted fields`);
    expect((await call('recall', { id })).isError).toBe(true);
  });

  it('refuses secrets, missing content and unknown ids', async () => {
    const r = await call('remember', { title: 'API client', content: 'const key = "sk-ant-api03-abcdefghijklmnop"' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('secret');
    expect((await call('remember', { title: 'x' })).isError).toBe(true);
    expect((await call('remember', { title: 'x', content: 'y', id: 'ffffff' })).isError).toBe(true);
  });

  it('keeps project memory per project and global memory everywhere, outside the project', () => {
    const elsewhere = new Memory(other);
    expect(elsewhere.search('debounce', 5)).toContain('No saved solution matches');
    expect(elsewhere.search('retry backoff', 5)).toContain('Retry fetch with exponential backoff');
    expect(existsSync(storeFile(proj, 'project'))).toBe(true);
    expect(readdirSync(proj)).toEqual([]);
  });
});

describe('recall hook and CLI (plugin/server.mjs)', () => {
  const run = (args: string[], input = '', env: Record<string, string> = {}) =>
    spawnSync(process.execPath, ['plugin/server.mjs', ...args], { input, encoding: 'utf8', env: { ...process.env, TOKEN_SAVER_MEMORY_DIR: memDir, ...env } });

  it('names fitting saved solutions for a prompt and stays silent otherwise', () => {
    const hint = run(['recall-hook'], JSON.stringify({ prompt: 'Can you debounce the search input in the JavaScript form?', cwd: proj }));
    expect(hint.status).toBe(0);
    expect(hint.stdout).toMatch(/saved solutions that may fit .*"Debounce a function in JavaScript"/);
    expect(hint.stdout.length).toBeLessThan(400);
    expect(run(['recall-hook'], JSON.stringify({ prompt: 'Write a haiku about the sea please', cwd: proj })).stdout).toBe('');
    expect(run(['recall-hook'], 'not json').status).toBe(0);
    expect(run(['recall-hook'], JSON.stringify({ prompt: 'debounce javascript function now', cwd: proj }), { TOKEN_SAVER_RECALL_HOOK: 'off' }).stdout).toBe('');
  });

  it('lists and shows memory from the command line', () => {
    const list = run(['memory'], '', { CLAUDE_PROJECT_DIR: proj });
    expect(list.stdout).toContain('Debounce a function in JavaScript');
    const id = /([0-9a-f]{6}) Debounce/.exec(list.stdout)![1]!;
    expect(run(['memory', '--show', id], '', { CLAUDE_PROJECT_DIR: proj }).stdout).toContain('clearTimeout');
  });
});
