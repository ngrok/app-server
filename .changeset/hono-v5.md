---
"@ngrok/app-server": patch
---

Support Hono 5. The `hono` peer range is now `^4.13.16 || ^5.0.0`.

A thrown value that is not an `Error` now becomes an `Error` as Hono 5 makes it, for a plugin, a route, and the framework alike. A string becomes its `message`, another value gives an empty `message`, and the value is its `cause`. Before, the message was `A non-Error value was thrown: <value>`.
