import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';

let dir: string;
let outside: string;
let client: Client;

async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as Array<{ text: string }>).map((c) => c.text).join('\n');
  return { isError: Boolean(res.isError), text };
}

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tsm-')));
  outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'tsm-out-')));
  mkdirSync(path.join(dir, 'src'));
  mkdirSync(path.join(dir, 'node_modules/pkg'), { recursive: true });
  const big = Array.from({ length: 500 }, (_, i) => `// filler line ${i} with some text to make the file larger`).join('\n');
  writeFileSync(
    path.join(dir, 'src/app.ts'),
    `export function alpha(x: number) {\n  return x + 1;\n}\n\n${big}\n\nexport class Beta {\n  go() {\n    return 'needle';\n  }\n}\n`,
  );
  writeFileSync(path.join(dir, 'src/util.py'), 'def helper():\n    return 1\n');
  writeFileSync(path.join(dir, 'node_modules/pkg/index.js'), 'needle needle');
  writeFileSync(path.join(dir, 'data.json'), JSON.stringify({ items: Array.from({ length: 100 }, (_, i) => ({ id: i, name: `n${i}` })) }));
  writeFileSync(path.join(dir, 'app.log'), Array.from({ length: 500 }, (_, i) => `INFO tick ${i}`).join('\n') + '\nERROR boom\n');
  writeFileSync(path.join(dir, 'image.png'), Buffer.from([0x89, 0x50, 0, 0]));
  writeFileSync(path.join(dir, 'blob.dat'), Buffer.from([1, 2, 0, 3]));
  writeFileSync(path.join(outside, 'secret.txt'), 'top secret');
  writeFileSync(path.join(dir, '.gitignore'), 'generated/\n*.gen.ts\n');
  mkdirSync(path.join(dir, 'generated'));
  writeFileSync(path.join(dir, 'generated/out.ts'), 'needle');
  writeFileSync(path.join(dir, 'src/x.gen.ts'), 'needle');
  mkdirSync(path.join(dir, 'many'));
  for (let i = 0; i < 12; i++) writeFileSync(path.join(dir, `many/f${String(i).padStart(2, '0')}.txt`), 'zebra\nzebra\nzebra\n');
  try {
    symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'));
  } catch {
    /* symlinks unavailable */
  }
  const server = createServer(dir);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(s), client.connect(c)]);
});

afterAll(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe('surface', () => {
  it('lists thirteen tools with terse definitions and sends usage instructions', async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(13);
    // Tool definitions are sent with every request: keep them small.
    const api = JSON.stringify(tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema })));
    expect(api.length).toBeLessThan(5800);
    expect(client.getInstructions()).toContain('digest');
    expect(client.getInstructions()!.length).toBeLessThan(1200);
  });
});

describe('project_map', () => {
  it('shows token costs and skips ignored folders and binaries', async () => {
    const r = await call('project_map', {});
    expect(r.isError).toBe(false);
    expect(r.text).toContain('src/');
    expect(r.text).toContain('app.log');
    expect(r.text).not.toContain('node_modules/');
    expect(r.text).not.toContain('image.png');
  });
});

describe('file_outline, read_symbol, read_slice', () => {
  it('outlines a file and reports saving', async () => {
    const r = await call('file_outline', { path: 'src/app.ts' });
    expect(r.text).toContain('alpha');
    expect(r.text).toContain('Beta');
    expect(r.text).toMatch(/\[-\d+%: /);
  });

  it('reads just one symbol', async () => {
    const r = await call('read_symbol', { path: 'src/app.ts', symbol: 'beta' });
    expect(r.text).toContain("return 'needle'");
    expect(r.text).not.toContain('filler line 10 ');
  });

  it('reports unknown symbols with hints', async () => {
    const r = await call('read_symbol', { path: 'src/app.ts', symbol: 'nope' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('alpha');
  });

  it('reads line ranges with numbers and caps long ranges', async () => {
    const r = await call('read_slice', { path: 'src/app.ts', startLine: 1, endLine: 3 });
    expect(r.text).toContain('1|export function alpha');
    const big = await call('read_slice', { path: 'src/app.ts', startLine: 1, endLine: 9999 });
    expect(big.text).toContain('capped at 400 lines');
    const bad = await call('read_slice', { path: 'src/app.ts', startLine: 5000, endLine: 5001 });
    expect(bad.isError).toBe(true);
  });
});

describe('search_compact', () => {
  it('finds hits, skipping ignored folders', async () => {
    const r = await call('search_compact', { query: 'needle' });
    expect(r.text).toContain('src/app.ts');
    expect(r.text).not.toContain('node_modules');
  });

  it('supports regex, glob and context', async () => {
    const r = await call('search_compact', { query: 'def \\w+', regex: true, glob: '*.py', context: 1 });
    expect(r.text).toContain('src/util.py');
    expect(r.text).toContain('2- ');
    expect((await call('search_compact', { query: 'needle', glob: '*.py' })).text).toContain('no matches');
  });

  it('respects .gitignore', async () => {
    const r = await call('search_compact', { query: 'needle' });
    expect(r.text).not.toContain('generated/');
    expect(r.text).not.toContain('x.gen.ts');
    expect((await call('project_map', {})).text).not.toContain('generated');
  });

  it('counts only hit lines against maxResults and caps hits per file', async () => {
    const r = await call('search_compact', { query: 'zebra', maxResults: 10 });
    expect(r.text.split('\n')[0]).toBe('36 hits, 12 files, 10 shown');
    expect(r.text.split('\n').filter((l) => /^\d+: zebra$/.test(l))).toHaveLength(10);
    expect(r.text).toContain('also: many/f04.txt(3)');
  });

  it('rejects invalid regex without crashing', async () => {
    const r = await call('search_compact', { query: '(', regex: true });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('Invalid regular expression');
  });
});

describe('digest_log, data_shape', () => {
  it('digests a log file', async () => {
    const r = await call('digest_log', { path: 'app.log' });
    expect(r.text).toContain('×500');
    expect(r.text).toContain('ERROR boom');
    expect(r.text).toMatch(/\[-9\d%: /);
  });

  it('digests pasted text and requires an input', async () => {
    expect((await call('digest_log', { text: 'a\na\na' })).text).toContain('×3');
    expect((await call('digest_log', {})).isError).toBe(true);
  });

  it('describes JSON structure', async () => {
    const r = await call('data_shape', { path: 'data.json' });
    expect(r.text).toContain('items[100]:');
    expect(r.text).toMatch(/\[-\d+%: /);
  });

  it('rejects non-JSON', async () => {
    expect((await call('data_shape', { path: 'src/util.py' })).isError).toBe(true);
  });

  it('project_map on a file reports its token cost', async () => {
    expect((await call('project_map', { path: 'data.json' })).text).toMatch(/^data\.json ~\d+ tok$/);
  });
});

describe('safety and robustness', () => {
  it.each(['../etc/passwd', '..', outsideLike()])('blocks paths outside the root: %s', async (p) => {
    const r = await call('file_outline', { path: p });
    expect(r.isError).toBe(true);
  });

  it('blocks symlinks that leave the root', async () => {
    const r = await call('read_slice', { path: 'link.txt', startLine: 1, endLine: 1 });
    if (!r.text.includes('Path not found')) {
      expect(r.isError).toBe(true);
      expect(r.text).toContain('outside the allowed root');
    }
  });

  it('refuses binary files and directories where files are expected', async () => {
    expect((await call('file_outline', { path: 'blob.dat' })).text).toContain('binary');
    expect((await call('file_outline', { path: 'src' })).isError).toBe(true);
  });

  it('reports missing files and keeps serving', async () => {
    expect((await call('file_outline', { path: 'nope.ts' })).text).toContain('Path not found');
    expect((await call('file_outline', { path: 'src/app.ts' })).isError).toBe(false);
  });

  it('validates inputs with Zod', async () => {
    const res = await client.callTool({ name: 'read_slice', arguments: { path: 'src/app.ts', startLine: 0, endLine: 1 } }).catch((e: unknown) => e);
    expect(res instanceof Error || (res as { isError?: boolean }).isError === true).toBe(true);
  });
});

function outsideLike(): string {
  return path.resolve(tmpdir(), '..', 'etc', 'passwd');
}
