import type { FrameworkRuntime } from "../core/types.js";
import { RSC_CONTENT_TYPES } from "./content-types.js";

/** The `rsc` entry of React Router RSC Framework Mode: its default export has `fetch`. */
type RscEntry = { default: { fetch: (request: Request) => Promise<Response> } };

/** Whether a module is the `rsc` entry of React Router RSC Framework Mode. */
function isRscEntry(value: unknown): value is RscEntry {
	return (
		typeof value === "object" &&
		value != null &&
		"default" in value &&
		typeof value.default === "object" &&
		value.default != null &&
		"fetch" in value.default &&
		typeof value.default.fetch === "function"
	);
}

/**
 * The run side of the adapter for React Router RSC Framework Mode, which
 * React Router marks `unstable_`, so this adapter is experimental too. It
 * calls the `fetch` of the `rsc` entry for each request. A Flight payload
 * request, such as `/about.rsc` or `/_.rsc` for `/`, and a request for the
 * route manifest are data requests.
 *
 * Why no React Router context: this module loads in the `react-server`
 * environment. A loader reads the request ID, the logger, and the CSP nonce
 * through `requestContext()` from `@ngrok/app-server`.
 *
 * @example
 * const framework = runtime(await import("./index.js"), { mode: "production" });
 */
export function runtime(entry: unknown): FrameworkRuntime {
	if (!isRscEntry(entry)) {
		throw new Error(
			"The server module is not the rsc entry of React Router RSC Framework Mode, with a default export that has `fetch`.",
		);
	}
	const handler = entry.default;
	return {
		name: "react-router-rsc",
		// Why `.manifest`: lazy route discovery asks for each path with it, such as `/about.manifest`.
		isDataRequest: (path) => path.endsWith(".rsc") || path.endsWith(".manifest"),
		contentTypes: RSC_CONTENT_TYPES,
		fetch: async (request) => handler.fetch(request),
	};
}
