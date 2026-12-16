import type { Context, MiddlewareHandler, Next } from "hono";
import {
	bodyHooks,
	builtInHeaderHookPlace,
	headerList,
	hookedView,
	replaceResponse,
	writableHeaders,
} from "./header-hook.js";
import { addsToPages } from "./static-files.js";
import type { AppServerEnv, Plugin, ServerEnv } from "./types.js";

// The `documentHead` of a plugin: the search for the end of an HTML head, the stream that adds
// HTML before it, and the stage that runs them for a plugin.

/** The search for `</head>` stops after this many bytes, so the rest of a long body costs no search. */
const HEAD_SEARCH_LIMIT = 1_048_576;

const encoder = new TextEncoder();

/** `</head>` in lowercase and in uppercase. Why both: HTML reads a tag name in each letter case. */
const HEAD_END = encoder.encode("</head>");
const HEAD_END_UPPER = encoder.encode("</HEAD>");

const NO_BYTES = new Uint8Array(0);

/** A 32-bit word with 1 in each of its four bytes. */
const EACH_BYTE = 0x01_01_01_01;

/**
 * Whether one of the four bytes of `word` is `<`, which is byte 60. Why bit
 * operations: with two of these tests for each 8 bytes, the search of a head
 * with 30 KB of inline CSS takes 5.5 µs. A loop that tests each byte takes
 * 26 µs (Node.js 26, Apple M3 Max).
 */
function hasLessThan(word: number): boolean {
	// oxlint-disable-next-line no-bitwise -- the XOR makes each `<` byte zero.
	const zeroed = word ^ (60 * EACH_BYTE);
	// oxlint-disable-next-line no-bitwise -- this is not zero only for a word with a zero byte.
	return ((zeroed - EACH_BYTE) & ~zeroed & (128 * EACH_BYTE)) !== 0;
}

/**
 * Whether `</head>` starts at `start` in `bytes`. It is also `true` when
 * `bytes` ends inside the tag, because the next chunk can have the rest.
 */
function startsHeadEnd(bytes: Uint8Array, start: number): boolean {
	const length = Math.min(HEAD_END.length, bytes.length - start);
	for (let offset = 0; offset < length; offset += 1) {
		const byte = bytes[start + offset];
		if (byte !== HEAD_END[offset] && byte !== HEAD_END_UPPER[offset]) {
			return false;
		}
	}
	return true;
}

/**
 * The index of the first `</head>` in `bytes`. With none, it gives the index
 * of a `</head>` that the end of `bytes` cuts, else `bytes.length`.
 */
function headEndIndex(bytes: Uint8Array): number {
	const { length } = bytes;
	const words = new DataView(bytes.buffer, bytes.byteOffset, length);
	const lastStep = length - 8;
	let index = 0;
	while (index < length) {
		while (
			index <= lastStep &&
			!hasLessThan(words.getUint32(index)) &&
			!hasLessThan(words.getUint32(index + 4))
		) {
			index += 8;
		}
		for (const end = Math.min(index + 8, length); index < end; index += 1) {
			if (startsHeadEnd(bytes, index)) {
				return index;
			}
		}
	}
	return length;
}

/** The bytes of `parts` in one new array. */
function joined(...parts: Uint8Array[]): Uint8Array {
	let size = 0;
	for (const part of parts) {
		size += part.length;
	}
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const part of parts) {
		bytes.set(part, offset);
		offset += part.length;
	}
	return bytes;
}

/**
 * `chunk` as a `Uint8Array` of the same bytes. Why: Bun also takes a body
 * chunk that is an `ArrayBuffer` or another view of one, and the search
 * reads the bytes of a `Uint8Array`.
 */
function asBytes(chunk: unknown): Uint8Array {
	if (chunk instanceof Uint8Array) {
		return chunk;
	}
	if (ArrayBuffer.isView(chunk)) {
		return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
	}
	if (chunk instanceof ArrayBuffer) {
		return new Uint8Array(chunk);
	}
	throw new TypeError("A response body gave a chunk that is not bytes.");
}

/**
 * `body` with `html` before its first `</head>`, in any letter case. It
 * changes no other byte, so a document that is not UTF-8 stays whole. It
 * holds only the end of a chunk that can start `</head>`, 6 bytes at most,
 * so each chunk goes out when it comes.
 */
function injectBeforeHeadEnd(
	body: ReadableStream<Uint8Array>,
	html: Uint8Array,
): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	let searching = true;
	let searched = 0;
	/** The end of the chunks so far, when the next chunk can complete a `</head>` that starts there. */
	let held: Uint8Array = NO_BYTES;
	/** The bytes to send for `chunk` while the search goes on. */
	const search = (chunk: Uint8Array): Uint8Array => {
		const bytes = held.length === 0 ? chunk : joined(held, chunk);
		const index = headEndIndex(bytes);
		searched += chunk.length;
		if (index + HEAD_END.length <= bytes.length) {
			searching = false;
			held = NO_BYTES;
			// Why one chunk: a body of one chunk stays one, which the server sends with its length.
			return joined(bytes.subarray(0, index), html, bytes.subarray(index));
		}
		searching = searched <= HEAD_SEARCH_LIMIT;
		// Why a copy: the reader of the chunk can change or move its bytes. Why not `slice`: on a
		// Node.js `Buffer`, it gives a view of the same bytes.
		held = searching ? joined(bytes.subarray(index)) : NO_BYTES;
		return bytes.subarray(0, bytes.length - held.length);
	};
	// Why not `pipeThrough`: a pipe reads the source before the client reads. On Node.js 26, a
	// static file that a later stage drops then holds an open `FileHandle` until garbage collection.
	return new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				// Why a loop: a pull that enqueues nothing is not called again.
				for (;;) {
					// oxlint-disable-next-line no-await-in-loop -- each read depends on the one before it.
					const { done, value } = await reader.read();
					if (done) {
						if (held.length > 0) {
							controller.enqueue(held);
						}
						controller.close();
						return;
					}
					const chunk = asBytes(value);
					if (!searching) {
						controller.enqueue(chunk);
						return;
					}
					const bytes = search(chunk);
					if (bytes.length > 0) {
						controller.enqueue(bytes);
						return;
					}
				}
			},
			cancel: async (reason) => reader.cancel(reason),
		},
		// Why 0: the stream reads its source only when the client reads.
		{ highWaterMark: 0 },
	);
}

/** HTML for the head of a document, with its bytes. */
type HeadHtml = { html: string; bytes: Uint8Array };

/** Whether `headers` are for a part of a body or for an encoded body, which must keep its bytes. */
function keepsBytes(headers: { has: (name: string) => boolean }): boolean {
	return headers.has("Content-Encoding") || headers.has("Content-Range");
}

/**
 * Runs the later stages, then adds `head` before the `</head>` of an HTML
 * document that they answer with.
 */
async function withHead({
	context,
	next,
	head,
}: {
	context: Context<AppServerEnv>;
	next: Next;
	head: HeadHtml;
}): Promise<void> {
	const server: Context<ServerEnv> = context;
	// Why before `next()`: the static stages then send an HTML file as it is on disk, not its
	// compressed copy, with an ETag that has the HTML. So a 304 never keeps a page with other HTML.
	addsToPages(server, head.html);
	// Why only the place now, and the hook later: a response that the stage does not change then
	// gets no hook from it, and a response with no hook needs no copy.
	const addHook = builtInHeaderHookPlace(context);
	await next();
	// Why: a read of `context.res` gives a request with no answer an empty response, and the server
	// then does not see that the request has none.
	if (!context.finalized) {
		return;
	}
	const response = context.res;
	// Why the type first: most responses are not HTML, and they then need one header read.
	if (!(response.headers.get("Content-Type")?.startsWith("text/html") ?? false)) {
		return;
	}
	// Why the hooks: a header hook can set these headers, and it runs only where the response leaves.
	const hooks = bodyHooks(server);
	const kept =
		keepsBytes(response.headers) ||
		(hooks != null && keepsBytes(hookedView(hooks, headerList(response.headers))));
	const fromFile = context.get("staticDocument") != null;
	/** The headers for the bytes before the HTML. */
	let stale: readonly string[];
	if (kept) {
		if (!fromFile) {
			return;
		}
		// Why: the ETag of a file of the static stages has the HTML, and these bytes do not get it. So
		// a 304 could keep the page without the HTML after the plugin moves to a later stage.
		stale = ["ETag"];
	} else {
		if (response.body != null) {
			replaceResponse(
				context,
				new Response(injectBeforeHeadEnd(response.body, head.bytes), response),
			);
		}
		// Why for HEAD too: it gets the headers that GET gets. The HTML changes the length.
		// Why not the ETag of a file of the static stages: it has the HTML. The ETag of a rendered
		// document does not have it, so a 304 could keep other HTML.
		stale = fromFile ? ["Content-Length"] : ["Content-Length", "ETag"];
	}
	// Why here too: an earlier stage, such as `streamingCompress`, reads the length after its `next()`.
	const headers = writableHeaders(context);
	for (const name of stale) {
		headers.delete(name);
	}
	// Why a hook too: the hook of a later stage runs after the code above, and can set the length or
	// the ETag of the bytes before the HTML again.
	addHook((hooked) => {
		for (const name of stale) {
			hooked.delete(name);
		}
	});
}

/**
 * The stage for the `documentHead` of a plugin. It asks the plugin for HTML
 * before the later stages run, and adds that HTML directly before the
 * `</head>` of each HTML document that they answer with, prerendered or
 * rendered. So the HTML of a later plugin comes first in the document. A
 * request that gets no HTML from the plugin goes on with no change.
 *
 * Why each stage adds its own HTML: a stage then changes only the response
 * that it gets from its `next()`, as each other stage does. So the HTML goes
 * in before a compression stage that comes earlier in the list, and not into
 * a response that an earlier stage sends in place of this one.
 *
 * @example
 * documentHeadStage(({ context }) => `<meta name="request-id" content="${context.get("requestId")}">`);
 */
export function documentHeadStage(
	documentHead: NonNullable<Plugin["documentHead"]>,
): MiddlewareHandler<AppServerEnv> {
	/** The last HTML. Why keep its bytes: most plugins give the same HTML to each request, as `runtimeEnv` does. */
	let last: HeadHtml | undefined;
	// oxlint-disable-next-line typescript/promise-function-async -- a request that gets no HTML then pays no promise for this stage.
	return (context, next) => {
		// Why `unknown`: the type says a string, but a build can skip the type check, as Vite's does.
		const html: unknown = documentHead({ context });
		if (html == null || html === "") {
			return next();
		}
		if (typeof html !== "string") {
			// Why the handler: the rejection of an async `documentHead` then ends no process.
			Promise.resolve(html).catch(() => {});
			throw new TypeError(
				"A documentHead returned a value that is not a string, such as the promise of an async function. It must return the HTML as a string, or undefined.",
			);
		}
		if (last?.html !== html) {
			last = { html, bytes: encoder.encode(html) };
		}
		return withHead({ context, next, head: last });
	};
}
