# @ngrok/app-server agent guide

A composable Hono app server for React Router and TanStack Start. It runs one request pipeline in development and production, on Node, Bun, Deno, and Vercel. One package at the repo root, published to npm with changesets. `CLAUDE.md` is a symlink to this file.

## Check your work

Run `pnpm run check` before you finish. It formats, lints, type-checks, and tests. It also runs the runtime and browser checks that your changed files need. It fails when a change to `src/` has no changeset, and when a change to a JSDoc in `src/` has no change to `README.md`. Do not pipe it through `tail` or `head`: the pipe hides its exit code. The runtime check needs Bun and Deno (`mise install`), and the browser check needs `pnpm exec playwright install chromium firefox webkit`.
