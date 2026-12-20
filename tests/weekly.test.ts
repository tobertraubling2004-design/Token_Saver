import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { estimate, parseAt, parseReset, scan, sessionWarning, statusText, units, update, weekStart } from '../src/weekly.js';

const base = mkdtempSync(path.join(tmpdir(), 'tsm-week-'));
const claude = path.join(base, 'claude');
const state = path.join(base, 'state');
process.env.CLAUDE_CONFIG_DIR = claude;
process.env.TOKEN_SAVER_STATS_DIR = state;
const BERLIN = 'Europe/Berlin';
const SAT = { day: 6, hour: 19, minute: 0 };
const H = 3_600_000;

afterAll(() => rmSync(base, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(claude, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
  mkdirSync(path.join(claude, 'projects', 'proj'), { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(path.join(state, 'weekly.json'), JSON.stringify({ version: 1, reset: SAT, tz: BERLIN, anchors: [] }));
});

let n = 0;
/** One assistant log line; output tokens only, Sonnet: 5 units per token. */
const reply = (t: number, out: number, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'assistant', timestamp: new Date(t).toISOString(), requestId: `req${++n}`, message: { id: `msg${n}`, model: 'claude-sonnet-4-5', usage: { input_tokens: 0, output_tokens: out } }, ...extra });
const log = (file: string, lines: string[]) => appendFileSync(path.join(claude, 'projects', 'proj', file), `${lines.join('\n')}\n`);

describe('time', () => {
  it('finds the last reset in Berlin time, across DST', () => {
    expect(new Date(weekStart(Date.parse('2026-12-20T20:30:00Z'), SAT, BERLIN)).toISOString()).toBe('2026-12-19T18:00:00.000Z');
    expect(new Date(weekStart(Date.parse('2026-12-19T17:59:00Z'), SAT, BERLIN)).toISOString()).toBe('2026-12-12T18:00:00.000Z');
    expect(new Date(weekStart(Date.parse('2026-12-19T18:00:00Z'), SAT, BERLIN)).toISOString()).toBe('2026-12-19T18:00:00.000Z');
    expect(new Date(weekStart(Date.parse('2027-04-01T12:00:00Z'), SAT, BERLIN)).toISOString()).toBe('2027-03-27T18:00:00.000Z');
    expect(new Date(weekStart(Date.parse('2027-04-04T12:00:00Z'), SAT, BERLIN)).toISOString()).toBe('2027-04-03T17:00:00.000Z');
  });

  it('reads reset and anchor times', () => {
    expect(parseReset('sat 19:00')).toEqual(SAT);
    expect(parseReset('Samstag 19 Uhr')).toEqual(SAT);
    expect(parseReset('Sa 7pm')).toEqual(SAT);
    expect(parseReset('Sonntag 9:30')).toEqual({ day: 0, hour: 9, minute: 30 });
    expect(parseReset('Do 8')).toEqual({ day: 4, hour: 8, minute: 0 });
    expect(parseReset('someday')).toBeUndefined();
    expect(new Date(parseAt('2026-12-20 21:30', BERLIN)!).toISOString()).toBe('2026-12-20T20:30:00.000Z');
    expect(new Date(parseAt('2026-12-20T21:30:00+01:00', BERLIN)!).toISOString()).toBe('2026-12-20T20:30:00.000Z');
  });
});

describe('usage from logs', () => {
  it('weighs models and token kinds like prices', () => {
    expect(units('claude-sonnet-4-5', { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 40 })).toBe(100 + 50 + 100 + 50);
    expect(units('claude-opus-4-5', { output_tokens: 3 })).toBeCloseTo(25);
    expect(units('claude-opus-4-1', { output_tokens: 1 })).toBe(25);
    expect(units('claude-haiku-4-5', { input_tokens: 3 })).toBeCloseTo(1);
  });

  it('counts each reply once, reads incrementally and keeps an unfinished line for later', () => {
    const t = Date.parse('2026-12-20T10:00:00Z');
    const a = reply(t, 10);
    log('a.jsonl', [a, a, '{"type":"user"}', reply(t + H, 20)]); // a twice: one reply over two content blocks
    log('b.jsonl', [a]); // copied by --resume
    const now = t + 2 * H;
    expect(sumAll(scan(now).cache)).toBe(150);
    const half = reply(t + H, 2).slice(0, 40);
    appendFileSync(path.join(claude, 'projects', 'proj', 'a.jsonl'), half);
    expect(sumAll(scan(now).cache)).toBe(150);
    appendFileSync(path.join(claude, 'projects', 'proj', 'a.jsonl'), `${reply(t + H, 2).slice(40)}\n`.replace(/req\d+/, 'reqX').replace(/msg\d+/, 'msgX'));
    const r = scan(now).cache;
    expect(sumAll(r)).toBe(160);
    // Subagent logs in a session folder are read too.
    mkdirSync(path.join(claude, 'projects', 'proj', 's1', 'subagents'), { recursive: true });
    appendFileSync(path.join(claude, 'projects', 'proj', 's1', 'subagents', 'x.jsonl'), `${reply(t, 100)}\n`);
    expect(sumAll(scan(now).cache) - sumAll(r)).toBe(500);
  });
});

const sumAll = (c: { slots: Record<string, number> }) => Object.values(c.slots).reduce((a, b) => a + b, 0);

/** Usage spread evenly over [from, to): total units, Sonnet output. */
function spread(file: string, from: number, to: number, total: number, steps = 20): void {
  const lines: string[] = [];
  for (let i = 0; i < steps; i++) lines.push(reply(from + ((to - from) * (i + 0.5)) / steps, total / 5 / steps));
  log(file, lines);
}

describe('pace', () => {
  const ws = Date.parse('2026-12-19T18:00:00Z'); // Sat 19:00 Berlin
  const now = Date.parse('2026-12-20T20:30:00Z'); // Sun 21:30, 15.8 % of the week

  it('stage 1: warns when this week runs far above the usual pace, without any anchor', () => {
    for (let w = 1; w <= 3; w++) spread(`w${w}.jsonl`, ws - w * 7 * 24 * H, ws - (w - 1) * 7 * 24 * H, 10_000);
    spread('now.jsonl', ws, now, 4_000); // 40 % of a usual week after 16 % of the time
    const e = estimate(now);
    expect(e.usualWeeks).toBe(2); // the oldest, possibly cut-off week is skipped
    expect(e.usual).toBeCloseTo(10_000, -1);
    expect(e.budget).toBeUndefined();
    expect(e.warn).toBe(true);
    const w = sessionWarning(e, BERLIN, true)!;
    expect(w.user).toContain('über dem üblichen Tempo');
    expect(w.user).toContain('/model');
    expect(w.user).toContain('keine App- oder Browser-Chats');
  });

  it('stage 1: quiet on a normal week', () => {
    for (let w = 1; w <= 3; w++) spread(`w${w}.jsonl`, ws - w * 7 * 24 * H, ws - (w - 1) * 7 * 24 * H, 10_000);
    spread('now.jsonl', ws, now, 1_500);
    expect(estimate(now).warn).toBe(false);
  });

  it('stage 2: one anchor (31 %) gives the budget and when it runs out', () => {
    spread('now.jsonl', ws, now, 3_100);
    const text = update({ percent: 31, at: '2026-12-20 21:30' }, now);
    expect(text).toContain('~31 %');
    const e = estimate(now);
    expect(e.budget).toBeCloseTo(10_000, -1);
    // 31 % after 15.8 % of the week: runs out early Wednesday.
    expect(e.hitAt).toBeDefined();
    expect(new Date(e.hitAt!).toISOString().slice(0, 10)).toBe('2026-12-23'); // 26.5 h / 0.31 = 85.5 h after the reset: Wed ~05:30
    expect(e.warn).toBe(true);
    expect(sessionWarning(e, BERLIN, true)!.user).toMatch(/voraussichtlich erreicht: Mi\.?, 23\.12\./);
    expect(sessionWarning(e, BERLIN, false)!.claude).toContain('economical');
    // The value is fixed in the config once the logs covered it.
    estimate(now + 2 * H);
    const cfg = JSON.parse(readFileSync(path.join(state, 'weekly.json'), 'utf8'));
    expect(cfg.anchors[0].units).toBeCloseTo(3_100, -1);
  });

  it('stage 2: quiet when the anchor shows a slow week', () => {
    spread('now.jsonl', ws, now, 1_000);
    update({ percent: 8, at: '2026-12-20 21:30' }, now);
    const e = estimate(now);
    expect(e.hitAt).toBeUndefined();
    expect(e.warn).toBe(false);
    expect(statusText(e, BERLIN, true)).toContain('reicht es bis zum Reset');
  });

  it('stage 3: later anchors and a reached limit refine the budget', () => {
    const prev = ws - 7 * 24 * H;
    spread('prev.jsonl', prev, prev + 5 * 24 * H, 12_000);
    // Limit error at the end of last week's usage: 12,000 units = 100 %.
    log('prev.jsonl', [
      JSON.stringify({ type: 'assistant', timestamp: new Date(prev + 5 * 24 * H).toISOString(), isApiErrorMessage: true, message: { content: [{ type: 'text', text: "You've hit your weekly limit · resets Sat 7pm" }] } }),
    ]);
    spread('now.jsonl', ws, now, 2_000);
    update({ percent: 20, at: '2026-12-20 21:30' }, now); // says 10,000
    const e = estimate(now);
    expect(e.anchors).toBe(2);
    expect(e.budget!).toBeGreaterThan(10_000);
    expect(e.budget!).toBeLessThan(12_000);
    const cfg = JSON.parse(readFileSync(path.join(state, 'weekly.json'), 'utf8'));
    expect(cfg.anchors.map((a: { source: string }) => a.source)).toEqual(['limit', 'user']);
  });

  it('rejects bad input', () => {
    expect(() => update({ percent: 120 }, now)).toThrow();
    expect(() => update({ reset: 'whenever' }, now)).toThrow();
    expect(() => update({ tz: 'Mars/Olympus' }, now)).toThrow();
    expect(() => update({ percent: 10, at: '2099-01-01 10:00' }, now)).toThrow();
  });
});

describe('plugin', () => {
  it('SessionStart shows the warning to the user and a note to Claude, plain context otherwise', () => {
    const t = Date.now();
    const ws = weekStart(t, SAT, BERLIN);
    if (t - ws < 12 * H) return; // too early in the week for a stable pace in this real-time test
    spread('now.jsonl', ws, t - 60_000, 5_000);
    writeFileSync(path.join(state, 'weekly.json'), JSON.stringify({ version: 1, reset: SAT, tz: BERLIN, anchors: [{ at: new Date(t - 30_000).toISOString(), percent: 90, source: 'user' }] }));
    const env = { ...process.env, TOKEN_SAVER_LANG: 'de', TOKEN_SAVER_MEMORY_DIR: path.join(base, 'mem') };
    const r = spawnSync(process.execPath, ['plugin/server.mjs', 'session-hook'], { input: '{}', encoding: 'utf8', env });
    expect(r.status).toBe(0);
    const out = JSON.parse(r.stdout);
    expect(out.systemMessage).toContain('Wochenlimit');
    expect(out.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(out.hookSpecificOutput.additionalContext).toContain('read_symbol');
    const quiet = spawnSync(process.execPath, ['plugin/server.mjs', 'session-hook'], { input: '{}', encoding: 'utf8', env: { ...env, TOKEN_SAVER_NO_WEEKLY: '1' } });
    expect(quiet.stdout.trim().startsWith('{')).toBe(false);
  });

  it('week CLI sets an anchor and prints the status', () => {
    const r = spawnSync(process.execPath, ['plugin/server.mjs', 'week', '--percent', '31', '--reset', 'Sa 19:00', '--tz', BERLIN], { encoding: 'utf8', env: { ...process.env, TOKEN_SAVER_LANG: 'en' } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Reset');
    expect(JSON.parse(readFileSync(path.join(state, 'weekly.json'), 'utf8')).anchors).toHaveLength(1);
  });
});
