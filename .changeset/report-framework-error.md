---
"@ngrok/app-server": minor
---

The `errors()` sink now gets each error that a framework adapter reports when the adapter reports it, also on an answer that is not a 5xx and after the answer starts. A framework adapter gives each error to `reportFrameworkError` on the Hono context, which the plugin sets before the later stages run. The React Router adapter still reports an error only when React Router answers with a 5xx, because React Router also gives `handleError` an error that answers a 4xx. A `filter` that throws on a framework error no longer calls the app's `onError`: the framework's answer stays, and the log gets one `unhandled error` line.

This removes `frameworkErrors` from `AppServerEnv`. An adapter that added to it calls the new callback, and does not call it for an answer to the client, such as a 404.

Before:

```ts
context.set("frameworkErrors", [...(context.get("frameworkErrors") ?? []), error]);
```

After:

```ts
context.get("reportFrameworkError")?.(error);
```
