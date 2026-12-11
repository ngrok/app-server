import type { Context } from "hono";
import { replaceResponse, withBuiltInHeaderHook, writableHeaders } from "../header-hook.js";
import { injectBeforeHeadEnd } from "../inject-html.js";
import { checkHeaderValue, optionPlugin } from "../plugin-options.js";
import type { AppServerEnv, Plugin } from "../types.js";

/** The headers that {@link securityHeaders} sets, by name. */
export type SecurityHeaderValues = {
	"X-Content-Type-Options"?: string | false;
	"Referrer-Policy"?: string | false;
	"Cross-Origin-Opener-Policy"?: string | false;
	/** Sent on an HTTPS request only. */
	"Strict-Transport-Security"?: string | false;
	/**
	 * A policy that the plugin adds to each response, next to the app's own
	 * policy. It has no default.
	 */
	"Content-Security-Policy"?: string | false;
	/**
	 * The browser features that the page and its frames can use, such as
	 * `camera=(), microphone=(), geolocation=()`. It has no default.
	 */
	"Permissions-Policy"?: string | false;
};

// Why no `includeSubDomains`: a browser keeps HSTS for a year, and on an apex domain it would force
// HTTPS on each subdomain. An app adds it when it knows each subdomain serves HTTPS.
const DEFAULT_SECURITY_HEADERS: SecurityHeaderValues = {
	"X-Content-Type-Options": "nosniff",
	"Referrer-Policy": "strict-origin-when-cross-origin",
	"Cross-Origin-Opener-Policy": "same-origin",
	"Strict-Transport-Security": "max-age=31536000",
};

/** Options for {@link securityHeaders}. */
export type SecurityHeadersOptions = {
	/**
	 * Values that replace the defaults. `false` turns a header off. A value
	 * that a header cannot hold, such as one with a curly quote, stops startup.
	 */
	headers?: SecurityHeaderValues;
};

/**
 * Sets safe default security headers on each response:
 *
 * - `X-Content-Type-Options: nosniff`
 * - `Referrer-Policy: strict-origin-when-cross-origin`
 * - `Cross-Origin-Opener-Policy: same-origin`
 * - `Strict-Transport-Security: max-age=31536000`, on an HTTPS request only
 *
 * `Content-Security-Policy` and `Permissions-Policy` have no default. A
 * response that has a header keeps its own value. The exception is
 * `Content-Security-Policy`: the plugin adds a set value as a second policy,
 * and a browser enforces both.
 * `defaultPlugins()` puts it before the static stages, so it also sees
 * prerendered pages.
 *
 * @example
 * defaultPlugins({
 * 	securityHeaders: {
 * 		headers: {
 * 			"Cross-Origin-Opener-Policy": "same-origin-allow-popups",
 * 			"Content-Security-Policy": "frame-ancestors 'none'",
 * 			"Permissions-Policy": "camera=(), microphone=(), geolocation=()",
 * 		},
 * 	},
 * });
 */
export function securityHeaders({ headers = {} }: SecurityHeadersOptions = {}): Plugin {
	const values = Object.entries({ ...DEFAULT_SECURITY_HEADERS, ...headers })
		.filter((entry): entry is [string, string] => typeof entry[1] === "string")
		.map(([name, value]) => [name, oneLine(value)] as const);
	for (const [name, value] of values) {
		checkHeaderValue({ plugin: "securityHeaders", option: name, value });
	}
	return optionPlugin("securityHeaders", {
		name: "security-headers",
		// oxlint-disable-next-line typescript/promise-function-async -- the server awaits each stage in a `try`, and an `async` stage adds a promise to each request.
		middleware: (context, next) => {
			const isHttps = context.req.url.startsWith("https:");
			return withBuiltInHeaderHook({
				context,
				next,
				hook: (response) => {
					for (const [name, value] of values) {
						if (name === "Content-Security-Policy") {
							response.append(name, value);
						} else if (!response.has(name) && (name !== "Strict-Transport-Security" || isHttps)) {
							response.set(name, value);
						}
					}
				},
			});
		},
	});
}

/**
 * `value` on one line. Why: a header value cannot hold a line break, and a
 * policy written over several lines treats each run of whitespace as one space.
 */
function oneLine(value: string): string {
	return value.replaceAll(/\s+/gu, " ").trim();
}

/** Options for {@link contentSecurityPolicy}. */
export type ContentSecurityPolicyOptions = {
	/**
	 * The `Content-Security-Policy` of an HTML document. `scriptSrc` is the
	 * source list that trusts the document's scripts. Put it in `script-src`.
	 * `context` is the request, so the policy can change by path. It runs in a
	 * header hook, so it can run more than once for one request.
	 */
	policy: (document: { scriptSrc: string; context: Context<AppServerEnv> }) => string;
};

/** The `script-src` source list that trusts `'self'` and each inline script with one of `hashes`. */
function hashSources(hashes: readonly string[]): string {
	return ["'self'", ...hashes.map((hash) => `'sha256-${hash}'`)].join(" ");
}

/** The bytes of one nonce. Why 16: a nonce must have 128 bits or more. */
const NONCE_BYTES = 16;

/**
 * Random bytes for 64 nonces. Why a pool: on Node.js, one
 * `crypto.getRandomValues` call costs more than the rest of a nonce. Each
 * nonce takes its own 16 bytes, so no two nonces share a byte. The bytes
 * that no nonce took yet stay in memory. So each process that starts from a
 * copy of that memory, such as an image of a virtual machine or a Node.js
 * startup snapshot, gives the same next nonces, 63 at most.
 */
const noncePool = new Uint8Array(NONCE_BYTES * 64);

/**
 * How many bytes of {@link noncePool} the nonces took. Why all of them at
 * the start: the first nonce fills the pool, so a process holds no random
 * bytes before its first request.
 */
let takenBytes = noncePool.length;

/** A new random nonce: 16 bytes in base64. */
function randomNonce(): string {
	if (takenBytes === noncePool.length) {
		crypto.getRandomValues(noncePool);
		takenBytes = 0;
	}
	let bytes = "";
	for (const byte of noncePool.subarray(takenBytes, takenBytes + NONCE_BYTES)) {
		bytes += String.fromCodePoint(byte);
	}
	takenBytes += NONCE_BYTES;
	return btoa(bytes);
}

/** The header that the Amp portal proxy sets on each request it sends to the app. */
const AMP_PORTAL_HEADER = "X-Amp-Authenticated";

/** The script of the Amp portal review widget. */
const AMP_PORTAL_REVIEW_URL = "https://ampcode.com/api/app-kit/v1/portal-review.js";

const encoder = new TextEncoder();

/**
 * Adds the Amp portal review widget, with the request's nonce, to the head of
 * a rendered document. Why: the portal proxy adds its own copy of the widget
 * with no nonce, so the policy blocks it. The `data-amp-portal-review` marker
 * tells the proxy to skip its copy. Why only in development and only behind
 * the portal: the widget is a review tool for a development server, and a
 * production policy must trust no script of another host.
 */
async function withPortalReview({
	context,
	hooked,
	nonce,
}: {
	context: Context<AppServerEnv>;
	hooked: Promise<void>;
	nonce: string;
}): Promise<void> {
	await hooked;
	const { headers, body } = context.res;
	if (
		context.get("staticDocument") != null ||
		context.get("documentScriptHashes") != null ||
		!(headers.get("Content-Type")?.startsWith("text/html") ?? false) ||
		headers.has("Content-Encoding") ||
		headers.has("Content-Range") ||
		// Why: the policy of the response does not have the nonce, so it would block the script.
		headers.has("Content-Security-Policy") ||
		// Why: the portal's own opt-out of the widget for one response.
		headers.get("X-Amp-Review-Widget")?.toLowerCase() === "off"
	) {
		return;
	}
	if (body != null) {
		const script = `<script nonce="${nonce}" data-amp-portal-review src="${AMP_PORTAL_REVIEW_URL}" defer></script>`;
		replaceResponse(
			context,
			new Response(injectBeforeHeadEnd(body, encoder.encode(script)), context.res),
		);
	}
	// Why for HEAD too: it gets the headers that GET gets. The script changes the length and the bytes.
	const writable = writableHeaders(context);
	writable.delete("Content-Length");
	writable.delete("ETag");
}

/**
 * Sets the `Content-Security-Policy` from `policy` on each HTML document. The
 * policy trusts the document's scripts, and only them:
 *
 * - A rendered document gets `'nonce-…' 'strict-dynamic'` with a new nonce
 *   for each request. The app gives `cspNonce()` from
 *   `@ngrok/app-server/client` to the framework's render, so each inline
 *   script gets the nonce.
 * - A prerendered document gets `'self'` and the hash of each of its inline
 *   scripts, which the Vite plugin records. Its file has one nonce for every
 *   visitor, so a nonce protects nothing. Why no `'strict-dynamic'`: a hash,
 *   unlike a nonce, does not carry to the imports of an inline module script.
 *
 * The `contentSecurityPolicy` option of `defaultPlugins()` takes these
 * options, and puts the plugin before the static stages, so it sees the
 * prerendered documents. A response that has a `Content-Security-Policy`
 * keeps it.
 *
 * @example
 * defaultPlugins({
 * 	contentSecurityPolicy: {
 * 		policy: ({ scriptSrc }) => `script-src ${scriptSrc}; object-src 'none'; base-uri 'none'`,
 * 	},
 * });
 */
export function contentSecurityPolicy({ policy }: ContentSecurityPolicyOptions): Plugin {
	/** The source list of each HTML file of the client build that has hashes, by the file's URL path. */
	let fileSources: ReadonlyMap<string, string> = new Map();
	let isDevelopment = false;
	return optionPlugin("contentSecurityPolicy", {
		name: "content-security-policy",
		setup: (info) => {
			isDevelopment = info.mode === "development";
			fileSources = new Map(
				Array.from(info.scriptHashes, ([file, hashes]) => [file, hashSources(hashes)]),
			);
		},
		// oxlint-disable-next-line typescript/promise-function-async -- the server awaits each stage in a `try`, and an `async` stage adds a promise to each request.
		middleware: (context, next) => {
			const nonce = randomNonce();
			context.set("cspNonce", nonce);
			// Why a header hook: in development, the dev server sends its own response, such as a file of
			// Vite's public directory, and runs the hooks before it sends the head.
			const hooked = withBuiltInHeaderHook({
				context,
				next,
				hook: (headers) => {
					// Why `staticDocument` too: a 304 has no `Content-Type`, and a browser replaces the cached policy with its policy.
					const file = context.get("staticDocument");
					const devHashes = context.get("documentScriptHashes");
					// Why `'self'` only for a file with no hashes: the policy fails closed, so a missed script shows in a test.
					const fileSource = file == null ? undefined : (fileSources.get(file) ?? "'self'");
					const hashSource = devHashes == null ? fileSource : hashSources(devHashes);
					if (
						headers.has("Content-Security-Policy") ||
						(hashSource == null && !(headers.get("Content-Type")?.startsWith("text/html") ?? false))
					) {
						return;
					}
					const scriptSrc = hashSource ?? `'nonce-${nonce}' 'strict-dynamic'`;
					headers.set("Content-Security-Policy", oneLine(policy({ scriptSrc, context })));
				},
			});
			return isDevelopment && context.req.header(AMP_PORTAL_HEADER) != null
				? withPortalReview({ context, hooked, nonce })
				: hooked;
		},
	});
}
