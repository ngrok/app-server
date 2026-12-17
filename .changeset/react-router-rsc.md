---
"@ngrok/app-server": minor
---

Add an experimental adapter for React Router RSC Framework Mode (`unstable_reactRouterRSC()` with `rsc()` from `@vitejs/plugin-rsc`). Fixes #99.

- `appServer` finds the mode by its `react-router/rsc` plugin, and uses `reactRouterRscAdapter()` from `@ngrok/app-server/react-router/vite`. Before, it failed with "found no React Router or TanStack Start plugin".
- The server entry runs in the `rsc` environment and calls the default `fetch` of the `rsc` entry, through `@ngrok/app-server/react-router/rsc`. A Flight payload path (`.rsc`) and a route manifest path (`.manifest`) are data requests, and a prerendered `.rsc` file is `text/x-component`.
- `FrameworkBuild.serverModule` can be a function of the resolved config, for a server module that the config names, such as the app's `rsc` entry.
- The error for a config with the plugins of more than one framework names those plugins.
