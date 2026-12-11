---
"@ngrok/app-server": patch
---

`app-server start` starts to load the server entry when the server listens. Before, the first request started the load, so the first page after a start waited for the whole import: about 44 ms on an ebi app, as measured in #101. Now the first request waits only for the part of the import that still runs.

What changes at startup: the module-level code of the server entry, and of `server.ts`, now runs when the server listens, not at the first request. A stop signal before the first request aborts `shutdownSignal()` and runs each `onShutdown` hook of that app. An entry that fails to load does not stop the server. The first request loads again each module that failed and each module that imported one, and reports an entry that still fails. A request that comes while that load runs waits for it, and loads again when it fails. A package that Vite leaves external, and that throws when it loads, stays failed until a restart, because Node.js keeps that failure.
