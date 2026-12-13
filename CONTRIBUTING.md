# Contributing

Thanks for helping out!

## Setup

```bash
git clone https://github.com/tobertraubling2004-design/Token_Saver.git
cd Token_Saver
npm install
npm test
npm run typecheck
npm run dev -- --root .
```

## Guidelines

- **Read-only and sandboxed.** Every path must go through `resolveInside`. Tools never write to the project, spawn processes or use the network. The only writes are token-saver's own state files (stats, solution memory) outside the project.
- **Fewer tokens is the feature.** New tools should return compact output and, where it makes sense, report the saving via `saved()`.
- **Validate input with Zod** and describe every field.
- **Never crash.** Tool bodies run inside `respond()`; throw `ToolError` for expected problems.
- **stdout is the protocol channel** – log to stderr only.
- Run `npm run build:plugin` after changing `src/` and commit `plugin/server.mjs` (CI checks it is current).
- Add tests (unit tests in `tests/unit.test.ts`, tool tests in `tests/server.test.ts`).
- Use Conventional Commits (`feat:`, `fix:`, `docs:` ...).

## Pull requests

Keep changes focused, make sure `npm run typecheck && npm test` pass, and explain what changed and why.
