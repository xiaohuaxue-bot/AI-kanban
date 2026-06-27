# Repository Guidelines

## Project Structure & Module Organization

This repository is a small Node.js dashboard for monitoring local Claude Code sessions.

- `server.js` contains the HTTP server, SSE endpoint, static file serving, and polling loop.
- `lib/sessions.js` contains the session scanner, JSONL tail parsing, status inference, and snapshot diff logic.
- `public/index.html` is the single-page dashboard with inline CSS and browser JavaScript.
- `README.md` documents behavior, tuning constants, and manual verification.

There are no separate test, build, or asset directories. Keep new modules focused and place shared server-side logic under `lib/`.

## Build, Test, and Development Commands

- `npm start` or `node server.js`: starts the local dashboard server.
- `$env:PORT=5000; node server.js`: starts the server on a custom port in PowerShell.
- `node --check server.js`: validates server syntax without running it.
- `node --check lib/sessions.js`: validates session logic syntax.

The app uses only Node built-in modules, so there is no install step beyond Node.js `>=16`.

## Coding Style & Naming Conventions

Use CommonJS (`require`, `module.exports`) to match the existing code. Prefer small named functions in `camelCase`; use `UPPER_SNAKE_CASE` for tuning constants. Keep indentation consistent with the touched file, and avoid dependencies unless they clearly reduce complexity.

For frontend changes, keep the single-file structure unless the UI becomes large enough to justify splitting assets. Use descriptive DOM IDs/classes tied to dashboard behavior.

## Testing Guidelines

No automated test framework is configured. For logic changes, add focused tests only after introducing a test runner and an `npm test` script. Until then, run syntax checks and perform manual verification:

1. Start with `npm start`.
2. Open `http://localhost:4321`.
3. Confirm sessions appear and update within the polling interval.
4. Click a card and verify the drawer shows recent messages and metadata.

## Commit & Pull Request Guidelines

Git history uses Conventional Commit style, often with Chinese descriptions, for example `feat: ...` and `fix(terminal): ...`. Continue that pattern with a clear type, optional scope, and concise summary.

Pull requests should include the user-visible change, manual verification performed, linked issue if available, and screenshots or short screen recordings for UI changes.

## Security & Configuration Tips

The app reads local Claude session logs from the user profile and serves a local dashboard. Do not expose it publicly without reviewing visible metadata and message content. Keep configurable thresholds near the constants documented in `README.md`.
