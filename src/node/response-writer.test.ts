import { request as httpRequest, ServerResponse } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { IncomingMessage } from "node:http";
import { connect } from "node:net";
import { buffer } from "node:stream/consumers";
import zlib, { brotliDecompressSync, constants, gunzipSync } from "node:zlib";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { defaultPlugins } from "../core/create-server.js";
import type { AppServer } from "../core/create-server.js";
import { eventStream } from "../core/event-stream.js";
import { withHeaderHook } from "../core/header-hook.js";
import { accessLog } from "../core/plugins/access-log.js";
import { requestId } from "../core/plugins/request-id.js";
import { onResponseSent } from "../core/response-edge.js";
import { streamingCompress } from "../core/plugins/streaming-compress.js";
import type { FrameworkRuntime, Plugin } from "../core/types.js";
import { wholeBody, wholeBytes } from "../core/whole-body.js";
import { testServer } from "../test-server.js";
import type { NodeBindings } from "./dev-server.js";
import { tcp } from "./tcp.js";

// Why 1 CPU: the host then compresses a small page in a synchronous call, and a long page on a thread.
vi.mock(import("node:os"), async (importOriginal) => ({
	...(await importOriginal()),
	availableParallelism: () => 1,
}));

const encoder = new TextEncoder();
// oxlint-disable-next-line typescript/unbound-method -- a wrapper calls them with the response as `this`.
const { write: nodeWrite, end: nodeEnd } = ServerResponse.prototype;
const page = `<main>${"<p>row</p>".repeat(300)}</main>`;
/** A page over 12 KiB, which a pooled zlib stream compresses on a thread. */
const longPage = `<main>${"<p>row</p>".repeat(2000)}</main>`;

/** Serves `render` with `plugins` on the node host's TCP listener, and gives its URL. */
async function listening(
	render: FrameworkRuntime["fetch"],
	plugins: Plugin[] = defaultPlugins(),
): Promise<string> {
	const { internals, framework } = await testServer({
		plugins,
		render,
		options: { listeners: [tcp({ port: 0, host: "127.0.0.1" })] },
	});
	const server = await internals.listen(framework, []);
	onTestFinished(async () => server.shutdown());
	return server.urls[0] ?? "";
}

/** Serves like {@link listening}, with the app's `routes` and server options, and gives the log lines too. */
async function serving({
	render = async () => new Response(page, { headers: { "Content-Type": "text/html" } }),
	plugins = defaultPlugins(),
	routes,
	trustForwardedProto = false,
}: {
	render?: FrameworkRuntime["fetch"];
	plugins?: Plugin[];
	routes?: (app: AppServer) => void;
	trustForwardedProto?: boolean;
}) {
	const { internals, framework, lines } = await testServer({
		plugins,
		render,
		...(routes == null ? {} : { routes }),
		options: { listeners: [tcp({ port: 0, host: "127.0.0.1" })], trustForwardedProto },
	});
	const server = await internals.listen(framework, []);
	onTestFinished(async () => server.shutdown());
	const linesOf = (message: string) => lines.filter((line) => line.message === message);
	return { url: server.urls[0] ?? "", linesOf };
}

/** Sends a GET with `headers` and gives the response as it came on the wire. */
async function get(url: string, headers: Record<string, string> = {}): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		httpRequest(url, { headers }, resolve).once("error", reject).end();
	});
}

/** The bytes of the body of `response`, as they came on the wire. */
async function bodyOf(response: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of response) {
		chunks.push(chunk as Buffer);
	}
	return Buffer.concat(chunks);
}

/** A plugin whose header hook throws. */
const throwsInHook: Plugin = {
	name: "throws-in-hook",
	middleware: async (context, next) =>
		withHeaderHook({
			context,
			next,
			hook: () => {
				throw new Error("hook failed");
			},
		}),
};

/** A plugin whose header hook sets `name` to `value`. */
function setsHeader(name: string, value: string): Plugin {
	return {
		name: `sets-${name}-${value}`,
		middleware: async (context, next) =>
			withHeaderHook({
				context,
				next,
				hook: (headers) => {
					headers.set(name, value);
				},
			}),
	};
}

describe("the node response writer", () => {
	it.each([
		{ encoding: "gzip", decode: gunzipSync, html: page, size: "small" },
		{ encoding: "br", decode: brotliDecompressSync, html: page, size: "small" },
		{ encoding: "gzip", decode: gunzipSync, html: longPage, size: "long" },
		{ encoding: "br", decode: brotliDecompressSync, html: longPage, size: "long" },
	])(
		"sends a $size $encoding page whose body has ended with its Content-Length",
		async ({ encoding, decode, html }) => {
			const url = await listening(
				async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(controller) {
								controller.enqueue(encoder.encode(html.slice(0, 1500)));
								controller.enqueue(encoder.encode(html.slice(1500)));
								controller.close();
							},
						}),
						{ headers: { "Content-Type": "text/html" } },
					),
			);

			const response = await get(url, { "Accept-Encoding": encoding });
			const body = await bodyOf(response);

			expect(response.headers["content-encoding"]).toBe(encoding);
			expect(response.headers["transfer-encoding"]).toBeUndefined();
			expect(response.headers["content-length"]).toBe(String(body.byteLength));
			expect(decode(body).toString()).toBe(html);
		},
	);

	it("sends a 500 when zlib fails for a small page", async () => {
		const url = await listening(
			async () => new Response(page, { headers: { "Content-Type": "text/html" } }),
		);
		// Why `crc32`: the gzip of a small page calls it on the main thread, before the head goes out.
		vi.spyOn(zlib, "crc32").mockImplementationOnce(() => {
			throw new Error("zlib failed");
		});
		syncBuiltinESMExports();
		onTestFinished(() => {
			vi.restoreAllMocks();
			syncBuiltinESMExports();
		});

		const response = await get(url, { "Accept-Encoding": "gzip" });

		expect(response.statusCode).toBe(500);
		expect((await bodyOf(response)).toString()).toBe("Internal Server Error");
	});

	it.each([
		{ request: "GET /308", framing: ["content-length: 0"] },
		{ request: "GET /200", framing: ["content-length: 0"] },
		{ request: "GET /200?Content-Length=0", framing: ["content-length: 0"] },
		{ request: "GET /200?Transfer-Encoding=chunked", framing: ["transfer-encoding: chunked"] },
		{ request: "HEAD /200", framing: [] },
		{ request: "GET /204", framing: [] },
		{ request: "GET /304", framing: [] },
	])(
		"sends the framing headers $framing for a response with no body to `$request`",
		async ({ request, framing }) => {
			const url = await listening(async (incoming) => {
				const { pathname, searchParams } = new URL(incoming.url);
				return new Response(null, {
					status: Number(pathname.slice(1)),
					headers: [...searchParams],
				});
			}, []);
			// Why a raw socket: the HTTP client of Node.js refuses a head with two framing headers.
			const socket = connect(Number(new URL(url).port), "127.0.0.1");
			socket.write(`${request} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
			const [head = ""] = String(await buffer(socket))
				.toLowerCase()
				.split("\r\n\r\n");

			expect(
				head.split("\r\n").filter((line) => /^(?:content-length|transfer-encoding):/u.test(line)),
			).toStrictEqual(framing);
		},
	);

	it("sends the shell of a streamed page at once, with no timer, before the rest exists", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout"] });
		onTestFinished(() => {
			vi.useRealTimers();
		});
		let release: (() => void) | undefined;
		const url = await listening(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode("<html>shell"));
							release = () => {
								controller.enqueue(encoder.encode("rest</html>"));
								controller.close();
							};
						},
					}),
					{ headers: { "Content-Type": "text/html" } },
				),
		);

		// Why no gzip: a CDN that compresses, as on Vercel, asks for the body as it is.
		const response = await get(url, { "Accept-Encoding": "identity" });
		const first = await new Promise<Buffer>((resolve) => {
			response.once("data", resolve);
		});
		release?.();

		expect(first.toString()).toBe("<html>shell");
		await expect(bodyOf(response).then(String)).resolves.toBe("rest</html>");
	});

	it("sends the head of an event stream through gzip before its first event", async () => {
		const opened = Promise.withResolvers<undefined>();
		const url = await listening(async () =>
			eventStream(async ({ send }) => {
				await opened.promise;
				void send({ data: "hello" });
				return new Promise(() => {});
			}),
		);

		const response = await get(url, { "Accept-Encoding": "gzip" });
		opened.resolve(undefined);
		const first = await new Promise<Buffer>((resolve) => {
			response.once("data", resolve);
		});
		response.destroy();

		expect(response.headers["content-encoding"]).toBe("gzip");
		expect(gunzipSync(first, { finishFlush: constants.Z_SYNC_FLUSH }).toString()).toBe(
			"data: hello\n\n",
		);
	});

	it("sends each Set-Cookie on its own line", async () => {
		const url = await listening(async () => {
			const headers = new Headers({ "Content-Type": "text/plain" });
			headers.append("Set-Cookie", "a=1; Path=/");
			headers.append("Set-Cookie", "b=2; Path=/");
			return new Response("ok", { headers });
		});

		const response = await get(url);
		await bodyOf(response);

		expect(response.headers["set-cookie"]).toStrictEqual(["a=1; Path=/", "b=2; Path=/"]);
	});

	it("sends the headers of each header hook, and the outer stage has the last word", async () => {
		const url = await listening(
			async () => new Response("ok"),
			[setsHeader("X-Stage", "outer"), ...defaultPlugins(), setsHeader("X-Stage", "inner")],
		);

		const response = await get(url, { "Accept-Encoding": "gzip" });
		await bodyOf(response);

		expect(response.headers["x-stage"]).toBe("outer");
		expect(response.headers["x-request-id"]).toMatch(/^[\da-f-]{36}$/u);
		expect(response.headers["x-content-type-options"]).toBe("nosniff");
		expect(response.headers.vary).toBe("Accept-Encoding");
	});

	it("sends a page as it is when a later stage's header hook sets no-transform", async () => {
		const url = await listening(
			async () => new Response(page, { headers: { "Content-Type": "text/html" } }),
			[streamingCompress(), setsHeader("Cache-Control", "no-transform")],
		);

		const response = await get(url, { "Accept-Encoding": "gzip" });
		const body = await bodyOf(response);

		expect(response.headers["content-encoding"]).toBeUndefined();
		expect(response.headers["cache-control"]).toBe("no-transform");
		expect(body.toString()).toBe(page);
	});

	it("answers 500 when a header hook throws, and the outer hooks still run", async () => {
		const { url, linesOf } = await serving({
			plugins: [requestId(), accessLog(), throwsInHook],
		});

		const first = await fetch(url, { headers: { "X-Request-Id": "abc-123" } });
		const second = await fetch(url);

		expect([first.status, first.headers.get("X-Request-Id"), await first.text()]).toStrictEqual([
			500,
			"abc-123",
			"Internal Server Error",
		]);
		expect([second.status, await second.text()]).toStrictEqual([500, "Internal Server Error"]);

		await vi.waitFor(() => {
			expect(linesOf("request")).toHaveLength(2);
		});
		const attributes: Readonly<Record<string, unknown>> = linesOf("request")[0]?.attributes ?? {};

		expect([
			attributes["http.request_id"],
			attributes["http.status_code"],
			attributes["http.aborted"],
		]).toStrictEqual(["abc-123", 500, undefined]);
		expect(linesOf("unhandled error")[0]?.attributes).toMatchObject({
			"http.request_id": "abc-123",
			"error.message": "hook failed",
		});
	});

	it("answers 500 for a header value that Node.js cannot send", async () => {
		const { url, linesOf } = await serving({
			plugins: [accessLog(), setsHeader("X-Hooked", "a\nb")],
			routes: (app) => {
				app.get("/download", (context) =>
					context.body("file", 200, {
						"Content-Disposition": 'attachment; filename="a\u0001b.txt"',
					}),
				);
			},
		});

		const fromHook = await fetch(url);
		const fromRoute = await fetch(new URL("/download", url));

		expect([fromHook.status, await fromHook.text()]).toStrictEqual([500, "Internal Server Error"]);
		expect([fromRoute.status, await fromRoute.text()]).toStrictEqual([
			500,
			"Internal Server Error",
		]);

		await vi.waitFor(() => {
			expect(linesOf("request")).toHaveLength(2);
		});

		expect(linesOf("request").map((line) => line.attributes["http.status_code"])).toStrictEqual([
			500, 500,
		]);
		expect(linesOf("unhandled error")).toHaveLength(2);
	});

	it("answers 500 for a body that a plugin locked, and for a chunk that is not bytes", async () => {
		const locks: Plugin = {
			name: "locks",
			middleware: async (context, next) => {
				await next();
				if (context.req.path === "/locked") {
					context.res.body?.getReader();
				}
			},
		};
		const { url, linesOf } = await serving({
			plugins: [accessLog(), locks],
			render: async (request) =>
				new URL(request.url).pathname === "/locked"
					? new Response("locked")
					: new Response(
							new ReadableStream({
								start(controller) {
									controller.enqueue("hello");
									controller.close();
								},
							}),
						),
		});

		const locked = await fetch(new URL("/locked", url));
		const text = await fetch(new URL("/text", url));

		expect(locked.status).toBe(500);
		expect(text.status).toBe(500);

		await Promise.all([locked.text(), text.text()]);
		await vi.waitFor(() => {
			expect(linesOf("request")).toHaveLength(2);
		});

		expect(linesOf("request").map((line) => line.attributes["http.status_code"])).toStrictEqual([
			500, 500,
		]);
		expect(linesOf("unhandled error")).toHaveLength(2);
	});

	it("runs each report of a request", async () => {
		const statuses: number[] = [];
		const reports: Plugin = {
			name: "reports",
			middleware: async (context, next) => {
				await next();
				onResponseSent(context, ({ status }) => {
					statuses.push(status);
				});
			},
		};
		const { url, linesOf } = await serving({ plugins: [accessLog(), reports] });

		await (await fetch(url)).text();

		await vi.waitFor(() => {
			expect(linesOf("request")).toHaveLength(1);
			expect(statuses).toStrictEqual([200]);
		});
	});

	it("runs the hooks of a request that the app sends through itself with its bindings", async () => {
		let app: AppServer | undefined;
		const { url, linesOf } = await serving({
			plugins: defaultPlugins({
				contentSecurityPolicy: { policy: ({ scriptSrc }) => `script-src ${scriptSrc}` },
			}),
			render: async (_request, context) =>
				new Response(`<script nonce="${context.get("cspNonce") ?? ""}"></script>${page}`, {
					headers: { "Content-Type": "text/html" },
				}),
			routes: (routed) => {
				app = routed;
				routed.get("/old", async (context) =>
					routed.fetch(
						new Request(new URL("/new", context.req.url), { headers: context.req.raw.headers }),
						context.env,
					),
				);
			},
		});

		expect(app).toBeDefined();

		const response = await get(new URL("/old", url).href, { "Accept-Encoding": "gzip" });
		const raw = await bodyOf(response);
		const body = gunzipSync(raw).toString();
		const nonce = /nonce="(?<nonce>[^"]+)"/u.exec(body)?.groups?.nonce;

		expect(response.headers["content-encoding"]).toBe("gzip");
		expect(body).toContain("<main>");
		expect(response.headers["content-security-policy"]).toContain(`'nonce-${nonce ?? "none"}'`);

		await vi.waitFor(() => {
			expect(linesOf("request").map((line) => line.attributes["http.url"])).toStrictEqual([
				"/new",
				"/old",
			]);
		});
	});

	it("gives the app the target that the client sent, with the scheme of X-Forwarded-Proto", async () => {
		const seen: string[] = [];
		const { url } = await serving({
			trustForwardedProto: true,
			routes: (app) => {
				app.get("/form", (context) => {
					const { incoming } = context.env;
					seen.push(
						context.req.url,
						incoming instanceof Object && "url" in incoming ? String(incoming.url) : "",
					);
					return context.text("ok");
				});
			},
		});

		for (const host of ["app.example.com", "app.example.com:80"]) {
			// oxlint-disable-next-line no-await-in-loop -- the requests go one at a time, so `seen` keeps their order.
			await bodyOf(
				// oxlint-disable-next-line no-await-in-loop -- see above.
				await get(new URL("/form?q=1", url).href, { Host: host, "X-Forwarded-Proto": "https" }),
			);
		}

		expect(seen).toStrictEqual([
			"https://app.example.com/form?q=1",
			"/form?q=1",
			"https://app.example.com/form?q=1",
			"/form?q=1",
		]);
	});

	it("keeps the scheme of the socket without trustForwardedProto, and rejects a Host with a path", async () => {
		const seen: string[] = [];
		const routes = (app: AppServer) => {
			app.get("/*", (context) => {
				seen.push(context.req.url);
				return context.text("ok");
			});
		};
		const plain = await serving({ routes });
		const trusted = await serving({ routes, trustForwardedProto: true });

		await bodyOf(await get(new URL("/page", plain.url).href, { "X-Forwarded-Proto": "https" }));
		const odd = await get(new URL("/page", trusted.url).href, {
			Host: "example.com/admin?",
			"X-Forwarded-Proto": "https",
		});
		await bodyOf(odd);

		expect(seen).toStrictEqual([new URL("/page", plain.url).href]);
		expect(odd.statusCode).toBe(400);
	});

	it("answers an HTTP/1.0 request with no Host header, and a request with an empty Host, with the host localhost", async () => {
		const { url } = await serving({
			routes: (app) => {
				app.get("/url", (context) => context.text(context.req.url));
			},
		});
		const { port, hostname } = new URL(url);
		/** The status line and the body of the answer to the request `head`. Why a socket: `node:http` always sends `Host`. */
		const probe = async (head: string) =>
			new Promise<(string | undefined)[]>((resolve, reject) => {
				let answer = "";
				const socket = connect(Number(port), hostname, () => {
					socket.write(`${head}\r\n\r\n`);
				});
				socket.setEncoding("utf8");
				socket.on("data", (chunk: string) => {
					answer += chunk;
				});
				socket.once("error", reject);
				socket.once("end", () => {
					resolve([answer.split("\r\n")[0], answer.split("\r\n\r\n")[1]]);
				});
			});

		// An HTTP/1.0 health probe, as HAProxy sends by default.
		await expect(probe("GET /livez HTTP/1.0")).resolves.toStrictEqual(["HTTP/1.1 200 OK", "ok"]);
		await expect(probe("GET /url HTTP/1.0")).resolves.toStrictEqual([
			"HTTP/1.1 200 OK",
			"http://localhost/url",
		]);
		await expect(probe("GET /url HTTP/1.1\r\nHost:\r\nConnection: close")).resolves.toStrictEqual([
			"HTTP/1.1 200 OK",
			"http://localhost/url",
		]);

		// Why: Node.js answers an HTTP/1.1 request with no `Host` itself, before the listener.
		const [status] = await probe("GET /url HTTP/1.1\r\nConnection: close");

		expect(status).toBe("HTTP/1.1 400 Bad Request");
	});

	it("sends the headers of the header hooks with a HEAD response, and with a copy that a wrapper returns", async () => {
		const { url } = await serving({
			routes: (app) => {
				const dispatch = app.fetch;
				app.fetch = async (request, ...rest) => {
					const response = await dispatch(request, ...rest);
					if (new URL(request.url).pathname !== "/wrapped") {
						return response;
					}
					const copy = new Response(response.body, response);
					copy.headers.set("X-Wrapped", "yes");
					return copy;
				};
			},
		});
		const headersOf = async (path: string, method: string) => {
			const response = await fetch(new URL(path, url), { method });
			await response.text();
			return {
				id: response.headers.has("X-Request-Id"),
				nosniff: response.headers.get("X-Content-Type-Options"),
				cache: response.headers.get("Cache-Control"),
				wrapped: response.headers.get("X-Wrapped"),
			};
		};
		const hooked = { id: true, nosniff: "nosniff", cache: "private, no-cache" };

		await expect(headersOf("/page", "HEAD")).resolves.toStrictEqual({ ...hooked, wrapped: null });
		await expect(headersOf("/wrapped", "GET")).resolves.toStrictEqual({
			...hooked,
			wrapped: "yes",
		});
	});

	it("sends the headers that a wrapper of the app's fetch changes on the response that it returns", async () => {
		const { url } = await serving({
			routes: (app) => {
				const dispatch = app.fetch;
				app.fetch = async (request, ...rest) => {
					const response = await dispatch(request, ...rest);
					response.headers.set("Cache-Control", "no-store");
					response.headers.append("Set-Cookie", "session=1");
					return response;
				};
			},
		});

		const response = await fetch(url);
		await response.text();

		expect([
			response.headers.get("Cache-Control"),
			response.headers.getSetCookie(),
			response.headers.has("X-Request-Id"),
		]).toStrictEqual(["no-store", ["session=1"], true]);
	});

	it("logs no body bytes for the 500 of a HEAD request, because Node sends no body", async () => {
		const { url, linesOf } = await serving({
			plugins: [accessLog(), setsHeader("X-Hooked", "a\nb")],
		});

		const response = await fetch(url, { method: "HEAD" });

		expect(response.status).toBe(500);

		await vi.waitFor(() => {
			expect(linesOf("request")).toHaveLength(1);
		});

		expect(linesOf("request")[0]?.attributes).toMatchObject({
			"http.status_code": 500,
			"network.bytes_written": 0,
		});
	});

	it("sends a whole body from its kept bytes, with its Content-Length and its byte count, and reads nothing from it", async () => {
		const kept = encoder.encode(page);
		const bodies: ReadableStream<Uint8Array>[] = [];
		const { url, linesOf } = await serving({
			render: async () => {
				const body = wholeBody(kept);
				bodies.push(body);
				return new Response(body, { headers: { "Content-Type": "text/html" } });
			},
		});

		const response = await get(url);
		const sent = await bodyOf(response);

		expect(response.headers["content-length"]).toBe(String(kept.byteLength));
		expect(response.headers["transfer-encoding"]).toBeUndefined();
		expect(sent.toString()).toBe(page);
		// Why: a body that a reader read has no bytes for a writer.
		expect(bodies.map((body) => wholeBytes(body))).toStrictEqual([kept]);

		await vi.waitFor(() => {
			expect(linesOf("request")).toHaveLength(1);
		});

		expect(linesOf("request")[0]?.attributes).toMatchObject({
			"network.bytes_written": kept.byteLength,
		});
	});

	it("sends each byte of a whole body that is larger than the socket takes in one write", async () => {
		const kept = new Uint8Array(1024 * 1024).map((_, index) => index % 251);
		const url = await listening(
			async () =>
				new Response(wholeBody(kept), { headers: { "Content-Type": "application/wasm" } }),
		);

		const response = await get(url);
		const sent = await bodyOf(response);

		expect(response.headers["content-length"]).toBe(String(kept.byteLength));
		expect(sent.equals(kept)).toBe(true);
	});

	it("sends the bytes of the stage that changed a whole body, and leaves the kept bytes as they are", async () => {
		const kept = encoder.encode("<p>kept</p>");
		const shouts: Plugin = {
			name: "shouts",
			middleware: async (context, next) => {
				await next();
				const upper = new TransformStream<Uint8Array, Uint8Array>({
					transform(chunk, controller) {
						controller.enqueue(encoder.encode(new TextDecoder().decode(chunk).toUpperCase()));
					},
				});
				context.res = new Response(context.res.body?.pipeThrough(upper), context.res);
			},
		};
		const url = await listening(
			async () => new Response(wholeBody(kept), { headers: { "Content-Type": "text/html" } }),
			[shouts],
		);

		const first = await fetch(url);
		const second = await fetch(url);

		expect([await first.text(), await second.text()]).toStrictEqual(["<P>KEPT</P>", "<P>KEPT</P>"]);
		expect(new TextDecoder().decode(kept)).toBe("<p>kept</p>");
	});

	it("gives a wrapper of the Node.js response a copy of a whole body, so a wrapper that changes its chunk leaves the next response whole", async () => {
		const kept = encoder.encode("<p>kept</p>");
		// Why in place: a wrapper that changes the chunk that it gets must not change the kept bytes.
		const blanks = (chunk: unknown) => {
			if (chunk instanceof Uint8Array) {
				chunk.fill(0x20);
			}
		};
		const wraps: Plugin = {
			name: "wraps",
			middleware: async (context, next) => {
				const { outgoing }: NodeBindings = context.env;
				if (outgoing instanceof ServerResponse && context.req.header("X-Wrap") != null) {
					Object.assign(outgoing, {
						write: (...args: unknown[]): unknown => {
							blanks(args[0]);
							return Reflect.apply(nodeWrite, outgoing, args);
						},
						end: (...args: unknown[]): unknown => {
							blanks(args[0]);
							return Reflect.apply(nodeEnd, outgoing, args);
						},
					});
				}
				await next();
			},
		};
		const url = await listening(
			async () => new Response(wholeBody(kept), { headers: { "Content-Type": "text/html" } }),
			[wraps],
		);

		const wrapped = await fetch(url, { headers: { "X-Wrap": "1" } });
		const next = await fetch(url);

		expect([await wrapped.text(), await next.text()]).toStrictEqual([
			" ".repeat(kept.byteLength),
			"<p>kept</p>",
		]);
		expect(new TextDecoder().decode(kept)).toBe("<p>kept</p>");
	});

	it("answers 500 for a whole body that does not match its Content-Length", async () => {
		const url = await listening(
			async () =>
				new Response(wholeBody(encoder.encode("0123456789")), {
					headers: { "Content-Type": "text/plain", "Content-Length": "4" },
				}),
			[],
		);

		const response = await fetch(url);

		expect([response.status, await response.text()]).toStrictEqual([500, "Internal Server Error"]);
	});

	it("sends the headers of a whole body to a HEAD request, with no body", async () => {
		const kept = encoder.encode(page);
		const url = await listening(
			async () => new Response(wholeBody(kept), { headers: { "Content-Type": "text/html" } }),
			[],
		);

		const response = await fetch(url, { method: "HEAD" });

		expect([
			response.status,
			response.headers.get("Content-Type"),
			await response.text(),
		]).toStrictEqual([200, "text/html", ""]);
	});

	it("logs a header hook that throws once on a page that it would gzip", async () => {
		const { url, linesOf } = await serving({
			plugins: [requestId(), accessLog(), streamingCompress(), throwsInHook],
		});

		const response = await get(url, { "Accept-Encoding": "gzip" });
		await bodyOf(response);

		expect(response.statusCode).toBe(500);

		await vi.waitFor(() => {
			expect(linesOf("request")).toHaveLength(1);
		});

		expect(linesOf("unhandled error")).toHaveLength(1);
	});
});
