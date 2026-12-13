#!/usr/bin/env node
// Claude Code PreToolUse hook for `Read`. Blocks a full Read once (repeating it always goes through) when
//  1. the file is large: hint to use the cheaper token-saver tools, or
//  2. the file is unchanged since a full Read earlier in this session: it is already in context.
// Never blocks on errors. Env: TOKEN_SAVER_GUARD=off, TOKEN_SAVER_GUARD_TOKENS (default 6000),
// TOKEN_SAVER_NO_CACHE=1 (skip rule 2), TOKEN_SAVER_NO_STATS=1, TOKEN_SAVER_STATS_DIR.
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

const SKIP_EXT = /\.(png|jpe?g|gif|webp|bmp|svg|pdf|ipynb)$/i;
const fmt = (t) => (t >= 10000 ? `${Math.round(t / 1000)}k` : `${(t / 1000).toFixed(1)}k`);

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}
function writeJson(file, value) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(value));
  renameSync(`${file}.tmp`, file);
}
function bumpStats(change) {
  if (process.env.TOKEN_SAVER_NO_STATS) return;
  try {
    const dir = process.env.TOKEN_SAVER_STATS_DIR ?? path.join(process.env.XDG_STATE_HOME ?? path.join(homedir(), '.local', 'state'), 'token-saver');
    const file = path.join(dir, 'hook.json');
    const s = { redirected: 0, repeated: 0, avoided: 0, unchanged: 0, ...readJson(file, {}) };
    for (const [k, v] of Object.entries(change)) s[k] += v;
    writeJson(file, s);
  } catch {
    /* best effort */
  }
}

function main() {
  if ((process.env.TOKEN_SAVER_GUARD ?? '').toLowerCase() === 'off') return 0;
  const limitTokens = Number(process.env.TOKEN_SAVER_GUARD_TOKENS) || 6000;
  const event = JSON.parse(readFileSync(0, 'utf8') || '{}');
  const input = event.tool_input ?? {};
  const file = input.file_path;
  if (typeof file !== 'string' || input.offset != null || input.limit != null || SKIP_EXT.test(file)) return 0;
  const info = statSync(file);
  if (!info.isFile()) return 0;
  const tokens = Math.ceil(info.size / 3.7);
  const stamp = `${info.mtimeMs}:${info.size}`;

  const stateFile = path.join(tmpdir(), 'token-saver-guard', `${String(event.session_id ?? 'default').replace(/[^\w-]/g, '_')}.json`);
  const raw = readJson(stateFile, {});
  // { blocked: {file: "large"|"unchanged"}, read: {file: stamp} }; v1.1 stored a plain array.
  const state = Array.isArray(raw) ? { blocked: Object.fromEntries(raw.map((f) => [f, 'large'])), read: {} } : { blocked: raw.blocked ?? {}, read: raw.read ?? {} };
  const save = () => {
    const keys = Object.keys(state.read);
    if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete state.read[k];
    writeJson(stateFile, state);
  };

  const unchanged = !process.env.TOKEN_SAVER_NO_CACHE && state.read[file] === stamp;
  const reason = unchanged ? 'unchanged' : tokens >= limitTokens ? 'large' : undefined;
  if (state.blocked[file] && state.blocked[file] === reason) {
    // Second attempt: Claude really wants it. Let it through.
    delete state.blocked[file];
    state.read[file] = stamp;
    save();
    bumpStats(reason === 'large' ? { repeated: 1, avoided: -tokens } : { avoided: -tokens, unchanged: -1 });
    return 0;
  }
  if (!reason) {
    state.read[file] = stamp;
    delete state.blocked[file];
    save();
    return 0;
  }
  state.blocked[file] = reason;
  save();
  bumpStats(reason === 'large' ? { redirected: 1, avoided: tokens } : { unchanged: 1, avoided: tokens });
  process.stderr.write(
    reason === 'unchanged'
      ? `token-saver: ${path.basename(file)} (~${fmt(tokens)} tokens) is unchanged since you read it in this session. If it is no longer in your context, repeat this Read.`
      : `token-saver: ${path.basename(file)} is ~${fmt(tokens)} tokens. Cheaper: file_outline + read_symbol, search_compact, data_shape/digest_log (token-saver MCP), or Read with offset/limit. Need all of it? Repeat this Read.`,
  );
  return 2;
}

let code = 0;
try {
  code = main();
} catch {
  code = 0;
}
process.exit(code);
