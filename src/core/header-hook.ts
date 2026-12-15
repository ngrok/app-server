import type { Context, Next } from "hono";
import type { AppServerEnv, HeaderHook, ResponseHeaders, ServerEnv } from "./types.js";

/**
 * The response that each request made, so a later write can change it in
 * place: a copy from {@link writableHeaders}, or a response from
 * {@link replaceResponse}. Why by request: an app can send a response of an
 * earlier request again, and this request must not change it.
 */
const owned = new WeakMap<Context<AppServerEnv>, Response>();

/**
 * Makes `response` the response of the request. It must be a new object,
 * such as `new Response(body, context.res)`, so that later writes change it
 * in place.
 *
 * Why clear first: Hono's setter copies the new response and sets each
 * header of the old one, such as its length, on it again.
 *
 * @example
 * replaceResponse(context, new Response(gzip(context.res.body), context.res));
 */
export function replaceResponse(context: Context<AppServerEnv>, response: Response): void {
	context.res = undefined;
	context.res = response;
	owned.set(context, response);
}

/**
 * The headers of `context.res`, to change after the later stages. The first
 * call for a response copies it, and later calls give the same copy.
 *
 * Why a copy: the response can have immutable headers, such as one from
 * `fetch()`, or be an object that the app sends again. Why one copy:
 * `context.header` copies the whole response on each call.
 *
 * @example
 * await next();
 * writableHeaders(context).set("Vary", "Accept-Encoding");
 */
export function writableHeaders(context: Context<AppServerEnv>): Headers {
	if (owned.get(context) !== context.res) {
		replaceResponse(context, new Response(context.res.body, context.res));
	}
	return context.res.headers;
}

/** A view of the headers of `context.res` that copies the response at the first change. */
function responseHeaders(context: Context<AppServerEnv>): ResponseHeaders {
	return {
		get: (name) => context.res.headers.get(name),
		has: (name) => context.res.headers.has(name),
		set: (name, value) => {
			writableHeaders(context).set(name, value);
		},
		append: (name, value) => {
			writableHeaders(context).append(name, value);
		},
		delete: (name) => {
			// Why check first: the first write copies the response, and a missing header needs no copy.
			if (context.res.headers.has(name)) {
				writableHeaders(context).delete(name);
			}
		},
	};
}

/**
 * The hook list of a request. `builtIn` counts its hooks from
 * {@link withBuiltInHeaderHook}. Why a count of these, and no mark for the
 * other hooks: a stage can add a hook to the list itself, and each hook that
 * the count does not cover gets a run on a view.
 */
type HookList = HeaderHook[] & { builtIn?: number };

/** Options for {@link withHeaderHook}. */
export type HeaderHookOptions = {
	/** The context of the stage. */
	context: Context<AppServerEnv>;
	/** The `next` of the stage. */
	next: Next;
	/** Changes the response headers where the response leaves. */
	hook: HeaderHook;
};

/**
 * Runs `hook` on the response headers after the later stages. In an app
 * server, the hook changes the head once, where the response leaves, so the
 * response needs no copy. That run comes after the code that each stage runs
 * after its `next()`, so a stage can decide there what its hook does. A hook
 * that throws gets the answer of the app's `onError`, as a stage that throws
 * does. See {@link HeaderHook} for the order of the hooks and the views that
 * also run them.
 *
 * @example
 * const frameOptions: Plugin = {
 * 	name: "frame-options",
 * 	middleware: async (context, next) =>
 * 		withHeaderHook({
 * 			context,
 * 			next,
 * 			hook: (response) => {
 * 				response.set("X-Frame-Options", "DENY");
 * 			},
 * 		}),
 * };
 */
// oxlint-disable-next-line typescript/promise-function-async -- nothing here throws before `next()`, and an `async` function adds a promise to each stage with a hook.
export function withHeaderHook({ context, next, hook }: HeaderHookOptions): Promise<void> {
	const server: Context<ServerEnv> = context;
	const hooks = server.get("headerHooks");
	if (hooks == null) {
		return hookAfter({ context, next, hook });
	}
	hooks.push(hook);
	return next();
}

/**
 * {@link withHeaderHook} for a hook that keeps the body that a stage picked,
 * as each hook of a built-in plugin does: it never adds `no-transform` to
 * `Cache-Control` or removes it, and it never sets or deletes
 * `Content-Encoding` or `Content-Range`. So a stage runs no view for it.
 *
 * @example
 * withBuiltInHeaderHook({
 * 	context,
 * 	next,
 * 	hook: (headers) => {
 * 		headers.set("X-Robots-Tag", "noindex, nofollow");
 * 	},
 * });
 */
// oxlint-disable-next-line typescript/promise-function-async -- nothing here throws before `next()`, and an `async` function adds a promise to each stage with a hook.
export function withBuiltInHeaderHook({ context, next, hook }: HeaderHookOptions): Promise<void> {
	const server: Context<ServerEnv> = context;
	const hooks: HookList | undefined = server.get("headerHooks");
	if (hooks == null) {
		return hookAfter({ context, next, hook });
	}
	hooks.builtIn = (hooks.builtIn ?? 0) + 1;
	hooks.push(hook);
	return next();
}

/**
 * Keeps the place of a stage among the header hooks of the request. Call it
 * before `next()`. The function that it gives adds a hook at that place
 * after `next()`, so the hook runs after the hook of each later stage, as
 * with {@link withBuiltInHeaderHook}. The hook must keep the body that a
 * stage picked, as that function says.
 *
 * Why: a stage that changes few responses, as the stage of a `documentHead`
 * does, then adds no hook to each other response. A response with no hook
 * needs no copy. Outside an app server, the function runs the hook at once.
 *
 * @example
 * const addHook = builtInHeaderHookPlace(context);
 * await next();
 * if (context.res.headers.get("Content-Type") === "text/html") {
 * 	addHook((headers) => {
 * 		headers.delete("Content-Length");
 * 	});
 * }
 */
export function builtInHeaderHookPlace(context: Context<AppServerEnv>): (hook: HeaderHook) => void {
	const server: Context<ServerEnv> = context;
	const hooks: HookList | undefined = server.get("headerHooks");
	if (hooks == null) {
		return (hook) => {
			hook(responseHeaders(context));
		};
	}
	const place = hooks.length;
	return (hook) => {
		hooks.builtIn = (hooks.builtIn ?? 0) + 1;
		hooks.splice(place, 0, hook);
	};
}

/** {@link withHeaderHook} outside an app server, such as in a plain Hono app, where nothing runs the hook later. */
async function hookAfter({ context, next, hook }: HeaderHookOptions): Promise<void> {
	await next();
	hook(responseHeaders(context));
}

/**
 * The index of the lowercase `name` in a flat `[name, value, …]` header list, or -1.
 *
 * @example
 * headerIndex(["content-type", "text/html", "vary", "Accept"], "vary"); // => 2
 */
export function headerIndex(head: readonly string[], name: string): number {
	for (let index = 0; index < head.length; index += 2) {
		if (head[index] === name) {
			return index;
		}
	}
	return -1;
}

/**
 * The flat `[name, value, …]` list of `headers`, with lowercase names.
 *
 * @example
 * headerList(new Headers({ "Content-Type": "text/html" })); // => ["content-type", "text/html"]
 */
export function headerList(headers: Headers): string[] {
	const head: string[] = [];
	for (const [name, value] of headers) {
		head.push(name, value);
	}
	return head;
}

/**
 * A view of a flat `[name, value, …]` header list with lowercase names, for
 * the header hooks. It reads and changes the list as `Headers` does.
 */
export function listView(head: string[]): ResponseHeaders {
	const remove = (name: string) => {
		for (let index = head.length - 2; index >= 0; index -= 2) {
			if (head[index] === name) {
				head.splice(index, 2);
			}
		}
	};
	const get = (name: string) => {
		const lower = name.toLowerCase();
		let value: string | null = null;
		for (let index = 0; index < head.length; index += 2) {
			if (head[index] === lower) {
				value = value == null ? (head[index + 1] ?? "") : `${value}, ${head[index + 1] ?? ""}`;
			}
		}
		return value;
	};
	return {
		get,
		has: (name) => headerIndex(head, name.toLowerCase()) !== -1,
		set: (name, value) => {
			const lower = name.toLowerCase();
			remove(lower);
			head.push(lower, value);
		},
		append: (name, value) => {
			const lower = name.toLowerCase();
			const index = lower === "set-cookie" ? -1 : headerIndex(head, lower);
			// Why join: `Headers` sends the values of a name on one line, except each `Set-Cookie`.
			if (index === -1) {
				head.push(lower, value);
			} else {
				head[index + 1] = `${head[index + 1] ?? ""}, ${value}`;
			}
		},
		delete: (name) => {
			remove(name.toLowerCase());
		},
	};
}

/**
 * The header hooks of the request, when one of them is not from
 * {@link withBuiltInHeaderHook} and so can change the body that a stage
 * picks. With `undefined`, a stage reads the headers as they are.
 *
 * @example
 * const hooks = bodyHooks(context);
 * const sent = hooks == null ? undefined : hookedView(hooks, ["cache-control", "public"]);
 */
export function bodyHooks(context: Context<ServerEnv>): readonly HeaderHook[] | undefined {
	const hooks: HookList | undefined = context.get("headerHooks");
	return hooks == null || hooks.length === (hooks.builtIn ?? 0) ? undefined : hooks;
}

/**
 * A view of the flat `[name, value, …]` list `head` after `hooks`, in the
 * order that the server runs them. Why: a stage that picks a body by a
 * header, such as `Cache-Control: no-transform`, must see the value that a
 * hook sets where the response leaves. So a hook can run more than once. The
 * hooks change `head`.
 *
 * @example
 * hookedView(hooks, ["cache-control", "public"]).get("Cache-Control");
 */
export function hookedView(hooks: readonly HeaderHook[], head: string[]): ResponseHeaders {
	const view = listView(head);
	// Why reversed: the hook of an inner stage runs first, so an outer stage has the last word.
	for (let index = hooks.length - 1; index >= 0; index -= 1) {
		try {
			hooks[index]?.(view);
		} catch {
			// Why drop it: the run where the response leaves answers the error, and logs it once. A hook
			// can also need state that its stage sets after `next()`, which a view can come before.
		}
	}
	return view;
}
