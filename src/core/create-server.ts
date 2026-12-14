import { Hono } from "hono";
import type { Context, Handler, Next } from "hono";
import type { ErrorHandler, HTTPResponseError } from "hono/types";
import { asError, hookSink, jsonSink, requestLogger, textSink } from "./log.js";
import { accessLog } from "./plugins/access-log.js";
import type { AccessLogOptions } from "./plugins/access-log.js";
import { bodyLimit } from "./plugins/body-limit.js";
import { buildId } from "./plugins/build-id.js";
import type { BuildIdOptions } from "./plugins/build-id.js";
import { errors } from "./plugins/errors.js";
import type { ErrorsOptions } from "./plugins/errors.js";
import { health } from "./plugins/health.js";
import type { HealthOptions } from "./plugins/health.js";
import { noindex } from "./plugins/noindex.js";
import type { NoindexOptions } from "./plugins/noindex.js";
import { privateDocuments } from "./plugins/private-documents.js";
import { redirects } from "./plugins/redirects.js";
import type { RedirectRule } from "./plugins/redirects.js";
import { contentSecurityPolicy, securityHeaders } from "./plugins/security-headers.js";
import type {
	ContentSecurityPolicyOptions,
	SecurityHeadersOptions,
} from "./plugins/security-headers.js";
import { requestId } from "./plugins/request-id.js";
import type { RequestIdOptions } from "./plugins/request-id.js";
import type { RuntimeEnv } from "./plugins/runtime-env.js";
import { assets, prerendered } from "./plugins/static.js";
import type { PrerenderedOptions } from "./plugins/static.js";
import { streamingCompress } from "./plugins/streaming-compress.js";
import { trailingSlash } from "./plugins/trailing-slash.js";
import type { TrailingSlash } from "./plugins/trailing-slash.js";
import { checkOptionPlugins, perRequestHeadersOf, presenceHeadersOf } from "./plugin-options.js";
import { checkCount, MAX_TIMER_MS } from "./check-count.js";
import { documentHeadStage } from "./document-head.js";
import { releaseContext, setProcessSink, withRequestContext } from "./request-context.js";
import { finishResponse } from "./response-edge.js";
import { settlesWithin } from "./settles-within.js";
import { createShutdownState } from "./shutdown.js";
import type {
	AppServerEnv,
	FetchHandler,
	FrameworkRuntime,
	HeaderHook,
	Listener,
	LogOptions,
	LogSink,
	Mode,
	Plugin,
	RequestScope,
	RequestStore,
	SentResponse,
	ServerEnv,
	SetupInfo,
} from "./types.js";

/** The response for `error`, as `onError` gives it for a stage that throws. */
function answerError(error: Error | HTTPResponseError, context: Context<AppServerEnv>): Response {
	// Why no `instanceof`: the app's routes can throw an `HTTPException` from another copy of Hono.
	if ("getResponse" in error && typeof error.getResponse === "function") {
		const response: unknown = error.getResponse();
		if (response instanceof Response) {
			return response;
		}
	}
	context.get("logger").error("unhandled error", { error });
	return context.text("Internal Server Error", 500);
}

/**
 * The app's `onError` handler, with a 500 for an error that `handler` returns
 * no `Response` for. Why: Hono turns a falsy response into an empty 200, so
 * such a handler would answer each of those errors with a 200.
 */
function checkedOnError(handler: ErrorHandler<AppServerEnv>): ErrorHandler<AppServerEnv> {
	return async (error, context) => {
		// Why the cast: the type says `Response`, but a handler in JavaScript can return each value.
		const answer = (await handler(error, context)) as Response | undefined;
		if (answer) {
			return answer;
		}
		return answerError(
			new TypeError(
				"The app's onError returned no Response. It must return a Response for each error.",
				{ cause: error },
			),
			context,
		);
	};
}

/**
 * Throws for a `plugins` value that is not a list, and for an entry of it that
 * is a function, a list, a promise, or not an object, so a wrong plugin list
 * stops startup. Why: such an entry has no `middleware`, so the server would
 * start and never run it. Why `unknown`: the `Plugin` type rejects these
 * values, but a build can skip the type check, as Vite's does.
 */
function checkPluginObjects(plugins: unknown): void {
	if (!Array.isArray(plugins)) {
		throw new TypeError(
			"plugins is not a list of plugins. Give a list, such as defaultPlugins() or [requestId()].",
		);
	}
	// Why the type: `Array.isArray` gives each entry the type `any`.
	const entries: readonly unknown[] = plugins;
	for (const [index, plugin] of entries.entries()) {
		if (typeof plugin === "function") {
			const value = plugin.name === "" ? "a function" : `the function ${plugin.name}`;
			throw new TypeError(
				`plugins[${index}] is ${value}, not a plugin. Call a plugin factory, such as requestId(). Put a Hono middleware in a plugin, such as { name: "auth", middleware: basicAuth() }.`,
			);
		}
		if (typeof plugin !== "object" || plugin == null) {
			throw new TypeError(
				`plugins[${index}] is ${String(plugin)}, not a plugin. Remove it. To add a plugin on a condition, spread a list: ...(condition ? [plugin] : []).`,
			);
		}
		if (Array.isArray(plugin)) {
			throw new TypeError(
				`plugins[${index}] is a list, not a plugin. Spread the list, such as ...defaultPlugins().`,
			);
		}
		if ("then" in plugin && typeof plugin.then === "function") {
			throw new TypeError(
				`plugins[${index}] is a promise, not a plugin. Wait for the plugin with await, such as await auth().`,
			);
		}
	}
}

/**
 * Answers a request that no plugin or route answers. Why at module scope: a
 * function made in `prepare` keeps the `SetupInfo`, and so the script hashes
 * of each page, for the life of the server.
 */
// oxlint-disable-next-line typescript/promise-function-async -- Hono awaits the framework's promise.
const frameworkRoute: Handler<AppServerEnv> = (context) =>
	context.env.framework.fetch(context.req.raw, context);

// Why a WeakMap: only this copy of the package reads an app's internals, through `createEntry`.
const appInternals = new WeakMap<AppServer, ServerInternals>();

/** A Hono app from {@link createServer}. Add routes to it before you export it. */
export type AppServer = Hono<AppServerEnv>;

/** A server that listens. */
type RunningServer = {
	/** The URL of each listener. */
	urls: readonly string[];
	/**
	 * Marks the server as not ready, and waits for the shutdown delay. Then it
	 * aborts `shutdownSignal()` and runs each plugin's `onShutdown` while the
	 * listeners stop and drain open requests. Both stop at the deadline.
	 */
	shutdown: () => Promise<void>;
};

/** What `createEntry` calls on an app. */
export type ServerInternals = {
	logger: LogSink;
	/** The request headers whose presence alone changes the answer of a plugin. See `presenceHeaders`. */
	presenceHeaders: readonly string[];
	/** The response headers that a plugin gives a new value for each request. See `perRequestHeaders`. */
	perRequestHeaders: readonly string[];
	/** Runs each plugin's `setup` once and adds the framework handler after the app's routes. */
	prepare: (info: SetupInfo) => Promise<void>;
	/**
	 * Starts the app's listeners, else `defaultListeners`, the host's. Call
	 * `prepare` first. Throws when neither has a listener.
	 */
	listen: (
		framework: FrameworkRuntime,
		defaultListeners: readonly Listener[] | undefined,
	) => Promise<RunningServer>;
	/** Runs each plugin's `onShutdown` once, and stops waiting for them at the shutdown deadline. */
	stopPlugins: () => Promise<void>;
	/** Sets the storage for `requestContext()` in this app's requests. `createEntry` sets the host's. */
	setRequestStore: (store: RequestStore | undefined) => void;
};

/** Why 10 MiB: a form or an avatar upload fits, and a body cannot fill the memory. */
const DEFAULT_BODY_LIMIT = 10 * 1024 * 1024;

/** Options for {@link defaultPlugins}. */
export type DefaultPluginsOptions = {
	/**
	 * The options of the liveness and readiness probes. `false` turns them
	 * off, such as for an app with its own `/livez` route. See {@link health}.
	 * @default {}
	 */
	health?: HealthOptions | false;
	/**
	 * The options of the request ID of each request. See {@link requestId}.
	 * @default {}
	 */
	requestId?: RequestIdOptions;
	/**
	 * The options of the log line of each request. See {@link accessLog}.
	 * @default {}
	 */
	accessLog?: AccessLogOptions;
	/**
	 * The options of the files of the client build, such as `headers`, `skip`,
	 * and `markdownTwins`. See {@link prerendered}.
	 * @default {}
	 */
	prerendered?: PrerenderedOptions;
	/**
	 * Redirects from old URL paths to new URLs. They run before
	 * `trailingSlash`, so an old URL gets one redirect. See {@link redirects}.
	 */
	redirects?: readonly RedirectRule[];
	/**
	 * How a page URL ends. Set the same mode in the framework's router when it
	 * has one, else the redirects loop. See {@link trailingSlash}.
	 * @default "never"
	 */
	trailingSlash?: TrailingSlash;
	/**
	 * The largest request body, in bytes. A larger body gets a 413. `false`
	 * turns the limit off. See {@link bodyLimit}.
	 * @default 10485760 (10 MiB)
	 */
	bodyLimit?: number | false;
	/**
	 * The options of the security headers. `false` turns them off. See
	 * {@link securityHeaders}.
	 * @default {}
	 */
	securityHeaders?: SecurityHeadersOptions | false;
	/**
	 * Sets `X-Robots-Tag: noindex, nofollow` on each response, such as on a
	 * preview deploy. The options decide for each request. See {@link noindex}.
	 * @default false
	 */
	noindex?: boolean | NoindexOptions;
	/**
	 * The options of the build ID on each document and data response. `false`
	 * turns it off. See {@link buildId}.
	 * @default {}, with the ID that the `appServer` Vite plugin derives from the client build
	 */
	buildId?: BuildIdOptions | false;
	/**
	 * Gives each error of the app to one sink: the reports of the client
	 * code, and the 5xx failures of the server. `true` uses the default
	 * options. See {@link errors}.
	 * @default false
	 */
	errors?: boolean | ErrorsOptions;
	/**
	 * The options of the `Content-Security-Policy` of each HTML document. It
	 * has no default. See {@link contentSecurityPolicy}.
	 */
	contentSecurityPolicy?: ContentSecurityPolicyOptions;
	/**
	 * The plugin from `runtimeEnv(schema)`. It writes the public values into
	 * each HTML document, prerendered pages included.
	 */
	env?: RuntimeEnv<unknown>;
	/**
	 * The app's own plugins that see every response, prerendered pages
	 * included, such as an auth check. They go after the plugins of the
	 * options above and before the static stages.
	 */
	beforeStatic?: readonly Plugin[];
};

/**
 * The default pipeline, in order: `health`, `requestId`, `accessLog`,
 * `streamingCompress`, `securityHeaders`, `bodyLimit`, `errors` (when
 * set), `noindex` (when set), `buildId`, `contentSecurityPolicy` (when set), `env` (when set), the
 * `beforeStatic` plugins, `assets`, `redirects` (when the option has rules),
 * `trailingSlash`, `prerendered`, and `privateDocuments`. It is a plain
 * array, so an app can filter it or splice into it. To find a plugin in the
 * array, compare its `name`: the name of its function in kebab-case, such as
 * `streaming-compress`. A filter on a name that no plugin has removes nothing.
 *
 * @example
 * createServer({
 * 	plugins: defaultPlugins({ env, noindex: process.env.PREVIEW === "1", health: { ready: async () => db.ping() } }),
 * });
 *
 * @example
 * // Behind a proxy that compresses each response.
 * createServer({
 * 	plugins: defaultPlugins().filter((plugin) => plugin.name !== "streaming-compress"),
 * });
 */
export function defaultPlugins(options: DefaultPluginsOptions = {}): Plugin[] {
	const maxBytes = options.bodyLimit ?? DEFAULT_BODY_LIMIT;
	return [
		// Why first: a probe skips the access log, and a load balancer gets its answer with no other work.
		...(options.health === false ? [] : [health(options.health)]),
		requestId(options.requestId),
		accessLog(options.accessLog),
		streamingCompress(),
		// Why before `bodyLimit`: its 413 must also get the security headers.
		...(options.securityHeaders === false ? [] : [securityHeaders(options.securityHeaders)]),
		...(maxBytes === false ? [] : [bodyLimit({ maxBytes })]),
		// Why here: its answers get the request ID, the access log line, and the security headers,
		// a report runs no later stage, and it sees the failures of each later stage.
		...(options.errors == null || options.errors === false
			? []
			: [options.errors === true ? errors() : errors(options.errors)]),
		// Why before the static stages: these plugins must see the prerendered pages. Why before
		// `beforeStatic`: an app plugin, such as an auth check, then gets the CSP nonce, and its own
		// responses get these headers. Their order among themselves changes no response.
		...(options.noindex == null || options.noindex === false
			? []
			: [options.noindex === true ? noindex() : noindex(options.noindex)]),
		...(options.buildId === false ? [] : [buildId(options.buildId)]),
		...(options.contentSecurityPolicy == null
			? []
			: [contentSecurityPolicy(options.contentSecurityPolicy)]),
		...(options.env == null ? [] : [options.env]),
		...(options.beforeStatic ?? []),
		assets(),
		...(options.redirects == null || options.redirects.length === 0
			? []
			: [redirects(options.redirects, { trailingSlash: options.trailingSlash ?? "never" })]),
		// Why after `assets`: in development, the dev server there answers Vite's paths, such as `/@vite/client`.
		trailingSlash({ mode: options.trailingSlash ?? "never" }),
		prerendered(options.prerendered),
		// Why last: it must see only the responses of the app's routes and the framework.
		privateDocuments(),
	];
}

/** Options for {@link createServer}. */
export type CreateServerOptions = {
	/** @default defaultPlugins() */
	plugins?: readonly Plugin[];
	/**
	 * @default jsonSink(). In `app-server start`, the default writes the text format of the CLI's
	 * lines, because a person reads those lines.
	 */
	logger?: LogSink;
	/**
	 * Hooks that change each log line of the server and of `logger()`, such
	 * as to redact a field.
	 */
	log?: LogOptions;
	/** @default the host's listeners, such as `[tcp()]` on the node host */
	listeners?: readonly Listener[];
	/**
	 * Read the request scheme from `X-Forwarded-Proto`. Set it only behind a
	 * proxy that overwrites that header, else a client can spoof it.
	 * @default false
	 */
	trustForwardedProto?: boolean;
	/**
	 * How many proxies in front of the server add the address they got a
	 * request from to `X-Forwarded-For`. With N, the client address is the
	 * Nth address from the right of that header. A header with fewer
	 * addresses gives its leftmost address. Set it only to the number of
	 * proxies that you run, else a client can spoof its address.
	 * @default 0, the address of the socket
	 */
	trustedProxyHops?: number;
	/**
	 * How long the listeners serve on after a stop signal, before the drain
	 * starts. During this time, the `health` plugin's readiness probe answers
	 * 503, so a load balancer stops sending requests first. The drain deadline
	 * starts after the delay.
	 * @default 0
	 */
	shutdownDelayMs?: number;
	/**
	 * How long open requests get to finish after the drain starts.
	 * @default 10000
	 */
	shutdownDeadlineMs?: number;
};

/**
 * The client address in an `X-Forwarded-For` header, with `hops` trusted
 * proxies, or `undefined` when the header has no address.
 */
function forwardedClient(header: string | undefined, hops: number): string | undefined {
	if (header == null) {
		return undefined;
	}
	let client: string | undefined;
	let remaining = hops;
	let end = header.length;
	while (end > 0 && remaining > 0) {
		const comma = header.lastIndexOf(",", end - 1);
		const address = header.slice(comma + 1, end).trim();
		if (address !== "") {
			client = address;
			remaining -= 1;
		}
		end = comma;
	}
	return client;
}

/**
 * The request with the scheme from `X-Forwarded-Proto`, when that header holds one.
 *
 * @example
 * withForwardedProto(new Request("http://example.com/", { headers: { "X-Forwarded-Proto": "https" } })).url;
 * // => "https://example.com/"
 */
export function withForwardedProto(request: Request): Request {
	const proto = request.headers.get("X-Forwarded-Proto");
	// Why check the scheme first: a new `Request` costs a copy of the request on each call.
	if ((proto !== "http" && proto !== "https") || request.url.startsWith(`${proto}:`)) {
		return request;
	}
	const url = new URL(request.url);
	url.protocol = `${proto}:`;
	// Why copy it first: the Node listener gives a light request, which `new Request` copies only as
	// its first argument. As the second, its getters throw "Illegal invocation".
	const copy = new Request(url, new Request(request));
	// Why: a `Request` cannot hold TRACE, so the Node listener gives a GET request that says TRACE.
	// The copy must say TRACE too, or a GET route answers it.
	if (copy.method !== request.method) {
		Object.defineProperty(copy, "method", { value: request.method });
	}
	return copy;
}

/**
 * Builds an app server: a Hono app that runs the plugins in list order, then
 * the app's own routes, then the framework. It does not listen; the
 * `app-server` CLI starts it.
 *
 * A plugin list with an entry that is not a plugin, a second plugin of one
 * option, or a plugin that the prerendered pages need after `prerendered()`
 * stops startup. The README section "The pipeline" gives each rule.
 *
 * @example
 * // server.ts
 * const app = createServer({ logger: slogSink, plugins: defaultPlugins({ env }) });
 * app.get("/api/status", (context) => context.json({ ok: true }));
 * export default app;
 */
export function createServer({
	plugins = defaultPlugins(),
	logger: appSink,
	log,
	listeners,
	trustForwardedProto = false,
	trustedProxyHops = 0,
	shutdownDelayMs = 0,
	shutdownDeadlineMs = 10_000,
}: CreateServerOptions = {}): AppServer {
	checkPluginObjects(plugins);
	checkOptionPlugins(plugins);
	checkCount("trustedProxyHops", trustedProxyHops);
	checkCount("shutdownDelayMs", shutdownDelayMs, MAX_TIMER_MS);
	checkCount("shutdownDeadlineMs", shutdownDeadlineMs, MAX_TIMER_MS);
	const sink = appSink ?? jsonSink();
	const logger = hookSink(sink, log);
	setProcessSink(logger);
	// Why here and not in `listen`: each app server has its own stop state, and a request with no
	// listener, such as on a serverless host, reads it too.
	const shutdown = createShutdownState();
	const app = new Hono<ServerEnv>();
	// Why keep the handler: a header hook that throws gets the app's `onError` answer, as a stage does.
	let onError: ErrorHandler<AppServerEnv> = answerError;
	const setOnError = app.onError.bind(app);
	setOnError(answerError);
	app.onError = (handler) => {
		onError = checkedOnError(handler);
		return setOnError(onError);
	};
	const answerThrown = async (thrown: unknown, context: Context<AppServerEnv>) =>
		onError(asError(thrown), context);
	let requestStore: RequestStore | undefined;
	// Why production first: a request before the setup, such as in a test of the app alone, must
	// not get the tools of development.
	let mode: Mode = "production";
	if (trustForwardedProto) {
		// Why wrap `fetch`: every plugin and route, not only the framework, must see the trusted scheme.
		const dispatch = app.fetch;
		app.fetch = async (request, ...rest) => dispatch(withForwardedProto(request), ...rest);
	}
	// Why not each plugin: one with only `setup` or `onShutdown` has no work in a request.
	// Why copies: the server reads the `middleware`, the `etagPart`, and the `documentHead` of each
	// plugin one time, here.
	// Why a stage of its own for `documentHead`, before the plugin's stage: the HTML then also goes
	// into a document that the plugin's middleware answers with.
	const stages = plugins.flatMap(({ middleware, etagPart, documentHead }) => [
		...(documentHead == null
			? []
			: [{ middleware: documentHeadStage(documentHead), etagPart: undefined }]),
		...(middleware == null && etagPart == null ? [] : [{ middleware, etagPart }]),
	]);
	type Answer = Awaited<ReturnType<NonNullable<Plugin["middleware"]>>>;
	type Run = {
		context: Context<ServerEnv, string>;
		rest: Next;
		reached: number;
		answer: (response: Answer) => undefined | Promise<void>;
		fail: (error: unknown) => Promise<void>;
	};
	/**
	 * Runs the stage at `index` for the request of `run`. The stage runs each
	 * later stage through its `next`. After the last stage, `run.rest` runs the
	 * app's routes and the framework. `run.reached` is the last stage that
	 * started, so a second `next()` in one stage throws, as in Hono.
	 *
	 * Why not one Hono middleware for each plugin: Hono runs an async function
	 * for each one, and a second one must turn a thrown value that is not an
	 * `Error` into one. This function does both jobs. As Hono does for an
	 * `Error`, it answers each thrown value with `onError` at the stage that
	 * threw, so each earlier plugin sees that answer after its `next()`.
	 */
	// oxlint-disable-next-line typescript/promise-function-async -- one pair of callbacks per request saves an async function's promise at each stage.
	const runStage = (run: Run, index: number): Promise<void> => {
		if (index <= run.reached) {
			return Promise.reject(new Error("next() called multiple times"));
		}
		run.reached = index;
		const { context } = run;
		const stage = stages[index];
		try {
			if (stage == null) {
				// Why discard the value: Hono's `next()` resolves to the context, even when no route answered.
				return run.rest().then(() => undefined, run.fail);
			}
			// Why locals: a call through `stage` makes this copy the `this` of the plugin's function.
			const { middleware, etagPart } = stage;
			const part = etagPart?.();
			if (part != null) {
				context.set("etagParts", [...(context.get("etagParts") ?? []), part]);
			}
			// oxlint-disable-next-line typescript/promise-function-async -- `runStage` already returns a promise.
			const next = () => runStage(run, index + 1);
			const pending = middleware == null ? next() : middleware(context, next);
			return Promise.resolve(pending).then(run.answer, run.fail);
		} catch (error) {
			return run.fail(error);
		}
	};
	app.use(async (context, next) => {
		const requestLog = requestLogger(logger, context);
		context.set("logger", requestLog);
		context.set("mode", mode);
		context.set("shutdown", shutdown);
		const remoteAddress = context.env?.remoteAddress;
		context.set(
			"clientAddress",
			trustedProxyHops === 0
				? remoteAddress
				: (forwardedClient(context.req.header("X-Forwarded-For"), trustedProxyHops) ??
						remoteAddress),
		);
		// Why lists here: each stage's header hook then changes the head once, where the response
		// leaves, and each report gets the response that leaves.
		const hooks: HeaderHook[] = [];
		const reports: ((sent: SentResponse) => void)[] = [];
		context.set("headerHooks", hooks);
		context.set("sentReports", reports);
		const given = context.env?.edge;
		// Why claim before the stages: a request that the app sends through itself again with `context.env`
		// gets the same edge, and must change its own response.
		const edge = given?.claim(requestLog) === true ? given : undefined;
		const scope: RequestScope = { context, values: undefined };
		// Why finish in the request context: a header hook can read `requestContext()`.
		await withRequestContext(requestStore, scope, async () => {
			const fail = async (error: unknown) => {
				context.error = asError(error);
				context.res = await onError(context.error, context);
			};
			const answer = (response: Answer): undefined | Promise<void> => {
				// Why a truthy test: as in Hono, a value such as `false` from `allowed && next()` is no answer.
				// Why `finalized`: a response that a stage returns after its `next()` does not replace the answer.
				if (response && !context.finalized) {
					try {
						context.res = response;
					} catch (error) {
						return fail(error);
					}
				}
				return undefined;
			};
			await runStage({ context, rest: next, reached: -1, answer, fail }, 0);
			// Why here: Hono makes this check after this stage returns. By then, with no edge, the
			// header hooks have made an empty 200 the response of the request.
			if (!context.finalized) {
				context.res = await answerThrown(
					new Error(
						"The request has no answer. A middleware must return a Response or call `await next()`.",
					),
					context,
				);
			}
			// Why not for each request: with no edge, a report makes the server put a stream around the
			// body, and a request with no report has none.
			if (requestStore != null && (edge != null || reports.length > 0)) {
				reports.push(() => {
					releaseContext(scope, logger, requestLog);
				});
			}
			const finishing = finishResponse(context, { hooks, reports, edge, fail: answerThrown });
			if (finishing != null) {
				await finishing;
			}
		});
		// Why cancel: Hono drops the body of a HEAD response without a cancel, so a stream would run on.
		if (context.req.method === "HEAD") {
			await context.res.body?.cancel();
		}
	});

	let prepared: Promise<void> | undefined;
	let running: RunningServer | undefined;
	let stoppingPlugins: Promise<void> | undefined;
	const internals: ServerInternals = {
		logger,
		presenceHeaders: presenceHeadersOf(plugins),
		perRequestHeaders: perRequestHeadersOf(plugins),
		setRequestStore: (store) => {
			requestStore = store;
		},
		prepare: async (info) => {
			prepared ??= (async () => {
				// Why: a person reads the lines of `app-server start`, so the default sink writes text
				// there, as the CLI's own lines do. An app's own sink does not change.
				if (appSink == null && info.mode === "development") {
					sink.log = textSink().log;
				}
				let devServerTaken = info.mode !== "development";
				// Why a getter: an app plugin that runs the dev server itself must pass, so the check
				// cannot look for the name `assets`.
				const seen: SetupInfo =
					info.mode === "development"
						? {
								...info,
								get devServer() {
									devServerTaken = true;
									return info.devServer;
								},
							}
						: info;
				for (const plugin of plugins) {
					await plugin.setup?.(seen);
				}
				if (!devServerTaken) {
					throw new Error(
						"No plugin runs the dev server, so Vite serves no source module, HMR client, or CSS. Add assets() to the plugin list.",
					);
				}
				// Why after each check: a setup that fails must not leave the mode of development on.
				({ mode } = info);
				app.all("*", frameworkRoute);
			})().catch((error: unknown) => {
				// Why: the next request on a serverless host runs each `setup` again.
				prepared = undefined;
				throw error;
			});
			return prepared;
		},
		listen: async (framework, defaultListeners) => {
			if (running != null) {
				throw new Error("This app server is already listening.");
			}
			const chosen = listeners ?? defaultListeners ?? [];
			if (chosen.length === 0) {
				throw new Error(
					"This app server has no listener: the app sets none, and the host has none. A serverless host calls the entry's `fetch`.",
				);
			}
			let deadlinePassed = false;
			const fetch: FetchHandler = async (request, bindings) => {
				const response = await app.fetch(request, { ...bindings, framework });
				// Why: after the drain deadline, the listener closed the connection, so no one reads this
				// body. A cancel stops its producer, which can otherwise keep the process alive.
				if (deadlinePassed) {
					await response.body?.cancel();
				}
				return response;
			};
			const starts = await Promise.allSettled(
				chosen.map(async (listener) => listener.start(fetch, { trustForwardedProto })),
			);
			const started = starts.flatMap((start) =>
				start.status === "fulfilled" ? [start.value] : [],
			);
			const failed = starts.find((start) => start.status === "rejected");
			if (failed != null) {
				// Why stop the others: the caller gets no handle to stop them.
				await Promise.all(started.map(async (listener) => listener.stop({ deadlineMs: 0 })));
				throw failed.reason;
			}
			const urls = started.map((listener) => listener.url);
			logger.log({ level: "info", message: "listening", attributes: { "app_server.urls": urls } });
			let stopping: Promise<void> | undefined;
			running = {
				urls,
				shutdown: async () => {
					stopping ??= (async () => {
						shutdown.stopping = true;
						if (shutdownDelayMs > 0) {
							logger.log({
								level: "info",
								message: "waiting before the drain",
								attributes: {
									"app_server.delay_ms": shutdownDelayMs,
								},
							});
							await new Promise((resolve) => {
								setTimeout(resolve, shutdownDelayMs);
							});
						}
						logger.log({
							level: "info",
							message: "draining",
							attributes: { "app_server.deadline_ms": shutdownDeadlineMs },
						});
						shutdown.controller.abort();
						let openListeners = started.length;
						const deadline = setTimeout(() => {
							deadlinePassed = true;
							// Why only with an open listener: a plugin that hangs gets its own line.
							if (openListeners > 0) {
								logger.log({
									level: "warn",
									message: "the drain deadline passed with open requests",
									attributes: { "app_server.deadline_ms": shutdownDeadlineMs },
								});
							}
						}, shutdownDeadlineMs);
						// Why at the same time: a plugin that hangs must not keep the listeners open.
						// Why settle all: the process exits after shutdown, so one failed stop must not cut
						// the other stops short.
						const results = await Promise.allSettled([
							internals.stopPlugins(),
							...started.map(async (listener) => {
								try {
									await listener.stop({ deadlineMs: shutdownDeadlineMs });
								} finally {
									openListeners -= 1;
								}
							}),
						]);
						clearTimeout(deadline);
						const rejected = results.find((result) => result.status === "rejected");
						if (rejected != null) {
							throw rejected.reason;
						}
						logger.log({ level: "info", message: "stopped", attributes: {} });
					})();
					return stopping;
				},
			};
			return running;
		},
		stopPlugins: async () => {
			stoppingPlugins ??= (async () => {
				// Why positions: a list can hold one plugin object two times.
				const open = new Set<number>();
				const hooks = (async () => {
					await Promise.all(
						plugins.map(async (plugin, index) => {
							if (plugin.onShutdown == null) {
								return;
							}
							open.add(index);
							try {
								await plugin.onShutdown();
							} catch (error) {
								// Why here: a hook that hangs must not hold back the error of another hook.
								logger.log({
									level: "error",
									message: "plugin shutdown failed",
									attributes: { "app_server.plugin": plugin.name, error: asError(error) },
								});
							}
							open.delete(index);
						}),
					);
				})();
				if (!(await settlesWithin(hooks, shutdownDeadlineMs))) {
					logger.log({
						level: "warn",
						message: "plugin shutdown passed the deadline",
						attributes: {
							"app_server.deadline_ms": shutdownDeadlineMs,
							"app_server.plugins": [...open].map((index) => plugins[index]?.name),
						},
					});
				}
			})();
			return stoppingPlugins;
		},
	};
	appInternals.set(app, internals);
	return app;
}

/** The internals of an app from {@link createServer} of this copy of the package, else `undefined`. */
export function serverInternals(app: AppServer): ServerInternals | undefined {
	return appInternals.get(app);
}
