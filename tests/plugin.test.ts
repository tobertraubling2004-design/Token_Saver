import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const script = path.resolve('plugin/guard-read.mjs');
const dir = mkdtempSync(path.join(tmpdir(), 'tsm-hook-'));
const big = path.join(dir, 'big.ts');
const small = path.join(dir, 'small.ts');
writeFileSync(big, 'x'.repeat(40_000));
writeFileSync(small, 'x');
const session = `t${Date.now()}`;

function run(input: unknown, env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [script], { input: typeof input === 'string' ? input : JSON.stringify(input), env: { ...process.env, ...env }, encoding: 'utf8' });
  return { code: r.status, err: r.stderr };
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('guard-read hook', () => {
  it('blocks the first full read of a large file once, then allows it', () => {
    const first = run({ session_id: session, tool_input: { file_path: big } });
    expect(first.code).toBe(2);
    expect(first.err).toContain('file_outline');
    expect(run({ session_id: session, tool_input: { file_path: big } }).code).toBe(0);
  });

  it('blocks an unchanged full re-read once, allows it after a change', () => {
    const sid = `${session}u`;
    expect(run({ session_id: sid, tool_input: { file_path: small } }).code).toBe(0);
    const again = run({ session_id: sid, tool_input: { file_path: small } });
    expect(again.code).toBe(2);
    expect(again.err).toContain('unchanged');
    expect(run({ session_id: sid, tool_input: { file_path: small } }).code).toBe(0);
    writeFileSync(small, 'changed content');
    expect(run({ session_id: sid, tool_input: { file_path: small } }).code).toBe(0);
  });

  it('allows partial reads, small files, missing files, bad input and opt-out', () => {
    expect(run({ session_id: `${session}b`, tool_input: { file_path: big, offset: 1, limit: 20 } }).code).toBe(0);
    expect(run({ session_id: `${session}b`, tool_input: { file_path: small } }).code).toBe(0);
    expect(run({ session_id: `${session}b2`, tool_input: { file_path: small } }, { TOKEN_SAVER_NO_CACHE: '1' }).code).toBe(0);
    expect(run({ session_id: `${session}b`, tool_input: { file_path: path.join(dir, 'nope') } }).code).toBe(0);
    expect(run('not json').code).toBe(0);
    expect(run({ session_id: `${session}c`, tool_input: { file_path: big } }, { TOKEN_SAVER_GUARD: 'off' }).code).toBe(0);
  });
});

describe('bundled plugin server (plugin/server.mjs)', () => {
  it('condenses piped output with the digest subcommand', () => {
    const input = `${Array.from({ length: 300 }, (_, i) => `compiling crate ${i}`).join('\n')}\nerror: linker failed\n`;
    const r = spawnSync(process.execPath, ['plugin/server.mjs', 'digest'], { input, encoding: 'utf8' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('×300');
    expect(r.stdout).toContain('error: linker failed');
  });

  it('reads a real shell pipe (non-blocking stdin) for digest and diff', () => {
    const sh = (cmd: string) => spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
    const node = JSON.stringify(process.execPath);
    expect(sh(`printf 'a 1\\na 2\\n' | ${node} plugin/server.mjs digest`).stdout).toContain('×2');
    const diff = 'diff --git a/x.ts b/x.ts\\n@@ -1 +1 @@ function f\\n-old\\n+new\\n';
    expect(sh(`printf '${diff}' | ${node} plugin/server.mjs diff`).stdout).toContain('x.ts +1 -1');
  });

  it('serves the tools over stdio with CLAUDE_PROJECT_DIR as root', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
    const client = new Client({ name: 't', version: '0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['plugin/server.mjs'], env: { ...process.env, CLAUDE_PROJECT_DIR: dir } as Record<string, string> }));
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('file_outline');
    const res = await client.callTool({ name: 'project_map', arguments: {} });
    expect((res.content as Array<{ text: string }>)[0]!.text).toContain('big.ts');
    expect(client.getInstructions()).toContain('plugin/server.mjs" digest');
    await client.close();
  });
});
