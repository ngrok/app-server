# @ngrok/app-server agent guide

A composable Hono app server for React Router and TanStack Start. It runs one request pipeline in development and production, on Node, Bun, Deno, and Vercel. It is one package of the workspace in this repo (see the root `AGENTS.md`), published to npm with changesets. `CLAUDE.md` is a symlink to this file.

## Check your work

Run `pnpm run check` from the repo root before you finish. It formats, lints, type-checks, and tests. It also runs the runtime and browser checks that your changed files need. It fails when a change to `src/` has no changeset for `@ngrok/app-server`, and when a change to a JSDoc in `src/` has no change to this package's `README.md`. Do not pipe it through `tail` or `head`: the pipe hides its exit code. The runtime check needs Bun and Deno (`mise install`), and the browser check needs `pnpm --filter @ngrok/app-server exec playwright install chromium firefox webkit`.
