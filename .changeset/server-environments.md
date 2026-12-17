---
"@ngrok/app-server": minor
---

Build each server environment, not only `ssr`, so a Vite build with React Server Components runs with no install and deploys whole. Fixes #97.

- `FrameworkBuild` takes `serverEnvironment`, the Vite environment that runs the server entry, `ssr` by default. It can be a function of the resolved config, so one adapter can serve an app with `rsc` and one without. `app-server start` imports the entry through that environment's runner, and the build writes `app-server.js` into its build.
- **Breaking:** the build sets `resolve.noExternal: true` in each environment with `consumer: "server"`, such as `rsc`, and copies the external packages of each one into one `node_modules` in their shared parent directory, such as `dist` for `dist/rsc` and `dist/ssr`. Before, only `ssr` got either. An app with one server environment gets the same layout as before. Server builds with no shared parent below the Vite root stop the build with an error, and so does an ES module check that now covers each server build.
- `HostOutput` has `serverDirectory`, that shared parent. `vercel()` copies it into the function, so the function holds the `rsc` build too.
