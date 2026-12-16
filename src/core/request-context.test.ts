import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { Context } from "hono";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createServer, defaultPlugins, serverInternals } from "./create-server.js";
import { errors } from "./plugins/errors.js";
import { appFetch, logger, requestContext } from "./request-context.js";
import { onResponseSent } from "./response-edge.js";
import { host } from "../node/index.js";
import { tcp } from "../node/tcp.js";
import { collectGarbage, productionSetup, stubFramework } from "../test-server.js";
import { createTestServer, withRequestContext } from "../testing/index.js";
import type {
	FrameworkRuntime,
	LogLine,
	LogSink,
	Plugin,
	RequestContext,
	RequestLogger,
	RequestScope,
	RequestStore,
	ServerEnv,
} from "./types.js";
import type { ShutdownState } from "./shutdown.js";

const quiet: LogSink = { log: () => {} };

/** What a transport of {@link transports} gives: a request for `path`, and a promise for the end of its response. */
type Served = { request: (path: string) => Promise<Response>; sent: Promise<undefined> };

/**
 * Each way that a request reaches the app with the request storage of the
 * node host. Why both: the node listener reports the end of a response
 * through its edge, and a request with no listener through a stream around
 * the body.
 */
const transports: {
	transport: string;
	/** The client address of a request on this transport. */
	clientAddress: string | undefined;
	serve: (options: {
		render: FrameworkRuntime["fetch"];
		plugins?: Plugin[];
		logger?: LogSink;
	}) => Promise<Served>;
}[] = [
	{
		transport: "the node listener",
		clientAddress: "127.0.0.1",
		serve: async ({ render, plugins = [], logger: sink = quiet }) => {
			const sent = Promise.withResolvers<undefined>();
			const reportsEnd: Plugin = {
				name: "reports-end",
				middleware: async (context, next) => {
					await next();
					onResponseSent(context, () => {
						sent.resolve(undefined);
					});
				},
			};
			const app = createServer({
				plugins: [...defaultPlugins(), ...plugins, reportsEnd],
				logger: sink,
				listeners: [tcp({ port: 0, host: "127.0.0.1" })],
				shutdownDeadlineMs: 2_000,
			});
			const internals = serverInternals(app);
			internals?.setRequestStore(host.storage);
			await internals?.prepare(await productionSetup({ logger: sink }));
			const server = await internals?.listen(stubFramework(render), []);
			onTestFinished(async () => server?.shutdown());
			return {
				request: async (path) => fetch(new URL(path, server?.urls[0])),
				sent: sent.promise,
			};
		},
	},
	{
		transport: "a request with no listener",
		clientAddress: undefined,
		serve: async ({ render, plugins = [], logger: sink = quiet }) => {
			const sent = Promise.withResolvers<undefined>();
			const reportsEnd: Plugin = {
				name: "reports-end",
				middleware: async (context, next) => {
					await next();
					onResponseSent(context, () => {
						sent.resolve(undefined);
					});
				},
			};
			const server = await createTestServer({
				app: createServer({
					plugins: [...defaultPlugins(), ...plugins, reportsEnd],
					logger: sink,
				}),
				framework: render,
			});
			onTestFinished(server.close);
			return { request: server.request, sent: sent.promise };
		},
	},
];

describe.each(transports)("requestContext on $transport", ({ serve, clientAddress }) => {
	// Why: a timer keeps the request storage of the code that made it, until it fires.
	it("frees the Hono context of a request that left a timer, after its response ends", async () => {
		let context: WeakRef<object> | undefined;
		const timers: NodeJS.Timeout[] = [];
		onTestFinished(() => {
			for (const timer of timers) {
				clearTimeout(timer);
			}
		});
		const { request, sent } = await serve({
			render: async (_request, hono) => {
				context = new WeakRef(hono);
				timers.push(setTimeout(() => {}, 60_000));
				return new Response("rendered");
			},
		});

		await (await request("/page")).text();
		await sent;

		expect(timers).toHaveLength(1);

		// Why not the context in the assertion: a failure would print each field of it.
		await vi.waitFor(() => {
			collectGarbage();

			expect(context?.deref() == null).toBe(true);
		});
	});

	it("runs the errors() sink in the scope of the request that set the reporter", async () => {
		const ids = new Map<string, string | undefined>();
		const seen: (string | undefined)[][] = [];
		let reportA: ((error: unknown) => void) | undefined;
		// Why: an app can keep its own request values, such as a tenant, in its own storage.
		const tenant = new AsyncLocalStorage<string>();
		const { request } = await serve({
			plugins: [
				{
					name: "tenant",
					middleware: async (context, next) => tenant.run(context.req.path, next),
				},
				errors({
					sink: (event) => {
						seen.push([event.path, requestContext()?.requestId, tenant.getStore()]);
					},
				}),
			],
			render: async (incoming, hono) => {
				const { pathname } = new URL(incoming.url);
				ids.set(pathname, requestContext()?.requestId);
				// Why: a framework can report from the scope of another request, such as a shared emitter.
				if (pathname === "/a") {
					reportA = hono.get("reportFrameworkError");
				} else {
					reportA?.(new Error("db down"));
				}
				return new Response("rendered");
			},
		});

		await (await request("/a")).text();
		await (await request("/b")).text();

		expect(ids.get("/a")).not.toBe(ids.get("/b"));
		expect(seen).toStrictEqual([["/a", ids.get("/a"), "/a"]]);
	});

	it("runs the errors() sink with the stores of a later stage for a report from the same request", async () => {
		const seen: (string | undefined)[] = [];
		const tenant = new AsyncLocalStorage<string>();
		const { request } = await serve({
			plugins: [
				errors({
					sink: () => {
						seen.push(tenant.getStore());
					},
				}),
				// Why after errors(): a tenant store that `beforeStatic` sets runs after the plugin.
				{
					name: "tenant",
					middleware: async (_context, next) => tenant.run("acme", next),
				},
			],
			render: async (_incoming, hono) => {
				hono.get("reportFrameworkError")?.(new Error("db down"));
				return new Response("rendered");
			},
		});

		await (await request("/a")).text();

		expect(seen).toStrictEqual(["acme"]);
	});

	it("gives the values of the request while its body streams, and after its response ends", async () => {
		const lines: LogLine[] = [];
		const firstChunkRead = Promise.withResolvers<undefined>();
		const responseEnded = Promise.withResolvers<undefined>();
		const seen: (Omit<RequestContext, "logger"> | undefined)[] = [];
		const see = (when: string) => {
			const context = requestContext();
			seen.push(
				context == null
					? undefined
					: {
							requestId: context.requestId,
							cspNonce: context.cspNonce,
							clientAddress: context.clientAddress,
						},
			);
			logger().info(when, { "http.method": "caller" });
		};
		let late: Promise<void> | undefined;
		const { request, sent } = await serve({
			logger: {
				log: (line) => {
					lines.push(line);
				},
			},
			plugins: [
				{
					name: "nonce",
					middleware: async (context, next) => {
						context.set("cspNonce", "test-nonce");
						context.set("logAttributes", { trace_id: "trace-1" });
						await next();
					},
				},
			],
			render: async (_request, hono) => {
				see("in the request");
				// Why work that the request starts: it runs in the request storage, as a timer does.
				late = (async () => {
					await responseEnded.promise;
					see("after the response");
				})();
				const body = new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("first"));
						void (async () => {
							await firstChunkRead.promise;
							hono.set("logAttributes", { trace_id: "trace-2" });
							see("while the body streams");
							controller.close();
						})();
					},
				});
				return new Response(body, { headers: { "Content-Type": "text/plain" } });
			},
		});

		const response = await request("/page");
		const reader = response.body?.getReader();
		await reader?.read();
		firstChunkRead.resolve(undefined);
		await reader?.read();
		await sent;
		responseEnded.resolve(undefined);
		await late;

		const values = {
			requestId: response.headers.get("X-Request-Id"),
			cspNonce: "test-nonce",
			clientAddress,
		};

		expect(seen).toStrictEqual([values, values, values]);

		const line = (message: string, traceId: string) => ({
			level: "info",
			message,
			attributes: {
				"http.request_id": response.headers.get("X-Request-Id"),
				"http.method": "GET",
				"http.url_details.path": "/page",
				trace_id: traceId,
			},
		});
		const written = lines.filter(({ attributes }) => "trace_id" in attributes);

		// Why `trace-2` after the response: the logger keeps the fields that the request had at its end.
		expect(written.filter(({ message }) => message !== "request")).toStrictEqual([
			line("in the request", "trace-1"),
			line("while the body streams", "trace-2"),
			line("after the response", "trace-2"),
		]);
		// Why: a sink that writes the fields in order, such as `jsonSink()`, puts the request ID first.
		expect(written.map(({ attributes }) => Object.keys(attributes)[0])).toStrictEqual(
			written.map(() => "http.request_id"),
		);
	});

	it("keeps a logger that the app set, after the response ends", async () => {
		const appLogger: RequestLogger = { debug() {}, info() {}, warn() {}, error() {} };
		const responseEnded = Promise.withResolvers<undefined>();
		let late: Promise<RequestLogger> | undefined;
		const { request, sent } = await serve({
			plugins: [
				{
					name: "app-logger",
					middleware: async (context, next) => {
						context.set("logger", appLogger);
						await next();
					},
				},
			],
			render: async () => {
				late = (async () => {
					await responseEnded.promise;
					return logger();
				})();
				return new Response("rendered");
			},
		});

		await (await request("/page")).text();
		await sent;
		responseEnded.resolve(undefined);

		await expect(late).resolves.toBe(appLogger);
	});
});

/** A copy of the module, as a second bundle of the package has. */
async function copyOfModule() {
	vi.resetModules();
	return import("./request-context.js");
}

/** A request store of its own, as the host of a second app has. `onGet` runs for each read. */
function newStore(onGet = () => {}): RequestStore {
	const storage = new AsyncLocalStorage<RequestScope>();
	return {
		run: (value, work) => storage.run(value, work),
		get: () => {
			onGet();
			return storage.getStore();
		},
	};
}

/** The scope of a request with the ID `requestId`, on an app server with the stop state `shutdown`. */
function scopeOf(requestId: string, shutdown?: ShutdownState): RequestScope {
	const context = new Context<ServerEnv>(new Request("http://localhost/page"));
	context.set("requestId", requestId);
	context.set("cspNonce", "bm9uY2U=");
	context.set("shutdown", shutdown);
	return { context, values: undefined };
}

// Why: a Vite RSC app can load one copy in its `ssr` bundle and one in its `rsc` bundle.
describe("a second copy of the package", () => {
	it("reads the request that the first copy runs, also after its response is sent", async () => {
		const first = await copyOfModule();
		const second = await copyOfModule();
		const shutdown = { controller: new AbortController(), stopping: false };
		const scope = scopeOf("from-the-first-copy", shutdown);
		const read = () =>
			first.withRequestContext(host.storage, scope, () => ({
				context: second.requestContext(),
				shutdown: second.currentShutdown(),
			}));

		const running = read();
		first.releaseContext(scope, quiet, first.logger());
		const sent = read();

		expect(second.requestContext).not.toBe(first.requestContext);
		expect(running.context).toMatchObject({
			requestId: "from-the-first-copy",
			cspNonce: "bm9uY2U=",
		});
		expect(running.shutdown).toBe(shutdown);
		expect(sent.context).toMatchObject({ requestId: "from-the-first-copy", cspNonce: "bm9uY2U=" });
		expect(sent.shutdown).toBe(shutdown);
	});

	it("reads its own request in a request that another app started, and the first request after it", async () => {
		const first = await copyOfModule();
		const second = await copyOfModule();
		const ids = () => [first.requestContext()?.requestId, second.requestContext()?.requestId];
		const innerStore = newStore();

		// Why the store of the first app comes first: a read in the order of the stores finds it first.
		const read = first.withRequestContext(host.storage, scopeOf("outer"), () => ({
			inner: second.withRequestContext(innerStore, scopeOf("inner"), ids),
			after: ids(),
		}));

		expect(read).toStrictEqual({ inner: ["inner", "inner"], after: ["outer", "outer"] });
	});

	it("reads no request on a host with no storage, in a request that another app started", async () => {
		const first = await copyOfModule();
		const second = await copyOfModule();

		const read = first.withRequestContext(host.storage, scopeOf("outer"), () => ({
			inner: second.withRequestContext(undefined, scopeOf("inner"), () => second.requestContext()),
			after: second.requestContext()?.requestId,
		}));

		expect(read).toStrictEqual({ inner: undefined, after: "outer" });
	});

	it("reads its own request when its store shares the storage of the store around it", async () => {
		const first = await copyOfModule();
		const second = await copyOfModule();
		const outerStore = newStore();
		// Why a copy of the object: the two stores then differ and write to one storage.
		const alias = { ...outerStore };

		const read = first.withRequestContext(outerStore, scopeOf("outer"), () => ({
			inner: second.withRequestContext(
				alias,
				scopeOf("inner"),
				() => second.requestContext()?.requestId,
			),
			after: first.requestContext()?.requestId,
		}));

		expect(read).toStrictEqual({ inner: "inner", after: "outer" });
	});

	it("keeps the request of work that a copy left, after the copy is gone", async () => {
		const reader = await copyOfModule();
		let read = (): string | undefined => undefined;
		// Why a function: no variable of the test then keeps the copy.
		await (async () => {
			const gone = await copyOfModule();
			gone.withRequestContext(newStore(), scopeOf("left"), () => {
				read = AsyncResource.bind(() => reader.requestContext()?.requestId);
			});
		})();
		await copyOfModule();
		for (let turn = 0; turn < 5; turn++) {
			collectGarbage();
			await sleep(0);
		}

		expect(read()).toBe("left");
	});

	it("releases an unused store while another request of the same copy stays alive", async () => {
		const copy = await copyOfModule();
		const reader = await copyOfModule();
		const read = copy.withRequestContext(newStore(), scopeOf("live"), () =>
			AsyncResource.bind(() => reader.requestContext()?.requestId),
		);
		const unused = (() => {
			const store = newStore();
			copy.withRequestContext(store, scopeOf("gone"), () => {});
			return new WeakRef(store);
		})();

		await vi.waitFor(() => {
			collectGarbage();

			// Why a boolean: a failed assertion would keep the store until the next check.
			expect(unused.deref() == null).toBe(true);
		});

		expect(copy.requestContext()).toBeUndefined();
		expect(read()).toBe("live");
	});

	it("does not keep the stores of a copy that is gone", async () => {
		let reads = 0;
		// Why a function: no variable of the test then keeps the copy.
		await (async () => {
			const gone = await copyOfModule();
			const store = newStore(() => {
				reads += 1;
			});
			gone.withRequestContext(store, scopeOf("gone"), () => {});
		})();
		const current = await copyOfModule();

		await vi.waitFor(() => {
			collectGarbage();
			reads = 0;
			current.requestContext();

			expect(reads).toBe(0);
		});
	});
});

describe("currentShutdown", () => {
	it("reads no stop state from values that have a `shutdown` of their own", async () => {
		const copy = await copyOfModule();
		const values: RequestContext & { shutdown: () => void } = {
			requestId: undefined,
			logger: logger(),
			cspNonce: undefined,
			clientAddress: undefined,
			shutdown: () => {},
		};

		const read = copy.withRequestContext(host.storage, { context: undefined, values }, () =>
			copy.currentShutdown(),
		);

		expect(read).toBeUndefined();
	});
});

describe("logger", () => {
	it("writes to the sink and hooks of the last createServer call outside a request", () => {
		const lines: LogLine[] = [];
		createServer({ plugins: [], logger: { log: () => {} } });
		createServer({
			plugins: [],
			logger: {
				log: (line) => {
					lines.push(line);
				},
			},
			log: { attributes: ({ attributes }) => ({ ...attributes, app: "web" }) },
		});

		logger().warn("cache cold", { error: new TypeError("miss") });

		expect(lines).toStrictEqual([
			{
				level: "warn",
				message: "cache cold",
				attributes: {
					"error.kind": "TypeError",
					"error.message": "miss",
					"error.stack": expect.any(String),
					app: "web",
				},
			},
		]);
	});

	it("gives the logger of the request inside a request", async () => {
		const requestLog: RequestLogger = { debug() {}, info() {}, warn() {}, error() {} };

		const inside = await withRequestContext({ logger: requestLog }, () => logger());

		expect(inside).toBe(requestLog);
	});
});

describe("appFetch", () => {
	it("sends a request through the framework with the values of the request that runs, and one log line", async () => {
		const lines: LogLine[] = [];
		const seen: (string | undefined)[] = [];
		const server = await createTestServer({
			app: createServer({
				plugins: defaultPlugins(),
				logger: {
					log: (line) => {
						lines.push(line);
					},
				},
			}),
			framework: async (request, context) => {
				const { pathname } = new URL(request.url);
				context.set("routePattern", pathname);
				seen.push(requestContext()?.requestId, context.get("mode"));
				if (pathname === "/inner") {
					return new Response("inner");
				}
				const inner = await appFetch(new Request(new URL("/inner", request.url)));
				return new Response(`outer, ${await inner.text()}`);
			},
		});
		onTestFinished(server.close);

		const response = await server.request("/outer", { headers: { "X-Request-Id": "outer-id" } });

		await expect(response.text()).resolves.toBe("outer, inner");
		expect(seen).toStrictEqual(["outer-id", "production", "outer-id", "production"]);

		const requestLines = lines.filter((line) => line.attributes["http.status_code"] != null);

		expect(requestLines.map((line) => line.attributes["http.route"])).toStrictEqual(["/outer"]);
	});

	it("keeps the route of the request that runs when two calls overlap", async () => {
		const lines: LogLine[] = [];
		const gates = {
			"/a": Promise.withResolvers<undefined>(),
			"/b": Promise.withResolvers<undefined>(),
		};
		const server = await createTestServer({
			app: createServer({
				plugins: defaultPlugins(),
				logger: {
					log: (line) => {
						lines.push(line);
					},
				},
			}),
			framework: async (request, context) => {
				const { pathname } = new URL(request.url);
				context.set("routePattern", pathname);
				if (pathname === "/a" || pathname === "/b") {
					await gates[pathname].promise;
					return new Response(pathname);
				}
				const a = appFetch(new Request(new URL("/a", request.url)));
				const b = appFetch(new Request(new URL("/b", request.url)));
				gates["/a"].resolve(undefined);
				await a;
				gates["/b"].resolve(undefined);
				await b;
				return new Response("outer");
			},
		});
		onTestFinished(server.close);

		await (await server.request("/outer")).text();

		const requestLines = lines.filter((line) => line.attributes["http.status_code"] != null);

		expect(requestLines.map((line) => line.attributes["http.route"])).toStrictEqual(["/outer"]);
	});

	it("throws outside a request of the app server", async () => {
		await expect(appFetch(new Request("https://example.com/"))).rejects.toThrow(
			"appFetch() runs only while the app server answers a request",
		);
	});
});
