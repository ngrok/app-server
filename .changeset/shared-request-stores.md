---
"@ngrok/app-server": patch
---

`requestContext()`, `cspNonce()`, `logger()`, `shutdownSignal()`, and `appFetch()` now read the request from each copy of the package in one process. A Vite RSC app can load two copies, such as one in its `ssr` bundle and one in its `rsc` bundle. Before, in the copy that did not run the request, `requestContext()` and `cspNonce()` gave `undefined`, `logger()` and `shutdownSignal()` gave their values for outside a request, and `appFetch()` threw. So a server component got no nonce and no request ID. Each copy lists its request stores under a key on `globalThis`. The key has a version, so two versions of the package whose scopes differ keep their own lists.

A request that starts in the request of another app in the same process, such as through that app's `fetch`, now reads its own request. Before, with two hosts in one copy, it read the request of the app whose host came first. On a host with no request storage, such a request now reads no request, as that host does elsewhere.

Outside a request, each copy still has its own `shutdownSignal()` and its own default `logger()`.
