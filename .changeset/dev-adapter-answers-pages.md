---
"@ngrok/app-server": minor
---

**Breaking:** `app-server start` no longer runs the post middlewares of Vite plugins, the functions that their `configureServer` hooks return. A request that Vite's own middlewares pass on goes to the next stage of the pipeline, so the framework adapter answers each page, as in production. Before, a plugin middleware such as the default handler of `@vitejs/plugin-rsc` answered the page first: the page got a CSP header with a nonce, but its scripts had no nonce, so the browser blocked each one. The page also had no access log line and skipped the stages after `assets()`. A middleware that a plugin adds in the `configureServer` hook itself still runs. Fixes #96.
