import { describe, expect, it } from 'vitest';
import { digest, normalizeLine } from '../src/digest.js';
import { jsonShape } from '../src/jsonshape.js';
import { isIgnored, parseIgnore } from '../src/ignore.js';
import { blockEnd, outline } from '../src/outline.js';

const lines = (s: string): string[] => s.split('\n');

describe('outline', () => {
  it('finds TypeScript declarations incl. methods and arrow functions', () => {
    const src = `export class Foo {\n  constructor() {}\n  async run(x: number): Promise<void> {\n    if (x) {\n    }\n  }\n}\nexport const add = (a: number, b: number) => a + b;\nexport interface Opts { a: 1 }\nfunction helper() {}`;
    const names = outline('a.ts', lines(src)).map((s) => `${s.kind}:${s.name}`);
    expect(names).toEqual(['class:Foo', 'method:constructor', 'method:run', 'function:add', 'type:Opts', 'function:helper']);
  });

  it('finds Python classes and functions', () => {
    const names = outline('a.py', lines('class A:\n    def m(self):\n        pass\n\nasync def f():\n    pass\n# def commented():')).map((s) => s.name);
    expect(names).toEqual(['A', 'm', 'f']);
  });

  it('finds C++ / Unreal style declarations without picking up statements', () => {
    const src = `class MYGAME_API AHero : public ACharacter\n{\n  void Tick(float Dt);\n};\n\nvoid AHero::Tick(float Dt)\n{\n    if (Dt > 0) { Move(Dt); }\n    return Foo(Dt);\n    int x = Compute(3);\n}`;
    const names = outline('Hero.cpp', lines(src)).map((s) => s.name);
    expect(names).toContain('AHero');
    expect(names).toContain('AHero::Tick');
    expect(names).not.toContain('Move');
    expect(names).not.toContain('Foo');
    expect(names).not.toContain('Compute');
  });

  it('lists markdown headings and ignores unknown types', () => {
    expect(outline('r.md', lines('# Title\ntext\n## Sub')).map((s) => s.kind)).toEqual(['h1', 'h2']);
    expect(outline('x.unknown', ['function a() {}'])).toEqual([]);
  });

  it('computes block ends for braces and indentation', () => {
    const ts = lines('function a() {\n  if (x) {\n    y();\n  }\n}\nfunction b() {}');
    expect(blockEnd('a.ts', ts, 1)).toBe(5);
    expect(blockEnd('a.ts', ts, 6)).toBe(6);
    const py = lines('def a():\n    x = 1\n\n    return x\n\ndef b():\n    pass');
    expect(blockEnd('a.py', py, 1)).toBe(4);
  });

  it('outlines GDScript (func, static func, class_name, signal, inner class)', () => {
    const gd = lines('extends Node\nclass_name Player\nsignal died(reason)\nenum State { IDLE, RUN }\n# func commented():\n@rpc func sync():\n\tpass\nstatic func make() -> Player:\n\treturn null\nfunc _ready():\n\tvar x = 1\n\n\tprint(x)\nclass Inner:\n\tfunc go():\n\t\tpass');
    const syms = outline('player.gd', gd);
    expect(syms.map((s) => `${s.kind}:${s.name}`)).toEqual(['class:Player', 'signal:died', 'type:State', 'function:sync', 'function:make', 'function:_ready', 'class:Inner', 'function:go']);
    expect(blockEnd('player.gd', gd, 10)).toBe(13);
    expect(syms.find((s) => s.name === 'go')?.sig).toBe(' func go():');
  });

  it('outlines Ruby, Lua, PHP and shell and finds `end`-closed blocks', () => {
    const rb = lines('module M\n  class A\n    def self.build(x)\n      x\n    end\n  end\nend');
    expect(outline('a.rb', rb).map((s) => s.name)).toEqual(['M', 'A', 'self.build']);
    expect(blockEnd('a.rb', rb, 3)).toBe(5);
    const lua = lines('local function f(a)\n  return a\nend\nfunction M.g() end');
    expect(outline('a.lua', lua).map((s) => s.name)).toEqual(['f', 'M.g']);
    expect(blockEnd('a.lua', lua, 1)).toBe(3);
    expect(outline('a.php', lines('final class C {\n  public static function run() {}\n}')).map((s) => s.name)).toEqual(['C', 'run']);
    expect(outline('a.sh', lines('build() {\n  make\n}\nfunction deploy {\n}')).map((s) => s.name)).toEqual(['build', 'deploy']);
  });

  it('ignores braces in strings', () => {
    expect(blockEnd('a.ts', lines('function a() {\n  const s = "}";\n}\n'), 1)).toBe(3);
  });
});

describe('digest', () => {
  it('collapses repeated lines with different numbers and keeps errors', () => {
    const log = [
      ...Array.from({ length: 200 }, (_, i) => `2026-01-01 10:00:${String(i % 60).padStart(2, '0')} INFO request ${i} ok in ${i}ms`),
      'ERROR database connection refused',
      ...Array.from({ length: 50 }, () => 'retrying...'),
      'done',
    ].join('\n');
    const d = digest(log, 30);
    expect(d.totalLines).toBe(252);
    expect(d.groups).toBeLessThanOrEqual(5);
    expect(d.text).toContain('×200');
    expect(d.text).toContain('ERROR database connection refused');
    expect(d.text.length).toBeLessThan(log.length / 10);
  });

  it('normalizes volatile tokens', () => {
    expect(normalizeLine('at 0xDEADBEEF id 42 12:00:01')).toBe('at <hex> id <n> <time>');
  });

  it('handles empty input', () => {
    expect(digest('', 20).totalLines).toBe(0);
  });
});

describe('jsonShape', () => {
  it('describes nested structures, optional keys and array lengths', () => {
    const shape = jsonShape({ users: [{ id: 1, name: 'Al', tags: ['a'] }, { id: 2 }], meta: { ok: true } });
    expect(shape).toContain('users[2]:');
    expect(shape).toContain('id: 1');
    expect(shape).toContain('name?: "Al"');
    expect(shape).toContain('tags?[1]: "a"');
    expect(shape).toContain('ok: true');
  });

  it('copes with scalars, null and empty arrays', () => {
    expect(jsonShape(5)).toBe('5');
    expect(jsonShape(null)).toContain('null');
    expect(jsonShape([])).toBe('[0]');
    expect(jsonShape({ a: [1, 'x', null] })).toContain('a[3]: number|string|null');
  });
});

describe('gitignore', () => {
  const rules = [...parseIgnore('# c\n*.log\n!keep.log\n/build\ncache/\ndocs/**/*.tmp\n', ''), ...parseIgnore('local.txt', 'sub')];
  it.each([
    ['a.log', false, true],
    ['x/keep.log', false, false],
    ['build', true, true],
    ['x/build', true, false],
    ['cache', true, true],
    ['cache', false, false],
    ['docs/a/b/c.tmp', false, true],
    ['docs/c.tmp', false, true],
    ['sub/local.txt', false, true],
    ['local.txt', false, false],
    ['src/main.ts', false, false],
  ])('%s (dir=%s) ignored=%s', (rel, isDir, expected) => {
    expect(isIgnored(rules, rel, isDir)).toBe(expected);
  });
});
