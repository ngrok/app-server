import type { Context, MiddlewareHandler } from "hono";
import type { ResponseEdge } from "./response-edge.js";
import type { ShutdownState } from "./shutdown.js";

/** A log level the server writes. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/**
 * Where the server writes log lines. Pass the app's own formatter, or use
 * {@link jsonSink}. Attribute names are flat and dotted, such as `http.method`.
 */
export type LogSink = {
	log: (line: LogLine) => void;
};

/** One log line. Attribute names are flat and dotted, such as `http.method`. */
export type LogLine = {
	level: LogLevel;
	message: string;
	attributes: Readonly<Record<string, unknown>>;
};

/** Hooks that change each log line before it goes to the {@link LogSink}. */
export type LogOptions = {
	/**
	 * Gives the attributes of each line, after the server flattens each error.
	 * Use it to add, change, or remove a field, such as to redact a value. It
	 * runs last, so it can also change a request field, such as `http.method`.
	 */
	attributes?: (line: LogLine) => Readonly<Record<string, unknown>>;
	/**
	 * Gives the fields of an attribute whose value is an `Error`. `prefix` is
	 * the attribute name, such as `error`. `fields` holds the default fields,
	 * so the hook can change some of them and keep the rest. A field that the
	 * hook gives does not replace another attribute of the line, such as
	 * `http.method`.
	 */
	error?: (value: {
		error: Error;
		prefix: string;
		fields: Readonly<Record<string, unknown>>;
	}) => Readonly<Record<string, unknown>>;
};

/**
 * A logger with one method for each level. The logger of a request adds the
 * request ID, method, and path to each line. These fields win over a field
 * of the same name that the caller gives.
 */
export type RequestLogger = Record<
	LogLevel,
	(message: string, attributes?: Readonly<Record<string, unknown>>) => void
>;

/** What {@link requestContext} gives for the request that runs. */
export type RequestContext = {
	/** The request ID, when the `requestId` plugin runs. */
	requestId: string | undefined;
	/** The request's logger. Its lines carry the request ID. */
	logger: RequestLogger;
	/** The nonce for the request's inline scripts, when the `contentSecurityPolicy` plugin runs. */
	cspNonce: string | undefined;
	/** The client's IP address, from `X-Forwarded-For` when `trustedProxyHops` is set, else from the socket. */
	clientAddress: string | undefined;
};

/** The server mode. */
export type Mode = "production" | "development";

/**
 * The run side of a framework adapter: the framework that answers each
 * request that no plugin or route answers.
 */
export type FrameworkRuntime = {
	/** A name for logs and errors. */
	name: string;
	/** Renders one request. */
	fetch: (request: Request, context: Context<AppServerEnv>) => Promise<Response>;
	/**
	 * The client build, when the framework knows it. The entry that the Vite
	 * plugin generates gives it instead.
	 */
	clientDirectory?: string;
	/**
	 * The URL paths that the build prerenders, when the framework knows them.
	 * Else production reads the paths that the Vite plugin captured, and
	 * development has none to read.
	 */
	prerenderedPaths?: readonly string[];
	/** Whether a URL path is a data request, such as a React Router `.data` file. */
	isDataRequest?: (path: string) => boolean;
	/** Content types that `mime` does not know, by file extension, such as `{ ".data": "text/x-script" }`. */
	contentTypes?: Readonly<Record<string, string>>;
};

/**
 * What a host knows about a file or a directory under the client build. Why
 * a union: no code reads a size or a time of a directory, so a host gives
 * none.
 */
export type FileInfo =
	| {
			kind: "file";
			/** The size in bytes. */
			size: number;
			mtimeMs: number;
	  }
	| { kind: "directory" };

/** A range of bytes in a file. `start` and `end` are both inclusive. */
export type ByteRange = { start: number; end: number };

/**
 * The files of the client build. Each path is a URL path that the static
 * stages checked: it starts with `/`, and it has no `..`, no `//`, and no
 * `\`.
 */
export type StaticFiles = {
	/**
	 * What is at `path`, or `undefined` when nothing is there. `/` gives the
	 * directory of the client build. If `/` gives `undefined`, the production
	 * server warns at start that it found no client build.
	 */
	stat: (path: string) => Promise<FileInfo | undefined>;
	/**
	 * The bytes of the file at `path`. With `range`, only the bytes from
	 * `start` to `end`, both inclusive. A host must honor `range`, because the
	 * static stages answer a `Range` request with these bytes. Open the file on
	 * the first read. Why: a stage can drop a response that no one reads.
	 */
	open: (
		path: string,
		options?: { range?: ByteRange | undefined },
	) => Promise<ReadableStream<Uint8Array>>;
	/**
	 * A copy whose `stat` answers from a list of the files that it reads once.
	 * The production server uses it, because the client build does not change
	 * while the server runs. Without it, each lookup calls `stat`.
	 */
	snapshot?: () => Promise<StaticFiles>;
};

/**
 * What a {@link RequestStore} holds for one request. A host passes it through
 * and reads no field of it.
 */
export type RequestScope = {
	/** The Hono context of the request, until its response is sent. */
	context: Context<AppServerEnv> | undefined;
	/** The values of the request, when the scope has no `context`. */
	values: RequestContext | undefined;
};

/** Request-scoped storage, such as `AsyncLocalStorage`. */
export type RequestStore = {
	/** Runs `work` with `value` as the stored value. */
	run: <Result>(value: RequestScope, work: () => Result) => Result;
	/** The stored value of the request that runs, else `undefined`. */
	get: () => RequestScope | undefined;
	/**
	 * Captures each store of the async context that runs now, such as with
	 * `AsyncLocalStorage.snapshot()`. Work that the result runs reads the
	 * values of each store as they were at the capture.
	 */
	snapshot?: () => <Result>(work: () => Result) => Result;
};

/** What went out for a response, when it ends or its client goes away. */
export type SentResponse = {
	/**
	 * The status that went out. It differs from the status of the response
	 * when a listener could not send the response, such as a 500 for a header
	 * value that it cannot write.
	 */
	status: number;
	/**
	 * The headers that went out with `status`, after each header hook. Read
	 * them here, not from `context.res`, which can lack the changes of the hooks: on
	 * Node.js and Vercel the hooks change the list that the listener writes,
	 * and Bun empties the headers of a response that it sent.
	 */
	headers: Pick<ResponseHeaders, "get" | "has">;
	/**
	 * The body bytes that went out, after compression. When `aborted` is
	 * true, the client can have got fewer.
	 */
	bytes: number;
	/** Whether the body stopped before its end, such as when the client went away or the body failed. */
	aborted: boolean;
};

/** How a long-lived host stops. A serverless host has none. */
export type Lifecycle = {
	/**
	 * Calls `stop` once when the host must stop, such as on `SIGTERM`. The host
	 * exits when `stop` settles.
	 */
	onStop: (stop: () => Promise<void>) => void;
};

/** A host stream that compresses a byte stream. */
export type CompressStream = (source: ReadableStream<Uint8Array>) => ReadableStream<Uint8Array>;

/** The run side of a host adapter: where the server runs. */
export type HostRuntime = {
	/** The files of the client build at `clientDirectory`, a file path or a `file:` URL. */
	files: (clientDirectory: string) => StaticFiles;
	/**
	 * The listeners when the app sets none. A serverless host has none: it
	 * calls the entry's `fetch` for each request.
	 */
	listeners?: readonly Listener[];
	/** The storage for {@link requestContext}. Without it, `requestContext()` gives `undefined`. */
	storage?: RequestStore;
	/**
	 * Gzips a byte stream and flushes after each chunk. Without it and
	 * `brotli`, `streamingCompress` sends each response as it is.
	 */
	gzip?: CompressStream;
	/**
	 * Compresses a byte stream with brotli and flushes after each chunk.
	 * `streamingCompress` uses it for a client that prefers brotli to gzip.
	 */
	brotli?: CompressStream;
	/**
	 * Where `jsonSink()` and the text sink of development write a line when
	 * they get no `write`, such as the standard output of the process. Without
	 * it, `console.log` writes each line.
	 */
	logWriter?: {
		/**
		 * Takes one line, with the `\n` at its end. It can keep the line, such
		 * as until the end of the turn of the event loop.
		 */
		write: (line: string) => void;
		/**
		 * Writes each line that `write` keeps, at once. The server calls it
		 * after each text line of development, and before a failed `start`
		 * rejects.
		 */
		flush: () => void;
	};
	/**
	 * How the host stops the server that the entry's `start` starts. A host
	 * with `listeners` must give it. Without it, no code can shut the server
	 * down: a stop signal ends the process with no drain and no `onShutdown`.
	 */
	lifecycle?: Lifecycle;
};

/**
 * What a listener passes to the app with each request. A host can add its own
 * values, such as Node's request and response.
 */
export type ListenerBindings = {
	/** The client's IP address, when the runtime knows it. */
	remoteAddress?: string | undefined;
	/**
	 * Given by a listener that writes each response itself, such as the node
	 * listener. See {@link ResponseEdge}.
	 */
	edge?: ResponseEdge | undefined;
	/**
	 * Given by a host that can stop the process after the response, such as
	 * the vercel handler. It keeps the process until `work` settles. Work
	 * that a request starts after its answer, such as the `errors` sink for a
	 * server error, passes its promise here.
	 */
	waitUntil?: ((work: Promise<void>) => void) | undefined;
	[binding: string]: unknown;
};

/** The Hono bindings of an app server: the listener's values and the framework. */
export type ServerBindings = ListenerBindings & {
	framework: FrameworkRuntime;
	/**
	 * Gets the URL path of the client build's file that `prerendered()` sends,
	 * such as `/about/index.html`. Only the build's check of the CDN pages
	 * gives it. Why a binding: each other request then pays one property read.
	 */
	onServedFile?: (path: string) => void;
};

/** The Hono environment of an app server. */
export type AppServerEnv = {
	Bindings: ServerBindings;
	Variables: {
		/** The request ID, set by the `requestId` plugin. */
		requestId?: string;
		logger: RequestLogger;
		/**
		 * Whether the server runs in development, as under `app-server start`,
		 * or in production. The server sets it for each request, so a plugin
		 * that acts in one mode only needs no `setup`.
		 */
		mode: Mode;
		/** The nonce for the request's inline scripts, set by the `contentSecurityPolicy` plugin. */
		cspNonce?: string;
		/**
		 * The URL path of the client build's HTML file that the response sends,
		 * such as `/about/index.html`. The static stages set it, for a 304 too.
		 */
		staticDocument?: string;
		/**
		 * The hashes of the inline scripts of an HTML file that the dev server
		 * sends as it is on disk, such as a file of Vite's public directory. The
		 * dev server stage sets it, for a 304 too.
		 */
		documentScriptHashes?: readonly string[];
		/**
		 * The route pattern that the framework matched, such as
		 * `/domains/:domainId`. The framework adapter sets it, and the access log
		 * writes it as `http.route`.
		 */
		routePattern?: string;
		/**
		 * Reports a server error that the framework caught and answered itself.
		 *
		 * Examples are a loader error that React Router renders in an error
		 * boundary, and an error in a streamed boundary after the answer started.
		 * The `errors` plugin sets it before its `next()`. The framework adapter
		 * calls it for each error, whatever the status of the answer, and not for
		 * an answer to the client, such as a 404.
		 */
		reportFrameworkError?: (error: unknown) => void;
		/** The build that the `buildId` plugin sends. The plugin sets it before its `next()`. */
		buildId?: string | undefined;
		/** The client's IP address. See `trustedProxyHops` on `createServer`. */
		clientAddress?: string | undefined;
		/** Attributes that each log line of the request carries, such as the trace IDs from the `requestId` plugin. */
		logAttributes?: Readonly<Record<string, unknown>>;
		/**
		 * Whether a stage that the request passed changes the bytes of an HTML
		 * body. The stage sets it before its `next()`. The static stages then
		 * send an HTML file as it is on disk: not its compressed copy, and with
		 * no `Content-Length`, no ETag, and no 304. A `documentHead` does not
		 * set it: its pages keep their ETag.
		 */
		rewritesHtml?: boolean;
	};
};

/**
 * The Hono environment that the server reads: {@link AppServerEnv} and the
 * values of a request that the server owns. Why not in `AppServerEnv`: an app
 * that sets one of the lists loses the header hooks or the reports of its
 * response, such as `Cache-Control: private` and the access log line.
 */
export type ServerEnv = {
	Bindings: ServerBindings;
	Variables: AppServerEnv["Variables"] & {
		/**
		 * The `etagPart` of each plugin that the request passed, in order. The
		 * static stages add them to each file's ETag.
		 */
		etagParts?: readonly string[];
		/**
		 * The HTML that the stage of each `documentHead` adds to the HTML pages
		 * of the request, in the order of the stages. The static stages add it
		 * to the ETag of an HTML file, and not to the ETag of another file.
		 */
		addedToPages?: readonly string[];
		/** The header hook of each stage that the request passed, in order. See {@link HeaderHook}. */
		headerHooks?: HeaderHook[];
		/** The reports of `onResponseSent` for the request. */
		sentReports?: ((sent: SentResponse) => void)[];
		/** The stop state of the app server that serves the request. */
		shutdown?: ShutdownState;
	};
};

/** The headers of a response, for a {@link HeaderHook}. */
export type ResponseHeaders = {
	get: (name: string) => string | null;
	has: (name: string) => boolean;
	set: (name: string, value: string) => undefined;
	append: (name: string, value: string) => undefined;
	delete: (name: string) => undefined;
};

/**
 * A change to the headers of a response, from a stage that runs before the
 * response. In an app server, it changes the head once, where the response
 * leaves, after the code that each stage runs after its `next()`: the hook of
 * an inner stage runs first, so an outer stage has the last word. A hook that
 * throws gets the answer of the app's `onError`, as a stage that throws does.
 * A dev server middleware that sends its own response runs the hooks before
 * it sends the head.
 *
 * The static stages, `streamingCompress`, and the stage of a `documentHead`
 * also run the hooks on a view of the headers, to read the headers that
 * leave. So a hook can run more than one time for one request: each run
 * must give the same headers and do nothing else, such as log, count, or
 * store a value. A view run can come
 * before the code that a stage runs after its `next()`, and a throw in it
 * changes nothing.
 */
// Why `undefined`, not `void`: an async hook would run after the head goes out, so its headers would be lost.
export type HeaderHook = (headers: ResponseHeaders) => undefined;

/** The request handler that a listener calls. */
export type FetchHandler = (
	request: Request,
	bindings?: ListenerBindings,
) => Response | Promise<Response>;

/** What a plugin learns at startup, before the first request. */
export type SetupInfo = {
	/** The files of the client build. */
	files: StaticFiles;
	/** The headers of each prerendered file, by URL path, that the Vite plugin captured. */
	capturedHeaders: ReadonlyMap<string, Readonly<Record<string, string>>>;
	/**
	 * The base64 `SHA-256` of each inline script of each HTML file in the client
	 * build, by the file's URL path, that the Vite plugin recorded.
	 */
	scriptHashes: ReadonlyMap<string, readonly string[]>;
	/**
	 * The ID of the client build that the Vite plugin derived. It is
	 * `undefined` in development and for a build with no build manifest.
	 */
	buildId: string | undefined;
	/** Whether a URL path is a data request of the framework. */
	isDataRequest: (path: string) => boolean;
	/** Content types of the framework's files that `mime` does not know, by file extension. */
	contentTypes: Readonly<Record<string, string>>;
	/** The host's gzip stream, when it has one. */
	gzip: CompressStream | undefined;
	/** The host's brotli stream, when it has one. */
	brotli?: CompressStream | undefined;
	/** The server's logger. Its lines carry no request fields. */
	logger: RequestLogger;
} & (
	| {
			mode: "production";
			/** The URL paths that the build prerendered. */
			prerenderedPaths: readonly string[];
			/** The URL path of the hashed files of the client build, such as `/assets/`. */
			assetsPath: string;
	  }
	| {
			mode: "development";
			/**
			 * The dev server as a pipeline stage. It serves source modules, HMR, and CSS. One plugin
			 * must take it, as `assets()` does. The setup throws when no plugin reads it.
			 */
			devServer: MiddlewareHandler<AppServerEnv>;
			/**
			 * The URL paths that the build will prerender, or `undefined` when the
			 * framework finds them only during the build, as TanStack Start does.
			 */
			prerenderedPaths: readonly string[] | undefined;
	  }
);

/**
 * One step of the request pipeline. Plugins run in list order, so the order is
 * the contract.
 *
 * @example
 * const livez: Plugin = {
 * 	name: "livez",
 * 	middleware: async (context, next) => (context.req.path === "/livez" ? context.text("ok") : next()),
 * };
 */
export type Plugin = {
	/** A name for logs and errors. An app finds the plugin in a list by it, such as in `defaultPlugins()`. */
	name: string;
	/** The Hono middleware for this step. */
	middleware?: MiddlewareHandler<AppServerEnv>;
	/**
	 * Runs once before the server takes requests. A thrown error stops startup.
	 * On a serverless host, a thrown error fails the request, and the next
	 * request runs each `setup` again. Take the values that you need from
	 * `info`: a function that keeps `info` keeps each field of it in memory,
	 * such as the script hashes of each page.
	 */
	setup?: (info: SetupInfo) => void | Promise<void>;
	/** Runs at shutdown while the listeners drain. The server stops waiting for it at the drain deadline. */
	onShutdown?: () => void | Promise<void>;
	/**
	 * A value that this plugin's changes to a response depend on, such as the
	 * build ID it sends in a header. The server adds it to the ETag of each
	 * static file that the request reaches after this plugin, so a 304 never
	 * keeps a response made with an old value. Return `undefined` when the
	 * plugin changes nothing.
	 */
	etagPart?: () => string | undefined;
	/**
	 * HTML for the head of a document, such as a `<script>` or a `<meta>` tag.
	 * The server puts it directly before the first `</head>` of each HTML
	 * document that this plugin's middleware and the later stages answer with,
	 * prerendered or rendered. So the HTML of a later plugin comes first in
	 * the document. Return `undefined` to add nothing.
	 *
	 * It runs for each request, before the later stages, so it reads the
	 * request and not the response. The server does not escape the HTML. The
	 * server removes the `Content-Length` of a document that gets it. A
	 * prerendered page keeps an ETag, which changes with the HTML, and its
	 * 304. A rendered document loses its ETag. A response with a
	 * `Content-Encoding` or a `Content-Range` does not change, and a
	 * prerendered page then loses its ETag.
	 */
	documentHead?: (document: { context: Context<AppServerEnv> }) => string | undefined;
	/**
	 * Never set it. Why: each function has a `name`, so without this field the
	 * compiler takes a Hono middleware, or a plugin factory that the app did
	 * not call, as a plugin.
	 */
	call?: never;
};

/** A running listener. */
export type StartedListener = {
	/** The URL the listener answers on. */
	url: string;
	/**
	 * Stops new connections and waits for open requests. At the deadline, it
	 * closes the connections that are still open.
	 */
	stop: (options: { deadlineMs: number }) => Promise<void>;
};

/**
 * How the server receives connections, separate from the request pipeline.
 *
 * @example
 * createServer({ listeners: [tcp({ idleTimeoutMs: 120_000 })] });
 */
export type Listener = {
	start: (fetch: FetchHandler, options?: ListenerStartOptions) => Promise<StartedListener>;
};

/** What the server tells a listener when it starts it. */
export type ListenerStartOptions = {
	/**
	 * The `trustForwardedProto` of the server. A listener that builds each
	 * request itself can then take the scheme from `X-Forwarded-Proto` at once,
	 * so the server copies no request to change it.
	 * @default false
	 */
	trustForwardedProto?: boolean;
};
