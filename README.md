# Token Saver

[![CI](https://github.com/tobertraubling2004-design/Token_Saver/actions/workflows/ci.yml/badge.svg)](https://github.com/tobertraubling2004-design/Token_Saver/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A Claude Code plugin and [MCP](https://modelcontextprotocol.io) server that makes Claude **read less and still understand more**. Instead of whole files, raw diffs, pages of test output or giant JSON, Claude gets compact views: outlines, single functions, call sites, changed lines per function, failing tests only, data shapes. Files it has already seen come back as "unchanged".

Read-only, sandboxed to the project folder, no network.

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
- Fixed cost: the 10 tool definitions take about 870 tokens per request (o200k). One avoided full read usually pays that back.

`savings` (tool) or `token-saver stats` (CLI) shows what it saved for you, per session and all time.

## Install

### Claude Code plugin (recommended)

```
/plugin install token-saver --marketplace tobertraubling2004-design/Token_Saver
```

On Claude Code older than 2.1.275: `/plugin marketplace add tobertraubling2004-design/Token_Saver`, then `/plugin install token-saver@token-saver`.

The plugin brings the bundled server (no `npm install`) and a `Read` hook. It blocks a full Read once, with a short reason, when the file is large (≈6k tokens or more: use the cheaper tools) or unchanged since Claude read it in this session (it is already in context). Repeating the same Read always goes through. `TOKEN_SAVER_GUARD=off` disables the hook, `TOKEN_SAVER_GUARD_TOKENS=12000` changes the threshold.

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
| `savings` | – | Tokens saved this session and all time |

`file_outline`, `read_symbol`, `read_slice` and `data_shape` remember what they returned. Asking for the same thing again answers "unchanged" or only the changed lines; asking a third time returns the full text.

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

## Safety

- Read-only on your project: no writes, no shell, no network. The only process it starts is `git diff` (no shell, refs validated) for `git_diff`.
- The only file it writes is its own stats file (see above), outside the project.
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
