import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { csvShape } from '../src/csv.js';
import { lineDelta } from '../src/delta.js';
import { compactDiff } from '../src/diff.js';
import { looksLikeTests, smartDigest } from '../src/digest.js';
import { createServer } from '../src/server.js';

let dir: string;
let client: Client;
const call = async (name: string, args: Record<string, unknown>) => {
  const res = await client.callTool({ name, arguments: args });
  return { isError: Boolean(res.isError), text: (res.content as Array<{ text: string }>).map((c) => c.text).join('\n') };
};
const git = (...a: string[]) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8' });

const SRC = `export function total(items: number[]) {\n  return items.reduce((a, b) => a + b, 0);\n}\n\nexport function report(xs: number[]) {\n  const t = total(xs);\n  return \`sum \${t}\`;\n}\n\nexport class Cart {\n  sum() {\n    return total([1, 2]);\n  }\n}\n`;

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'tsm-f-')));
  writeFileSync(path.join(dir, 'calc.ts'), SRC);
  writeFileSync(path.join(dir, 'use.py'), 'from calc import total\n\ndef run():\n    return total([1])\n');
  writeFileSync(path.join(dir, 'data.csv'), `id,name,active,price\n${Array.from({ length: 50 }, (_, i) => `${i},"n, ${i}",${i % 2 ? 'true' : 'false'},${i}.5`).join('\n')}\n`);
  writeFileSync(path.join(dir, 'conf.yaml'), 'server:\n  port: 8080\n  hosts:\n    - a\n    - b\nusers:\n  - name: x\n    admin: true\n  - name: y\n');
  writeFileSync(path.join(dir, 'doc.md'), `# Title\nintro\n## Install\n${'words '.repeat(200)}\n## Usage\nshort\n`);
  git('init', '-q');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  const server = createServer(dir);
  const [c, s] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(s), client.connect(c)]);
});

afterAll(async () => {
  await client.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('callers', () => {
  it('lists call sites with their enclosing function and skips the definition', async () => {
    const r = await call('callers', { symbol: 'total' });
    expect(r.text.split('\n')[0]).toBe('total: 3 call sites in 2 files; defined calc.ts:1');
    expect(r.text).toContain('calc.ts:6 report: const t = total(xs);');
    expect(r.text).toContain('calc.ts:12 sum: return total([1, 2]);');
    expect(r.text).toContain('use.py:4 run: return total([1])');
  });
});

describe('git_diff', () => {
  it('shows only changed lines with the enclosing function', async () => {
    writeFileSync(path.join(dir, 'calc.ts'), SRC.replace('return `sum ${t}`;', 'return `total ${t}`;'));
    const r = await call('git_diff', {});
    expect(r.text).toContain('1 files +1 -1');
    expect(r.text).toContain('calc.ts +1 -1');
    expect(r.text).toContain('-  return `sum ${t}`;');
    expect(r.text).toContain('+  return `total ${t}`;');
    expect(r.text).not.toContain('const t = total(xs)');
    expect((await call('git_diff', { stat: true })).text).toBe('1 files +1 -1\ncalc.ts +1 -1');
  });

  it('rejects option-like refs', async () => {
    expect((await call('git_diff', { ref: '--output=/tmp/x' })).isError).toBe(true);
  });

  it('formats piped diffs, skipping lockfile bodies and shortening long hunks', () => {
    const lock = `diff --git a/package-lock.json b/package-lock.json\n@@ -1,2 +1,2 @@\n-a\n+b\n`;
    const long = `diff --git a/a.ts b/a.ts\n@@ -1,0 +1,30 @@ function f() {\n${Array.from({ length: 30 }, (_, i) => `+line ${i}`).join('\n')}\n`;
    const out = compactDiff(lock + long);
    expect(out).toContain('package-lock.json +1 -1 [body skipped]');
    expect(out).toContain('@1 function f() {');
    expect(out).toContain('… 16 more changed lines');
  });
});

describe('read cache', () => {
  it('answers unchanged, then the full text, then a delta after a change', async () => {
    const args = { path: 'doc.md', startLine: 1, endLine: 6 };
    const full = await call('read_slice', args);
    expect(full.text).toContain('1|# Title');
    expect((await call('read_slice', args)).text).toContain('unchanged since your last read_slice');
    expect((await call('read_slice', args)).text).toContain('1|# Title');
    writeFileSync(path.join(dir, 'doc.md'), `# Title\nintro changed\n## Install\n${'words '.repeat(200)}\n## Usage\nshort\n`);
    const d = await call('read_slice', args);
    expect(d.text).toContain('changed since your last read_slice');
    expect(d.text).toContain('- 2|intro');
    expect(d.text).toContain('+ 2|intro changed');
  });

  it('computes minimal line deltas', () => {
    expect(lineDelta('a\nb\nc', 'a\nx\nc')).toBe('- b\n+ x');
    expect(lineDelta('a', 'a\nb')).toBe('+ b');
  });
});

describe('data_shape and markdown', () => {
  it('describes CSV columns', async () => {
    const r = await call('data_shape', { path: 'data.csv' });
    expect(r.text).toContain('50 rows, 4 cols');
    expect(r.text).toContain('id: int');
    expect(r.text).toContain('name: string e.g. "n, 0"');
    expect(r.text).toContain('active: bool one of "false"|"true"');
    expect(r.text).toContain('price: float');
    expect(csvShape('a;b\n1;2\n', '.csv')).toContain('delimiter ";"');
  });

  it('describes YAML', async () => {
    const r = await call('data_shape', { path: 'conf.yaml' });
    expect(r.text).toContain(' port: 8080');
    expect(r.text).toContain(' hosts[2]: "a"');
    expect(r.text).toContain('users[2]:');
    expect(r.text).toContain(' admin?: true');
  });

  it('shows markdown sections with their token cost', async () => {
    const r = await call('file_outline', { path: 'doc.md' });
    expect(r.text).toMatch(/3 ## Install ~\d+/);
  });
});

describe('test output filter', () => {
  const pytest = [
    '============================= test session starts ==============================',
    ...Array.from({ length: 40 }, (_, i) => `tests/test_x.py::test_ok_${i} PASSED`),
    'tests/test_x.py::test_bad FAILED',
    '=================================== FAILURES ===================================',
    '___________________________________ test_bad ___________________________________',
    '    def test_bad():',
    '>       assert add(1, 1) == 3',
    'E       assert 2 == 3',
    '',
    'tests/test_x.py:12: AssertionError',
    '=========================== short test summary info ============================',
    'FAILED tests/test_x.py::test_bad - assert 2 == 3',
    '========================= 1 failed, 40 passed in 0.12s =========================',
  ].join('\n');

  it('keeps failures and the summary, drops passes', () => {
    expect(looksLikeTests(pytest.split('\n'))).toBe(true);
    const d = smartDigest(pytest, 60).text;
    expect(d).toContain('E       assert 2 == 3'.trim());
    expect(d).toContain('tests/test_x.py:12: AssertionError');
    expect(d).toContain('1 failed, 40 passed');
    expect(d).not.toContain('test_ok_7');
  });

  it('leaves non-test logs to the pattern digest', () => {
    expect(smartDigest('a 1\na 2\nERROR x', 20).text).toContain('×2');
  });
});

describe('savings', () => {
  it('reports session and all-time numbers', async () => {
    const r = await call('savings', {});
    expect(r.text).toMatch(/^session: \d+ calls/);
    expect(r.text).toContain('read_slice:');
    expect(r.text).toContain('all time');
  });
});
