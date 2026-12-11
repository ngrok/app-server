---
"@ngrok/app-server": patch
---

`requestContext()`, `cspNonce()`, `logger()`, and `shutdownSignal()` now read the request from each copy of the package in one process. Before, a second copy gave `undefined` with no error. A Vite RSC app can load two copies, such as one in its `ssr` bundle and one in its `rsc` bundle, so a server component got no nonce and no request ID. The copies share the request stores under a key on `globalThis`. The key has a version, so two versions of the package whose scopes differ keep their own stores. Outside a request, each copy still has its own `shutdownSignal()` and its own default `logger()`.
