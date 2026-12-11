import { replaceResponse, writableHeaders } from "../header-hook.js";
import { injectBeforeHeadEnd } from "../inject-html.js";
import { optionPlugin } from "../plugin-options.js";
import { rewritesHtmlWithEtagPart } from "../static-files.js";
import type { Plugin } from "../types.js";

// The Standard Schema interface (https://standardschema.dev), copied as its spec asks, so that
// zod, valibot, and arktype schemas all work with no dependency on any of them.
type StandardIssue = {
	readonly message: string;
	readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[] | undefined;
};
type StandardResult<Output> =
	| { readonly value: Output; readonly issues?: undefined }
	| { readonly issues: readonly StandardIssue[] };

/** A schema that follows the Standard Schema interface, such as a zod object. */
export type StandardSchemaV1<Input = unknown, Output = Input> = {
	readonly "~standard": {
		readonly version: 1;
		readonly vendor: string;
		readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
		readonly types?: { readonly input: Input; readonly output: Output } | undefined;
	};
};

/** The parsed type of a Standard Schema. */
export type InferOutput<Schema extends StandardSchemaV1> = NonNullable<
	Schema["~standard"]["types"]
>["output"];

/** The `id` of the JSON `<script>` that carries the public values into each HTML document. */
const PUBLIC_ENV_SCRIPT_ID = "app-server-public-env";

const encoder = new TextEncoder();

/** Options for {@link runtimeEnv}. */
export type RuntimeEnvOptions = {
	/** @default process.env */
	source?: Readonly<Record<string, string | undefined>>;
	/**
	 * Values whose names start with this prefix reach the browser.
	 * @default "PUBLIC_"
	 */
	publicPrefix?: string;
};

/** The plugin that {@link runtimeEnv} returns, with the parsed values. */
export type RuntimeEnv<Values> = Plugin & {
	/** The parsed values. The first read parses, and a bad value throws. */
	readonly values: Values;
	/** The parsed values whose names start with the public prefix. */
	readonly publicValues: Readonly<Record<string, unknown>>;
};

function formatIssue(issue: StandardIssue): string {
	const path = (issue.path ?? [])
		.map((segment) => String(typeof segment === "object" ? segment.key : segment))
		.join(".");
	return `  ${path === "" ? "(root)" : path}: ${issue.message}`;
}

/** A JSON data block. Escaping `<` keeps a value from closing the `<script>`. */
function publicEnvScript(values: Readonly<Record<string, unknown>>): string {
	const json = JSON.stringify(values).replaceAll("<", String.raw`\u003c`);
	return `<script id="${PUBLIC_ENV_SCRIPT_ID}" type="application/json">${json}</script>`;
}

/**
 * Validates the environment once, at startup, against a schema. A missing or
 * bad value stops the server with a message that names it. The typed values
 * are on `.values`.
 *
 * The values whose names start with `PUBLIC_` go into each HTML document,
 * prerendered or rendered, as a JSON `<script id="app-server-public-env">`.
 * So one image serves every environment, and a prerendered page never keeps
 * the values of the build. Give it to the `env` option of `defaultPlugins()`,
 * which puts it before the static stages, so it sees the prerendered pages.
 *
 * @example
 * export const env = runtimeEnv(
 * 	z.object({ PUBLIC_API_URL: z.url(), SESSION_KEY: z.string().min(32) }),
 * );
 * env.values.SESSION_KEY; // => string
 * createServer({ plugins: defaultPlugins({ env }) });
 *
 * // In the browser:
 * const publicEnv = JSON.parse(document.getElementById("app-server-public-env")?.textContent ?? "{}");
 */
export function runtimeEnv<Schema extends StandardSchemaV1>(
	schema: Schema,
	{ source = process.env, publicPrefix = "PUBLIC_" }: RuntimeEnvOptions = {},
): RuntimeEnv<InferOutput<Schema>> {
	// Why: each name starts with `""`, so each value, such as a secret, would go into each HTML document.
	if (publicPrefix === "") {
		throw new RangeError(
			'runtimeEnv needs a publicPrefix of one character or more, not "". With "", each value, such as a secret, goes into each HTML document.',
		);
	}
	let parsed:
		| {
				values: InferOutput<Schema>;
				publicValues: Readonly<Record<string, unknown>>;
				/** The script with the public values, and its bytes, which go into each document. */
				script: { html: string; bytes: Uint8Array } | undefined;
		  }
		| undefined;

	const parse = () => {
		if (parsed != null) {
			return parsed;
		}
		const result = schema["~standard"].validate({ ...source });
		if (result instanceof Promise) {
			throw new TypeError("runtimeEnv needs a schema that validates synchronously.");
		}
		if (result.issues != null) {
			throw new Error(
				`The environment is not valid:\n${result.issues.map(formatIssue).join("\n")}`,
			);
		}
		const values: InferOutput<Schema> = result.value;
		const publicValues =
			typeof values === "object" && values != null
				? Object.fromEntries(
						Object.entries(values).filter(([name]) => name.startsWith(publicPrefix)),
					)
				: {};
		const html = Object.keys(publicValues).length > 0 ? publicEnvScript(publicValues) : undefined;
		parsed = {
			values,
			publicValues,
			script: html == null ? undefined : { html, bytes: encoder.encode(html) },
		};
		return parsed;
	};

	return optionPlugin("env", {
		name: "runtime-env",
		get values() {
			return parse().values;
		},
		get publicValues() {
			return parse().publicValues;
		},
		setup: () => {
			parse();
		},
		etagPart: () => parse().script?.html,
		middleware: async (context, next) => {
			const { script } = parse();
			// Why for each request, not an option: the static stages send the HTML file, not its compressed
			// copy, only to a request that gets the script. An app with no public values keeps the copies.
			// Why not `rewritesHtml`: the script is this plugin's `etagPart`, so a page can keep its ETag.
			if (script != null) {
				rewritesHtmlWithEtagPart(context);
			}
			await next();
			if (script == null) {
				return;
			}
			const response = context.res;
			// Why the type first: most responses are not HTML, and they then need one header read.
			if (
				!(response.headers.get("Content-Type")?.startsWith("text/html") ?? false) ||
				response.headers.has("Content-Encoding") ||
				// Why: the script changes the bytes, so a `Content-Range` would no longer match them.
				response.headers.has("Content-Range")
			) {
				return;
			}
			if (response.body != null) {
				replaceResponse(
					context,
					new Response(injectBeforeHeadEnd(response.body, script.bytes), response),
				);
			}
			// Why for HEAD too: it gets the headers that GET gets. The script changes the length.
			const headers = writableHeaders(context);
			headers.delete("Content-Length");
			// Why not for a file of the static stages: its ETag has the values, from `etagPart`. The ETag
			// of a rendered document does not have them, so a 304 could keep old ones.
			if (context.get("staticDocument") == null) {
				headers.delete("ETag");
			}
		},
	});
}
