import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const script = path.resolve('plugin/guard.mjs');
const dir = mkdtempSync(path.join(tmpdir(), 'tsm-hook-'));
const big = path.join(dir, 'big.ts');
const small = path.join(dir, 'small.ts');
writeFileSync(big, 'x'.repeat(40_000));
writeFileSync(small, 'x');
const session = `t${Date.now()}`;

function run(input: unknown, env: Record<string, string> = {}, file = script) {
  const r = spawnSync(process.execPath, [file], { input: typeof input === 'string' ? input : JSON.stringify(input), env: { ...process.env, ...env }, encoding: 'utf8' });
  return { code: r.status, err: r.stderr };
}

afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('guard hook: Read', () => {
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

describe('guard hook: Bash', () => {
  const bash = (sid: string, command: string, env: Record<string, string> = {}) => run({ session_id: sid, tool_name: 'Bash', cwd: dir, tool_input: { command } }, env);

  it('redirects git diff and unpiped test runs once, then allows them', () => {
    const sid = `${session}sh`;
    const diff = bash(sid, 'git diff HEAD~1');
    expect(diff.code).toBe(2);
    expect(diff.err).toContain('git_diff');
    expect(bash(sid, 'git diff HEAD~1').code).toBe(0);
    const test = bash(sid, 'npm test');
    expect(test.code).toBe(2);
    expect(test.err).toMatch(/npm test 2>&1 \| node ".*server\.mjs" digest/);
    expect(bash(sid, 'npm test').code).toBe(0);
    expect(bash(sid, 'cd app && cargo test').code).toBe(2);
    expect(bash(sid, 'python -m pytest -x').code).toBe(2);
  });

  it('blocks cat of a large file once, like Read', () => {
    const r = bash(`${session}cat`, 'cat big.ts');
    expect(r.code).toBe(2);
    expect(r.err).toContain('read_symbol');
    expect(bash(`${session}cat`, 'cat big.ts').code).toBe(0);
  });

  it('leaves summaries, piped or redirected output and other commands alone', () => {
    const sid = `${session}ok`;
    for (const c of ['git diff --stat', 'git diff | head -50', 'npm test 2>&1 | tail -20', 'npm test > out.log', 'npm test 2>&1 | token-saver digest', 'cat small.ts', 'ls -la', 'git status', 'npm install', 'echo npm test'])
      expect(bash(sid, c).code, c).toBe(0);
    expect(bash(`${session}off`, 'npm test', { TOKEN_SAVER_GUARD_BASH: 'off' }).code).toBe(0);
    expect(bash(`${session}off2`, 'npm test', { TOKEN_SAVER_GUARD: 'off' }).code).toBe(0);
  });

  it('keeps guard-read.mjs working for old settings', () => {
    expect(run({ session_id: `${session}shim`, tool_input: { file_path: big } }, {}, path.resolve('plugin/guard-read.mjs')).code).toBe(2);
  });
});

describe('bundled plugin server (plugin/server.mjs)', () => {
  it('prints a short usage rule for the SessionStart hook', () => {
    const r = spawnSync(process.execPath, ['plugin/server.mjs', 'session-hook'], { input: JSON.stringify({ cwd: dir, source: 'startup' }), encoding: 'utf8', env: { ...process.env, TOKEN_SAVER_MEMORY_DIR: path.join(dir, 'mem') } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('read_symbol');
    expect(r.stdout).toContain('recall');
    expect(r.stdout.length).toBeLessThan(600);
    const off = spawnSync(process.execPath, ['plugin/server.mjs', 'session-hook'], { input: '{}', encoding: 'utf8', env: { ...process.env, TOKEN_SAVER_SESSION_HOOK: 'off' } });
    expect(off.stdout).toBe('');
  });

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
