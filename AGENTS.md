# @ngrok/app-server agent guide

A composable Hono app server for React Router and TanStack Start. It runs one request pipeline in development and production, on Node, Bun, Deno, and Vercel. One package at the repo root, published to npm with changesets. `CLAUDE.md` is a symlink to this file.

## Check your work

Run `pnpm run check` before you finish. It formats, lints, type-checks, and tests. It also runs the runtime and browser checks that your changed files need, and it fails when a change to `src/` has no changeset. Do not pipe it through `tail` or `head`: the pipe hides its exit code.

## What no check catches

- A changeset is release notes for an app developer: say what changes for the app. The package is `0.x`, so a breaking change is a `minor` and shows the app what to change, with a before and an after. A new startup error, a renamed log attribute, and a removed export are breaking.
- A change to an export, an option, a default, a header, a status, or a log line updates the README section that documents it.
- A comment says why, not what. Start it with `Why:` when it explains a choice.
- A fix comes with a test that fails without it. The test asserts what a client sees: the status, the headers, the body, or the log line.
- `src/core` runs on each host and with each framework. Per-request work in a middleware depends on the request; do the rest in the plugin factory or `setup`. A body streams. Input is parsed once, where it enters.
- Development and production run the same plugins in the same order.

## North star

Each change meets all six goals. [docs/north-star.md](./docs/north-star.md) says what each goal means. The PR template has a line for each.

- **Correct:** right on each host and framework, in development and production, and at the edges. Never trade it.
- **Least surprising:** safe defaults, one way for each job, and no change in behavior without a word in the changeset.
- **Fast:** the least work for each request. Measure React Router on Node and on Vercel first.
- **Delightful:** for the visitor, the app developer, and the operator.
- **Clean:** the smallest change that reads in one pass.
- **Efficient:** few bytes, little memory, a small deploy, a short build, and a small context window.

## Principles

Named methods that meet the north star. Read the one that fits your task, and name it in the PR with the decision it changed.

- [Write less code](./docs/principles/write-less-code.md): the smallest change that meets the task. Each export is API.
- [Subtract before you add](./docs/principles/subtract-before-you-add.md): remove a cause before you guard it.
- [Reuse before you build](./docs/principles/reuse-before-you-build.md): search `src/core`, Hono, and Web APIs first.
- [Minimize reader load](./docs/principles/minimize-reader-load.md): code and prose that read in one pass.
- [Experience first](./docs/principles/experience-first.md): judge a change by the visitor, the app developer, and the operator.
- [Make illegal states unrepresentable](./docs/principles/make-illegal-states-unrepresentable.md): contracts in types.
- [Name the arguments](./docs/principles/name-the-arguments.md): one named object, or a subject and then one options object.
- [Pure core, effects at the edges](./docs/principles/pure-core-effects-at-the-edges.md): pure functions in the core, I/O in the adapters.
- [Derive, don't sync](./docs/principles/derive-dont-sync.md): compute ETags, cache keys, and lists from their source.
- [Validate at the boundary](./docs/principles/validate-at-the-boundary.md): parse input once, where it enters. Check config at startup.
- [Migrate callers, then delete](./docs/principles/migrate-callers-then-delete.md): no two paths for one job.
- [Fix root causes](./docs/principles/fix-root-causes.md): fix the cause, not the symptom.
- [Prove it works](./docs/principles/prove-it-works.md): run the check, and say what you ran.
- [Test behavior, not implementation](./docs/principles/test-behavior-not-implementation.md): assert what a client sees.
- [Explain the number](./docs/principles/explain-the-number.md): say how you measured it.
- [Sequence verifiable units](./docs/principles/sequence-verifiable-units.md): small steps, each checked.
- [Encode lessons in structure](./docs/principles/encode-lessons-in-structure.md): a check beats a doc rule.
- [Guard the context window](./docs/principles/guard-the-context-window.md): load only what the task needs.
- [Stream, don't buffer](./docs/principles/stream-dont-buffer.md): read on pull, flush each chunk, cancel the source.
- [Keep the hot path lean](./docs/principles/keep-the-hot-path-lean.md): do work once, at setup.
- [Redesign before you cache](./docs/principles/redesign-before-you-cache.md): a cache must beat the best design with no cache, in a benchmark.
- [One pipeline for development and production](./docs/principles/one-pipeline.md): a stage differs only where its job differs.
- [Stay close to Vite](./docs/principles/stay-close-to-vite.md): `app-server start` acts and prints as `vite dev` does.
- [Add no round trips to a client navigation](./docs/principles/no-added-round-trips.md): a client navigation makes only the router's requests.

For comments, JSDoc, changesets, commits, and PR descriptions, load the [`simplified-technical-english`](./.claude/skills/simplified-technical-english/SKILL.md) skill.
