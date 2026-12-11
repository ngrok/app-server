---
"@ngrok/app-server": patch
---

`app-server start` loads the server entry when the server listens. Before, the first request loaded it, so the first page after a start waited for the import: about 44 ms on an ebi app, as measured in #101.

What changes at startup: the module-level code of the server entry, and of `server.ts`, now runs when the server listens, not at the first request. An entry that fails to load does not stop the server. The first request reports the error, as before.
