// The Vite config for the `app-server start` check in `test/runtimes.ts`. Its plugin stands in for
// `serverEntry`: it points the server entry at `entry.js`, which uses the built package.
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { createLogger } from "vite";

const entry = join(import.meta.dirname, "entry.js");
const logger = createLogger("info");

/**
 * Vite's logger method for `level`, which also writes each message as a JSON line for the check.
 * Why Vite's line first: the check reads the server's URL from the first line that has it.
 */
function recorded(level) {
	return (message, options) => {
		logger[level](message, options);
		const text = stripVTControlCharacters(message);
		process.stdout.write(`${JSON.stringify({ level, message: "vite logger", text })}\n`);
	};
}

export default {
	cacheDir: join(import.meta.dirname, "../../../node_modules/.vite-dev-fixture"),
	// Why `info`: `app-server start` prints its URL at this level, and the check reads it.
	logLevel: "info",
	// Why: the check sees which lines `start` gives to Vite's logger.
	customLogger: { ...logger, info: recorded("info"), warn: recorded("warn") },
	server: {
		// Why: a WebSocket proxy route, so the check sees whether Vite adds an `upgrade` listener.
		proxy: { "/proxied": { target: "ws://127.0.0.1:9", ws: true } },
		// Why: `start` serves HTTP only, and the check sees that it says so and keeps Vite's host check.
		// With `DEV_HTTPS=false`, the check sees no warning for the value that has HTTPS off in `vite dev`.
		https: process.env.DEV_HTTPS === "false" ? false : {},
		// Why only with `BROWSER`: the check gives a script. A run by hand opens no browser. Why not
		// an empty one: a check that must get no request sets it so, also when its parent has a browser.
		open: Boolean(process.env.BROWSER),
	},
	plugins: [
		{
			name: "@ngrok/app-server",
			resolveId: (id) => (id === "virtual:@ngrok/app-server/entry" ? entry : undefined),
		},
		{
			// Why: a post middleware that answers each page, as the default handler of
			// `@vitejs/plugin-rsc` does. The check sees that the framework adapter answers in its place.
			name: "page-middleware",
			configureServer: (server) => () => {
				server.middlewares.use((_request, response) => {
					response.setHeader("Content-Type", "text/html");
					response.end("rendered by a plugin middleware");
				});
			},
		},
		{
			// Why: a plugin that waits for the HTTP server's events, as some apps' plugins do. Why both
			// `pre` settings: the hook then runs as early as an app's hook can.
			name: "http-server-events",
			enforce: "pre",
			configureServer: {
				order: "pre",
				handler: (server) => {
					for (const event of ["listening", "close"]) {
						server.httpServer?.once(event, () => {
							process.stdout.write(`${JSON.stringify({ message: `vite plugin saw ${event}` })}\n`);
						});
					}
					server.httpServer?.once("listening", () => {
						const upgrades = server.httpServer?.listenerCount("upgrade");
						process.stdout.write(`${JSON.stringify({ message: "upgrade listeners", upgrades })}\n`);
						const urls = server.resolvedUrls?.local;
						process.stdout.write(`${JSON.stringify({ message: "resolved URLs", urls })}\n`);
					});
					// Why: the check restarts Vite, as an edit to this file does, and reads the URLs after it.
					server.middlewares.use("/restart", (_request, response) => {
						void server.restart().then(() => {
							response.end(JSON.stringify(server.resolvedUrls?.local ?? null));
						});
					});
				},
			},
		},
	],
};
