import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { statsDir } from './stats.js';

/**
 * Weekly limit pace. Hooks and MCP servers do not get the weekly usage limit from Claude Code (only a status
 * line script does, as `rate_limits.seven_day`), so this estimates it from
 * Claude Code's own session logs (~/.claude/projects/**\/*.jsonl, token usage per reply):
 *  1. without any input: this week's usage is compared with the usual pace of earlier weeks;
 *  2. with one anchor ("31 % used" at a time): budget = usage since the reset / 31 %, so the plugin can say
 *     when the limit will be reached at the current pace;
 *  3. every further anchor, and every "weekly limit reached" error in the logs, refines the budget.
 * Only Claude Code on this computer is visible: chats in the app or the browser count against the same limit
 * but not in these logs. Anchors absorb that as long as the mix stays similar.
 */

const SLOT_MS = 15 * 60_000;
const WEEK_MS = 7 * 86_400_000;
const KEEP_WEEKS = 6;
const MAX_ANCHORS = 12;
/** Raise when `units` or PROMOS change: the logs are read again and anchors are worked out anew. */
const WEIGHTS = 3;

export interface Reset {
  day: number; // 0 = Sunday … 6 = Saturday
  hour: number;
  minute: number;
}

export interface Anchor {
  at: string; // ISO time
  percent: number;
  source: 'user' | 'limit';
  /** Usage units from the week's reset up to `at`, fixed once known (logs get cleaned up). */
  units?: number;
}

export interface WeeklyConfig {
  version: 1;
  /** WEIGHTS the anchors' `units` were computed with. */
  weights?: number;
  reset: Reset;
  tz?: string;
  anchors: Anchor[];
}

interface FileState {
  size: number;
  offset: number;
}

interface UsageCache {
  version: typeof WEIGHTS;
  files: Record<string, FileState>;
  /** Units per 15-minute slot (slot = floor(epoch ms / 15 min)). */
  slots: Record<string, number>;
  /** Short ids of replies already counted, per day (a reply spans several lines; forked sessions copy history). */
  seen: Record<string, string[]>;
  /** Times a "weekly limit reached" error appeared. */
  limits: string[];
}

export function weeklyDisabled(): boolean {
  return Boolean(process.env.TOKEN_SAVER_NO_WEEKLY);
}

const configFile = (): string => path.join(statsDir(), 'weekly.json');
const cacheFile = (): string => path.join(statsDir(), 'usage-cache.json');
export const claudeDir = (): string => process.env.CLAUDE_CONFIG_DIR ?? path.join(homedir(), '.claude');

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeJson(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data));
  renameSync(tmp, file);
}

export const DEFAULT_RESET: Reset = { day: 6, hour: 19, minute: 0 };

export function loadConfig(): WeeklyConfig {
  const c = readJson<Partial<WeeklyConfig>>(configFile());
  const r = c?.reset;
  const reset = r && [r.day, r.hour, r.minute].every((n) => Number.isInteger(n)) ? r : DEFAULT_RESET;
  let anchors = Array.isArray(c?.anchors) ? c.anchors : [];
  // Units from older weights do not compare with today's: drop them, budgetFrom() takes them from the logs again.
  if (c?.weights !== WEIGHTS) anchors = anchors.map(({ units: _old, ...a }) => a);
  return { version: 1, weights: WEIGHTS, reset, tz: typeof c?.tz === 'string' ? c.tz : undefined, anchors };
}

export function saveConfig(c: WeeklyConfig): void {
  writeJson(configFile(), c);
}

// ───────────────────────── time zones ─────────────────────────

export const systemTz = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function wallParts(t: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number; wd: number } {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' });
    fmtCache.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(t))) p[x.type] = x.value;
  return { y: +p.year!, mo: +p.month!, d: +p.day!, h: +p.hour! % 24, mi: +p.minute!, wd: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday!) };
}

/** UTC time of a wall-clock time in a time zone (DST-aware). */
export function wallToUtc(y: number, mo: number, d: number, h: number, mi: number, tz: string): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const off = (t: number): number => {
    const w = wallParts(t, tz);
    return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - Math.floor(t / 60_000) * 60_000;
  };
  let t = guess - off(guess);
  t = guess - off(t);
  return t;
}

/** Start of the week (last reset at or before t). */
export function weekStart(t: number, reset: Reset, tz: string): number {
  const w = wallParts(t, tz);
  let back = (w.wd - reset.day + 7) % 7;
  if (back === 0 && w.h * 60 + w.mi < reset.hour * 60 + reset.minute) back = 7;
  const day = new Date(Date.UTC(w.y, w.mo - 1, w.d - back));
  return wallToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), reset.hour, reset.minute, tz);
}

const DAYS: Array<[RegExp, number]> = [
  [/^(su|so)/, 0],
  [/^mo/, 1],
  [/^(tu|di)/, 2],
  [/^(we|mi)/, 3],
  [/^(th|do)/, 4],
  [/^fr/, 5],
  [/^(sa|sonnab)/, 6],
];

/** "sat 19:00", "Samstag 19 Uhr", "Sa 7pm" → Reset. */
export function parseReset(s: string): Reset | undefined {
  const m = /^\s*([a-zäöü]+)\.?,?\s+(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|uhr|h)?\s*$/i.exec(s);
  if (!m) return undefined;
  const name = m[1]!.toLowerCase();
  const day = name.startsWith('sonnt') || name.startsWith('sun') ? 0 : DAYS.find(([re]) => re.test(name))?.[1];
  let hour = Number(m[2]);
  const ap = m[4]?.toLowerCase();
  if (ap === 'pm' && hour < 12) hour += 12;
  if (ap === 'am' && hour === 12) hour = 0;
  const minute = Number(m[3] ?? 0);
  if (day === undefined || hour > 23 || minute > 59) return undefined;
  return { day, hour, minute };
}

/** ISO with offset, or "YYYY-MM-DD HH:MM" in the configured time zone. */
export function parseAt(s: string, tz: string): number | undefined {
  const m = /^\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2})?\s*$/.exec(s);
  if (m) return wallToUtc(+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, tz);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : undefined;
}

// ───────────────────────── reading the logs ─────────────────────────

interface Price {
  /** Base input price in $ per million tokens; output is 5x that on every model. */
  input: number;
  /** Cache read price as a fraction of the input price. */
  read: number;
}

/** API prices by model family and version (platform.claude.com pricing page, 2026-12-21). Newer versions than listed count like the newest known one. */
function price(model: string, promptTokens: number): Price {
  const m = model.toLowerCase();
  const hit = /(fable|mythos|opus|sonnet|haiku)(?:-(\d+)(?:-(\d{1,2})(?!\d))?)?/.exec(m);
  const old = /claude-3/.test(m); // claude-3-opus, claude-3-5-sonnet: version before the family name
  const v = old ? 3 : hit?.[2] ? Number(hit[2]) + Number(hit[3] ?? 0) / 100 : Infinity; // 5.06 = version 5.6
  switch (hit?.[1]) {
    case 'fable':
    case 'mythos':
      return { input: v >= 5.02 ? 8 : 10, read: v >= 5.01 ? 0.025 : 0.1 };
    case 'opus':
      return v >= 5.05 ? { input: 4, read: 0.05 } : { input: v >= 4.05 ? 5 : 15, read: 0.1 };
    case 'haiku':
      return { input: v >= 5.05 ? (promptTokens > 100_000 ? 0.5 : 0.1) : 1, read: 0.1 };
    default:
      return { input: v >= 5 ? 2 : 3, read: v >= 5.05 ? 0.05 : 0.1 };
  }
}

/** Price-like weight of one reply; one input token on the current Sonnet = 1. The weekly limit weighs models roughly by price. */
export function units(model: string, u: Record<string, unknown>): number {
  const num = (o: unknown, k: string): number => {
    const x = (o as Record<string, unknown> | null | undefined)?.[k];
    return typeof x === 'number' ? x : 0;
  };
  const input = num(u, 'input_tokens');
  const read = num(u, 'cache_read_input_tokens');
  const write = num(u, 'cache_creation_input_tokens');
  const write1h = num(u.cache_creation, 'ephemeral_1h_input_tokens'); // part of `write`; costs 2x instead of 1.25x
  const p = price(model, input + read + write);
  return (p.input / 2) * (input + 5 * num(u, 'output_tokens') + 1.25 * write + 0.75 * write1h + p.read * read);
}

/** Times when Anthropic counted usage at a reduced rate toward the limits of paid plans. */
const PROMOS = [
  // support.claude.com/en/articles/19096155: 21 Dec 2026 11am PT to 3 Jan 2027 4pm PT, usage counts half.
  { from: Date.parse('2026-12-21T19:00:00Z'), to: Date.parse('2027-01-04T00:00:00Z'), factor: 0.5 },
];
const promoFactor = (t: number): number => PROMOS.find((p) => t >= p.from && t < p.to)?.factor ?? 1;

const LIMIT_RE = /\bweekly\b.{0,40}\blimit|\blimit\b.{0,40}\bweek/i;
/** "weekly Fable limit": a limit for one model only, says nothing about the overall one. */
const MODEL_LIMIT_RE = /\b(?:fable|opus|sonnet|haiku)\b(?:\s+\w+)?\s+limit/i;

function logFiles(dir: string, depth: number, out: Array<{ file: string; size: number; mtime: number }>): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) logFiles(p, depth - 1, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) {
      try {
        const st = statSync(p);
        out.push({ file: p, size: st.size, mtime: st.mtimeMs });
      } catch {
        /* vanished */
      }
    }
  }
}

export interface ScanResult {
  cache: UsageCache;
  /** True if the time budget ran out before all logs were read (continues next time). */
  partial: boolean;
}

/** Reads new log lines since the last scan (incremental, bounded by budgetMs) and updates the cache file. */
export function scan(now = Date.now(), budgetMs = 1500): ScanResult {
  const deadline = Date.now() + budgetMs;
  const old = readJson<UsageCache>(cacheFile());
  const cache: UsageCache = old?.version === WEIGHTS ? old : { version: WEIGHTS, files: {}, slots: {}, seen: {}, limits: [] };
  let seen: Set<string> | undefined; // built only when there are new lines
  const minSlot = Math.floor((now - KEEP_WEEKS * WEEK_MS) / SLOT_MS);
  const files: Array<{ file: string; size: number; mtime: number }> = [];
  logFiles(path.join(claudeDir(), 'projects'), 4, files);
  files.sort((a, b) => b.mtime - a.mtime);
  let partial = false;
  let changed = false;
  const live = new Set<string>();
  for (const f of files) {
    live.add(f.file);
    if (f.mtime < now - KEEP_WEEKS * WEEK_MS) continue;
    const st = cache.files[f.file];
    let offset = st && st.size <= f.size ? st.offset : 0;
    if (offset >= f.size) continue;
    if (Date.now() > deadline) {
      partial = true;
      break;
    }
    changed = true;
    let fd: number;
    try {
      fd = openSync(f.file, 'r');
    } catch {
      continue;
    }
    try {
      const CHUNK = 1 << 20;
      const buf = Buffer.alloc(CHUNK);
      let rest = '';
      while (offset < f.size) {
        const n = readSync(fd, buf, 0, Math.min(CHUNK, f.size - offset), offset);
        if (n <= 0) break;
        const text = rest + buf.toString('utf8', 0, n);
        const lastNl = text.lastIndexOf('\n');
        const complete = lastNl >= 0 ? text.slice(0, lastNl) : '';
        rest = lastNl >= 0 ? text.slice(lastNl + 1) : text;
        offset += n;
        seen ??= new Set(Object.values(cache.seen).flat());
        for (const line of complete.split('\n')) parseLine(line, cache, minSlot, seen);
        if (Date.now() > deadline && offset < f.size) {
          partial = true;
          break;
        }
      }
      // Bytes of an unfinished last line are read again next time.
      cache.files[f.file] = { size: f.size, offset: offset - Buffer.byteLength(rest) };
    } finally {
      closeSync(fd);
    }
    if (partial) break;
  }
  // Prune: deleted logs, old slots and ids.
  for (const k of Object.keys(cache.files)) if (!live.has(k)) delete cache.files[k];
  for (const k of Object.keys(cache.slots)) if (+k < minSlot) delete cache.slots[k];
  for (const k of Object.keys(cache.seen)) if (+k < Math.floor(minSlot / 96)) delete cache.seen[k];
  cache.limits = cache.limits.filter((t) => Date.parse(t) >= now - KEEP_WEEKS * WEEK_MS).slice(-20);
  if (changed || !old) {
    try {
      writeJson(cacheFile(), cache);
    } catch {
      /* read-only home: estimate from memory only */
    }
  }
  return { cache, partial };
}

function parseLine(line: string, cache: UsageCache, minSlot: number, seen: Set<string>): void {
  if (line.length < 20 || (!line.includes('"usage"') && !line.includes('"isApiErrorMessage"'))) return;
  let o: { type?: string; timestamp?: string; requestId?: string; uuid?: string; isApiErrorMessage?: boolean; message?: { id?: string; model?: string; usage?: Record<string, unknown>; content?: unknown } };
  try {
    o = JSON.parse(line);
  } catch {
    return;
  }
  if (o.type !== 'assistant' || !o.message || !o.timestamp) return;
  const t = Date.parse(o.timestamp);
  if (!Number.isFinite(t)) return;
  const slot = Math.floor(t / SLOT_MS);
  if (o.isApiErrorMessage) {
    const c = o.message.content;
    const text = Array.isArray(c) ? c.map((x: { text?: string }) => x?.text ?? '').join(' ') : String(c ?? '');
    if (LIMIT_RE.test(text) && !MODEL_LIMIT_RE.test(text) && !cache.limits.includes(o.timestamp)) cache.limits.push(o.timestamp);
    return;
  }
  if (!o.message.usage || slot < minSlot) return;
  const full = o.message.id ?? o.requestId ?? o.uuid;
  if (full) {
    const id = full.slice(-12);
    if (seen.has(id)) return; // same reply split over several lines, or copied into a forked session
    seen.add(id);
    (cache.seen[Math.floor(slot / 96)] ??= []).push(id);
  }
  const u = units(o.message.model ?? '', o.message.usage) * promoFactor(t);
  if (u > 0) cache.slots[slot] = Math.round(((cache.slots[slot] ?? 0) + u) * 10) / 10;
}

/** Units in [from, to). */
export function sumRange(cache: UsageCache, from: number, to: number): number {
  const a = Math.floor(from / SLOT_MS);
  const b = Math.floor(to / SLOT_MS);
  let s = 0;
  for (const [k, v] of Object.entries(cache.slots)) {
    const n = +k;
    if (n >= a && n < b) s += v;
  }
  return s;
}

// ───────────────────────── estimate ─────────────────────────

export interface Estimate {
  weekStart: number;
  nextReset: number;
  used: number;
  /** Fraction of the week that has passed. */
  elapsed: number;
  /** Estimated weekly budget in units (from anchors), if any. */
  budget?: number;
  anchors: number;
  /** Estimated share used, 0..∞ (with budget). */
  share?: number;
  /** When the limit is reached at this week's pace, if before the reset. */
  hitAt?: number;
  /** Mean of earlier full weeks with usage (no anchor needed). */
  usual?: number;
  usualWeeks: number;
  warn: boolean;
  partial: boolean;
}

/** Budget from anchors: weighted mean of usage/percent, newer and higher percentages count more. */
export function budgetFrom(cfg: WeeklyConfig, cache: UsageCache, tz: string, now: number, partial = false): { budget?: number; count: number; changed: boolean } {
  let changed = false;
  for (const l of cache.limits) {
    const ws = weekStart(Date.parse(l), cfg.reset, tz);
    // One limit anchor per week: the first "limit reached" error of that week.
    if (!cfg.anchors.some((a) => a.source === 'limit' && weekStart(Date.parse(a.at), cfg.reset, tz) === ws)) {
      cfg.anchors.push({ at: new Date(Date.parse(l)).toISOString(), percent: 100, source: 'limit' });
      changed = true;
    }
  }
  let sw = 0;
  let sb = 0;
  let count = 0;
  for (const a of cfg.anchors) {
    const t = Date.parse(a.at);
    if (!Number.isFinite(t) || a.percent < 3 || t > now) continue;
    if (a.units === undefined) {
      const ws = weekStart(t, cfg.reset, tz);
      // Only fix the value once the logs cover the anchor (and its week is not older than what we keep).
      if (ws < now - (KEEP_WEEKS - 1) * WEEK_MS) continue;
      const u = sumRange(cache, ws, t);
      if (u <= 0) continue;
      if (!partial && t < now - 3_600_000) {
        a.units = Math.round(u);
        changed = true;
      }
      add(u, a, t);
    } else add(a.units, a, t);
  }
  function add(u: number, a: Anchor, t: number): void {
    const w = (Math.min(a.percent, 100) / 100) * 0.5 ** ((now - t) / (4 * WEEK_MS));
    sb += w * (u / (Math.min(a.percent, 100) / 100));
    sw += w;
    count++;
  }
  return { budget: sw > 0 ? sb / sw : undefined, count, changed };
}

export function estimate(now = Date.now(), budgetMs = 1500): Estimate {
  const cfg = loadConfig();
  const tz = cfg.tz ?? systemTz();
  const { cache, partial } = scan(now, budgetMs);
  const ws = weekStart(now, cfg.reset, tz);
  const next = weekStart(ws + WEEK_MS + 3_600_000 * 3, cfg.reset, tz); // DST-safe next reset
  const used = sumRange(cache, ws, now);
  const elapsed = Math.min(1, Math.max(0, (now - ws) / (next - ws)));
  const b = budgetFrom(cfg, cache, tz, now, partial);
  if (b.changed) {
    cfg.anchors = cfg.anchors.sort((x, y) => Date.parse(x.at) - Date.parse(y.at)).slice(-MAX_ANCHORS);
    try {
      saveConfig(cfg);
    } catch {
      /* ignore */
    }
  }
  // Earlier full weeks the logs cover (the week of the oldest data may be cut off, so it is skipped).
  const keys = Object.keys(cache.slots).map(Number);
  const oldestWeek = keys.length ? weekStart(Math.min(...keys) * SLOT_MS, cfg.reset, tz) : ws;
  const weeks: number[] = [];
  for (let e = ws, i = 0; i < 4; i++) {
    const s = weekStart(e - 1, cfg.reset, tz);
    if (s <= oldestWeek) break;
    const u = sumRange(cache, s, e);
    if (u > 0) weeks.push(u);
    e = s;
  }
  const usual = weeks.length ? weeks.reduce((a, c) => a + c, 0) / weeks.length : undefined;
  const est: Estimate = { weekStart: ws, nextReset: next, used, elapsed, anchors: b.count, usualWeeks: weeks.length, warn: false, partial };
  if (usual) est.usual = usual;
  if (b.budget) {
    est.budget = b.budget;
    est.share = used / b.budget;
    const rate = used / Math.max(now - ws, 3_600_000);
    if (est.share >= 1) est.hitAt = now;
    else if (rate > 0) {
      const hit = now + (b.budget - used) / rate;
      if (hit < next) est.hitAt = hit;
    }
    est.warn = est.share >= 0.9 || (est.hitAt !== undefined && elapsed >= 0.03);
  } else if (usual && elapsed >= 0.05) {
    est.warn = used > 1.5 * usual * elapsed && used > 0.25 * usual;
  }
  return est;
}

// ───────────────────────── messages ─────────────────────────

export function lang(): 'de' | 'en' {
  const l = process.env.TOKEN_SAVER_LANG ?? process.env.LC_ALL ?? process.env.LANG ?? Intl.DateTimeFormat().resolvedOptions().locale ?? '';
  return /^de/i.test(l) ? 'de' : 'en';
}

function when(t: number, tz: string, de: boolean): string {
  return new Intl.DateTimeFormat(de ? 'de-DE' : 'en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(t));
}

const pct = (x: number): string => `${Math.round(x * 100)} %`;

/** One-paragraph status (tool and CLI). */
export function statusText(e: Estimate, tz = loadConfig().tz ?? systemTz(), de = lang() === 'de'): string {
  const lines: string[] = [];
  const reset = when(e.nextReset, tz, de);
  if (e.share !== undefined) {
    lines.push(
      de
        ? `Wochenlimit (Schätzung aus ${e.anchors} Anker${e.anchors === 1 ? '' : 'n'}): ~${pct(e.share)} verbraucht, ${pct(e.elapsed)} der Woche vorbei. Reset ${reset}.`
        : `Weekly limit (estimate from ${e.anchors} anchor${e.anchors === 1 ? '' : 's'}): ~${pct(e.share)} used, ${pct(e.elapsed)} of the week passed. Reset ${reset}.`,
    );
    if (e.hitAt !== undefined)
      lines.push(e.share >= 1 ? (de ? 'Das Limit ist vermutlich erreicht.' : 'The limit is probably reached.') : de ? `Bei diesem Tempo voraussichtlich erreicht: ${when(e.hitAt, tz, de)}.` : `At this pace it is reached around ${when(e.hitAt, tz, de)}.`);
    else lines.push(de ? `Bei diesem Tempo reicht es bis zum Reset (~${pct(e.share / Math.max(e.elapsed, 0.01))} am Wochenende).` : `At this pace it lasts until the reset (~${pct(e.share / Math.max(e.elapsed, 0.01))} by then).`);
  } else if (e.usual) {
    const ratio = e.used / (e.usual * Math.max(e.elapsed, 0.01));
    lines.push(
      de
        ? `Diese Woche: ${pct(e.used / e.usual)} einer üblichen Woche (Mittel aus ${e.usualWeeks}), ${pct(e.elapsed)} der Woche vorbei, also ${ratio >= 1 ? `${pct(ratio - 1)} über` : `${pct(1 - ratio)} unter`} dem üblichen Tempo. Reset ${reset}.`
        : `This week: ${pct(e.used / e.usual)} of a usual week (mean of ${e.usualWeeks}), ${pct(e.elapsed)} of the week passed, so ${ratio >= 1 ? `${pct(ratio - 1)} above` : `${pct(1 - ratio)} below`} the usual pace. Reset ${reset}.`,
    );
  } else lines.push(de ? `Noch keine früheren Wochen in den Protokollen. Reset ${reset}.` : `No earlier weeks in the logs yet. Reset ${reset}.`);
  if (e.share === undefined)
    lines.push(
      de
        ? 'Genauer: einmal den Prozentstand aus claude.ai (Einstellungen → Nutzung) nennen, z. B. „Wochenlimit 31 %“.'
        : 'For a precise estimate, give the percentage from claude.ai (Settings → Usage) once, e.g. "weekly limit 31 %".',
    );
  if (e.partial) lines.push(de ? '(Protokolle noch nicht ganz eingelesen, geht beim nächsten Start weiter.)' : '(Logs not fully read yet; continues next time.)');
  lines.push(de ? 'Sieht nur Claude Code auf diesem Rechner, keine App- oder Browser-Chats.' : 'Sees only Claude Code on this computer, not app or browser chats.');
  return lines.join(' ');
}

/** SessionStart: a warning for the user and a short note for Claude, or nothing when on track. */
export function sessionWarning(e: Estimate, tz = loadConfig().tz ?? systemTz(), de = lang() === 'de'): { user: string; claude: string } | undefined {
  if (!e.warn) return undefined;
  const tips = de
    ? 'Tipp: Chats kurz halten (/clear statt endlos weiter), nur an einem Projekt arbeiten, für einfache Aufgaben ein kleineres Modell (/model sonnet oder haiku) oder weniger Aufwand (/effort low).'
    : 'Tip: keep chats short (/clear instead of one endless chat), work on one project at a time, use a smaller model (/model sonnet or haiku) or less effort (/effort low) for simple tasks.';
  const head = de ? '⚠ token-saver: Wochenlimit-Tempo zu hoch.' : '⚠ token-saver: weekly limit pace too high.';
  return {
    user: `${head} ${statusText(e, tz, de)} ${tips}`,
    claude:
      e.share !== undefined
        ? `The user's weekly usage limit is ~${pct(e.share)} used${e.hitAt && e.share < 1 ? ', ahead of pace' : ''}: be economical (short answers, targeted reads, no unneeded agents).`
        : "The user's usage this week is well above their usual pace: be economical (short answers, targeted reads, no unneeded agents).",
  };
}

/** Records settings and an anchor; returns the new status. */
export function update(opts: { percent?: number; at?: string; reset?: string; tz?: string }, now = Date.now()): string {
  const cfg = loadConfig();
  if (opts.tz) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: opts.tz });
    } catch {
      throw new Error(`unknown time zone: ${opts.tz}`);
    }
    cfg.tz = opts.tz;
  }
  if (opts.reset) {
    const r = parseReset(opts.reset);
    if (!r) throw new Error(`cannot read reset "${opts.reset}", use e.g. "sat 19:00"`);
    cfg.reset = r;
  }
  const tz = cfg.tz ?? systemTz();
  if (opts.percent !== undefined) {
    if (!(opts.percent >= 0 && opts.percent <= 100)) throw new Error('percent must be 0-100');
    const t = opts.at ? parseAt(opts.at, tz) : now;
    if (t === undefined || t > now + 60_000) throw new Error(`cannot read time "${opts.at}"`);
    const ws = weekStart(t, cfg.reset, tz);
    // A newer value in the same week replaces older user anchors of that week (the latest is the most precise).
    cfg.anchors = cfg.anchors.filter((a) => !(a.source === 'user' && weekStart(Date.parse(a.at), cfg.reset, tz) === ws && Date.parse(a.at) <= t));
    cfg.anchors.push({ at: new Date(t).toISOString(), percent: opts.percent, source: 'user' });
    cfg.anchors.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    cfg.anchors = cfg.anchors.slice(-MAX_ANCHORS);
  }
  saveConfig(cfg);
  return statusText(estimate(now, 4000), tz);
}
