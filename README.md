# Token Saver

[![CI](https://github.com/tobertraubling2004-design/Token_Saver/actions/workflows/ci.yml/badge.svg)](https://github.com/tobertraubling2004-design/Token_Saver/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A Claude Code plugin and [MCP](https://modelcontextprotocol.io) server that makes Claude **read less and still understand more**. Instead of whole files, raw diffs, pages of test output or giant JSON, Claude gets compact views: outlines, single functions, call sites, changed lines per function, failing tests only, data shapes. Files it has already seen come back as "unchanged". And a **solution memory** lets Claude reuse what it already worked out in an earlier session instead of solving and writing it again.

Read-only on your project, sandboxed to the project folder, no network.

## Measured savings

`npm run bench` on four public repositories (express, requests, godot-demo-projects, ripgrep), their last 10 commits each, real logs (npm, pip, vitest), failing test runs (vitest, pytest) and data files (npm lockfile, PyPI and npm registry JSON, an 8.8 MB CSV, the 11 MB GitHub OpenAPI YAML):

| Task | Cases | Built-in tools | Token Saver | Saved |
| --- | ---: | ---: | ---: | ---: |
| Understand a file (outline instead of Read) | 129 | 571k | 53k | **91%** |
| Read one function (outline + read_symbol) | 129 | 571k | 91k | **84%** |
| Edit one function (outline + read_symbol + partial Read) | 129 | 571k | 128k | **78%** |
| Search a symbol (search_compact instead of Grep) | 40 | 68k | 13k | **81%** |
| Find callers (callers instead of Grep) | 40 | 33k | 9.5k | **71%** |
| Review a commit (git_diff instead of git diff) | 40 | 74k | 26k | **64%** |
| Re-read an unchanged file (read cache) | 129 | 571k | 3.1k | **99%** |
| Log / command output (digest) | 3 | 24k | 3.4k | **86%** |
| Test output (failures only) | 2 | 6.4k | 1.0k | **84%** |
| Data structure: JSON/YAML/CSV (data_shape) | 5 | 71k | 7.8k | **89%** |

How it was measured, so you can judge it:

- Files are source files with at least 150 lines; for small files the saving is smaller and reading them is fine.
- Baselines are conservative: Read is capped at 2,000 lines / 25k tokens, Grep at 250 lines, Bash output at 30,000 characters, as in Claude Code. Real full reads are often larger.
- Tokens are counted with the o200k tokenizer because Claude's tokenizer is not public. Absolute numbers differ, ratios are comparable.
- The "Edit" row counts the extra partial Read that Claude Code's Edit tool needs. The "Re-read" row assumes the file is still in context; if it is not, Claude asks again and gets the full text.
- Fixed cost per request (o200k, `npm run overhead`): about 1,520 tokens: 12 tool definitions ~1,200 (240 of them for the solution memory), server instructions ~260, the plugin's SessionStart rule ~70. One avoided full read usually pays that back.

`savings` (tool) or `token-saver stats` (CLI) shows what it saved for you, per session and all time.

## Install

### Claude Code plugin (recommended)

```
/plugin install token-saver --marketplace tobertraubling2004-design/Token_Saver
```

On Claude Code older than 2.1.275: `/plugin marketplace add tobertraubling2004-design/Token_Saver`, then `/plugin install token-saver@token-saver`.

The plugin brings the bundled server (no `npm install`) and hooks that make Claude actually use it:

- **Session start** (also after `/clear` and compaction): one short rule (~70 tokens) to prefer the token-saver tools. `TOKEN_SAVER_SESSION_HOOK=off` turns it off.
- **Read**: blocks a full Read once, with a short reason, when the file is large (≈4k tokens or more: use the cheaper tools) or unchanged since Claude read it in this session (it is already in context).
- **Bash**: blocks once `git diff` without `--stat` & co. (use `git_diff`), test/build/lint runs whose output is not piped or redirected (the hint gives the exact `| … digest` command) and `cat` of a large file.
- **Prompt**: names saved solutions that fit (solution memory).

Repeating the same Read or command always goes through. `TOKEN_SAVER_GUARD=off` disables the Read and Bash hook, `TOKEN_SAVER_GUARD_BASH=off` only the Bash part, `TOKEN_SAVER_GUARD_TOKENS=12000` changes the threshold.

**Update** to a new version: in Claude Code run `/plugin`, open **Installed**, select `token-saver`, choose **Update now**, then `/reload-plugins` (or restart). From a shell: `claude plugin update token-saver@token-saver`. To get updates automatically, turn on auto-update for the `token-saver` marketplace in `/plugin` → **Marketplaces**.

### MCP server only

Requires Node.js 20+.

```bash
# Claude Code
claude mcp add token-saver -- npx -y token-saver

# from source
git clone https://github.com/tobertraubling2004-design/Token_Saver.git
cd Token_Saver && npm install && npm run build
claude mcp add token-saver -- node /path/to/Token_Saver/dist/index.js
```

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "token-saver": {
      "command": "npx",
      "args": ["-y", "token-saver", "--root", "/absolute/path/to/project"]
    }
  }
}
```

## Tools

| Tool | Instead of | Returns |
| --- | --- | --- |
| `project_map` | `ls -R`, opening files to look around | Folder tree with token cost per entry (gitignore applied); on a file, its cost |
| `file_outline` | Reading a file to see what is in it | Functions, classes, types with line numbers; Markdown headings with the cost of each section |
| `read_symbol` | Reading a file for one function | Only that function's or class's body |
| `read_slice` | Reading a file for lines X–Y | Numbered line range, max 400 lines |
| `callers` | Grepping for a function name | Call sites, each with the function it sits in; the definition is skipped |
| `search_compact` | Raw grep dumps | Hits grouped per file, max 8 per file, long lines clipped around the match |
| `git_diff` | `git diff` | Changed lines per function, no context lines; lockfiles counted only; `stat` for files only |
| `digest_log` | Pasting logs or test output | Test runs: failures with their error and location plus the summary. Other logs: repeats grouped (`×200`), errors kept |
| `data_shape` | Reading big JSON/JSONL/YAML/CSV | Keys, types, counts, maps collapsed, one sample per field; CSV columns with types and value sets |
| `recall` | Working out and writing a solution again | Saved solutions that match a few keywords (one line each); with `id`, one in full |
| `remember` | – | Saves a finished solution (title, tags, content) for later sessions; same title or `id` updates, `delete` removes |
| `weekly_limit` | Checking the usage page again and again | Estimated weekly limit use and when it runs out at this pace; takes the % you read on claude.ai once to calibrate |
| `savings` | – | Tokens saved this session and all time |

`file_outline`, `read_symbol`, `read_slice` and `data_shape` remember what they returned. Asking for the same thing again answers "unchanged" or only the changed lines; asking a third time returns the full text.

### Solution memory

Much of what costs tokens is not reading but solving the same thing again: the same fix, the same setup, the same helper function, a week later in a new chat. `remember` stores a finished solution, `recall` finds it again by keywords.

- **Cheap to search**: `recall` with a query returns one line per hit (id, title, tags, size). Only `recall` with an `id` loads the full text, and only the one that fits.
- **Found automatically**: the plugin's prompt hook compares each prompt you send with the saved titles and tags. When something fits well, Claude gets one short line like `saved solutions that may fit: 3fa9c1 "Save game settings in Godot" ~420 tok`. Nothing fits, nothing is added.
- **Per project and global**: solutions are saved for the current project by default; `scope: "global"` makes them show up in every project.
- **Outside your project**: stored as JSON in `~/.local/state/token-saver/memory/` (one file per project, plus `global.json`). Nothing is written into the project folder.
- **No secrets**: content that looks like an API key, token or private key is refused.
- Same title or `id` updates an entry instead of adding a duplicate; saving reports similar entries so they can be merged.
- `token-saver memory [query]` lists what is saved, `token-saver memory --show <id>` prints one entry.

Keyword search, no embeddings: titles and tags decide what is found, so Claude is asked to tag in your language too.

### Weekly limit warning

Claude Code does not tell plugins how much of the weekly usage limit is used. The plugin estimates it from Claude Code's own session logs (`~/.claude/projects/**/*.jsonl`, the token usage of every reply, weighted by each model's API price, including Opus 5.6 and Sonnet 5.6) and warns at session start when you are using it up too fast.

1. **Without any input**: after a week or two of logs it knows your usual weekly pace and warns when the current week runs far above it.
2. **With one anchor**: tell Claude once what claude.ai shows (Settings → Usage), e.g. "weekly limit 31 %". From the usage since the last reset it works out your weekly budget and says when the limit is reached at the current pace ("at this pace reached around Wed 23.12. 05:30").
3. **Refines itself**: every later percentage you mention, and every "weekly limit reached" message in the logs, is another anchor. No regular upkeep needed.

The warning appears when a session starts, with tips: keep chats short (`/clear`), work on one project at a time, use a smaller model for simple tasks. Claude gets one line asking it to work economically. On track, nothing is shown.

```bash
token-saver week                                   # status
token-saver week --percent 31 --at "2026-12-20 21:30"   # anchor (time in the reset's time zone)
token-saver week --reset "sat 19:00" --tz Europe/Berlin # when your week resets (default Saturday 19:00, system time zone)
```

Settings and anchors live in `~/.local/state/token-saver/weekly.json`, the log cache in `usage-cache.json` next to it.

**Limits, honestly:** it only sees Claude Code on this computer. Chats in the Claude app or browser, and other computers, use the same limit but are not in these logs; anchors absorb that only as long as your mix stays similar, so mention a fresh percentage now and then if you use those a lot. How Anthropic weighs models and cached tokens is not published, so the numbers are estimates. The holiday promotion (21 December 2026 to 3 January 2027, usage counts half) is included, on the assumption that your plan is eligible; the one-time reset that comes with it is not visible to the plugin, so do not give a percentage in the week you use it.

Command output can be condensed before it reaches the context; the server tells Claude the exact command:

```bash
npm test 2>&1 | npx token-saver digest     # failing tests only
git diff main | npx token-saver diff        # compact diff
```

Outlines: TypeScript/JavaScript, Python, GDScript (Godot), C/C++ (incl. Unreal headers), C#, Java, Kotlin, Swift, Objective-C, Go, Rust, Lua, Ruby, PHP, shell, Markdown. Regex based: fast and dependency free, good for navigation, not a full parser. Test output: vitest, jest, mocha, pytest, unittest, go test, cargo test, rspec, phpunit and similar.

## Configuration

| Setting | Effect |
| --- | --- |
| `--root <dir>` / `TOKEN_SAVER_ROOT` / `CLAUDE_PROJECT_DIR` / current dir | The only tree the server may read |
| `TOKEN_SAVER_QUIET=1` | Hide the `[-91%: …]` savings footer |
| `TOKEN_SAVER_NO_GITIGNORE=1` | Do not apply `.gitignore` rules |
| `TOKEN_SAVER_NO_CACHE=1` | Always return full text on repeated reads (server and hook) |
| `TOKEN_SAVER_NO_STATS=1` | Do not keep the stats file |
| `TOKEN_SAVER_STATS_DIR` | Where the stats file lives (default `~/.local/state/token-saver`) |
| `TOKEN_SAVER_NO_MEMORY=1` | Turn off the solution memory (no `recall`/`remember` tools, no prompt hook) |
| `TOKEN_SAVER_MEMORY_DIR` | Where saved solutions live (default `<stats dir>/memory`) |
| `TOKEN_SAVER_RECALL_HOOK=off` | Keep the memory tools, but do not check prompts automatically |
| `TOKEN_SAVER_SESSION_HOOK=off` | No usage rule at session start |
| `TOKEN_SAVER_GUARD=off` / `TOKEN_SAVER_GUARD_BASH=off` | No Read/Bash hook / no Bash part |
| `TOKEN_SAVER_NO_WEEKLY=1` | No weekly limit tool and warning, no log reading |
| `TOKEN_SAVER_LANG=de\|en` | Language of the weekly limit messages (default: system locale) |
| `TOKEN_SAVER_GUARD_TOKENS` | Size from which Read and `cat` are redirected (default 4000) |

## Safety

- Read-only on your project: no writes, no shell, no network. The only process it starts is `git diff` (no shell, refs validated) for `git_diff`.
- The only files it writes are its own stats file and the solution memory (see above), both outside the project.
- Paths outside the root, including symlinks pointing out, are rejected.
- Binary files, lockfiles and build/cache folders are skipped.
- Bad input never crashes the server; errors come back as tool results.

## Development

```bash
npm install
npm test               # vitest
npm run typecheck
npm run build          # dist/ for npm
npm run build:plugin   # plugin/server.mjs, commit it
npm run bench -- --repos <dir...> --logs <file...> --tests <file...> --data <file...>
```

Releases: bump the version in `package.json`, `server.json` and `.claude-plugin/plugin.json`, then publish a GitHub release `vX.Y.Z`. The workflow publishes to npm and to the official MCP Registry.

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
