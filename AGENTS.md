# app-server monorepo agent guide

A pnpm workspace of ngrok's app server packages. Each package lives in `packages/<name>/` and has its own `AGENTS.md`: read it before you change that package. `CLAUDE.md` is a symlink to this file.

- `packages/app-server/`: `@ngrok/app-server`, a composable Hono app server for React Router and TanStack Start.

One `.changeset/` folder and one release workflow version and publish every package. A changeset names each package that it releases.

## Check your work

Run `pnpm run check` from the repo root before you finish. It formats the repo, then lints, type-checks, and tests each package that you changed, and runs the extra checks that the package's `AGENTS.md` names. It fails when a change to a package's `src/` has no changeset that names the package. Do not pipe it through `tail` or `head`: the pipe hides its exit code.
