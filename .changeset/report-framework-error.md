---
"@ngrok/app-server": minor
---

The `errors()` sink now gets each error that the framework catches, also on an answer that is not a 5xx and after the answer starts, such as an error in a streamed promise of React Router. When the client goes away, the plugin drops only the abort error itself, the signal's `reason` or an `AbortError`, and reports a real error. A framework adapter gives each error to `reportFrameworkError` on the Hono context, which the plugin sets before the later stages run.

This removes `frameworkErrors` from `AppServerEnv`. An adapter that added to it calls the new callback, and does not call it for an answer to the client, such as a 404.

Before:

```ts
context.set("frameworkErrors", [...(context.get("frameworkErrors") ?? []), error]);
```

After:

```ts
context.get("reportFrameworkError")?.(error);
```
