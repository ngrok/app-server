import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { data, RouterContextProvider } from "react-router";
import type { HandleDocumentRequestFunction, ServerBuild } from "react-router";
import { describe, expect, it } from "vitest";
import { accessLog } from "../core/plugins/access-log.js";
import { errors } from "../core/plugins/errors.js";
import type { AppErrorEvent } from "../core/plugins/errors.js";
import { requestId } from "../core/plugins/request-id.js";
import type { AppServerEnv } from "../core/types.js";
import { appServerContext, runtime } from "./index.js";
import { reactRouterAdapter } from "./vite.js";
import { testServer } from "../test-server.js";

/** The module of a route in a server build. */
type RouteModule = NonNullable<ServerBuild["routes"][string]>["module"];

/** A server build with one page, `/whoami`, whose document reads the app server context. */
function documentBuild(overrides: Partial<ServerBuild> = {}): ServerBuild {
	return {
		entry: {
			module: {
				// Why the rest parameter: React Router passes the load context fifth.
				default: (...args: Parameters<HandleDocumentRequestFunction>) => {
					const loadContext = args[4];
					return Response.json({ requestId: loadContext.get(appServerContext).requestId });
				},
			},
		},
		routes: {
			root: { id: "root", path: "", module: { default: () => null } },
			whoami: { id: "whoami", parentId: "root", path: "whoami", module: { default: () => null } },
		},
		assets: {
			entry: { module: "/assets/entry.js", imports: [] },
			routes: {},
			url: "/assets/manifest.js",
			version: "1",
		},
		publicPath: "/",
		assetsBuildDirectory: "build/client",
		future: {},
		ssr: true,
		// oxlint-disable-next-line typescript/no-deprecated -- `ServerBuild` still requires the field.
		isSpaMode: false,
		prerender: ["/whoami"],
		routeDiscovery: { mode: "lazy", manifestPath: "/__manifest" },
		...overrides,
	};
}

describe("runtime", () => {
	it("passes the request ID to the server render through appServerContext", async () => {
		const framework = runtime(documentBuild(), { mode: "production" });
		const { request } = await testServer({ plugins: [requestId()], render: framework.fetch });

		const response = await request("/whoami", { headers: { "X-Request-Id": "abc-123" } });

		await expect(response.json()).resolves.toStrictEqual({ requestId: "abc-123" });
	});

	it("gives a logger and no request ID outside a server request, as in a prerender pass", () => {
		const context = new RouterContextProvider();

		expect(context.get(appServerContext)).toMatchObject({
			requestId: undefined,
			logger: { info: expect.any(Function) },
		});
	});

	it("logs the route pattern that React Router matched as http.route, and runs the app's middleware", async () => {
		const seen: string[] = [];
		const build = documentBuild();
		build.routes.root = {
			id: "root",
			path: "",
			module: {
				default: () => null,
				middleware: [
					async ({ request }, next) => {
						seen.push(new URL(request.url).pathname);
						return next();
					},
				],
			},
		};
		build.routes.domain = {
			id: "domain",
			parentId: "root",
			path: "domains/:domainId",
			module: { default: () => null },
		};
		build.routes.status = {
			id: "status",
			parentId: "root",
			path: "api/status",
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a resource route has no default export, which the type requires.
			module: { loader: () => Response.json({ ok: true }) } as unknown as RouteModule,
		};
		const framework = runtime(build, { mode: "production" });
		const { request, lines } = await testServer({
			plugins: [accessLog()],
			render: framework.fetch,
		});

		for (const path of [
			"/domains/d_1",
			"/domains/d_1.data",
			"/api/status",
			"/whoami",
			"/nothing/here",
		]) {
			await (await request(path)).text();
		}

		expect(lines.map((line) => line.attributes["http.route"])).toStrictEqual([
			"/domains/:domainId",
			"/domains/:domainId",
			"/api/status",
			"/whoami",
			undefined,
		]);
		expect(seen).toContain("/domains/d_1");
	});

	it("gives the errors plugin the error that a loader threw, with its route, and calls the app's handleError", async () => {
		const handled: unknown[] = [];
		const thrown = new Error("db down");
		const build = documentBuild();
		build.entry.module.handleError = (error) => {
			handled.push(error);
		};
		// Why: an app's entry answers a document with the status that React Router gives.
		build.entry.module.default = (_request, status) => new Response(null, { status });
		build.routes.status = {
			id: "status",
			parentId: "root",
			path: "api/:name",
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a resource route has no default export, which the type requires.
			module: {
				loader: ({ params }: { params: { name?: string } }) => {
					// Why `null`: React Router answers 500 for it, so it is a failure too.
					// oxlint-disable-next-line typescript/only-throw-error -- an app can throw any value.
					throw params.name === "null" ? null : thrown;
				},
			} as unknown as RouteModule,
		};
		build.routes.form = {
			id: "form",
			parentId: "root",
			path: "form",
			module: {
				default: () => null,
				// Why: React Router gives `handleError` the bare `Error` of a thrown `data()`, and answers 422.
				action: () => {
					// oxlint-disable-next-line typescript/only-throw-error -- React Router answers a thrown `data()` with its status.
					throw data(new Error("invalid name"), { status: 422 });
				},
			},
		};
		const events: AppErrorEvent[] = [];
		const framework = runtime(build, { mode: "production" });
		const { request } = await testServer({
			plugins: [
				errors({
					sink: (event) => {
						events.push(event);
					},
				}),
			],
			render: framework.fetch,
		});

		const failed = await request("/api/status");
		const failedNull = await request("/api/null");
		// Why: React Router gives a path that no route matches to handleError as a 404.
		const missing = await request("/nothing/here");
		const invalid = await request("/form.data", { method: "POST" });
		// Why: React Router gives `handleError` an `Error` for a cross-origin form post, and answers 400.
		const crossOrigin = await request("/form.data", {
			method: "POST",
			headers: { Origin: "https://elsewhere.example" },
		});

		expect(
			[failed, failedNull, missing, invalid, crossOrigin].map(({ status }) => status),
		).toStrictEqual([500, 500, 404, 422, 400]);
		expect(
			events.map((event) => event.side === "server" && [event.source, event.route, event.message]),
		).toStrictEqual([
			["framework", "/api/:name", "db down"],
			["framework", "/api/:name", "A non-Error value was thrown: null"],
		]);
		expect(events[0]?.side === "server" && events[0].error).toBe(thrown);
		expect(handled[0]).toBe(thrown);
	});

	it("gives the errors plugin the loader error when the app's handleDataRequest throws after it", async () => {
		const build = documentBuild();
		build.entry.module.handleError = () => {};
		build.entry.module.handleDataRequest = (_response, { request: incoming }) => {
			// Why: the pipeline answers an error with a 4xx `status` with that 4xx, so the loader error
			// is no server failure.
			const { searchParams } = new URL(incoming.url);
			if (searchParams.has("invalid")) {
				throw new HTTPException(422);
			}
			// Why: the default `onError` answers 500 for an error that is no `HTTPException`, whatever its
			// `status`, so the loader error is a server failure.
			throw searchParams.has("throttled")
				? Object.assign(new Error("upstream throttled"), { status: 429 })
				: new Error("data hook failed");
		};
		build.routes.item = {
			id: "item",
			parentId: "root",
			path: "item",
			module: {
				default: () => null,
				loader: () => {
					throw new Error("db down");
				},
			},
		};
		const events: AppErrorEvent[] = [];
		const framework = runtime(build, { mode: "production" });
		const { request } = await testServer({
			plugins: [
				errors({
					sink: (event) => {
						events.push(event);
					},
				}),
			],
			render: framework.fetch,
		});

		const statuses: number[] = [];
		for (const path of ["/item.data", "/item.data?invalid", "/item.data?throttled"]) {
			const response = await request(path);
			// Why read: the adapter reports when the response is sent.
			await response.text();
			statuses.push(response.status);
		}

		expect(statuses).toStrictEqual([500, 422, 500]);
		expect(
			events.map((event) => event.side === "server" && [event.source, event.message]),
		).toStrictEqual([
			["pipeline", "data hook failed"],
			["framework", "db down"],
			["framework", "db down"],
		]);
	});

	it("gives the errors plugin a loader error that comes after a route middleware answered with a 5xx", async () => {
		const gate = Promise.withResolvers<undefined>();
		const handled = Promise.withResolvers<unknown>();
		const build = documentBuild();
		build.entry.module.handleError = (error) => {
			handled.resolve(error);
		};
		let loading: Promise<unknown> | undefined;
		build.routes.slow = {
			id: "slow",
			parentId: "root",
			path: "slow",
			module: {
				default: () => null,
				// Why: a timeout middleware answers before the loader ends.
				middleware: [
					async (_args, next) => {
						loading = next();
						return new Response("timeout", { status: 504 });
					},
				],
				loader: async () => {
					await gate.promise;
					throw new Error("db timed out");
				},
			},
		};
		const events: AppErrorEvent[] = [];
		const framework = runtime(build, { mode: "production" });
		const { request } = await testServer({
			plugins: [
				errors({
					sink: (event) => {
						events.push(event);
					},
				}),
			],
			render: framework.fetch,
		});

		const response = await request("/slow.data");
		await response.text();
		gate.resolve(undefined);
		await handled.promise;
		await loading?.catch(() => undefined);

		expect(response.status).toBe(504);
		expect(events.map((event) => event.message)).toStrictEqual(["db timed out"]);
	});

	it("gives a sub-app's sink and the parent's sink a loader error that comes after the sub-app answered", async () => {
		const gate = Promise.withResolvers<undefined>();
		const handled = Promise.withResolvers<unknown>();
		const build = documentBuild();
		build.entry.module.handleError = (error) => {
			handled.resolve(error);
		};
		let loading: Promise<unknown> | undefined;
		build.routes.slow = {
			id: "slow",
			parentId: "root",
			path: "inner/slow",
			module: {
				default: () => null,
				// Why: a timeout middleware answers before the loader ends, so the sub-app returns first.
				middleware: [
					async (_args, next) => {
						loading = next();
						return new Response("timeout", { status: 504 });
					},
				],
				loader: async () => {
					await gate.promise;
					throw new Error("db timed out");
				},
			},
		};
		const parent: AppErrorEvent[] = [];
		const child: AppErrorEvent[] = [];
		const framework = runtime(build, { mode: "production" });
		const inner = new Hono<AppServerEnv>();
		inner.use(async (context, next) =>
			errors({
				sink: (event) => {
					child.push(event);
				},
			}).middleware?.(context, next),
		);
		inner.all("*", async (context) => framework.fetch(context.req.raw, context));
		const { request } = await testServer({
			plugins: [
				errors({
					sink: (event) => {
						parent.push(event);
					},
				}),
			],
			routes: (app) => {
				app.route("/inner", inner);
			},
		});

		const response = await request("/inner/slow.data");
		await response.text();
		gate.resolve(undefined);
		await handled.promise;
		await loading?.catch(() => undefined);

		expect(response.status).toBe(504);
		expect([child, parent].map((events) => events.map((event) => event.message))).toStrictEqual([
			["db timed out"],
			["db timed out"],
		]);
	});

	it("gives the client the build's route manifest, so the route pattern middleware adds no client request", async () => {
		/** A manifest entry for a route with a server loader and no client code. */
		const entry = (id: string, path: string, parentId?: string) => ({
			id,
			path,
			...(parentId == null ? {} : { parentId }),
			module: `/assets/${id}.js`,
			hasAction: false,
			hasLoader: true,
			hasClientAction: false,
			hasClientLoader: false,
			hasClientMiddleware: false,
			hasErrorBoundary: false,
			clientActionModule: undefined,
			clientLoaderModule: undefined,
			clientMiddlewareModule: undefined,
			hydrateFallbackModule: undefined,
		});
		const manifest = { root: entry("root", ""), whoami: entry("whoami", "whoami", "root") };
		const build = documentBuild({
			assets: {
				entry: { module: "/assets/entry.js", imports: [] },
				routes: manifest,
				url: "/assets/manifest.js",
				version: "1",
			},
		});
		build.entry.module.default = (...args: Parameters<HandleDocumentRequestFunction>) =>
			Response.json(args[3].manifest.routes);
		const framework = runtime(build, { mode: "production" });
		const { request } = await testServer({ plugins: [], render: framework.fetch });

		const document = await request("/whoami");
		const discovery = await request("/__manifest?paths=/whoami&version=1");

		// Why through JSON: the client gets the manifest as JSON, which has no field that is `undefined`.
		const sent: unknown = await Response.json(manifest).json();

		await expect(document.json()).resolves.toStrictEqual(sent);
		await expect(discovery.json()).resolves.toStrictEqual(sent);
	});

	it("reads the client directory and prerendered paths from the build", () => {
		const framework = runtime(documentBuild(), { mode: "production" });

		expect(framework.clientDirectory).toBe("build/client");
		expect(framework.prerenderedPaths).toStrictEqual(["/whoami"]);
	});

	it("marks .data requests as data requests with React Router's content type", () => {
		const framework = runtime(documentBuild(), { mode: "production" });

		expect(framework.isDataRequest?.("/whoami.data")).toBe(true);
		expect(framework.isDataRequest?.("/whoami")).toBe(false);
		expect(framework.contentTypes).toStrictEqual({ ".data": "text/x-script" });
	});

	it("gives the build the content types that the server sends, so the build compresses the same files", () => {
		const framework = runtime(documentBuild(), { mode: "production" });

		expect(reactRouterAdapter().contentTypes).toStrictEqual(framework.contentTypes);
	});

	it("marks the route discovery manifest as a data request when discovery is lazy", () => {
		const lazy = runtime(documentBuild(), { mode: "production" });
		const custom = runtime(
			documentBuild({
				basename: "/app/",
				routeDiscovery: { mode: "lazy", manifestPath: "/routes" },
			}),
			{ mode: "production" },
		);
		const initial = runtime(
			documentBuild({ routeDiscovery: { mode: "initial", manifestPath: "/__manifest" } }),
			{ mode: "production" },
		);

		expect(lazy.isDataRequest?.("/__manifest")).toBe(true);
		expect(custom.isDataRequest?.("/app/routes")).toBe(true);
		expect(custom.isDataRequest?.("/__manifest")).toBe(false);
		expect(initial.isDataRequest?.("/__manifest")).toBe(false);
	});

	it("refuses a module that is not a server build", () => {
		expect(() => runtime({ default: {} }, { mode: "production" })).toThrow(
			"The server module is not a React Router server build.",
		);
	});

	it("refuses a build with a public path other than /", () => {
		expect(() => runtime(documentBuild({ publicPath: "/docs/" }), { mode: "production" })).toThrow(
			'serves a build at "/" only, and this build has the publicPath "/docs/"',
		);
	});
});

describe("@ngrok/app-server/react-router", () => {
	it("exports the context key and the run side only", async () => {
		expect(Object.keys(await import("./index.js")).toSorted()).toStrictEqual([
			"appServerContext",
			"runtime",
		]);
	});
});
