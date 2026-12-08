---
"@ngrok/app-server": minor
---

Support Hono 5. The `hono` peer range is now `^4.13.16 || ^5.0.0`.

A thrown value that is not an `Error` now becomes an `Error` as Hono 5 makes it, for a plugin, a route, and the framework alike. This also applies on Hono 4. A string becomes its `message`, another value gives an empty `message`, and the value is its `cause`. Update a saved log query that matches the old message:

- Before: `error.message` is `A non-Error value was thrown: boom`.
- After: `error.message` is `boom`, and `error.cause` is `boom`. A thrown `null` gives an empty `error.message`, and `error.cause` is `null`.
