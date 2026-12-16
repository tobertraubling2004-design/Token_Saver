#!/usr/bin/env node
// Claude Code PreToolUse hook for `Read` and `Bash`. Blocks a call once, with a short hint (repeating it always goes through):
//  Read: 1. the file is large: use the cheaper token-saver tools, or
//        2. the file is unchanged since a full Read earlier in this session: it is already in context.
//  Bash: `git diff` without a summary flag (use git_diff), a test/build/lint run whose output is not piped or
//        redirected (pipe it into digest), `cat` of a large file (same as Read).
// Never blocks on errors. Env: TOKEN_SAVER_GUARD=off, TOKEN_SAVER_GUARD_BASH=off, TOKEN_SAVER_GUARD_TOKENS
// (default 4000), TOKEN_SAVER_NO_CACHE=1 (skip Read rule 2), TOKEN_SAVER_NO_STATS=1, TOKEN_SAVER_STATS_DIR.
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.mjs');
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
    const s = { redirected: 0, repeated: 0, avoided: 0, unchanged: 0, bash: 0, ...readJson(file, {}) };
    for (const [k, v] of Object.entries(change)) s[k] = (s[k] ?? 0) + v;
    writeJson(file, s);
  } catch {
    /* best effort */
  }
}

const stateFileFor = (event) => path.join(tmpdir(), 'token-saver-guard', `${String(event.session_id ?? 'default').replace(/[^\w-]/g, '_')}.json`);

const largeHint = (file, tokens, what) =>
  `token-saver: ${path.basename(file)} is ~${fmt(tokens)} tokens. Cheaper (token-saver MCP): file_outline then read_symbol/read_slice for code, data_shape for JSON/YAML/CSV, digest_log for logs, or Read with offset/limit. Need all of it? Repeat this ${what}.`;

// Output is already limited or kept out of the context.
const REDUCED = /\|\s*(?:head|tail|grep|rg|wc|less|jq|sed|awk|node\b[^|]*digest|[^|]*token-saver)|>\s*\S|--(?:quiet|silent)\b|\s-q\b/;
const GIT_DIFF = /(?:^|[;&|(]\s*)git(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+diff\b/;
const DIFF_SUMMARY = /--(?:stat|shortstat|numstat|name-only|name-status|quiet|exit-code|check)\b/;
const TEST_BUILD =
  /(?:^|[;&|(]\s*)(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|lint)\b|npx\s+(?:vitest|jest|eslint|mocha|playwright)\b|(?:vitest|jest|pytest|mocha|eslint|phpunit|rspec)\b|python3?\s+-m\s+(?:pytest|unittest)\b|cargo\s+(?:test|build|check|clippy)\b|go\s+(?:test|build|vet)\b|(?:\.\/)?(?:mvnw?|gradlew?)\b|dotnet\s+(?:test|build)\b|make\b|cmake\s+--build\b)/;
const CAT = /^\s*cat\s+("[^"]+"|'[^']+'|[^\s|;&<>]+)\s*$/;

/** Returns the reason to block once, or undefined. */
function bashReason(command, cwd, limitTokens) {
  if (/digest|token-saver/.test(command)) return undefined;
  const cat = CAT.exec(command);
  if (cat) {
    const file = path.resolve(cwd, cat[1].replace(/^["']|["']$/g, ''));
    const info = statSync(file, { throwIfNoEntry: false });
    if (info?.isFile() && !SKIP_EXT.test(file) && Math.ceil(info.size / 3.7) >= limitTokens) return { text: largeHint(file, Math.ceil(info.size / 3.7), 'command'), tokens: Math.ceil(info.size / 3.7) };
    return undefined;
  }
  if (REDUCED.test(command)) return undefined;
  if (GIT_DIFF.test(command) && !DIFF_SUMMARY.test(command))
    return { text: `token-saver: use the git_diff tool (changed lines per function, no context; same ref/path arguments), or pipe: \`git diff ... | node "${SERVER}" diff\`. Need the raw diff? Repeat this command.` };
  if (TEST_BUILD.test(command))
    return { text: `token-saver: pipe long output through the digest (keeps failures and errors, groups repeats): \`${command.trim()} 2>&1 | node "${SERVER}" digest\`. Need the raw output? Repeat this command.` };
  return undefined;
}

function guardBash(event, limitTokens) {
  if ((process.env.TOKEN_SAVER_GUARD_BASH ?? '').toLowerCase() === 'off') return 0;
  const command = event.tool_input?.command;
  if (typeof command !== 'string' || command.length > 2000) return 0;
  const reason = bashReason(command, typeof event.cwd === 'string' ? event.cwd : process.cwd(), limitTokens);
  if (!reason) return 0;
  const stateFile = stateFileFor(event);
  const raw = readJson(stateFile, {});
  const state = Array.isArray(raw) ? { blocked: Object.fromEntries(raw.map((f) => [f, 'large'])), read: {} } : raw;
  const blocked = Array.isArray(state.bash) ? state.bash : [];
  if (blocked.includes(command)) {
    state.bash = blocked.filter((c) => c !== command);
    writeJson(stateFile, state);
    bumpStats({ bash: -1, ...(reason.tokens ? { avoided: -reason.tokens } : {}) });
    return 0;
  }
  state.bash = [...blocked, command].slice(-50);
  writeJson(stateFile, state);
  bumpStats({ bash: 1, ...(reason.tokens ? { avoided: reason.tokens } : {}) });
  process.stderr.write(reason.text);
  return 2;
}

function main() {
  if ((process.env.TOKEN_SAVER_GUARD ?? '').toLowerCase() === 'off') return 0;
  const limitTokens = Number(process.env.TOKEN_SAVER_GUARD_TOKENS) || 4000;
  const event = JSON.parse(readFileSync(0, 'utf8') || '{}');
  const input = event.tool_input ?? {};
  if (event.tool_name === 'Bash') return guardBash(event, limitTokens);
  const file = input.file_path;
  if (typeof file !== 'string' || input.offset != null || input.limit != null || SKIP_EXT.test(file)) return 0;
  const info = statSync(file);
  if (!info.isFile()) return 0;
  const tokens = Math.ceil(info.size / 3.7);
  const stamp = `${info.mtimeMs}:${info.size}`;

  const stateFile = stateFileFor(event);
  const raw = readJson(stateFile, {});
  // { blocked: {file: "large"|"unchanged"}, read: {file: stamp} }; v1.1 stored a plain array.
  const state = Array.isArray(raw) ? { blocked: Object.fromEntries(raw.map((f) => [f, 'large'])), read: {} } : { ...raw, blocked: raw.blocked ?? {}, read: raw.read ?? {} };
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
      : largeHint(file, tokens, 'Read'),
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
