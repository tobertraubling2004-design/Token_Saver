import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Token savings bookkeeping. "base" is what the built-in alternative would have returned,
 * capped at what Claude Code's Read returns at most (25k tokens), so the numbers stay honest.
 * The only file token-saver ever writes is this stats file (TOKEN_SAVER_NO_STATS=1 turns it off).
 */
export interface Counter {
  calls: number;
  out: number; // tokens returned
  base: number; // tokens the alternative would have cost
}

export interface StatsFile {
  since: string;
  sessions: number;
  total: Counter;
  byTool: Record<string, Counter>;
  hook?: { redirected: number; repeated: number; avoided: number; unchanged: number; bash: number };
}

const READ_CAP_TOKENS = 25_000;
const tok = (chars: number): number => Math.ceil(chars / 3.7);
const empty = (): Counter => ({ calls: 0, out: 0, base: 0 });

export function statsDir(): string {
  const base = process.env.TOKEN_SAVER_STATS_DIR ?? path.join(process.env.XDG_STATE_HOME ?? path.join(homedir(), '.local', 'state'), 'token-saver');
  return base;
}

export function readStatsFile(): StatsFile {
  try {
    return JSON.parse(readFileSync(path.join(statsDir(), 'stats.json'), 'utf8')) as StatsFile;
  } catch {
    return { since: new Date().toISOString().slice(0, 10), sessions: 0, total: empty(), byTool: {} };
  }
}

export function readHookStats(): NonNullable<StatsFile['hook']> {
  try {
    return { redirected: 0, repeated: 0, avoided: 0, unchanged: 0, bash: 0, ...JSON.parse(readFileSync(path.join(statsDir(), 'hook.json'), 'utf8')) };
  } catch {
    return { redirected: 0, repeated: 0, avoided: 0, unchanged: 0, bash: 0 };
  }
}

export class Stats {
  readonly session: Record<string, Counter> = {};
  private pending: Record<string, Counter> = {};
  private timer: NodeJS.Timeout | undefined;
  private started = false;
  constructor(private readonly persist = !process.env.TOKEN_SAVER_NO_STATS) {}

  /** Record one tool call; sizes in characters. `baseChars` undefined = no known alternative cost. */
  add(tool: string, outChars: number, baseChars?: number): void {
    const out = tok(outChars);
    const base = baseChars === undefined ? out : Math.max(out, Math.min(tok(baseChars), READ_CAP_TOKENS));
    for (const bucket of [this.session, this.pending]) {
      const c = (bucket[tool] ??= empty());
      c.calls += 1;
      c.out += out;
      c.base += base;
    }
    if (this.persist && !this.timer) {
      this.timer = setTimeout(() => this.flush(), 2000);
      this.timer.unref();
    }
  }

  flush(): void {
    this.timer = undefined;
    if (!this.persist || Object.keys(this.pending).length === 0) return;
    try {
      const f = readStatsFile();
      if (!this.started) {
        f.sessions += 1;
        this.started = true;
      }
      for (const [tool, c] of Object.entries(this.pending)) {
        const t = (f.byTool[tool] ??= empty());
        for (const k of ['calls', 'out', 'base'] as const) {
          t[k] += c[k];
          f.total[k] += c[k];
        }
      }
      this.pending = {};
      mkdirSync(statsDir(), { recursive: true });
      const file = path.join(statsDir(), 'stats.json');
      writeFileSync(`${file}.tmp`, JSON.stringify(f));
      renameSync(`${file}.tmp`, file);
    } catch {
      /* stats are best effort */
    }
  }
}

const k = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const line = (label: string, c: Counter): string =>
  `${label}: ${c.calls} calls, ~${k(c.out)} tok returned vs ~${k(c.base)} (saved ~${k(c.base - c.out)}, -${c.base > 0 ? Math.round((1 - c.out / c.base) * 100) : 0}%)`;

export function report(stats: Stats, withSession = true): string {
  stats.flush();
  const sum = (byTool: Record<string, Counter>): Counter =>
    Object.values(byTool).reduce((a, c) => ({ calls: a.calls + c.calls, out: a.out + c.out, base: a.base + c.base }), empty());
  const lines = withSession ? [line('session', sum(stats.session))] : [];
  if (withSession) for (const [tool, c] of Object.entries(stats.session).sort((a, b) => b[1].base - b[1].out - (a[1].base - a[1].out))) lines.push(` ${line(tool, c)}`);
  if (!process.env.TOKEN_SAVER_NO_STATS) {
    const f = readStatsFile();
    lines.push(line(`all time (since ${f.since}, ${f.sessions} sessions)`, f.total));
    const h = readHookStats();
    if (h.redirected + h.unchanged + h.bash > 0) {
      lines.push(
        `hooks: ${h.redirected} large reads redirected (${h.repeated} repeated anyway), ${h.unchanged} unchanged re-reads skipped, ${h.bash} shell commands redirected, ~${k(h.avoided)} tok avoided`,
      );
    }
  }
  return lines.join('\n');
}
