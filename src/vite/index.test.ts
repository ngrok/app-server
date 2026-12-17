import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
	createBuilder,
	createLogger,
	createServer as createViteServer,
	build as viteBuild,
	preview,
	resolveConfig,
} from "vite";
import type { InlineConfig, Plugin, ViteBuilder } from "vite";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { DEFAULT_BUILD_PATHS } from "../cli/serve.js";
import { reactRouterAdapter } from "../react-router/vite.js";
import { node } from "../node/vite.js";
import { tanstackStartAdapter } from "../tanstack-start/vite.js";
import { SERVER_ENTRY_ID, serverEntrySource } from "./entry-source.js";
import { appServer } from "./index.js";
import type { AppServerOptions } from "./index.js";

const root = mkdtempSync(join(tmpdir(), "app-server-vite-"));
mkdirSync(join(root, "build/client"), { recursive: true });

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("base64");
}

/** Answers like a framework's preview handler: one `writeHead` with every header. */
function responder(): Plugin {
	return {
		name: "responder",
		configurePreviewServer: (server) => () => {
			server.middlewares.use((request, response) => {
				const status = request.url === "/missing" ? 404 : 200;
				const headers = {
					"content-type":
						request.url === "/page" ? "text/html; charset=utf-8" : "text/plain; charset=utf-8",
					"access-control-allow-origin": "*",
					"set-cookie": "session=1",
					"content-length": "2",
				};
				if (request.url === "/llms.txt") {
					// Why: TanStack Start's preview server sets the headers, then sends them again as a
					// flat array.
					response.setHeaders(new Map(Object.entries(headers)));
					response.writeHead(status, "", Object.entries(headers).flat());
				} else {
					response.writeHead(status, "", headers);
				}
				response.end("ok");
			});
		},
	};
}

/** A plugin with the name of a framework's plugin, so `appServer` finds that framework. */
function frameworkPlugin(name: string): Plugin {
	return { name };
}

/** The server entry that `appServer` generates in development for a project. */
async function serverEntry(
	options: AppServerOptions | undefined,
	{ plugins = [], projectRoot = root }: { plugins?: Plugin[]; projectRoot?: string } = {},
): Promise<string> {
	const [plugin] = appServer(options);
	await resolveConfig(
		{ root: projectRoot, configFile: false, logLevel: "silent", plugins: [...plugins, plugin] },
		"serve",
	);
	const load = plugin?.load;
	return String(
		Reflect.apply(
			(typeof load === "function" ? load : load?.handler) ?? (() => {}),
			{
				environment: { mode: "dev" },
			},
			[`\0${SERVER_ENTRY_ID}`],
		),
	);
}

describe("appServer with no options", () => {
	it("uses the React Router adapter and the node host when the config has the React Router plugin", async () => {
		const entry = await serverEntry(undefined, {
			plugins: [frameworkPlugin("react-router:virtual-modules")],
		});

		expect(entry).toContain('import("virtual:react-router/server-build"),');
		expect(entry).toContain('import("@ngrok/app-server/react-router"),');
		expect(entry).toContain('import("@ngrok/app-server/node"),');
	});

	it("uses the TanStack Start adapter when the config has the TanStack Start plugin", async () => {
		const entry = await serverEntry(undefined, {
			plugins: [frameworkPlugin("tanstack-react-start:config")],
		});

		expect(entry).toContain('import("virtual:tanstack-start-server-entry"),');
		expect(entry).toContain('import("@ngrok/app-server/tanstack-start"),');
	});

	it("uses the React Router RSC adapter, in the rsc environment with the app's rsc entry, when the config has its plugin", async () => {
		const entry = await serverEntry(undefined, {
			plugins: [
				{
					name: "react-router/rsc",
					config: () => ({
						environments: {
							rsc: {
								consumer: "server",
								build: { rolldownOptions: { input: { index: "/app/entry.rsc.tsx" } } },
							},
						},
					}),
				},
			],
		});

		expect(entry).toContain('import("/app/entry.rsc.tsx"),');
		expect(entry).toContain('import("@ngrok/app-server/react-router/rsc"),');
	});

	it("fails for a config with no framework plugin, and says to pass `framework`", async () => {
		await expect(serverEntry(undefined)).rejects.toThrow(
			"found no React Router, React Router RSC, or TanStack Start plugin in the Vite config. Add the framework's plugin, or pass `framework` to `appServer`.",
		);
	});

	it("fails for a config with both framework plugins, and says to pass `framework`", async () => {
		await expect(
			serverEntry(undefined, {
				plugins: [
					frameworkPlugin("react-router:virtual-modules"),
					frameworkPlugin("tanstack-react-start:config"),
				],
			}),
		).rejects.toThrow("Pass `framework` to `appServer`.");
	});

	it("uses server.ts in the Vite root, else server.js, else the default app", async () => {
		// Why the real path: Vite resolves the root through symbolic links, such as `/tmp` on macOS.
		const project = realpathSync(mkdtempSync(join(tmpdir(), "app-server-vite-app-")));
		const plugins = [frameworkPlugin("react-router:virtual-modules")];

		await expect(serverEntry(undefined, { plugins, projectRoot: project })).resolves.toContain(
			"const app = createServer(",
		);

		writeFileSync(join(project, "server.js"), "");

		await expect(serverEntry(undefined, { plugins, projectRoot: project })).resolves.toContain(
			`import(${JSON.stringify(join(project, "server.js"))}),`,
		);

		writeFileSync(join(project, "server.ts"), "");

		await expect(serverEntry(undefined, { plugins, projectRoot: project })).resolves.toContain(
			`import(${JSON.stringify(join(project, "server.ts"))}),`,
		);

		rmSync(project, { recursive: true, force: true });
	});

	it("uses each option that the config gives over the detected value", async () => {
		const project = realpathSync(mkdtempSync(join(tmpdir(), "app-server-vite-explicit-")));
		writeFileSync(join(project, "server.ts"), "");

		const entry = await serverEntry(
			{
				framework: tanstackStartAdapter(),
				host: { runtimeModule: "edge-host" },
				app: "./src/app.ts",
			},
			{ plugins: [frameworkPlugin("react-router:virtual-modules")], projectRoot: project },
		);

		expect(entry).toContain('import("@ngrok/app-server/tanstack-start"),');
		expect(entry).toContain('import("edge-host"),');
		expect(entry).toContain(`import(${JSON.stringify(join(project, "src/app.ts"))}),`);

		rmSync(project, { recursive: true, force: true });
	});

	it("stops the dev server at startup for an `app` path with no module, and takes a path with no extension", async () => {
		const project = realpathSync(mkdtempSync(join(tmpdir(), "app-server-vite-missing-")));
		onTestFinished(() => {
			rmSync(project, { recursive: true, force: true });
		});
		writeFileSync(join(project, "server.ts"), "");
		const devServer = async (app: string) =>
			createViteServer({
				root: project,
				configFile: false,
				logLevel: "silent",
				appType: "custom",
				// Why no WebSocket server: the test then opens no HMR port.
				server: { middlewareMode: true, ws: false },
				plugins: [frameworkPlugin("react-router:virtual-modules"), ...appServer({ app })],
			});

		await expect(devServer("srever.ts")).rejects.toThrow(
			`@ngrok/app-server found no module at ${join(project, "srever.ts")} for the \`app\` option. Give a path from the Vite root, ${project}.`,
		);

		const started = await devServer("server");
		await started.close();
	});
});

describe("appServer", () => {
	it("is the one export of the entry, so no internal of the plugin is API", async () => {
		expect(Object.keys(await import("./index.js"))).toStrictEqual(["appServer"]);
	});

	it("records each 2xx path, and the headers of each that is not a document, with no cookie or length", async () => {
		vi.stubEnv("IS_RR_BUILD_REQUEST", "yes");
		mkdirSync(join(root, "build/client/page"), { recursive: true });
		writeFileSync(join(root, "build/client/page/index.html"), "<p>no scripts</p>");
		const server = await preview({
			root,
			configFile: false,
			appType: "custom",
			logLevel: "silent",
			plugins: [appServer({ framework: reactRouterAdapter(), host: node() }), responder()],
			build: { outDir: "build/client" },
			preview: { port: 0, host: "127.0.0.1" },
		});
		const base = server.resolvedUrls?.local[0] ?? "";

		await (await fetch(new URL("/llms.txt", base))).text();
		await (await fetch(new URL("/components/button/", base))).text();
		await (await fetch(new URL("/missing", base))).text();
		await (await fetch(new URL("/page", base))).text();
		await (await fetch(new URL("/caf%C3%A9.txt", base))).text();
		await server.close();

		expect(
			JSON.parse(readFileSync(join(root, "build/client/.app-server.json"), "utf8")),
		).toStrictEqual({
			prerendered: ["/café.txt", "/components/button", "/llms.txt", "/page"],
			headers: {
				"/café.txt": {
					"access-control-allow-origin": "*",
					"content-type": "text/plain; charset=utf-8",
				},
				"/components/button": {
					"access-control-allow-origin": "*",
					"content-type": "text/plain; charset=utf-8",
				},
				"/llms.txt": {
					"access-control-allow-origin": "*",
					"content-type": "text/plain; charset=utf-8",
				},
			},
			scriptHashes: { "/page/index.html": [] },
		});
	});

	it("records the hash of each inline script of each HTML file, once each, as the browser parses it", async () => {
		vi.stubEnv("IS_RR_BUILD_REQUEST", "yes");
		const theme = "document.documentElement.dataset.theme = 'dark';";
		const entry = 'import("/assets/entry.js");';
		const data = '{"a":1}';
		const boot = "boot();";
		const directory = mkdtempSync(join(tmpdir(), "app-server-vite-hashes-"));
		mkdirSync(join(directory, "build/client/docs"), { recursive: true });
		writeFileSync(
			join(directory, "build/client/docs/index.html"),
			[
				`<head><script nonce="baked">${theme}</script>`,
				'<script type="module" src="/assets/entry.js"></script>',
				`<SCRIPT type="module">${entry}</SCRIPT >`,
				`<script id="env" type="application/json">${data}</script></head>`,
				`<body><script nonce="baked">${theme}</script>`,
				// Why: the browser starts no element in a comment, and a `>` or `src=` in a value ends no tag.
				`<!-- <script> --><script data-note="a > b" data-x=" src=y">${boot}</script>`,
				// Why: the browser hashes each CRLF and CR as LF.
				"<script>\r\nfirst();\rsecond();\r\n</script></body>",
			].join(""),
		);
		writeFileSync(join(directory, "build/client/help.htm"), `<script>${boot}</script>`);
		const server = await preview({
			root: directory,
			configFile: false,
			appType: "custom",
			logLevel: "silent",
			plugins: [appServer({ framework: reactRouterAdapter(), host: node() }), responder()],
			build: { outDir: "build/client" },
			preview: { port: 0, host: "127.0.0.1" },
		});

		await (await fetch(new URL("/docs", server.resolvedUrls?.local[0]))).text();
		await server.close();

		expect(
			JSON.parse(readFileSync(join(directory, "build/client/.app-server.json"), "utf8")),
		).toMatchObject({
			scriptHashes: {
				"/docs/index.html": [theme, entry, data, boot, "\nfirst();\nsecond();\n"].map((text) =>
					sha256(text),
				),
				"/help.htm": [sha256(boot)],
			},
		});

		rmSync(directory, { recursive: true, force: true });
	});

	it("records the script hashes after a build with no prerender pass, and keeps the recorded paths", async () => {
		const client = join(root, "hash-build");
		mkdirSync(client, { recursive: true });
		writeFileSync(join(client, "offline.html"), "<script>retry();</script>");
		const builder = { config: { root, build: { outDir: "hash-build" }, environments: {} } };
		const [, gzipCopies] = appServer({ framework: reactRouterAdapter(), host: node() });
		const hook = gzipCopies?.buildApp;
		const buildApp = async () =>
			(typeof hook === "object" ? hook.handler : hook)?.call(
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
				{} as never,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config.root` and the output directories.
				builder as unknown as ViteBuilder,
			);
		const manifest = (): unknown =>
			JSON.parse(readFileSync(join(client, ".app-server.json"), "utf8"));

		await buildApp();

		expect(manifest()).toStrictEqual({
			prerendered: [],
			headers: {},
			scriptHashes: { "/offline.html": [sha256("retry();")] },
		});

		writeFileSync(
			join(client, ".app-server.json"),
			JSON.stringify({ prerendered: ["/"], headers: { "/x": {} }, scriptHashes: {} }),
		);
		await buildApp();

		expect(manifest()).toStrictEqual({
			prerendered: ["/"],
			headers: { "/x": {} },
			scriptHashes: { "/offline.html": [sha256("retry();")] },
		});
	});

	it("writes the copies of each file that the pass changed, before the framework's plugin too", async () => {
		vi.stubEnv("IS_RR_BUILD_REQUEST", "yes");
		const client = join(root, "build/client");
		const text = "Prerendered text for an agent.\n".repeat(50);
		// Why: copies from an earlier build of a page that the pass writes again.
		writeFileSync(join(client, "flat.html"), "<p>old</p>".repeat(200));
		writeFileSync(join(client, ".flat.html.gz"), "stale");
		writeFileSync(join(client, ".flat.html.br"), "stale");
		const server = await preview({
			root,
			configFile: false,
			appType: "custom",
			logLevel: "silent",
			plugins: [appServer({ framework: reactRouterAdapter(), host: node() }), responder()],
			build: { outDir: "build/client" },
			preview: { port: 0, host: "127.0.0.1" },
		});
		// Why after the start: the framework writes each file while the pass runs. TanStack Start with
		// `autoSubfolderIndex: false` writes `/flat` to `flat.html`.
		writeFileSync(join(client, "agents.txt"), text);
		writeFileSync(join(client, "page.data"), text);
		mkdirSync(join(client, "page"), { recursive: true });
		writeFileSync(join(client, "page/index.html"), `<p>${text}</p>`);
		writeFileSync(join(client, "flat.html"), `<p>${text}</p>`);

		for (const path of ["/agents.txt", "/page.data", "/page", "/flat"]) {
			await (await fetch(new URL(path, server.resolvedUrls?.local[0]))).text();
		}
		await server.close();

		for (const file of [".agents.txt", ".page.data"]) {
			expect(gunzipSync(readFileSync(join(client, `${file}.gz`))).toString()).toBe(text);
			expect(brotliDecompressSync(readFileSync(join(client, `${file}.br`))).toString()).toBe(text);
		}
		for (const page of ["page/.index.html", ".flat.html"]) {
			expect(brotliDecompressSync(readFileSync(join(client, `${page}.br`))).toString()).toBe(
				`<p>${text}</p>`,
			);
			expect(gunzipSync(readFileSync(join(client, `${page}.gz`))).toString()).toBe(
				`<p>${text}</p>`,
			);
		}
	});

	it("writes each copy and the host's output one time when the prerender pass runs before the post step", async () => {
		vi.stubEnv("IS_RR_BUILD_REQUEST", "yes");
		const directory = mkdtempSync(join(tmpdir(), "app-server-vite-pass-first-"));
		const client = join(directory, "build/client");
		const page = `<p>${"Prerendered text for an agent.\n".repeat(50)}</p><script>go();</script>`;
		const copy = join(client, "page/.index.html.br");
		const outputs: unknown[] = [];
		const options: AppServerOptions = {
			framework: reactRouterAdapter(),
			host: {
				...node(),
				output: ({ clientDirectory }) => {
					outputs.push(JSON.parse(readFileSync(join(clientDirectory, ".app-server.json"), "utf8")));
				},
			},
		};
		const [main, copies] = appServer(options);
		const writeBundle = main?.writeBundle;
		await (typeof writeBundle === "object" ? writeBundle.handler : writeBundle)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only the environment's name and assets directory.
			{ environment: { name: "client", config: { build: { assetsDir: "assets" } } } } as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `dir`.
			{ dir: client } as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only these fields.
			{ "assets/entry.js": { type: "chunk", fileName: "assets/entry.js", code: "go()" } } as never,
		);
		const server = await preview({
			root: directory,
			configFile: false,
			appType: "custom",
			logLevel: "silent",
			// Why a new instance: the framework starts the preview from the config file again.
			plugins: [appServer(options), responder()],
			build: { outDir: "build/client" },
			preview: { port: 0, host: "127.0.0.1" },
		});
		mkdirSync(join(client, "page"), { recursive: true });
		writeFileSync(join(client, "page/index.html"), page);
		await (await fetch(new URL("/page", server.resolvedUrls?.local[0]))).text();
		await server.close();
		const afterPass = { outputs: outputs.length, copy: existsSync(copy) };

		const buildApp = copies?.buildApp;
		await (typeof buildApp === "object" ? buildApp.handler : buildApp)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
			{} as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config.root` and the output directories.
			{
				config: {
					root: directory,
					build: { outDir: "build/client", assetsDir: "assets" },
					environments: {},
				},
			} as never,
		);

		expect(afterPass).toStrictEqual({ outputs: 0, copy: false });
		expect(outputs).toStrictEqual([
			{
				buildId: expect.stringMatching(/^[0-9a-f]{16}$/u),
				assetsPath: "/assets/",
				prerendered: ["/page"],
				headers: {},
				scriptHashes: { "/page/index.html": [sha256("go();")] },
			},
		]);
		expect(brotliDecompressSync(readFileSync(copy)).toString()).toBe(page);

		rmSync(directory, { recursive: true, force: true });
	});

	it("writes the host's output again after a prerender pass that runs after the build", async () => {
		vi.stubEnv("IS_RR_BUILD_REQUEST", "yes");
		const outDir = "late-pass";
		mkdirSync(join(root, outDir), { recursive: true });
		const seen: unknown[] = [];
		const options: AppServerOptions = {
			framework: reactRouterAdapter(),
			host: {
				...node(),
				output: ({ clientDirectory }) => {
					seen.push(JSON.parse(readFileSync(join(clientDirectory, ".app-server.json"), "utf8")));
				},
			},
		};
		const [main, copies] = appServer(options);
		const writeBundle = main?.writeBundle;
		await (typeof writeBundle === "object" ? writeBundle.handler : writeBundle)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only the environment's name and assets directory.
			{ environment: { name: "client", config: { build: { assetsDir: "assets" } } } } as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `dir`.
			{ dir: join(root, outDir) } as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only these fields.
			{ "assets/entry.js": { type: "chunk", fileName: "assets/entry.js", code: "go()" } } as never,
		);
		const hook = copies?.buildApp;
		await (typeof hook === "object" ? hook.handler : hook)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
			{} as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config.root` and the output directories.
			{
				config: { root, build: { outDir, assetsDir: "assets" }, environments: {} },
			} as unknown as ViteBuilder,
		);
		const server = await preview({
			root,
			configFile: false,
			appType: "custom",
			logLevel: "silent",
			// Why a new instance: the framework starts the preview from the config file again.
			plugins: [appServer(options), responder()],
			build: { outDir },
			preview: { port: 0, host: "127.0.0.1" },
		});

		await (await fetch(new URL("/agents.txt", server.resolvedUrls?.local[0]))).text();
		await server.close();

		expect(seen).toMatchObject([{ prerendered: [] }, { prerendered: ["/agents.txt"] }]);
	});

	it("writes a build ID from the client bundle and the URL path of build.assetsDir, which outlast the prerender pass", async () => {
		vi.stubEnv("IS_RR_BUILD_REQUEST", "yes");
		const directory = mkdtempSync(join(tmpdir(), "app-server-vite-build-id-"));
		const client = join(directory, "build/client");
		const [main] = appServer({ framework: reactRouterAdapter(), host: node() });
		const hook = main?.writeBundle;
		const writeBundle = async (code: string) =>
			(typeof hook === "object" ? hook.handler : hook)?.call(
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only the environment's name and assets directory.
				{
					environment: { name: "client", config: { build: { assetsDir: "blog-assets/build" } } },
				} as never,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `dir`.
				{ dir: client } as never,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only these fields.
				{ "assets/entry.js": { type: "chunk", fileName: "assets/entry.js", code } } as never,
			);
		const written = () =>
			JSON.parse(readFileSync(join(client, ".app-server.json"), "utf8")) as { buildId?: string };

		await writeBundle("render(1)");
		const first = written().buildId;
		await writeBundle("render(1)");
		const same = written().buildId;
		await writeBundle("render(2)");
		const changed = written().buildId;
		const server = await preview({
			root: directory,
			configFile: false,
			appType: "custom",
			logLevel: "silent",
			plugins: [appServer({ framework: reactRouterAdapter(), host: node() }), responder()],
			build: { outDir: "build/client" },
			preview: { port: 0, host: "127.0.0.1" },
		});
		await (await fetch(new URL("/llms.txt", server.resolvedUrls?.local[0]))).text();
		await server.close();

		expect(first).toMatch(/^[0-9a-f]{16}$/u);
		expect(same).toBe(first);
		expect(changed).not.toBe(first);
		expect(written()).toMatchObject({
			buildId: changed,
			assetsPath: "/blog-assets/build/",
			prerendered: ["/llms.txt"],
		});

		rmSync(directory, { recursive: true, force: true });
	});

	it("adds a file that the server build writes to the client's assets, such as React Router's route manifest, to the build ID", async () => {
		const directory = mkdtempSync(join(tmpdir(), "app-server-vite-route-manifest-"));
		const client = join(directory, "build/client");
		const build = async (routeManifest: string | undefined) => {
			rmSync(client, { recursive: true, force: true });
			mkdirSync(join(client, "assets"), { recursive: true });
			writeFileSync(join(client, "assets/public-logo.svg"), "<svg/>");
			const [main, gzipCopies] = appServer({ framework: reactRouterAdapter(), host: node() });
			const writeBundle = main?.writeBundle;
			await (typeof writeBundle === "object" ? writeBundle.handler : writeBundle)?.call(
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only the environment's name and assets directory.
				{ environment: { name: "client", config: { build: { assetsDir: "assets" } } } } as never,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `dir`.
				{ dir: client } as never,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only these fields.
				{
					"assets/entry.js": { type: "chunk", fileName: "assets/entry.js", code: "go()" },
				} as never,
			);
			if (routeManifest != null) {
				writeFileSync(join(client, "assets/manifest-1.js"), routeManifest);
			}
			const buildApp = gzipCopies?.buildApp;
			await (typeof buildApp === "object" ? buildApp.handler : buildApp)?.call(
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
				{} as never,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config.root` and the output directories.
				{
					config: { root: directory, build: { outDir: "build/client" }, environments: {} },
				} as never,
			);
			const manifest = JSON.parse(readFileSync(join(client, ".app-server.json"), "utf8")) as {
				buildId?: string;
			};
			return manifest.buildId;
		};

		const bundleOnly = await build(undefined);
		const routes = await build('window.__reactRouterManifest={"routes":{"about":"/about"}}');
		const sameRoutes = await build('window.__reactRouterManifest={"routes":{"about":"/about"}}');
		const movedRoute = await build('window.__reactRouterManifest={"routes":{"about":"/info"}}');

		expect(bundleOnly).toMatch(/^[0-9a-f]{16}$/u);
		expect(routes).not.toBe(bundleOnly);
		expect(sameRoutes).toBe(routes);
		expect(movedRoute).not.toBe(routes);

		rmSync(directory, { recursive: true, force: true });
	});

	it("records nothing outside the framework's prerender pass", async () => {
		const outside = mkdtempSync(join(tmpdir(), "app-server-vite-outside-"));
		const server = await preview({
			root: outside,
			configFile: false,
			appType: "custom",
			logLevel: "silent",
			plugins: [appServer({ framework: reactRouterAdapter(), host: node() }), responder()],
			build: { outDir: "build/client" },
			preview: { port: 0, host: "127.0.0.1" },
		});

		await (await fetch(new URL("/llms.txt", server.resolvedUrls?.local[0]))).text();
		await server.close();

		expect(existsSync(join(outside, "build/client/.app-server.json"))).toBe(false);

		rmSync(outside, { recursive: true, force: true });
	});

	it("generates an entry that the bundle's copy of the package makes from the adapters", () => {
		expect(
			serverEntrySource({
				framework: { ...reactRouterAdapter(), serverModule: "virtual:react-router/server-build" },
				host: node(),
				appModule: "/app/server.ts",
				clientDirectory: "CLIENT",
			}),
		).toBe(
			[
				"if (import.meta.main) {",
				'\tprocess.env.NODE_ENV ??= "production";',
				'\tif (typeof process.setSourceMapsEnabled === "function") {',
				"\t\tprocess.setSourceMapsEnabled(true);",
				"\t}",
				"}",
				"const [serverModule, { createEntry, createServer }, { runtime }, hostModule, { default: app }] = await Promise.all([",
				'\timport("virtual:react-router/server-build"),',
				'\timport("@ngrok/app-server"),',
				'\timport("@ngrok/app-server/react-router"),',
				'\timport("@ngrok/app-server/node"),',
				'\timport("/app/server.ts"),',
				"]);",
				"export const appServer = createEntry({",
				"\tapp,",
				"\thost: hostModule.host,",
				"\tclientDirectory: CLIENT,",
				"\tframework: (mode) => runtime(serverModule, { mode }),",
				"});",
				"export { hostModule };",
				"if (import.meta.main) {",
				"\tawait appServer.start();",
				"}",
			].join("\n"),
		);
	});

	it("writes the server entry as `app-server.js` on each host, where `app-server serve` looks for it", async () => {
		const directory = mkdtempSync(join(tmpdir(), "app-server-vite-entry-file-"));
		const emitted: unknown[] = [];
		const entryFiles: string[] = [];
		// Why a field that `HostBuild` does not have: a host in plain JavaScript can set one.
		const host = {
			runtimeModule: "edge-host",
			entryFileName: "edge.js",
			output: ({ entryFile }: { entryFile: string }) => {
				entryFiles.push(entryFile);
			},
		};
		const [main, postStep] = appServer({ framework: reactRouterAdapter(), host });

		const buildStart = main?.buildStart;
		await (typeof buildStart === "object" ? buildStart.handler : buildStart)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only the environment and `emitFile`.
			{
				environment: { name: "ssr", mode: "build", config: { consumer: "server" } },
				emitFile: (file: unknown) => emitted.push(file),
			} as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads no option.
			{} as never,
		);
		const buildApp = postStep?.buildApp;
		await (typeof buildApp === "object" ? buildApp.handler : buildApp)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
			{} as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config.root` and the output directories.
			{
				config: {
					root: directory,
					build: { outDir: "build/client", assetsDir: "assets" },
					environments: { ssr: { consumer: "server", build: { outDir: "build/server" } } },
				},
			} as never,
		);

		expect(emitted).toMatchObject([{ type: "chunk", fileName: "app-server.js" }]);
		expect(entryFiles).toStrictEqual([join(directory, "build/server/app-server.js")]);
		expect(DEFAULT_BUILD_PATHS.map((path) => join(directory, path))).toContain(entryFiles[0]);

		rmSync(directory, { recursive: true, force: true });
	});

	it("writes the server entry into the environment that the adapter names, and fails for a name with no server environment", async () => {
		const framework = { ...reactRouterAdapter(), serverEnvironment: () => "rsc" };
		const [main] = appServer({ framework, host: node() });
		await resolveConfig(
			{
				root,
				configFile: false,
				logLevel: "silent",
				plugins: [main],
				environments: { rsc: { consumer: "server" } },
			},
			"build",
		);
		const emitted: string[] = [];
		const buildStart = main?.buildStart;
		for (const name of ["ssr", "rsc"]) {
			await (typeof buildStart === "object" ? buildStart.handler : buildStart)?.call(
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only the environment and `emitFile`.
				{
					environment: { name, mode: "build", config: { consumer: "server" } },
					emitFile: () => emitted.push(name),
				} as never,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads no option.
				{} as never,
			);
		}

		expect(emitted).toStrictEqual(["rsc"]);
		await expect(
			resolveConfig(
				{
					root,
					configFile: false,
					logLevel: "silent",
					plugins: appServer({ framework: { ...reactRouterAdapter(), serverEnvironment: "rsc" } }),
				},
				"build",
			),
		).rejects.toThrow('runs the server entry in the Vite environment "rsc"');
	});

	it.each([
		{ wrote: true, cache: true },
		{ wrote: false, cache: false },
	])(
		"writes the compile cache only for a server entry that this build wrote: %j",
		async ({ wrote, cache }) => {
			const directory = realpathSync(mkdtempSync(join(tmpdir(), "app-server-vite-compile-cache-")));
			onTestFinished(() => {
				rmSync(directory, { recursive: true, force: true });
			});
			// Why an entry in each case: an earlier build can leave one, and a build of the client alone writes none.
			mkdirSync(join(directory, "build/server"), { recursive: true });
			writeFileSync(
				join(directory, "build/server/package.json"),
				JSON.stringify({ type: "module" }),
			);
			writeFileSync(join(directory, "build/server/app-server.js"), "export {};");
			const config = {
				root: directory,
				build: { outDir: "build/client", assetsDir: "assets" },
				environments: { ssr: { consumer: "server", build: { outDir: "build/server" } } },
				logger: createLogger("silent"),
			};
			const [main, postStep] = appServer({ framework: reactRouterAdapter() });

			if (wrote) {
				const writeBundle = main?.writeBundle;
				await (typeof writeBundle === "object" ? writeBundle.handler : writeBundle)?.call(
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only the environment.
					{
						environment: { name: "ssr", mode: "build", config: { ...config, consumer: "server" } },
					} as never,
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `dir`.
					{ dir: join(directory, "build/server") } as never,
					// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only the file names.
					{ "app-server.js": {} } as never,
				);
			}
			const buildApp = postStep?.buildApp;
			await (typeof buildApp === "object" ? buildApp.handler : buildApp)?.call(
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
				{} as never,
				// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only these fields of `config`.
				{ config } as never,
			);

			expect(existsSync(join(directory, "build/server/.compile-cache"))).toBe(cache);
		},
	);

	it("gives the host's `output` Vite's logger, so `logLevel` applies to what the host prints", async () => {
		const directory = mkdtempSync(join(tmpdir(), "app-server-vite-host-logger-"));
		const logger = createLogger("silent");
		const given: unknown[] = [];
		const [, postStep] = appServer({
			framework: reactRouterAdapter(),
			host: {
				...node(),
				output: (build) => {
					given.push(build.logger);
				},
			},
		});

		const buildApp = postStep?.buildApp;
		await (typeof buildApp === "object" ? buildApp.handler : buildApp)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
			{} as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only these fields of `config`.
			{
				config: {
					root: directory,
					build: { outDir: "build/client", assetsDir: "assets" },
					environments: {},
					logger,
				},
			} as never,
		);

		expect(given).toHaveLength(1);
		expect(given[0]).toBe(logger);

		rmSync(directory, { recursive: true, force: true });
	});

	it("gives the host's `output` the logger of the build after a late prerender pass, when the framework's preview is silent", async () => {
		vi.stubEnv("IS_RR_BUILD_REQUEST", "yes");
		const directory = mkdtempSync(join(tmpdir(), "app-server-vite-pass-logger-"));
		mkdirSync(join(directory, "build/client"), { recursive: true });
		const reports: string[] = [];
		const options: AppServerOptions = {
			framework: reactRouterAdapter(),
			host: {
				...node(),
				output: ({ clientDirectory, logger }) => {
					const manifest: unknown = JSON.parse(
						readFileSync(join(clientDirectory, ".app-server.json"), "utf8"),
					);
					logger.info(`report ${JSON.stringify(manifest)}`);
				},
			},
		};
		const plugins = appServer(options);
		const config = await resolveConfig(
			{
				root: directory,
				configFile: false,
				build: { outDir: "build/client" },
				customLogger: {
					...createLogger("silent"),
					info: (message) => {
						reports.push(message);
					},
				},
				plugins,
			},
			"build",
		);
		const buildApp = plugins[1]?.buildApp;
		await (typeof buildApp === "object" ? buildApp.handler : buildApp)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
			{} as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
			{ config } as never,
		);
		// Why `silent` and a new instance: React Router starts its prerender preview from the config
		// file again, with that log level.
		const server = await preview({
			root: directory,
			configFile: false,
			appType: "custom",
			logLevel: "silent",
			plugins: [appServer(options), responder()],
			build: { outDir: "build/client" },
			preview: { port: 0, host: "127.0.0.1" },
		});

		await (await fetch(new URL("/agents.txt", server.resolvedUrls?.local[0]))).text();
		await server.close();

		expect(reports).toHaveLength(2);
		expect(reports[0]).toContain('"prerendered":[]');
		expect(reports[1]).toContain('"prerendered":["/agents.txt"]');

		rmSync(directory, { recursive: true, force: true });
	});

	it("passes the framework's runtime options to its runtime", () => {
		expect(
			serverEntrySource({
				framework: {
					...reactRouterAdapter(),
					serverModule: "virtual:react-router/server-build",
					runtimeOptions: "{ serverFnBase: BASE }",
				},
				host: node(),
				appModule: undefined,
				clientDirectory: "CLIENT",
			}),
		).toContain("framework: (mode) => runtime(serverModule, { ...{ serverFnBase: BASE }, mode }),");
	});

	it("fails the build for a server build inside the client build, so no one can fetch its code", () => {
		const [plugin] = appServer({ framework: reactRouterAdapter(), host: node() });
		const configResolved = plugin?.configResolved;
		const load = plugin?.load;
		const build = (outDir: string) => ({ build: { outDir } });
		Reflect.apply(
			(typeof configResolved === "function" ? configResolved : configResolved?.handler) ??
				(() => {}),
			{},
			[
				{
					root,
					base: "/",
					build: { outDir: "build" },
					environments: {
						client: build("build"),
						ssr: { ...build("server"), consumer: "server" },
						rsc: { ...build("build/rsc"), consumer: "server" },
					},
				},
			],
		);

		const loadEntry = (mode: string): void => {
			Reflect.apply(
				(typeof load === "function" ? load : load?.handler) ?? (() => {}),
				{ environment: { mode } },
				[`\0${SERVER_ENTRY_ID}`],
			);
		};

		expect(() => {
			loadEntry("build");
		}).toThrow('the build of the "rsc" environment is in');
		// Why: development serves no build directory, so a config can share one there.
		expect(() => {
			loadEntry("dev");
		}).not.toThrow();
	});

	it("fails the build for a server build that is not an ES module", () => {
		const [plugin] = appServer({ framework: reactRouterAdapter(), host: node() });
		const renderStart = plugin?.renderStart;
		const handler = typeof renderStart === "function" ? renderStart : renderStart?.handler;

		expect(() => {
			Reflect.apply(
				handler ?? (() => {}),
				{ environment: { name: "ssr", mode: "build", config: { consumer: "server" } } },
				[{ format: "cjs" }, {}],
			);
		}).toThrow('needs an ES module server build, and this build has the format "cjs"');
	});

	it("fails the build for a base other than /, with each framework adapter", async () => {
		const framework = {
			serverModule: "virtual:custom/server-build",
			runtimeModule: "custom-framework",
			isPrerenderPass: () => false,
		};

		await expect(
			preview({
				root,
				configFile: false,
				base: "/docs/",
				logLevel: "silent",
				plugins: [appServer({ framework, host: node() })],
				preview: { port: 0, host: "127.0.0.1" },
			}),
		).rejects.toThrow('serves a build at "/" only, and this config has the base "/docs/"');
	});

	it("gives the clientErrorsPath to Vite as a constant, and stops for a bad path", async () => {
		const options = { framework: reactRouterAdapter(), host: node() };
		const withPath = await resolveConfig(
			{
				root,
				configFile: false,
				logLevel: "silent",
				plugins: appServer({ ...options, clientErrorsPath: "/_x" }),
			},
			"build",
		);
		const withNone = await resolveConfig(
			{ root, configFile: false, logLevel: "silent", plugins: appServer(options) },
			"build",
		);

		expect(withPath.define).toMatchObject({ __APP_SERVER_CLIENT_ERRORS_PATH__: '"/_x"' });
		expect(withNone.define ?? {}).not.toHaveProperty("__APP_SERVER_CLIENT_ERRORS_PATH__");
		expect(() => appServer({ ...options, clientErrorsPath: "issues" })).toThrow(
			'appServer needs a clientErrorsPath that starts with "/", not "issues".',
		);

		// Why: the browser or Hono changes each of these before the endpoint compares the path.
		for (const path of ["/a/../_x", "//collector.example/_x", "/_x%20y", "/_x y"]) {
			expect(() => appServer({ ...options, clientErrorsPath: path })).toThrow(
				"appServer needs a clientErrorsPath that a browser sends as it is",
			);
		}

		expect(() => appServer({ ...options, clientErrorsPath: "/_app/x-1.y_z~" })).not.toThrow();
	});

	it("writes a gzip and a brotli copy of each text file of 1 KiB or more after the build", async () => {
		const client = join(root, "gzip-build");
		const text = "export const value = 1;\n".repeat(100);
		const files: Record<string, string | Uint8Array> = {
			"assets/app-abc.js": text,
			"docs/llms.txt": text,
			// Why: the server sends a React Router data file as `text/x-script`, which it compresses.
			"docs/button.data": text,
			"index.html": `<p>${text}</p>`,
			"small.txt": "small",
			// Why: copies from an earlier build of a file that is now too small.
			".small.txt.gz": "stale",
			".small.txt.br": "stale",
			"photo.png": text,
			"release.tar": text,
			"release.tar.gz": "archive",
			"data.json": "{}",
			"data.json.gz": "app data",
			"data.json.br": "app data",
			".app-server.json": JSON.stringify({ prerendered: [text] }),
		};
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(client, path)), { recursive: true });
			writeFileSync(join(client, path), content);
		}
		const plugins = appServer({ framework: reactRouterAdapter(), host: node() });
		// Why: Vite gives each plugin the config before the build, and the plugin reads the framework from it.
		await resolveConfig({ root, configFile: false, logLevel: "silent", plugins }, "build");
		const hook = plugins[1]?.buildApp;
		const builder = {
			config: {
				root,
				build: { outDir: "build/client" },
				environments: { client: { build: { outDir: "gzip-build" } } },
			},
		};

		await (typeof hook === "object" ? hook.handler : hook)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
			{} as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config.root` and the output directories.
			builder as unknown as ViteBuilder,
		);

		const copy = (path: string, extension: string) =>
			join(client, dirname(path), `.${basename(path)}.${extension}`);
		for (const path of ["assets/app-abc.js", "docs/llms.txt", "docs/button.data", "index.html"]) {
			const content = files[path]?.toString();

			expect(gunzipSync(readFileSync(copy(path, "gz"))).toString()).toBe(content);
			expect(brotliDecompressSync(readFileSync(copy(path, "br"))).toString()).toBe(content);
		}
		for (const path of ["small.txt", "photo.png", "release.tar", ".app-server.json"]) {
			expect([existsSync(copy(path, "gz")), existsSync(copy(path, "br"))]).toStrictEqual([
				false,
				false,
			]);
		}

		expect(readFileSync(join(client, "release.tar.gz"), "utf8")).toBe("archive");
		expect(readFileSync(join(client, "data.json.gz"), "utf8")).toBe("app data");
		expect(readFileSync(join(client, "data.json.br"), "utf8")).toBe("app data");
	});

	it("writes only the copies that the host reads, after the build and after a late prerender pass", async () => {
		vi.stubEnv("IS_RR_BUILD_REQUEST", "yes");
		const directory = mkdtempSync(join(tmpdir(), "app-server-vite-host-copies-"));
		const client = join(directory, "build/client");
		const text = "export const value = 1;\n".repeat(100);
		const files = {
			"static/app-abc.js": text,
			"docs/llms.txt": text,
			// Why: copies from an earlier build with another host.
			"static/.app-abc.js.gz": "stale",
			"static/.app-abc.js.br": "stale",
			"docs/.llms.txt.gz": "stale",
		};
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(client, path)), { recursive: true });
			writeFileSync(join(client, path), content);
		}
		const asked: unknown[] = [];
		const options: AppServerOptions = {
			framework: reactRouterAdapter(),
			host: {
				...node(),
				// Why: as a host whose CDN serves the hashed files and whose function reads brotli only.
				copies: (file) => {
					asked.push(file);
					return file.path.startsWith(file.assetsPath) ? [] : ["br"];
				},
			},
		};
		const config = { root: directory, build: { outDir: "build/client", assetsDir: "static" } };

		const buildApp = appServer(options)[1]?.buildApp;
		await (typeof buildApp === "object" ? buildApp.handler : buildApp)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
			{} as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config.root` and the output directories.
			{ config: { ...config, environments: {} } } as never,
		);
		const afterBuild = {
			static: readdirSync(join(client, "static")),
			docs: readdirSync(join(client, "docs")).toSorted(),
		};
		const server = await preview({
			...config,
			configFile: false,
			appType: "custom",
			logLevel: "silent",
			plugins: [appServer(options), responder()],
			preview: { port: 0, host: "127.0.0.1" },
		});
		writeFileSync(join(client, "agents.txt"), text);
		await (await fetch(new URL("/agents.txt", server.resolvedUrls?.local[0]))).text();
		await server.close();

		expect(afterBuild).toStrictEqual({
			static: ["app-abc.js"],
			docs: [".llms.txt.br", "llms.txt"],
		});
		expect(brotliDecompressSync(readFileSync(join(client, "docs/.llms.txt.br"))).toString()).toBe(
			text,
		);
		expect(asked).toContainEqual({ path: "/docs/llms.txt", assetsPath: "/static/" });
		expect(asked).toContainEqual({ path: "/static/app-abc.js", assetsPath: "/static/" });
		expect(
			readdirSync(client)
				.filter((name) => name.includes("agents"))
				.toSorted(),
		).toStrictEqual([".agents.txt.br", "agents.txt"]);

		rmSync(directory, { recursive: true, force: true });
	});

	it("writes no copy through a linked directory, so each copy stays in the client build", async () => {
		const client = join(root, "linked-build");
		const outside = join(root, "linked-public");
		const text = "<svg></svg>\n".repeat(200);
		mkdirSync(join(outside, "post"), { recursive: true });
		writeFileSync(join(outside, "post/diagram.svg"), text);
		mkdirSync(client, { recursive: true });
		writeFileSync(join(client, "page.svg"), text);
		symlinkSync(outside, join(client, "blog-assets"), "dir");
		const [, copies] = appServer({ framework: reactRouterAdapter(), host: node() });
		const hook = copies?.buildApp;
		const builder = {
			config: {
				root,
				build: { outDir: "build/client" },
				environments: { client: { build: { outDir: "linked-build" } } },
			},
		};

		await (typeof hook === "object" ? hook.handler : hook)?.call(
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config`.
			{} as never,
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the hook reads only `config.root` and the output directories.
			builder as unknown as ViteBuilder,
		);

		expect(readdirSync(join(outside, "post"))).toStrictEqual(["diagram.svg"]);
		expect(existsSync(join(client, ".page.svg.br"))).toBe(true);
	});
});

describe("appServer in a server build", () => {
	/** The plugin of `appServer` that makes the server build run with no install. */
	const standalonePlugin = () =>
		appServer({ framework: reactRouterAdapter(), host: node() }).find(
			(plugin) => plugin.name === "@ngrok/app-server:standalone",
		);

	/** Writes files under `directory`. */
	function writeFiles(directory: string, files: Record<string, string>): void {
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(directory, path)), { recursive: true });
			writeFileSync(join(directory, path), content);
		}
	}

	/** Each file under `directory`, relative to it, in code unit order. */
	function filesUnder(directory: string): string[] {
		return readdirSync(directory, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => relative(directory, join(entry.parentPath, entry.name)).split(sep).join("/"))
			.toSorted();
	}

	/**
	 * Builds `entry.js` of a project with `files` and the Vite `config`, copies
	 * the build alone to a new directory, and gives the `values` export of the
	 * copy, and the path of the copied server build.
	 */
	async function buildAlone(
		files: Record<string, string>,
		config: InlineConfig,
	): Promise<{ values: unknown; server: string }> {
		const project = realpathSync(mkdtempSync(join(tmpdir(), "app-server-vite-standalone-")));
		const deployed = realpathSync(mkdtempSync(join(tmpdir(), "app-server-vite-deployed-")));
		onTestFinished(() => {
			rmSync(project, { recursive: true, force: true });
			rmSync(deployed, { recursive: true, force: true });
		});
		writeFiles(project, { "package.json": JSON.stringify({ type: "module" }), ...files });
		await viteBuild({
			root: project,
			configFile: false,
			logLevel: "silent",
			plugins: [standalonePlugin()],
			...config,
			build: { ssr: "entry.js", outDir: "build/server", ...config.build },
		});
		// Why a copy: no `node_modules` is above the temporary directory, so the build must hold each package.
		cpSync(join(project, "build"), join(deployed, "build"), { recursive: true });
		const url = pathToFileURL(join(deployed, "build/server/entry.js")).href;
		const output = execFileSync(
			process.execPath,
			["--input-type=module", "-e", `console.log(JSON.stringify((await import("${url}")).values))`],
			{ encoding: "utf8" },
		);
		return { values: JSON.parse(output), server: join(deployed, "build/server") };
	}

	/** A package in `node_modules` with `main` at `index.js`. */
	const commonJsPackage = (
		name: string,
		source: string,
		manifest: Record<string, unknown> = {},
	): Record<string, string> => ({
		[`node_modules/${name}/package.json`]: JSON.stringify({ name, main: "index.js", ...manifest }),
		[`node_modules/${name}/index.js`]: source,
	});

	it("bundles each dependency, and copies each native or external package next to the build", async () => {
		const { values, server } = await buildAlone(
			{
				"entry.js": [
					'import { pure } from "pure";',
					'import { native } from "native";',
					'import { kept } from "kept";',
					"export const values = [pure, native, kept];",
				].join("\n"),
				...commonJsPackage("pure", 'exports.pure = "pure";'),
				// Why `__dirname`: a native package loads its addon from a path next to its own code.
				...commonJsPackage(
					"native",
					[
						'const { readFileSync } = require("node:fs");',
						'exports.native = readFileSync(__dirname + "/build/Release/native.node", "utf8");',
					].join("\n"),
				),
				"node_modules/native/build/Release/native.node": "native",
				...commonJsPackage(
					"kept",
					[
						'const { readFileSync } = require("node:fs");',
						'exports.kept = readFileSync(__dirname + "/word.txt", "utf8") + require("helper");',
					].join("\n"),
					{ dependencies: { helper: "1.0.0" } },
				),
				"node_modules/kept/word.txt": "kept with ",
				...commonJsPackage("helper", 'module.exports = "helper";'),
			},
			{ ssr: { external: ["kept"] } },
		);

		expect(values).toStrictEqual(["pure", "native", "kept with helper"]);
		expect(readFileSync(join(server, "entry.js"), "utf8")).toContain('"pure"');
		expect(existsSync(join(server, "node_modules/pure"))).toBe(false);
	});

	it.each([
		{ ssr: { external: ["widget"] } },
		{ ssr: { external: ["widget/server"] } },
		{ build: { rolldownOptions: { external: ["widget/server"] } } },
		{ build: { rolldownOptions: { external: [/^widget/u] } } },
		{ build: { rolldownOptions: { external: (id: string) => id.startsWith("widget") } } },
	])(
		"gives the bundle and an external package one copy of each shared package: %j",
		async (config) => {
			const { values } = await buildAlone(
				{
					// Why `widget` here: the build tests a `RegExp` or a function external on the app's dependencies.
					"package.json": JSON.stringify({ type: "module", dependencies: { widget: "1.0.0" } }),
					"entry.js": [
						'import { token } from "shared";',
						'import { registry } from "widget";',
						'import { sameToken, sameRegistry } from "widget/server";',
						"export const values = [sameToken(token), sameRegistry(registry)];",
					].join("\n"),
					...commonJsPackage("shared", "exports.token = {};"),
					// Why a peer two levels down: `widget` gets `shared` through the peer of its peer.
					...commonJsPackage("middle", 'exports.token = require("shared").token;', {
						peerDependencies: { shared: "1.0.0" },
					}),
					...commonJsPackage("widget", "exports.registry = {};", {
						exports: { ".": "./index.js", "./server": "./server.js" },
						peerDependencies: { middle: "1.0.0" },
					}),
					"node_modules/widget/server.js": [
						'exports.sameToken = (token) => token === require("middle").token;',
						'exports.sameRegistry = (registry) => registry === require("./index.js").registry;',
					].join("\n"),
				},
				config,
			);

			expect(values).toStrictEqual([true, true]);
		},
	);

	it.each([{ parallel: false }, { parallel: true }])(
		"copies the external packages of each server environment into one node_modules that each build resolves: %j",
		async ({ parallel }) => {
			const project = realpathSync(mkdtempSync(join(tmpdir(), "app-server-vite-environments-")));
			const deployed = realpathSync(mkdtempSync(join(tmpdir(), "app-server-vite-deployed-")));
			onTestFinished(() => {
				rmSync(project, { recursive: true, force: true });
				rmSync(deployed, { recursive: true, force: true });
			});
			writeFiles(project, {
				"package.json": JSON.stringify({ type: "module" }),
				// Why a computed path: the `ssr` build loads the `rsc` build at run time, as plugin-rsc does.
				"entry.js": [
					'import { ssrOnly } from "ssr-only";',
					'const rsc = ["..", "rsc", "rsc.js"].join("/");',
					"export const values = [ssrOnly, (await import(rsc)).value];",
				].join("\n"),
				"rsc.js": 'import { rscOnly } from "rsc-only";\nexport const value = rscOnly;',
				...commonJsPackage("ssr-only", 'exports.ssrOnly = "ssr";'),
				...commonJsPackage("rsc-only", 'exports.rscOnly = "rsc";'),
			});
			const builder = await createBuilder({
				root: project,
				configFile: false,
				logLevel: "silent",
				plugins: [standalonePlugin()],
				// Why both: a framework can build its server environments one after the other, or at once.
				builder: {
					buildApp: async (app) => {
						const { environments } = app;
						const servers = [environments.ssr, environments.rsc].filter((each) => each != null);
						if (parallel) {
							await Promise.all(servers.map(async (each) => app.build(each)));
						} else {
							for (const each of servers) {
								await app.build(each);
							}
						}
					},
				},
				environments: {
					client: { build: { outDir: "dist/client", rolldownOptions: { input: "entry.js" } } },
					ssr: {
						resolve: { external: ["ssr-only"] },
						build: { outDir: "dist/ssr", rolldownOptions: { input: "entry.js" } },
					},
					rsc: {
						resolve: { external: ["rsc-only"] },
						build: { outDir: "dist/rsc", rolldownOptions: { input: "rsc.js" } },
					},
				},
			});
			await builder.buildApp();
			// Why a copy: no `node_modules` is above the temporary directory, so the build must hold each package.
			cpSync(join(project, "dist"), join(deployed, "dist"), { recursive: true });
			const url = pathToFileURL(join(deployed, "dist/ssr/entry.js")).href;
			const output = execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"-e",
					`console.log(JSON.stringify((await import("${url}")).values))`,
				],
				{ encoding: "utf8" },
			);

			expect(JSON.parse(output)).toStrictEqual(["ssr", "rsc"]);
			expect(readdirSync(join(deployed, "dist/node_modules")).toSorted()).toStrictEqual([
				"rsc-only",
				"ssr-only",
			]);
			expect(existsSync(join(deployed, "dist/ssr/node_modules"))).toBe(false);
		},
	);

	it("stops a build whose server builds share no directory below the Vite root, and removes no node_modules outside it", async () => {
		const parent = realpathSync(mkdtempSync(join(tmpdir(), "app-server-vite-outside-")));
		onTestFinished(() => {
			rmSync(parent, { recursive: true, force: true });
		});
		const project = join(parent, "app");
		writeFiles(project, {
			"package.json": JSON.stringify({ type: "module" }),
			"entry.js": "export {};",
		});
		writeFiles(parent, { "node_modules/kept/index.js": "" });
		const builder = await createBuilder({
			root: project,
			configFile: false,
			logLevel: "silent",
			plugins: [standalonePlugin()],
			builder: {
				buildApp: async (app) => {
					const { environments } = app;
					if (environments.ssr != null) {
						await app.build(environments.ssr);
					}
				},
			},
			environments: {
				ssr: {
					build: { outDir: "../ssr", emptyOutDir: true, rolldownOptions: { input: "entry.js" } },
				},
				rsc: { build: { outDir: "../rsc", rolldownOptions: { input: "entry.js" } } },
			},
		});

		await expect(builder.buildApp()).rejects.toThrow("in one directory below the Vite root");
		expect(existsSync(join(parent, "node_modules/kept/index.js"))).toBe(true);
	});

	it("builds when a function external throws for a package with no importer", async () => {
		const external = (id: string, importer: string | undefined) => {
			if (importer == null) {
				throw new Error("This external reads the importer.");
			}
			return id === "outside";
		};
		const { values } = await buildAlone(
			{
				"package.json": JSON.stringify({ type: "module", dependencies: { wrapper: "1.0.0" } }),
				"entry.js": 'import { word } from "wrapper";\nexport const values = [word];',
				"node_modules/wrapper/package.json": JSON.stringify({ name: "wrapper", type: "module" }),
				"node_modules/wrapper/index.js": 'export { word } from "outside";',
				...commonJsPackage("wrapper/node_modules/outside", 'exports.word = "outside";'),
			},
			{ build: { rolldownOptions: { external } } },
		);

		expect(values).toStrictEqual(["outside"]);
	});

	it("bundles a JSON file or an asset of a native package", async () => {
		const { values } = await buildAlone(
			{
				"entry.js": [
					'import manifest from "native/package.json";',
					'import notes from "native/notes.txt?raw";',
					'import license from "native/LICENSE?raw";',
					"export const values = [manifest.name, notes, license];",
				].join("\n"),
				...commonJsPackage("native", ""),
				"node_modules/native/addon.node": "",
				"node_modules/native/notes.txt": "notes",
				"node_modules/native/LICENSE": "License text",
			},
			{},
		);

		expect(values).toStrictEqual(["native", "notes", "License text"]);
	});

	it("copies a package that the bundler's own `external` option keeps external", async () => {
		const { values } = await buildAlone(
			{
				"entry.js": 'import { word } from "wrapper";\nexport const values = [word];',
				"node_modules/wrapper/package.json": JSON.stringify({ name: "wrapper", type: "module" }),
				"node_modules/wrapper/index.js": 'export { word } from "outside";',
				// Why only in `wrapper`: with pnpm, a dependency of a dependency is not at the top.
				...commonJsPackage("wrapper/node_modules/outside", 'exports.word = "outside";'),
			},
			{ build: { rolldownOptions: { external: ["outside"] } } },
		);

		expect(values).toStrictEqual(["outside"]);
	});

	it.each([{ ssr: { external: ["fonts"] } }, {}])(
		"copies a package that the app reads at run time with no import: %j",
		async (config) => {
			const { values } = await buildAlone(
				{
					"entry.js": [
						'import { readFileSync } from "node:fs";',
						'import { createRequire } from "node:module";',
						"const require = createRequire(import.meta.url);",
						'export const values = [readFileSync(require.resolve("fonts/mono.woff"), "utf8")];',
					].join("\n"),
					"node_modules/fonts/package.json": JSON.stringify({ name: "fonts" }),
					"node_modules/fonts/mono.woff": "font",
				},
				config,
			);

			expect(values).toStrictEqual(["font"]);
		},
	);

	it("keeps a package external that reads a file next to its own module", async () => {
		const { values, server } = await buildAlone(
			{
				"entry.js": 'import { word } from "og";\nexport const values = [word];',
				"node_modules/og/package.json": JSON.stringify({
					name: "og",
					type: "module",
					main: "index.js",
				}),
				"node_modules/og/index.js": [
					'import { readFileSync } from "node:fs";',
					'export const word = readFileSync(new URL("./word.txt", import.meta.url), "utf8");',
				].join("\n"),
				"node_modules/og/word.txt": "own file",
			},
			{},
		);

		expect(values).toStrictEqual(["own file"]);
		expect(existsSync(join(server, "node_modules/og/word.txt"))).toBe(true);
	});

	/** A package like `@vercel/og`: it reads its own file, loads an optional package in a `try`, and lists a dependency that it bundled. */
	const ogPackage = {
		"entry.js": 'import { word } from "og";\nexport const values = [await word()];',
		"node_modules/og/package.json": JSON.stringify({
			name: "og",
			type: "module",
			exports: { ".": { node: "./dist/node.js", default: "./dist/edge.js" } },
			dependencies: { bundled: "1.0.0" },
			optionalDependencies: { speedy: "1.0.0" },
		}),
		"node_modules/og/dist/node.js": [
			'import { readFileSync } from "node:fs";',
			"export const word = async () => {",
			'\tconst own = readFileSync(new URL("./word.txt", import.meta.url), "utf8");',
			"\ttry {",
			'\t\treturn own + (await import("speedy")).suffix;',
			"\t} catch {",
			"\t\treturn own;",
			"\t}",
			"};",
		].join("\n"),
		"node_modules/og/dist/node.js.map": "{}",
		"node_modules/og/dist/edge.js": "export const word = async () => 'edge';",
		"node_modules/og/dist/word.txt": "own file",
		...commonJsPackage("bundled", 'module.exports = "bundled";'),
		...commonJsPackage("speedy", 'exports.suffix = " fast";'),
		"node_modules/speedy/README.md": "docs",
	};

	it("copies only the files of an external package and its dependencies that the server build loads", async () => {
		const { values, server } = await buildAlone(ogPackage, {});

		expect(values).toStrictEqual(["own file fast"]);
		expect(filesUnder(join(server, "node_modules"))).toStrictEqual([
			"og/dist/node.js",
			"og/dist/word.txt",
			"og/package.json",
			"speedy/index.js",
			"speedy/package.json",
		]);
	});

	it("copies the entry that Bun and Deno take of an external package, besides the Node entry", async () => {
		const { values, server } = await buildAlone(
			{
				...ogPackage,
				"node_modules/og/package.json": JSON.stringify({
					name: "og",
					type: "module",
					exports: {
						".": {
							bun: "./dist/bun.js",
							deno: "./dist/deno.js",
							node: "./dist/node.js",
							default: "./dist/edge.js",
						},
					},
					dependencies: { bundled: "1.0.0" },
					optionalDependencies: { speedy: "1.0.0" },
				}),
				"node_modules/og/dist/bun.js": "export const word = async () => 'bun';",
				"node_modules/og/dist/deno.js": "export const word = async () => 'deno';",
			},
			{},
		);

		expect(values).toStrictEqual(["own file fast"]);
		expect(filesUnder(join(server, "node_modules/og"))).toStrictEqual([
			"dist/bun.js",
			"dist/deno.js",
			"dist/node.js",
			"dist/word.txt",
			"package.json",
		]);
	});

	it("copies each file of an external package that loads a file through `import.meta.dirname`, and its dependencies", async () => {
		const { values, server } = await buildAlone(
			{
				...ogPackage,
				"node_modules/og/dist/node.js": [
					'import { readFileSync } from "node:fs";',
					'import { join } from "node:path";',
					"export const word = async () =>",
					'\treadFileSync(join(import.meta.dirname, "word.txt"), "utf8") +',
					'\t(await import(join(import.meta.dirname, "helper.js"))).suffix;',
				].join("\n"),
				"node_modules/og/dist/helper.js":
					'import bundled from "bundled";\nexport const suffix = " " + bundled;',
			},
			{},
		);

		expect(values).toStrictEqual(["own file bundled"]);
		expect(filesUnder(join(server, "node_modules"))).toStrictEqual([
			"bundled/index.js",
			"bundled/package.json",
			"og/dist/edge.js",
			"og/dist/helper.js",
			"og/dist/node.js",
			"og/dist/node.js.map",
			"og/dist/word.txt",
			"og/package.json",
			"speedy/README.md",
			"speedy/index.js",
			"speedy/package.json",
		]);
	});

	it("copies each file of a dependency whose CommonJS code loads a path through `__dirname`", async () => {
		const { values, server } = await buildAlone(
			{
				...ogPackage,
				"node_modules/og/package.json": JSON.stringify({
					name: "og",
					type: "module",
					exports: { ".": { node: "./dist/node.js", default: "./dist/edge.js" } },
					dependencies: { logger: "1.0.0" },
				}),
				"node_modules/og/dist/node.js": [
					'import { readFileSync } from "node:fs";',
					'import logger from "logger";',
					"export const word = async () =>",
					'\treadFileSync(new URL("./word.txt", import.meta.url), "utf8") + " " + logger.word;',
				].join("\n"),
				// Why `__dirname`: a package such as pino starts `new Worker(join(__dirname, "worker.js"))`, a path that a trace cannot follow.
				...commonJsPackage(
					"logger",
					[
						'const { readFileSync } = require("node:fs");',
						'const { join } = require("node:path");',
						'exports.word = readFileSync(join(__dirname, "lib", "worker.txt"), "utf8");',
					].join("\n"),
				),
				"node_modules/logger/lib/worker.txt": "worker",
			},
			{},
		);

		expect(values).toStrictEqual(["own file worker"]);
		expect(filesUnder(join(server, "node_modules/logger"))).toStrictEqual([
			"index.js",
			"lib/worker.txt",
			"package.json",
		]);
	});

	it("copies each module that CommonJS code loads through a directory `main`, `module.require()`, or an extensionless file", async () => {
		const { values, server } = await buildAlone(
			{
				...ogPackage,
				"node_modules/og/package.json": JSON.stringify({
					name: "og",
					type: "module",
					exports: { ".": { node: "./dist/node.js", default: "./dist/edge.js" } },
					dependencies: { legacy: "1.0.0" },
				}),
				"node_modules/og/dist/node.js": [
					'import { readFileSync } from "node:fs";',
					'import legacy from "legacy";',
					"export const word = async () =>",
					'\treadFileSync(new URL("./word.txt", import.meta.url), "utf8") + " " + legacy;',
				].join("\n"),
				...commonJsPackage("legacy", "", { main: "lib" }),
				// Why: Node takes `lib/index.js`, and does not follow the `main` of `lib/package.json`.
				"node_modules/legacy/lib/package.json": JSON.stringify({ main: "../other.js" }),
				"node_modules/legacy/other.js": 'module.exports = "other";',
				"node_modules/legacy/lib/index.js":
					'module.exports = module.require("./helper") + require("../bin/tool");',
				"node_modules/legacy/lib/helper.js": 'module.exports = "legacy ";',
				"node_modules/legacy/bin/tool": 'module.exports = require("./tool-helper.js");',
				"node_modules/legacy/bin/tool-helper.js": 'module.exports = "tool";',
			},
			{},
		);

		expect(values).toStrictEqual(["own file legacy tool"]);
		expect(filesUnder(join(server, "node_modules/legacy"))).toStrictEqual([
			"bin/tool",
			"bin/tool-helper.js",
			"lib/helper.js",
			"lib/index.js",
			"lib/package.json",
			"package.json",
		]);
	});

	it.each([
		{
			name: '`new URL()` with `import.meta["url"]`',
			code: 'readFileSync(new URL("./extra.txt", import.meta["url"]), "utf8")',
			files: ["dist/extra.js", "dist/extra.txt", "dist/node.js", "dist/word.txt", "package.json"],
		},
		{
			name: "a `createRequire()` that it calls at once",
			code: 'createRequire(import.meta.url)("./extra.cjs")',
			files: ["dist/extra.cjs", "dist/extra.js", "dist/node.js", "dist/word.txt", "package.json"],
		},
		{
			name: "a `createRequire()` that it passes on",
			code: '((load) => load("./extra.cjs"))(createRequire(import.meta.url))',
			files: [
				"dist/edge.js",
				"dist/extra.cjs",
				"dist/extra.js",
				"dist/extra.txt",
				"dist/node.js",
				"dist/node.js.map",
				"dist/word.txt",
				"package.json",
			],
		},
	])("copies the files that a loaded module reads through $name", async ({ code, files }) => {
		const { values, server } = await buildAlone(
			{
				...ogPackage,
				"node_modules/og/package.json": JSON.stringify({
					name: "og",
					type: "module",
					exports: { ".": { node: "./dist/node.js", default: "./dist/edge.js" } },
				}),
				"node_modules/og/dist/node.js": [
					'import { readFileSync } from "node:fs";',
					'import { extra } from "./extra.js";',
					"export const word = async () =>",
					'\treadFileSync(new URL("./word.txt", import.meta.url), "utf8") + extra();',
				].join("\n"),
				"node_modules/og/dist/extra.js": [
					'import { readFileSync } from "node:fs";',
					'import { createRequire } from "node:module";',
					`export const extra = () => ${code};`,
				].join("\n"),
				"node_modules/og/dist/extra.txt": "!",
				"node_modules/og/dist/extra.cjs": 'module.exports = "!";',
			},
			{},
		);

		expect(values).toStrictEqual(["own file!"]);
		expect(filesUnder(join(server, "node_modules/og"))).toStrictEqual(files);
	});

	/** A copy of `og` whose Node entry adds what `dist/extra.js` gives, and that exports each file of `dist`. */
	const ogWithExtra = (files: Record<string, string>, manifest: Record<string, unknown> = {}) => ({
		...ogPackage,
		"node_modules/og/package.json": JSON.stringify({
			name: "og",
			type: "module",
			exports: {
				".": { node: "./dist/node.js", default: "./dist/edge.js" },
				"./dist/*": "./dist/*",
			},
			...manifest,
		}),
		"node_modules/og/dist/node.js": [
			'import { readFileSync } from "node:fs";',
			'import { extra } from "./extra.js";',
			"export const word = async () =>",
			'\treadFileSync(new URL("./word.txt", import.meta.url), "utf8") + (await extra());',
		].join("\n"),
		...Object.fromEntries(
			Object.entries(files).map(([path, text]) => [`node_modules/og/${path}`, text]),
		),
	});

	/** The `dist/extra.js` of a case whose CommonJS code is in `dist/extra.cjs`. */
	const fromCommonJs = {
		"dist/extra.js": 'import value from "./extra.cjs";\nexport const extra = () => value;',
	};

	it.each([
		{
			name: "a name that holds `import.meta.url`",
			files: {
				"dist/extra.js": [
					'import { readFileSync } from "node:fs";',
					"const here = import.meta.url;",
					'export const extra = () => readFileSync(new URL("./extra.txt", here), "utf8");',
				].join("\n"),
				"dist/extra.txt": "!",
			},
			keep: ["dist/extra.txt"],
		},
		{
			name: "another name for `require` in CommonJS",
			files: {
				...fromCommonJs,
				"dist/extra.cjs": 'const load = require;\nmodule.exports = load("./helper.cjs");',
				"dist/helper.cjs": 'module.exports = "!";',
			},
			keep: ["dist/helper.cjs"],
		},
		{
			name: "a directory beside a file that only Bun loads",
			files: {
				...fromCommonJs,
				"dist/extra.cjs": 'module.exports = require("./impl");',
				"dist/impl.ts": 'export default "bun";',
				"dist/impl/index.js": 'module.exports = "!";',
				"dist/impl/package.json": "{}",
			},
			keep: ["dist/impl.ts", "dist/impl/index.js"],
		},
		{
			name: "a directory path with a trailing slash",
			files: {
				...fromCommonJs,
				"dist/extra.cjs": 'module.exports = require("./plugin/");',
				"dist/plugin.js": 'module.exports = "?";',
				"dist/plugin/index.js": 'module.exports = "!";',
				"dist/plugin/package.json": "{}",
			},
			keep: ["dist/plugin/index.js"],
		},
		{
			name: "a nested `package.json` with a byte order mark",
			files: {
				...fromCommonJs,
				"dist/extra.cjs": 'module.exports = require("./lib/helper.js");',
				"dist/lib/package.json": '\uFEFF{"type":"commonjs"}',
				"dist/lib/helper.js": 'module.exports = "!";',
			},
			keep: ["dist/lib/helper.js"],
		},
		{
			name: "a CommonJS file with an extension that Node does not know",
			files: {
				"dist/extra.js": [
					'import { createRequire } from "node:module";',
					"const require = createRequire(import.meta.url);",
					'export const extra = () => require("./worker.custom");',
				].join("\n"),
				"dist/worker.custom":
					'module.exports = require("node:fs").readFileSync(__dirname + "/data.txt", "utf8");',
				"dist/data.txt": "!",
			},
			keep: ["dist/data.txt"],
		},
		{
			name: "a `createRequire()` with another base",
			files: {
				"dist/extra.js": [
					'import { createRequire } from "node:module";',
					'const require = createRequire(new URL("./plugins/index.js", import.meta.url));',
					'export const extra = () => require("./impl.cjs");',
				].join("\n"),
				"dist/impl.cjs": 'module.exports = "?";',
				"dist/plugins/impl.cjs": 'module.exports = "!";',
				"dist/plugins/index.js": "",
			},
			keep: ["dist/plugins/impl.cjs"],
		},
		{
			name: "`register()` with a `parentURL`",
			files: {
				"dist/extra.js": [
					'import { register } from "node:module";',
					'register("./hook.mjs", { parentURL: import.meta.url });',
					'export const extra = () => "!";',
				].join("\n"),
				"dist/hook.mjs":
					"export const resolve = (specifier, context, next) => next(specifier, context);",
			},
			keep: ["dist/hook.mjs"],
		},
		{
			name: "a worker in an extensionless file",
			files: {
				"dist/extra.js": [
					'import { Worker } from "node:worker_threads";',
					"export const extra = () =>",
					'\tnew Promise((resolve) => new Worker(new URL("./runner", import.meta.url), { execArgv: [] }).once("message", resolve));',
				].join("\n"),
				"dist/runner": [
					'import { parentPort } from "node:worker_threads";',
					'import { value } from "./runner-helper.mjs";',
					"parentPort.postMessage(value);",
				].join("\n"),
				"dist/runner-helper.mjs": 'export const value = "!";',
			},
			keep: ["dist/runner", "dist/runner-helper.mjs"],
		},
		{
			name: "a file URL with a host",
			files: {
				"dist/extra.js":
					'export const extra = () => (new URL("file://share/a.txt", import.meta.url).host === "share" ? "!" : "?");',
				"dist/unused.txt": "",
			},
			keep: ["dist/unused.txt"],
		},
		{
			name: "an `imports` list with a URL first",
			files: {
				"dist/extra.js": 'import { value } from "#helper";\nexport const extra = () => value;',
				"dist/helper.js": 'export const value = "!";',
			},
			manifest: {
				imports: { "#helper": ["https://example.invalid/helper.js", "./dist/helper.js"] },
			},
			keep: ["dist/helper.js"],
		},
		{
			name: "an export whose exact target has a `*`",
			files: {
				"dist/extra.js": 'import { value } from "og/literal";\nexport const extra = () => value;',
				"dist/file*.mjs": 'export const value = "!";',
				"dist/file.mjs": 'export const value = "?";',
			},
			manifest: {
				exports: {
					".": { node: "./dist/node.js", default: "./dist/edge.js" },
					"./literal": "./dist/file*.mjs",
				},
			},
			keep: ["dist/file*.mjs"],
		},
		{
			name: "the export conditions that Bun and Deno enable",
			files: {
				"dist/extra.js": 'import { value } from "og/cond";\nexport const extra = () => value;',
				"dist/bun.js": 'export const value = "bun";',
				"dist/deno.js": 'export const value = "deno";',
				"dist/fallback.js": 'export const value = "!";',
			},
			manifest: {
				exports: {
					".": { node: "./dist/node.js", default: "./dist/edge.js" },
					"./cond": {
						bun: { "node-addons": "./dist/bun.js", default: "./dist/fallback.js" },
						deno: { "module-sync": "./dist/deno.js", default: "./dist/fallback.js" },
						default: "./dist/fallback.js",
					},
				},
			},
			keep: ["dist/bun.js", "dist/deno.js"],
		},
		{
			name: "a TypeScript `import … = require()` of the Bun entry",
			files: {
				"dist/extra.js": 'export const extra = () => "!";',
				"dist/bun.ts": 'import word = require("./bun-helper.cjs");\nexport { word };',
				"dist/bun-helper.cjs": 'module.exports = async () => "bun";',
			},
			manifest: { exports: { ".": { bun: "./dist/bun.ts", node: "./dist/node.js" } } },
			keep: ["dist/bun-helper.cjs"],
		},
		{
			name: "JSX in the Bun entry, which imports a runtime that it does not name",
			files: {
				"dist/extra.js": 'export const extra = () => "!";',
				"dist/bun.tsx":
					"/** @jsxImportSource jsx-runtime */\nexport const word = async () => <span />;",
				"dist/unused.txt": "",
			},
			manifest: { exports: { ".": { bun: "./dist/bun.tsx", node: "./dist/node.js" } } },
			keep: ["dist/unused.txt"],
		},
		{
			name: "a URL whose base is another URL of the module",
			files: {
				"dist/extra.js": [
					'import { readFileSync } from "node:fs";',
					'const page = new URL("./views/main.html", import.meta.url);',
					'export const extra = () => readFileSync(new URL("partial.html", page), "utf8");',
				].join("\n"),
				"dist/views/main.html": "?",
				"dist/views/partial.html": "!",
			},
			keep: ["dist/views/partial.html"],
		},
		{
			name: "a `createRequire()` in a function that passes it on",
			files: {
				"dist/extra.js": [
					'import { createRequire } from "node:module";',
					"export function extra() {",
					"\tconst made = createRequire(import.meta.url);",
					"\tconst load = made;",
					'\treturn load("./value.cjs");',
					"}",
				].join("\n"),
				"dist/value.cjs": 'module.exports = "!";',
			},
			keep: ["dist/value.cjs"],
		},
		{
			name: "a `require` function that another module of the package makes",
			files: {
				"dist/extra.js": [
					'import { r as __require } from "./lib/shim.js";',
					'export const extra = () => __require("./value.cjs");',
				].join("\n"),
				"dist/lib/shim.js": [
					'import { createRequire } from "node:module";',
					"var __require = createRequire(import.meta.url);",
					"export { __require as r };",
				].join("\n"),
				"dist/lib/value.cjs": 'module.exports = "!";',
				"dist/value.cjs": 'module.exports = "?";',
			},
			keep: ["dist/lib/value.cjs"],
		},
		{
			name: "a bound `module.require`",
			files: {
				...fromCommonJs,
				"dist/extra.cjs":
					'const load = module.require.bind(module);\nmodule.exports = load("./helper.cjs");',
				"dist/helper.cjs": 'module.exports = "!";',
			},
			keep: ["dist/helper.cjs"],
		},
		{
			name: "another name for `require.resolve`",
			files: {
				...fromCommonJs,
				"dist/extra.cjs": [
					"const locate = require.resolve;",
					'module.exports = require("node:fs").readFileSync(locate("./extra.txt"), "utf8");',
				].join("\n"),
				"dist/extra.txt": "!",
			},
			keep: ["dist/extra.txt"],
		},
		{
			name: "a path from the working directory",
			files: {
				"dist/extra.js": [
					'import { existsSync } from "node:fs";',
					'import { join } from "node:path";',
					'const read = () => existsSync(join(process.cwd(), "node_modules/og/dist/cwd.txt"));',
					'export const extra = () => (read(), "!");',
				].join("\n"),
				"dist/cwd.txt": "",
			},
			keep: ["dist/cwd.txt"],
		},
		{
			name: "an `npm:` specifier of Deno",
			files: {
				"dist/extra.js": [
					'export const extra = () => "!";',
					'export const lazy = () => import("npm:og@1/dist/lazy.js");',
				].join("\n"),
				"dist/lazy.js": "export const value = 1;",
			},
			keep: ["dist/lazy.js"],
		},
		{
			name: "a CommonJS TypeScript entry of Bun with a type import",
			files: {
				"dist/extra.js": 'export const extra = () => "!";',
				"dist/bun.cts": [
					'import type { Word } from "./types";',
					'module.exports = require("node:fs").readFileSync(__dirname + "/unused.txt", "utf8");',
				].join("\n"),
				"dist/unused.txt": "",
			},
			manifest: { exports: { ".": { bun: "./dist/bun.cts", node: "./dist/node.js" } } },
			keep: ["dist/unused.txt"],
		},
		{
			name: "a `main` that only Bun loads, beside an index",
			files: {
				...fromCommonJs,
				"dist/extra.cjs": 'module.exports = require("./lib");',
				"dist/lib/package.json": JSON.stringify({ main: "./entry" }),
				"dist/lib/entry.jsx": 'module.exports = "bun";',
				"dist/lib/index.js": 'module.exports = "!";',
			},
			keep: ["dist/lib/index.js"],
		},
		{
			name: "an export list with an invalid target first",
			files: {
				"dist/extra.js": 'import { value } from "og/pick";\nexport const extra = () => value;',
				"dist/old.js": 'export const value = "?";',
				"dist/live.js": 'export const value = "!";',
			},
			manifest: {
				exports: {
					".": { node: "./dist/node.js", default: "./dist/edge.js" },
					"./pick": ["./dist/./old.js", "./dist/live.js"],
				},
			},
			keep: ["dist/live.js"],
		},
		{
			name: "an export target with an escape",
			files: {
				"dist/extra.js": 'import { value } from "og/space";\nexport const extra = () => value;',
				"dist/part one.js": 'export const value = "!";',
				"dist/part%20one.js": 'export const value = "?";',
			},
			manifest: {
				exports: {
					".": { node: "./dist/node.js", default: "./dist/edge.js" },
					"./space": "./dist/part%20one.js",
				},
			},
			keep: ["dist/part one.js", "dist/part%20one.js"],
		},
		{
			name: "a file beside a directory with an invalid `package.json`",
			files: {
				...fromCommonJs,
				"dist/extra.cjs": 'module.exports = require("./feature");',
				"dist/feature.json": '"!"',
				"dist/feature/package.json": "{ invalid",
			},
			keep: ["dist/feature.json"],
		},
		{
			name: "a renamed `join` of the working directory",
			files: {
				"dist/extra.js": [
					'import { existsSync } from "node:fs";',
					'import { join as t } from "node:path";',
					'const read = () => existsSync(t(process.cwd(), "/node_modules/og/dist/cwd.txt"));',
					'export const extra = () => (read(), "!");',
				].join("\n"),
				"dist/cwd.txt": "",
			},
			keep: ["dist/cwd.txt"],
		},
		{
			name: "a computed path from the working directory",
			files: {
				"dist/extra.js": [
					'import { join } from "node:path";',
					'const locale = process.env.APP_SERVER_TEST_LOCALE ?? "fr";',
					'export const where = () => join(process.cwd(), "node_modules/og/dist", locale + ".txt");',
					'export const extra = () => "!";',
				].join("\n"),
				"dist/fr.txt": "",
			},
			keep: ["dist/fr.txt"],
		},
		{
			name: "`register()` with a parent URL of another file",
			files: {
				"dist/extra.js": [
					'import { register } from "node:module";',
					'register("./hook.mjs", new URL("./lib/anchor.mjs", import.meta.url));',
					'export const extra = () => "!";',
				].join("\n"),
				"dist/lib/anchor.mjs": "",
				"dist/lib/hook.mjs":
					"export const resolve = (specifier, context, next) => next(specifier, context);",
			},
			keep: ["dist/lib/hook.mjs"],
		},
		{
			name: "one name for URLs of two directories",
			files: {
				"dist/extra.js": [
					'import { readFileSync } from "node:fs";',
					"function en() {",
					'\tconst here = new URL("./en/base.txt", import.meta.url);',
					'\treturn readFileSync(new URL("word.txt", here), "utf8");',
					"}",
					"function fr() {",
					'\tconst here = new URL("./fr/base.txt", import.meta.url);',
					'\treturn readFileSync(new URL("word.txt", here), "utf8");',
					"}",
					'export const extra = () => (en() === fr() ? "!" : "?");',
				].join("\n"),
				"dist/en/base.txt": "",
				"dist/en/word.txt": "",
				"dist/fr/base.txt": "",
				"dist/fr/word.txt": "",
			},
			keep: ["dist/en/word.txt", "dist/fr/word.txt"],
		},
		{
			name: "a `createRequire()` that a function returns and passes on",
			files: {
				"dist/extra.js": [
					'import { createRequire } from "node:module";',
					'const run = (load) => load("./value.cjs");',
					"function read() {",
					"\tconst r = createRequire(import.meta.url);",
					"\treturn run(r);",
					"}",
					"export const extra = () => read();",
				].join("\n"),
				"dist/value.cjs": 'module.exports = "!";',
			},
			keep: ["dist/value.cjs"],
		},
		{
			name: "a `require` function that a getter returns",
			files: {
				"dist/extra.js": [
					'import { createRequire } from "node:module";',
					"function getRequire() {",
					"\tconst r = createRequire(import.meta.url);",
					"\treturn r;",
					"}",
					"const load = getRequire();",
					'export const extra = () => load("./value.cjs");',
				].join("\n"),
				"dist/value.cjs": 'module.exports = "!";',
			},
			keep: ["dist/value.cjs"],
		},
		{
			name: "a path alias of the `tsconfig.json` of the Bun entry",
			files: {
				"dist/extra.js": 'export const extra = () => "!";',
				"dist/bun.ts": 'import { word } from "@/lib";\nexport { word };',
				"dist/src/lib.ts": 'export const word = async () => "bun";',
				"tsconfig.json": JSON.stringify({
					compilerOptions: { baseUrl: ".", paths: { "@/*": ["./dist/src/*"] } },
				}),
			},
			manifest: { exports: { ".": { bun: "./dist/bun.ts", node: "./dist/node.js" } } },
			keep: ["dist/src/lib.ts", "tsconfig.json"],
		},
		{
			name: "a TypeScript Bun entry with only a type import in a CommonJS directory",
			files: {
				"dist/extra.js": 'export const extra = () => "!";',
				"dist/cjs/package.json": JSON.stringify({ type: "commonjs" }),
				"dist/cjs/bun.ts": [
					'import type { Word } from "./types";',
					'module.exports = require("node:fs").readFileSync(__dirname + "/unused.txt", "utf8");',
				].join("\n"),
				"dist/cjs/unused.txt": "",
			},
			manifest: { exports: { ".": { bun: "./dist/cjs/bun.ts", node: "./dist/node.js" } } },
			keep: ["dist/cjs/unused.txt"],
		},
		{
			name: "an import with an empty path segment",
			files: {
				"dist/extra.js":
					'import { value } from "./lib//data.js";\nexport const extra = () => value;',
				"dist/lib/data.js": 'export const value = "!";',
			},
			keep: ["dist/lib/data.js"],
		},
		{
			name: "an export list whose first target has an empty segment",
			files: {
				"dist/extra.js": 'import { value } from "og/pick";\nexport const extra = () => value;',
				"dist/lib/live.js": 'export const value = "!";',
				"dist/other.js": 'export const value = "?";',
			},
			manifest: {
				exports: {
					".": { node: "./dist/node.js", default: "./dist/edge.js" },
					"./pick": ["./dist/lib//live.js", "./dist/other.js"],
				},
			},
			keep: ["dist/lib/live.js"],
		},
		{
			name: "an export list whose first target has an escaped dot segment",
			files: {
				"dist/extra.js": 'import { value } from "og/pick";\nexport const extra = () => value;',
				"dist/lib/wrong.js": 'export const value = "?";',
				"dist/live.js": 'export const value = "!";',
			},
			manifest: {
				exports: {
					".": { node: "./dist/node.js", default: "./dist/edge.js" },
					"./pick": ["./dist/lib/%2e/wrong.js", "./dist/live.js"],
				},
			},
			keep: ["dist/live.js"],
		},
		{
			name: "another name for `module` in CommonJS",
			files: {
				...fromCommonJs,
				"dist/extra.cjs": 'const m = module;\nmodule.exports = m.require("./helper.cjs");',
				"dist/helper.cjs": 'module.exports = "!";',
			},
			keep: ["dist/helper.cjs"],
		},
		{
			name: "a WebAssembly module that Deno can `require()` without its extension",
			files: {
				...fromCommonJs,
				"dist/extra.cjs": 'module.exports = require("./core").fallback ? "!" : "?";',
				"dist/core.json": '{"fallback":true}',
				"dist/core.wasm": "",
			},
			keep: ["dist/core.wasm"],
		},
		{
			name: "a caught import of an invalid URL",
			files: {
				"dist/extra.js":
					'export const extra = async () => { try { await import("//["); } catch {} return "!"; };',
				"dist/unused.txt": "",
			},
			keep: ["dist/unused.txt"],
		},
	])(
		"keeps the files that a loaded module reaches through $name",
		async ({ files, manifest, keep }) => {
			const { values, server } = await buildAlone(ogWithExtra(files, manifest), {});

			expect(values).toStrictEqual(["own file!"]);
			expect(filesUnder(join(server, "node_modules/og"))).toStrictEqual(
				expect.arrayContaining(keep),
			);
		},
	);

	it.each([
		{
			name: "the `require` getter of minified Rolldown output",
			code: [
				'import { createRequire as e } from "node:module";',
				"function t() { let n = e(import.meta.url); return (t = () => n), n; }",
				'export const extra = () => t()("./factory.cjs")();',
			].join("\n"),
		},
		{
			name: "an exported `require` function",
			code: [
				'import { createRequire } from "node:module";',
				"var __require = createRequire(import.meta.url);",
				"export { __require };",
				'export const extra = () => __require("./factory.cjs")();',
			].join("\n"),
		},
		{
			name: "`new.target`",
			code: 'class Failure extends Error { kind = new.target.name; }\nexport const extra = () => "!";',
		},
		{
			name: "an assigned `import.meta.url`",
			code: 'let base;\nbase = import.meta.url;\nexport const extra = () => (new URL("./extra.js", base), "!");',
		},
		{
			name: "a call of what a CommonJS module exports",
			code: 'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nconst options = {};\nexport const extra = () => require("./factory.cjs")(options);',
		},
	])("removes the files of a package whose loaded module uses $name", async ({ code }) => {
		const { values, server } = await buildAlone(
			ogWithExtra({
				"dist/extra.js": code,
				"dist/factory.cjs": 'module.exports = () => "!";',
				"dist/unused.txt": "",
			}),
			{},
		);

		expect(values).toStrictEqual(["own file!"]);
		expect(filesUnder(join(server, "node_modules/og"))).not.toContain("dist/unused.txt");
	});

	it("copies each file of each copied package when a module of the build loads a computed path", async () => {
		const { values, server } = await buildAlone(
			{
				...ogWithExtra({
					"dist/extra.js": 'export const extra = () => "!";',
					"dist/fr.js": 'export const value = "fr";',
				}),
				"entry.js": [
					'import { word } from "og";',
					'const locale = process.env.APP_SERVER_TEST_LOCALE ?? "fr";',
					'export const values = [await word(), (await import("og/dist/" + locale + ".js")).value];',
				].join("\n"),
			},
			{},
		);

		expect(values).toStrictEqual(["own file!", "fr"]);
		expect(existsSync(join(server, "node_modules/og/dist/fr.js"))).toBe(true);
	});

	it("removes the files of a package whose ES module reads `__dirname` only when it is defined", async () => {
		const { values, server } = await buildAlone(
			{
				...ogPackage,
				// Why: Emscripten output, such as in `@vercel/og`, has a CommonJS branch that never runs in an ES module.
				"node_modules/og/dist/node.js": [
					'import { readFileSync } from "node:fs";',
					'const base = typeof __dirname != "undefined" ? __dirname : "";',
					'export const word = async () => base + readFileSync(new URL("./word.txt", import.meta.url), "utf8");',
				].join("\n"),
			},
			{},
		);

		expect(values).toStrictEqual(["own file"]);
		expect(filesUnder(join(server, "node_modules/og"))).toStrictEqual([
			"dist/node.js",
			"dist/word.txt",
			"package.json",
		]);
	});

	it("copies each file of a package that a loaded module gives to `require.resolve()`", async () => {
		const { values, server } = await buildAlone(
			{
				...ogPackage,
				"node_modules/og/package.json": JSON.stringify({
					name: "og",
					type: "module",
					exports: { ".": { node: "./dist/node.js", default: "./dist/edge.js" } },
					dependencies: { data: "1.0.0" },
				}),
				"node_modules/og/dist/node.js": [
					'import { readFileSync } from "node:fs";',
					'import data from "./data.cjs";',
					"export const word = async () => {",
					'\tconst own = readFileSync(new URL("./word.txt", import.meta.url), "utf8");',
					'\treturn own + " " + data;',
					"};",
				].join("\n"),
				"node_modules/og/dist/data.cjs": [
					'const { readFileSync } = require("node:fs");',
					'module.exports = require("data") + readFileSync(require.resolve("data/word.txt"), "utf8");',
				].join("\n"),
				"node_modules/data/package.json": JSON.stringify({
					name: "data",
					exports: { ".": "./index.js", "./word.txt": "./word.txt" },
				}),
				"node_modules/data/index.js": 'module.exports = "data ";',
				"node_modules/data/word.txt": "file",
				"node_modules/data/README.md": "docs",
			},
			{},
		);

		expect(values).toStrictEqual(["own file data file"]);
		expect(filesUnder(join(server, "node_modules/data"))).toStrictEqual([
			"README.md",
			"index.js",
			"package.json",
			"word.txt",
		]);
	});

	it("copies each file of a package that gives an HTML template to `require.resolve()`", async () => {
		const { values, server } = await buildAlone(
			{
				...ogPackage,
				"node_modules/og/package.json": JSON.stringify({
					name: "og",
					type: "module",
					exports: { ".": { node: "./dist/node.js", default: "./dist/edge.js" } },
					dependencies: { views: "1.0.0" },
				}),
				"node_modules/og/dist/node.js": [
					'import { readFileSync } from "node:fs";',
					'import views from "views";',
					"export const word = async () => {",
					'\tconst own = readFileSync(new URL("./word.txt", import.meta.url), "utf8");',
					'\treturn own + " " + views.page;',
					"};",
				].join("\n"),
				// Why a name in the template: a template engine finds a partial at run time, so a trace cannot see it.
				...commonJsPackage(
					"views",
					[
						'const { readFileSync } = require("node:fs");',
						'const { dirname, join } = require("node:path");',
						'const read = (file) => readFileSync(file, "utf8");',
						"const render = (file) => read(join(dirname(file), read(file).trim().slice(1, -1)));",
						'exports.page = render(require.resolve("./template.html"));',
					].join("\n"),
				),
				"node_modules/views/template.html": "<partial.html>",
				"node_modules/views/partial.html": "partial",
			},
			{},
		);

		expect(values).toStrictEqual(["own file partial"]);
		expect(existsSync(join(server, "node_modules/views/partial.html"))).toBe(true);
	});

	it("copies the dependencies that the TypeScript Bun entry of a package imports, and each file that an extensionless import can name", async () => {
		const { values, server } = await buildAlone(
			{
				...ogPackage,
				"node_modules/og/package.json": JSON.stringify({
					name: "og",
					type: "module",
					exports: { ".": { bun: "./dist/bun.ts", node: "./dist/node.js" } },
					dependencies: { bundled: "1.0.0" },
					optionalDependencies: { speedy: "1.0.0" },
				}),
				"node_modules/og/dist/bun.ts": [
					'import bundled from "bundled";',
					'import { suffix } from "./helper";',
					"export const word: () => Promise<string> = async () => bundled + suffix;",
				].join("\n"),
				// Why both: Bun and `require()` try the extensions in another order.
				"node_modules/og/dist/helper.mjs": 'export const suffix = "";',
				"node_modules/og/dist/helper.json": "{}",
			},
			{},
		);

		expect(values).toStrictEqual(["own file fast"]);
		expect(filesUnder(join(server, "node_modules/bundled"))).toStrictEqual([
			"index.js",
			"package.json",
		]);
		expect(filesUnder(join(server, "node_modules/og/dist"))).toStrictEqual([
			"bun.ts",
			"helper.json",
			"helper.mjs",
			"node.js",
			"word.txt",
		]);
	});

	it("copies each file of a package in `externals.whole`, and no package in `externals.omit`", async () => {
		const { values, server } = await buildAlone(ogPackage, {
			plugins: [
				appServer({
					framework: reactRouterAdapter(),
					host: node(),
					externals: { whole: ["og"], omit: ["speedy"] },
				}).find((plugin) => plugin.name === "@ngrok/app-server:standalone"),
			],
		});

		expect(values).toStrictEqual(["own file"]);
		expect(filesUnder(join(server, "node_modules"))).toStrictEqual([
			"bundled/index.js",
			"bundled/package.json",
			"og/dist/edge.js",
			"og/dist/node.js",
			"og/dist/node.js.map",
			"og/dist/word.txt",
			"og/package.json",
		]);
	});

	it("copies each file of a native package and of the packages that it depends on", async () => {
		const { values, server } = await buildAlone(
			{
				"entry.js": 'import { native } from "native";\nexport const values = [native];',
				...commonJsPackage("native", 'exports.native = "native";', {
					optionalDependencies: { "native-lib": "1.0.0" },
				}),
				"node_modules/native/addon.node": "binary",
				// Why: the system's loader reads a library such as libvips, so a trace cannot see it.
				"node_modules/native-lib/package.json": JSON.stringify({ name: "native-lib" }),
				"node_modules/native-lib/lib/libnative.so": "library",
			},
			{},
		);

		expect(values).toStrictEqual(["native"]);
		expect(filesUnder(join(server, "node_modules"))).toStrictEqual([
			"native-lib/lib/libnative.so",
			"native-lib/package.json",
			"native/addon.node",
			"native/index.js",
			"native/package.json",
		]);
	});

	it("keeps the peers of a package that reads its own files external, so the bundle shares one copy", async () => {
		const { values } = await buildAlone(
			{
				"entry.js": [
					'import { token, word } from "og";',
					'import { direct } from "./direct.js";',
					"export const values = [token === direct, word];",
				].join("\n"),
				"direct.js": 'export { token as direct } from "token";',
				"node_modules/og/package.json": JSON.stringify({
					name: "og",
					type: "module",
					main: "index.js",
					peerDependencies: { token: "*" },
				}),
				"node_modules/og/index.js": [
					'import { readFileSync } from "node:fs";',
					'export { token } from "token";',
					'export const word = readFileSync(new URL("./word.txt", import.meta.url), "utf8");',
				].join("\n"),
				"node_modules/og/word.txt": "own file",
				...commonJsPackage("token", "exports.token = {};"),
			},
			{},
		);

		expect(values).toStrictEqual([true, "own file"]);
	});

	it("bundles a package that reads its own files, and warns, when the bundle already holds its peer", async () => {
		const warnings: string[] = [];
		const logger = createLogger("silent");
		logger.warn = (message) => {
			warnings.push(message);
		};
		const { values } = await buildAlone(
			{
				"entry.js": [
					'import { token } from "token";',
					'import { same } from "./a.js";',
					"export const values = [same(token)];",
				].join("\n"),
				"a.js": 'export { same } from "./b.js";',
				"b.js": 'import { token } from "og";\nexport const same = (value) => value === token;',
				"node_modules/og/package.json": JSON.stringify({
					name: "og",
					type: "module",
					main: "index.js",
					peerDependencies: { token: "*" },
				}),
				"node_modules/og/index.js": [
					'export { token } from "token";',
					'export const read = () => new URL("./word.txt", import.meta.url);',
				].join("\n"),
				...commonJsPackage("token", "exports.token = {};"),
			},
			{ customLogger: logger },
		);

		expect(values).toStrictEqual([true]);
		expect(warnings).toStrictEqual([expect.stringContaining('bundles "og"')]);
	});

	it("bundles a bare import that resolves outside a package, or to a module that is not on disk", async () => {
		const resolver: Plugin = {
			name: "resolver",
			resolveId(source, importer) {
				if (importer == null) {
					return null;
				}
				if (source === "shim") {
					return join(dirname(importer), "lib/shim.js");
				}
				return source === "gen" ? join(dirname(importer), "node_modules/gen/generated.js") : null;
			},
			load: (id) => (id.endsWith("generated.js") ? 'export const word = "generated";' : null),
		};
		const { values } = await buildAlone(
			{
				"entry.js": [
					'import { kind } from "shim";',
					'import { word } from "gen";',
					"export const values = [kind, word];",
				].join("\n"),
				"lib/shim.js": "export const kind = typeof import.meta.dirname;",
				"node_modules/gen/package.json": JSON.stringify({ name: "gen", type: "module" }),
			},
			{ plugins: [standalonePlugin(), resolver] },
		);

		expect(values).toStrictEqual(["string", "generated"]);
	});

	it("copies an external package that the app's code also resolves as an optional file", async () => {
		const { values } = await buildAlone(
			{
				"entry.js": [
					'import { createRequire } from "node:module";',
					'import { word } from "wrapper";',
					"const require = createRequire(import.meta.url);",
					'try { require.resolve("outside"); } catch {}',
					"export const values = [word];",
				].join("\n"),
				"node_modules/wrapper/package.json": JSON.stringify({ name: "wrapper", type: "module" }),
				"node_modules/wrapper/index.js": 'export { word } from "outside";',
				...commonJsPackage("wrapper/node_modules/outside", 'exports.word = "outside";'),
			},
			{ build: { rolldownOptions: { external: ["outside"] } } },
		);

		expect(values).toStrictEqual(["outside"]);
	});

	it("copies the native package that Vite resolves, such as for `resolve.dedupe`", async () => {
		const nativePackage = (directory: string, version: string) => ({
			...commonJsPackage(
				directory,
				`exports.version = require("node:fs").readFileSync(__dirname + "/addon.node", "utf8");`,
				{ version },
			),
			[`node_modules/${directory}/addon.node`]: version,
		});
		const { values } = await buildAlone(
			{
				"entry.js": 'import { version } from "wrapper";\nexport const values = [version];',
				...commonJsPackage("wrapper", 'exports.version = require("native").version;'),
				...nativePackage("native", "2.0.0"),
				...nativePackage("wrapper/node_modules/native", "1.0.0"),
			},
			{ resolve: { dedupe: ["native"] } },
		);

		expect(values).toStrictEqual(["2.0.0"]);
	});

	it("bundles each dependency in a build, unless the app sets its own `ssr.noExternal` or `ssr.external: true`", async () => {
		const resolve = async (
			ssr: { noExternal?: string[]; external?: true },
			command: "build" | "serve",
		) =>
			(
				await resolveConfig(
					{ root, configFile: false, logLevel: "silent", plugins: [standalonePlugin()], ssr },
					command,
				)
			).ssr.noExternal;

		await expect(resolve({}, "build")).resolves.toBe(true);
		await expect(resolve({ noExternal: ["only-this"] }, "build")).resolves.toStrictEqual([
			"only-this",
		]);
		await expect(resolve({}, "serve")).resolves.toStrictEqual([]);
		await expect(resolve({ external: true }, "build")).resolves.toStrictEqual([]);
	});
});
