---
"@ngrok/app-server": patch
---

A plugin can now add HTML to the head of each HTML document, and read the mode of the server in a request.

- `documentHead` on a plugin returns HTML, such as a `<script>` or a `<meta>` tag, and the server puts it directly before `</head>`. The server owns the rules for the changed bytes: it removes the `Content-Length` of the document, a prerendered page keeps an ETag that has the HTML, and a rendered document loses its ETag. Before, a plugin needed its own search for `</head>` and its own copy of these rules.
- `context.get("mode")` is `"development"` under `app-server start`, and `"production"` in each other case. Before, a plugin had to keep the mode from its `setup`.

`runtimeEnv` now adds its values with `documentHead`. Its documents do not change. A prerendered page that does not get the values, because a stage after `runtimeEnv` compresses it, no longer has an ETag. A static file that is not HTML no longer has the public values in its ETag, because the file does not get them. The plugin no longer has a `middleware` of its own, so give the plugin to `createServer`, such as with the `env` option of `defaultPlugins()`.

To migrate a plugin: a plugin of an app that works today works after the update. To make a plugin smaller, change these two patterns.

A plugin that keeps the mode from `setup` reads it from the context. It then needs no factory function and no state:

```ts
// Before
function devTools(): Plugin {
	let isDevelopment = false;
	return {
		name: "dev-tools",
		setup: (info) => {
			isDevelopment = info.mode === "development";
		},
		middleware: async (context, next) => {
			if (isDevelopment) {
				context.get("logger").info("dev tools on");
			}
			await next();
		},
	};
}

// After
const devTools: Plugin = {
	name: "dev-tools",
	middleware: async (context, next) => {
		if (context.get("mode") === "development") {
			context.get("logger").info("dev tools on");
		}
		await next();
	},
};
```

Keep `setup` for a value that only it gives, such as `files` or `devServer`.

A plugin that changes the head of a document in its middleware returns the HTML from `documentHead`. Remove `rewritesHtml`, the search for `</head>`, the new `Response`, and the header hook that deletes `Content-Length`:

```ts
// Before
const tools: Plugin = {
	name: "tools",
	middleware: async (context, next) => {
		context.set("rewritesHtml", true);
		await next();
		// The plugin's own code: find `</head>` in the body, make a new response, and delete `Content-Length`.
	},
};

// After
const tools: Plugin = {
	name: "tools",
	documentHead: ({ context }) =>
		context.get("mode") === "development" ? `<meta name="tools" content="on">` : undefined,
};
```

One result changes with this move: a prerendered page keeps its ETag and its 304. With `rewritesHtml`, it has none.

A plugin that changes other bytes of a page, such as its body, keeps `rewritesHtml`.
